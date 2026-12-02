import { randomUUID } from "node:crypto";
import { inboundEvents, type DbHandle } from "@crmwsp/db";
import { GupshupProvider } from "@crmwsp/whatsapp";
import { Queue, QueueEvents, Worker, type Job } from "bullmq";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runInboundSweep } from "../inbound-dispatch.js";
import { createRedis, INGEST_MESSAGE_JOB, INGEST_STATUS_JOB } from "../queue.js";
import {
  APP_URL,
  MIGRATOR_URL,
  REDIS_URL,
  createDb,
  dropTenants,
  hasEnv,
  ingest,
  seedTenants,
  statusPayload,
  textPayload,
  type SeedTenant,
} from "./helpers.js";

describe.skipIf(!hasEnv)("inbound sweep: unfinished BSP events are enqueued again (ADR 0028)", () => {
  let migrator: DbHandle;
  let app: DbHandle;
  let A: SeedTenant;
  let B: SeedTenant;
  const provider = new GupshupProvider();

  type Call = [name: string, data: { eventId: string; tenantId: string }, opts: unknown];
  const fakeInbound = () => {
    const calls: Call[] = [];
    return {
      calls,
      add: async (name: string, data: Call[1], opts?: unknown) => {
        calls.push([name, data, opts]);
        return {} as never;
      },
      getJob: async () => undefined,
    };
  };

  /** A message event received `receivedAt`, patched like a crashed run would have left it. */
  const lost = async (t: SeedTenant, receivedAt: Date, patch: Partial<typeof inboundEvents.$inferInsert> = {}) => {
    const id = `wamid-${randomUUID()}`;
    const eventId = await ingest(app, t.token, `msg:${id}`, textPayload(id));
    await migrator.db.update(inboundEvents).set({ receivedAt, ...patch }).where(eq(inboundEvents.id, eventId));
    return eventId;
  };

  beforeAll(async () => {
    migrator = createDb(MIGRATOR_URL as string, { max: 2 });
    app = createDb(APP_URL as string, { max: 6 });
    [A, B] = (await seedTenants(migrator, 2)) as [SeedTenant, SeedTenant];
  });

  afterAll(async () => {
    if (migrator) {
      await dropTenants(migrator, [A?.tenantId, B?.tenantId].filter((x): x is string => Boolean(x)));
      await migrator.close();
    }
    await app?.close();
  });

  it("re-enqueues unfinished BSP events and leaves audit rows, errored events, other providers and recent events alone", async () => {
    const now = new Date();
    const ago = (seconds: number) => new Date(now.getTime() - seconds * 1000);
    const owed = { queue: "ai", name: "ai-turn", data: { tenantId: A.tenantId }, jobId: `ai-turn-${randomUUID()}` };

    const lostMessage = await lost(A, ago(120));
    const out = randomUUID();
    const lostStatus = await ingest(app, A.token, `status:${out}:delivered`, statusPayload(out, "delivered"));
    await migrator.db.update(inboundEvents).set({ receivedAt: ago(300) }).where(eq(inboundEvents.id, lostStatus));
    const pendingDispatch = await lost(A, ago(600), { processedAt: ago(590), dispatch: [owed] });
    const failedFlush = await lost(A, ago(700), { processedAt: ago(690), error: "Error", dispatch: [owed] });

    const audit = await ingest(app, A.token, `ignored:${randomUUID()}`, { type: "user-event" });
    await migrator.db.update(inboundEvents).set({ receivedAt: ago(120) }).where(eq(inboundEvents.id, audit));
    const errored = await lost(A, ago(120), { error: "Error" });
    const young = await lost(A, ago(5));
    const old = await lost(A, ago(25 * 3600));
    const done = await lost(A, ago(120), { processedAt: ago(110), dispatch: [], dispatchedAt: ago(110) });
    // Payment and email providers share the table but have their own workers, which never set dispatched_at.
    const foreign = (name: string, tenantId: string | null) =>
      migrator.sql`insert into inbound_events (tenant_id, provider, dedupe_key, payload, signature_valid, received_at)
        values (${tenantId}, ${name}, ${`${name}:${randomUUID()}`}, '{}', true, ${ago(120).toISOString()}::timestamptz)`;
    await foreign("nowpayments", A.tenantId);
    await foreign("stripe", A.tenantId);
    await foreign("resend", null);
    const other = await lost(B, ago(120));

    const inbound = fakeInbound();
    const res = await runInboundSweep({ db: app.db, provider, inboundQueue: inbound, now: () => now });

    // Other suites share the database: only this tenant's jobs are asserted.
    const routed = (tenantId: string) =>
      inbound.calls
        .filter(([, d]) => d.tenantId === tenantId)
        .map(([name, d]) => `${d.eventId}:${name}`)
        .sort();
    expect(routed(A.tenantId)).toEqual(
      [
        `${lostMessage}:${INGEST_MESSAGE_JOB}`,
        `${lostStatus}:${INGEST_STATUS_JOB}`,
        `${pendingDispatch}:${INGEST_MESSAGE_JOB}`,
        `${failedFlush}:${INGEST_MESSAGE_JOB}`,
      ].sort(),
    );
    expect(routed(B.tenantId)).toEqual([`${other}:${INGEST_MESSAGE_JOB}`]);
    for (const untouched of [audit, errored, young, old, done]) {
      expect(inbound.calls.some(([, d]) => d.eventId === untouched)).toBe(false);
    }
    for (const [, , opts] of inbound.calls) expect(opts).toMatchObject({ jobId: expect.any(String), attempts: 5 });
    expect(res.failedTenants).toBe(0);
  });

  it("a job BullMQ gave up on or completed still blocks add(); the sweep clears it first", async () => {
    const now = new Date();
    const ago = (seconds: number) => new Date(now.getTime() - seconds * 1000);
    const queueName = `inbound-sweep-test-${randomUUID()}`;
    const connection = createRedis(REDIS_URL as string);
    const queue = new Queue(queueName, { connection: createRedis(REDIS_URL as string) });
    const events = new QueueEvents(queueName, { connection: createRedis(REDIS_URL as string) });
    try {
      const failed = await lost(A, ago(120));
      const completed = await lost(A, ago(120));
      const data = (eventId: string) => ({ eventId, tenantId: A.tenantId });
      const worker = new Worker(queueName, async (job: Job) => {
        if (job.data.eventId === failed) throw new Error("boom");
      }, { connection, concurrency: 1 });
      await events.waitUntilReady();
      await (await queue.add(INGEST_MESSAGE_JOB, data(failed), { jobId: failed, attempts: 1 })).waitUntilFinished(events, 10_000).catch(() => undefined);
      await (await queue.add(INGEST_MESSAGE_JOB, data(completed), { jobId: completed })).waitUntilFinished(events, 10_000);
      await worker.close();

      // BullMQ keeps a job while its id exists: a failed or completed one swallows the re-add.
      expect(await (await queue.add(INGEST_MESSAGE_JOB, data(failed), { jobId: failed })).getState()).toBe("failed");
      expect(await (await queue.add(INGEST_MESSAGE_JOB, data(completed), { jobId: completed })).getState()).toBe("completed");

      await runInboundSweep({ db: app.db, provider, inboundQueue: queue, now: () => now });
      expect(await queue.getJobState(failed)).toBe("waiting");
      expect(await queue.getJobState(completed)).toBe("waiting");
    } finally {
      await queue.obliterate({ force: true });
      await queue.close();
      await events.close();
      connection.disconnect();
    }
  }, 20_000);
});
