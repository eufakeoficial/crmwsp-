import { once } from "node:events";
import { Controller, Get, Inject, Logger, Res } from "@nestjs/common";
import type { DbHandle } from "@crmwsp/db";
import type { Redis } from "ioredis";
import { Public } from "./auth/decorators.js";
import { DB_HANDLE, type HttpReply } from "./common/http.js";

export const REDIS_CLIENT = Symbol("REDIS_CLIENT");
export const READY_CHECK_TIMEOUT_MS = 2_000;

const logger = new Logger("HealthReadiness");

async function probe(what: "db" | "redis", check: (signal: AbortSignal) => PromiseLike<unknown>): Promise<"ok" | "error"> {
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      check(abort.signal),
      new Promise<never>((_, reject) =>
        (timer = setTimeout(() => reject(Object.assign(new Error("timeout"), { code: "READINESS_TIMEOUT" })), READY_CHECK_TIMEOUT_MS)),
      ),
    ]);
    return "ok";
  } catch (err) {
    const reason = err instanceof Error ? ((err as Error & { code?: string }).code ?? err.name) : "unknown";
    logger.warn(`${what} readiness check failed (${reason})`);
    return "error";
  } finally {
    clearTimeout(timer);
    abort.abort();
  }
}

/** lazyConnect + no offline queue: a PING sent before the connection is ready is rejected, not queued. */
async function ping(redis: Redis, signal: AbortSignal): Promise<unknown> {
  if (redis.status === "wait") await redis.connect();
  if (redis.status !== "ready") await once(redis, "ready", { signal });
  return redis.ping();
}

@Public()
@Controller("health")
export class HealthController {
  constructor(
    @Inject(DB_HANDLE) private readonly handle: DbHandle,
    @Inject(REDIS_CLIENT) private readonly redis: Redis | null,
  ) {}

  @Get()
  check(): { status: "ok" } {
    return { status: "ok" };
  }

  /** Readiness: 200 only when Postgres (and Redis, when configured) answer within READY_CHECK_TIMEOUT_MS. */
  @Get("ready")
  async ready(@Res() reply: HttpReply): Promise<void> {
    const redis = this.redis;
    const redisCheck: Promise<"ok" | "error" | "skipped"> = redis ? probe("redis", (signal) => ping(redis, signal)) : Promise.resolve("skipped");
    const [db, redisState] = await Promise.all([probe("db", () => this.handle.sql`select 1`), redisCheck]);
    const ok = db === "ok" && redisState !== "error";
    reply.status(ok ? 200 : 503).send({ status: ok ? "ok" : "error", checks: { db, redis: redisState } });
  }
}
