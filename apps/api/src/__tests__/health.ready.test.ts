import "reflect-metadata";
import { EventEmitter } from "node:events";
import { NestFactory } from "@nestjs/core";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import type { DbHandle } from "@crmwsp/db";
import type { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AppModule } from "../app.module.js";
import type { HttpReply } from "../common/http.js";
import { HealthController, READY_CHECK_TIMEOUT_MS } from "../health.controller.js";

const hasDb = Boolean(process.env["DATABASE_URL"] && process.env["DATABASE_URL_MIGRATOR"]);

function fakeReply() {
  return {
    statusCode: 0,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    send(payload?: unknown) {
      this.body = payload;
    },
  };
}

type FakeReply = ReturnType<typeof fakeReply>;
const asReply = (reply: FakeReply): HttpReply => reply as unknown as HttpReply;

const healthyDb = (): DbHandle => ({ sql: () => Promise.resolve([{ "?column?": 1 }]) }) as unknown as DbHandle;

describe("GET /health/ready (unit, fakes)", () => {
  it("answers 503 with db=error when Postgres fails, without echoing the error", async () => {
    const handle = { sql: () => Promise.reject(new Error("password authentication failed for postgres://app:s3cret@db:5432/crmwsp")) } as unknown as DbHandle;
    const reply = fakeReply();
    await new HealthController(handle, null).ready(asReply(reply));
    expect(reply.statusCode).toBe(503);
    expect(reply.body).toEqual({ status: "error", checks: { db: "error", redis: "skipped" } });
    expect(JSON.stringify(reply.body)).not.toMatch(/s3cret|postgres:\/\/|authentication/);
  });

  it("answers 200 with redis=skipped when no Redis client is configured", async () => {
    const sql = vi.fn(() => Promise.resolve([{ "?column?": 1 }]));
    const reply = fakeReply();
    await new HealthController({ sql } as unknown as DbHandle, null).ready(asReply(reply));
    expect(reply.statusCode).toBe(200);
    expect(reply.body).toEqual({ status: "ok", checks: { db: "ok", redis: "skipped" } });
    expect(sql).toHaveBeenCalledTimes(1);
  });

  it("answers 503 with redis=error when PING fails", async () => {
    const redis = { status: "ready", ping: () => Promise.reject(new Error("connection lost")) };
    const reply = fakeReply();
    await new HealthController(healthyDb(), redis as unknown as Redis).ready(asReply(reply));
    expect(reply.statusCode).toBe(503);
    expect(reply.body).toEqual({ status: "error", checks: { db: "ok", redis: "error" } });
  });

  it("answers within the per-check timeout when a check never resolves", async () => {
    vi.useFakeTimers();
    try {
      const handle = { sql: () => new Promise<never>(() => undefined) } as unknown as DbHandle;
      const reply = fakeReply();
      const pending = new HealthController(handle, null).ready(asReply(reply));
      await vi.advanceTimersByTimeAsync(READY_CHECK_TIMEOUT_MS - 1);
      expect(reply.statusCode).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(reply.statusCode).toBe(503);
      expect(reply.body).toEqual({ status: "error", checks: { db: "error", redis: "skipped" } });
    } finally {
      vi.useRealTimers();
    }
  });

  it("connects a lazy client before the first PING", async () => {
    const redis = {
      status: "wait",
      connect: vi.fn(async () => {
        redis.status = "ready";
      }),
      ping: vi.fn(async () => "PONG"),
    };
    const reply = fakeReply();
    await new HealthController(healthyDb(), redis as unknown as Redis).ready(asReply(reply));
    expect(redis.connect).toHaveBeenCalledTimes(1);
    expect(redis.ping).toHaveBeenCalledTimes(1);
    expect(reply.statusCode).toBe(200);
    expect(reply.body).toEqual({ status: "ok", checks: { db: "ok", redis: "ok" } });
  });

  it("answers 503 without pinging when the first connection fails", async () => {
    const redis = {
      status: "wait",
      connect: vi.fn(async () => {
        throw new Error("connect ECONNREFUSED");
      }),
      ping: vi.fn(async () => "PONG"),
    };
    const reply = fakeReply();
    await new HealthController(healthyDb(), redis as unknown as Redis).ready(asReply(reply));
    expect(redis.ping).not.toHaveBeenCalled();
    expect(reply.statusCode).toBe(503);
    expect(reply.body).toEqual({ status: "error", checks: { db: "ok", redis: "error" } });
  });

  it("waits for a connection that is in flight", async () => {
    const redis = Object.assign(new EventEmitter(), { status: "connecting", connect: vi.fn(), ping: vi.fn(async () => "PONG") });
    const reply = fakeReply();
    const pending = new HealthController(healthyDb(), redis as unknown as Redis).ready(asReply(reply));
    expect(reply.statusCode).toBe(0);
    redis.emit("ready");
    await pending;
    expect(redis.connect).not.toHaveBeenCalled();
    expect(redis.ping).toHaveBeenCalledTimes(1);
    expect(reply.statusCode).toBe(200);
  });

  it("answers 503 when a connection that is in flight fails", async () => {
    const redis = Object.assign(new EventEmitter(), { status: "reconnecting", connect: vi.fn(), ping: vi.fn(async () => "PONG") });
    const reply = fakeReply();
    const pending = new HealthController(healthyDb(), redis as unknown as Redis).ready(asReply(reply));
    redis.emit("error", new Error("connect ECONNREFUSED"));
    await pending;
    expect(redis.ping).not.toHaveBeenCalled();
    expect(reply.statusCode).toBe(503);
    expect(reply.body).toEqual({ status: "error", checks: { db: "ok", redis: "error" } });
  });

  it("does not leak listeners when probes time out on a connection that never opens", async () => {
    vi.useFakeTimers();
    try {
      const redis = Object.assign(new EventEmitter(), { status: "connecting", connect: vi.fn(), ping: vi.fn(async () => "PONG") });
      const controller = new HealthController(healthyDb(), redis as unknown as Redis);
      const replies = Array.from({ length: 10 }, fakeReply);
      const pending = replies.map((reply) => controller.ready(asReply(reply)));
      expect(redis.listenerCount("ready")).toBeGreaterThan(0);
      await vi.advanceTimersByTimeAsync(READY_CHECK_TIMEOUT_MS);
      await Promise.all(pending);
      expect(replies.every((reply) => reply.statusCode === 503)).toBe(true);
      expect(redis.listenerCount("ready")).toBe(0);
      expect(redis.listenerCount("error")).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe.skipIf(!hasDb)("GET /health/ready (e2e, Fastify inject, real Postgres)", () => {
  let app: NestFastifyApplication;

  beforeAll(async () => {
    // Same bootstrap as main.ts: WebhooksModule needs the Fastify adapter while providers are built.
    app = await NestFactory.create<NestFastifyApplication>(AppModule, new FastifyAdapter(), { logger: false });
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  it("answers 200 without a session when Postgres (and Redis, when configured) answer", async () => {
    const res = await app.inject({ method: "GET", url: "/health/ready" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "ok", checks: { db: "ok", redis: process.env["REDIS_URL"] ? "ok" : "skipped" } });
  });
});
