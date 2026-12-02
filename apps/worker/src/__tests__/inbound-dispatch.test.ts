import { randomUUID } from "node:crypto";
import { inboundEvents, type DbHandle } from "@crmwsp/db";
import { GupshupProvider } from "@crmwsp/whatsapp";
import { Queue, QueueEvents, Worker, type Job } from "bullmq";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  INBOUND_JOB_OPTIONS,
  INBOUND_SWEEP_MAX_AGE_MS,
  INBOUND_SWEEP_MAX_ATTEMPTS,
  INBOUND_SWEEP_MIN_AGE_MS,
  UNRECOVERABLE_ERROR_PREFIX,
  flushDispatch,
  runInboundSweep,
} from "../inbound-dispatch.js";
import { MEDIA_QUEUE_NAME, STORE_MEDIA_JOB } from "../media/job.js";
import { AI_QUEUE_NAME, AI_TURN_JOB, createRedis, INGEST_MESSAGE_JOB, INGEST_STATUS_JOB } from "../queue.js";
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

describe("inbound retry windows", () => {
  const { backoff } = INBOUND_JOB_OPTIONS;
  /** BullMQ waits `delay * 2^k` after the k-th failed attempt. */
  const jobRetryWindowMs = Array.from({ length: INBOUND_JOB_OPTIONS.attempts - 1 }, (_, k) => backoff.delay * 2 ** k).reduce(
    (a, b) => a + b,
    0,
  );
  const lastSweepAttemptMs = INBOUND_SWEEP_MIN_AGE_MS * 2 ** (INBOUND_SWEEP_MAX_ATTEMPTS - 1);

  it("keeps an inbound job retrying for about two minutes", () => {
    expect(backoff.type).toBe("exponential");
    expect(jobRetryWindowMs).toBeGreaterThanOrEqual(120_000);
    expect(jobRetryWindowMs).toBeLessThan(150_000);
  });

  it("spaces the sweep attempts over a few hours, inside the window the sweep looks at", () => {
    expect(lastSweepAttemptMs).toBeGreaterThanOrEqual(3 * 3600_000);
    // Later than that the event has left the window: that attempt would never happen.
    expect(lastSweepAttemptMs + jobRetryWindowMs).toBeLessThan(INBOUND_SWEEP_MAX_AGE_MS);
  });
});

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

  /** Logger that keeps what it is told. */
  const recordedLogger = () => {
    const lines = { info: [] as string[], warn: [] as string[], error: [] as string[] };
    const logger = {
      info: (m: string) => {
        lines.info.push(m);
      },
      warn: (m: string) => {
        lines.warn.push(m);
      },
      error: (m: string) => {
        lines.error.push(m);
      },
    };
    return { logger, lines };
  };

  /** A message event received `receivedAt`, patched like a crashed run would have left it. */
  const lost = async (t: SeedTenant, receivedAt: Date, patch: Partial<typeof inboundEvents.$inferInsert> = {}) => {
    const id = `wamid-${randomUUID()}`;
    const eventId = await ingest(app, t.token, `msg:${id}`, textPayload(id));
    await migrator.db.update(inboundEvents).set({ receivedAt, ...patch }).where(eq(inboundEvents.id, eventId));
    return eventId;
  };

  /** `sweep_attempts` of each event, by id. */
  const attemptsOf = async (ids: string[]) =>
    Object.fromEntries(
      (
        await migrator.db
          .select({ id: inboundEvents.id, sweepAttempts: inboundEvents.sweepAttempts })
          .from(inboundEvents)
          .where(inArray(inboundEvents.id, ids))
      ).map((r): [string, number] => [r.id, r.sweepAttempts]),
    );
  const allCounted = (ids: string[], n: number): Record<string, number> => Object.fromEntries(ids.map((id) => [id, n]));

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

  it("re-enqueues unfinished BSP events, transient errors included, and leaves the rest alone", async () => {
    const now = new Date();
    const ago = (seconds: number) => new Date(now.getTime() - seconds * 1000);
    const owed = { queue: "ai", name: "ai-turn", data: { tenantId: A.tenantId }, jobId: `ai-turn-${randomUUID()}` };

    const lostMessage = await lost(A, ago(120));
    const out = randomUUID();
    const lostStatus = await ingest(app, A.token, `status:${out}:delivered`, statusPayload(out, "delivered"));
    await migrator.db.update(inboundEvents).set({ receivedAt: ago(300) }).where(eq(inboundEvents.id, lostStatus));
    const pendingDispatch = await lost(A, ago(600), { processedAt: ago(590), dispatch: [owed] });
    const failedFlush = await lost(A, ago(700), { processedAt: ago(690), error: "Error", dispatch: [owed] });
    // Its BullMQ attempts ran out during an outage: the first failure had already recorded an error.
    const transient = await lost(A, ago(120), { error: "Error (pg 08006)" });

    const audit = await ingest(app, A.token, `ignored:${randomUUID()}`, { type: "user-event" });
    await migrator.db.update(inboundEvents).set({ receivedAt: ago(120) }).where(eq(inboundEvents.id, audit));
    // BullMQ gave up on it at once (UnrecoverableError): replaying it can only fail the same way.
    const permanent = await lost(A, ago(120), {
      error: `${UNRECOVERABLE_ERROR_PREFIX}inbound event has no message for its dedupe key`,
    });
    const young = await lost(A, ago(5));
    const old = await lost(A, ago(25 * 3600));
    const done = await lost(A, ago(120), { processedAt: ago(110), dispatch: [], dispatchedAt: ago(110) });
    // Processed before migration 0107: no `dispatch`, no `dispatched_at`, nothing owed.
    const legacy = await lost(A, ago(120), { processedAt: ago(110) });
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
    const replayed = [lostMessage, lostStatus, pendingDispatch, failedFlush, transient];
    expect(routed(A.tenantId)).toEqual(
      [
        `${lostMessage}:${INGEST_MESSAGE_JOB}`,
        `${lostStatus}:${INGEST_STATUS_JOB}`,
        `${pendingDispatch}:${INGEST_MESSAGE_JOB}`,
        `${failedFlush}:${INGEST_MESSAGE_JOB}`,
        `${transient}:${INGEST_MESSAGE_JOB}`,
      ].sort(),
    );
    expect(routed(B.tenantId)).toEqual([`${other}:${INGEST_MESSAGE_JOB}`]);
    for (const untouched of [audit, permanent, young, old, done, legacy]) {
      expect(inbound.calls.some(([, d]) => d.eventId === untouched)).toBe(false);
    }
    for (const [, , opts] of inbound.calls) {
      expect(opts).toMatchObject({ jobId: expect.any(String), attempts: INBOUND_JOB_OPTIONS.attempts });
    }
    // Each replay is counted once; what was not replayed is not counted.
    expect(await attemptsOf(replayed)).toEqual(allCounted(replayed, 1));
    expect(await attemptsOf([audit, permanent, young, old, done, legacy])).toEqual(
      allCounted([audit, permanent, young, old, done, legacy], 0),
    );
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
      expect(await attemptsOf([failed, completed])).toEqual({ [failed]: 1, [completed]: 1 });
    } finally {
      await queue.obliterate({ force: true });
      await queue.close();
      await events.close();
      connection.disconnect();
    }
  }, 20_000);

  it("sweep_attempts spaces the replays exponentially and stops at a maximum, logged once per event", async () => {
    const start = new Date();
    const ago = (seconds: number) => new Date(start.getTime() - seconds * 1000);
    const minute = INBOUND_SWEEP_MIN_AGE_MS / 1000;
    const lastDue = 2 ** (INBOUND_SWEEP_MAX_ATTEMPTS - 1) * minute;

    // Attempt n waits until the event is `minute * 2^n` old.
    const fresh = await lost(A, ago(minute + 40));
    const tooSoon = await lost(A, ago(minute + 40), { sweepAttempts: 1 });
    const spaced = await lost(A, ago(2 * minute + 40), { sweepAttempts: 1 });
    const last = await lost(A, ago(lastDue + 40), { sweepAttempts: INBOUND_SWEEP_MAX_ATTEMPTS - 1 });
    const lastTooSoon = await lost(A, ago(lastDue - 40), { sweepAttempts: INBOUND_SWEEP_MAX_ATTEMPTS - 1 });
    const exhausted = await lost(A, ago(2 ** INBOUND_SWEEP_MAX_ATTEMPTS * minute + 40), { sweepAttempts: INBOUND_SWEEP_MAX_ATTEMPTS });
    const ids = new Set([fresh, tooSoon, spaced, last, lastTooSoon, exhausted]);

    const { logger, lines } = recordedLogger();
    /** One sweep pass `seconds` after `start`; the events of this test it replayed. */
    const replayedAt = async (seconds: number) => {
      const inbound = fakeInbound();
      const at = new Date(start.getTime() + seconds * 1000);
      await runInboundSweep({ db: app.db, provider, inboundQueue: inbound, logger, now: () => at });
      return inbound.calls.map(([, d]) => d.eventId).filter((id) => ids.has(id)).sort();
    };
    /** Error lines about the events of this test (other tenants share the database). */
    const errorsAbout = () => lines.error.filter((m) => [...ids].some((id) => m.includes(id)));

    expect(await replayedAt(0)).toEqual([fresh, last, spaced].sort());
    // The replay that uses up the last attempt says so, once, with the event id.
    expect(errorsAbout()).toEqual([expect.stringContaining(last)]);

    expect(await replayedAt(30)).toEqual([fresh, tooSoon].sort());
    expect(await replayedAt(90)).toEqual([lastTooSoon, spaced].sort());
    expect(errorsAbout()).toEqual([expect.stringContaining(last), expect.stringContaining(lastTooSoon)]);

    // However old it gets, an event at the maximum is never replayed again.
    expect(await replayedAt(2 ** INBOUND_SWEEP_MAX_ATTEMPTS * minute + 100)).toEqual([fresh, spaced, tooSoon].sort());
    expect(errorsAbout()).toHaveLength(2);
    expect(await attemptsOf([...ids])).toEqual({
      [fresh]: 3,
      [tooSoon]: 3,
      [spaced]: 4,
      [last]: INBOUND_SWEEP_MAX_ATTEMPTS,
      [lastTooSoon]: INBOUND_SWEEP_MAX_ATTEMPTS,
      [exhausted]: INBOUND_SWEEP_MAX_ATTEMPTS,
    });
  }, 20_000);

  it("a job whose queue this worker lacks stays owed while its siblings are handed over", async () => {
    const now = new Date();
    const media = {
      queue: MEDIA_QUEUE_NAME,
      name: STORE_MEDIA_JOB,
      data: { tenantId: A.tenantId, attachmentId: randomUUID() },
      jobId: `store-media-${randomUUID()}`,
    };
    const turn = {
      queue: AI_QUEUE_NAME,
      name: AI_TURN_JOB,
      data: { tenantId: A.tenantId, conversationId: randomUUID(), triggerMessageId: randomUUID() },
      jobId: `ai-turn-${randomUUID()}`,
    };
    const eventId = await lost(A, new Date(now.getTime() - 120_000), { processedAt: now, dispatch: [media, turn] });
    const ai = fakeInbound();
    const { logger, lines } = recordedLogger();

    await flushDispatch({ db: app.db, provider, publisher: { publish: async () => {} }, aiQueue: ai, logger }, A.tenantId, eventId);

    expect(ai.calls).toEqual([[AI_TURN_JOB, turn.data, expect.objectContaining({ jobId: turn.jobId })]]);
    const [row] = await migrator.db.select().from(inboundEvents).where(eq(inboundEvents.id, eventId));
    expect(row).toMatchObject({ dispatch: [media], dispatchedAt: null });
    expect(lines.error).toEqual([expect.stringContaining(eventId)]);

    // Still unfinished: the sweep replays the event, bounded like any other.
    const inbound = fakeInbound();
    await runInboundSweep({ db: app.db, provider, inboundQueue: inbound, now: () => now });
    expect(inbound.calls.filter(([, d]) => d.eventId === eventId)).toEqual([
      [INGEST_MESSAGE_JOB, { eventId, tenantId: A.tenantId }, expect.anything()],
    ]);
    expect(await attemptsOf([eventId])).toEqual({ [eventId]: 1 });
  }, 20_000);
});
