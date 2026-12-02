import {
  channelProvider,
  inboundEventUnfinished,
  inboundEvents,
  withTenant,
  type Database,
  type InboundDispatchJob,
  type Transaction,
} from "@crmwsp/db";
import { BSP_HEADER, type WhatsAppProvider } from "@crmwsp/whatsapp";
import { UnrecoverableError, Worker, type ConnectionOptions, type Job, type JobsOptions, type Queue } from "bullmq";
import { and, asc, eq, gt, inArray, isNotNull, isNull, lt, notLike, or, sql, type SQL } from "drizzle-orm";
import { MEDIA_QUEUE_NAME, STORE_MEDIA_JOB, STORE_MEDIA_JOB_OPTIONS } from "./media/job.js";
import { OWNER_COMMAND_JOB, OWNER_COMMAND_JOB_OPTIONS, OWNER_MODE_QUEUE_NAME } from "./owner-mode/queue.js";
import { EXTRACT_ORDER_JOB, EXTRACT_ORDER_JOB_OPTIONS, ORDER_EXTRACTION_QUEUE_NAME } from "./order-extraction/queue.js";
import type { Logger, ProcessorDeps } from "./processors.js";
import {
  AI_JOB_OPTIONS,
  AI_QUEUE_NAME,
  AI_TURN_JOB,
  INGEST_ACCOUNT_JOB,
  INGEST_MESSAGE_JOB,
  INGEST_STATUS_JOB,
  OUTBOUND_QUEUE_NAME,
  SEND_MESSAGE_JOB,
  SEND_MESSAGE_JOB_OPTIONS,
  type InboundJobData,
} from "./queue.js";

export const INBOUND_SWEEP_QUEUE_NAME = "inbound-sweep";
export const INBOUND_SWEEP_TICK_JOB = "inbound-sweep-tick";
export const INBOUND_SWEEP_SCHEDULER_ID = "inbound-sweep-tick-every-minute";
export const INBOUND_SWEEP_EVERY_MS = 60_000;
/** Younger events may still be queued or mid-flight. */
export const INBOUND_SWEEP_MIN_AGE_MS = 60_000;
/** Older events are too stale to replay: the customer would get a very late reply. */
export const INBOUND_SWEEP_MAX_AGE_MS = 24 * 3600_000;
/**
 * Re-enqueues per event by the sweep, the first included. Attempt `n` waits until the event is
 * `INBOUND_SWEEP_MIN_AGE_MS * 2^n` old (1, 2, 4 ... 256 min), so the last one comes 4 h 16 min
 * after receipt and, with the job's own retry window, the replay covers outages of about 4 h 18 min.
 */
export const INBOUND_SWEEP_MAX_ATTEMPTS = 9;
/**
 * Same options as the API's webhook enqueue (apps/api/src/webhooks/webhooks.service.ts); they must
 * match. Eight attempts with exponential backoff (1 + 2 + ... + 64 s) keep a job retrying for
 * about two minutes, long enough to ride out a brief Postgres or Redis blip on its own.
 */
export const INBOUND_JOB_OPTIONS = {
  attempts: 8,
  backoff: { type: "exponential", delay: 1_000 },
  removeOnComplete: { age: 24 * 3600, count: 10_000 },
  removeOnFail: { age: 7 * 24 * 3600 },
} as const;

/**
 * Prefix `safeErrorText` gives a failure BullMQ will not retry (UnrecoverableError). It is how the
 * sweep tells a permanent failure from a transient one: an event whose `error` starts with it is
 * never replayed, any other recorded error is.
 */
export const UNRECOVERABLE_ERROR_PREFIX = "unrecoverable: ";

const SWEEP_PAGE = 100;
const silent: Logger = { info: () => {}, warn: () => {}, error: () => {} };

const JOB_OPTIONS: Record<string, JobsOptions> = {
  [SEND_MESSAGE_JOB]: SEND_MESSAGE_JOB_OPTIONS,
  [STORE_MEDIA_JOB]: STORE_MEDIA_JOB_OPTIONS,
  [AI_TURN_JOB]: AI_JOB_OPTIONS,
  [OWNER_COMMAND_JOB]: OWNER_COMMAND_JOB_OPTIONS,
  [EXTRACT_ORDER_JOB]: EXTRACT_ORDER_JOB_OPTIONS,
};

function queueFor(deps: ProcessorDeps, queue: string): Pick<Queue, "add"> | undefined {
  switch (queue) {
    case OUTBOUND_QUEUE_NAME:
      return deps.outboundQueue;
    case MEDIA_QUEUE_NAME:
      return deps.mediaQueue;
    case AI_QUEUE_NAME:
      return deps.aiQueue;
    case OWNER_MODE_QUEUE_NAME:
      return deps.ownerQueue;
    case ORDER_EXTRACTION_QUEUE_NAME:
      return deps.orderExtractionQueue;
    default:
      return undefined;
  }
}

/**
 * True when the event was already processed, so the ingest must not run again. An invisible row
 * (RLS) is unrecoverable, exactly like an unknown event id.
 */
export async function isEventProcessed(tx: Transaction, eventId: string): Promise<boolean> {
  const [row] = await tx.select({ processedAt: inboundEvents.processedAt }).from(inboundEvents).where(eq(inboundEvents.id, eventId)).limit(1);
  if (!row) throw new UnrecoverableError("inbound event not found");
  return row.processedAt !== null;
}

/**
 * Hands an event's pending jobs to their queues, removing each one from `dispatch` as soon as its
 * add succeeds, so a resumed job never repeats one that went through. Throws after trying them all
 * when an add failed: BullMQ retries the ingest, and the sweep re-enqueues it if that is not
 * enough. A job whose queue this worker does not have is neither sent nor dropped: it stays in
 * `dispatch` and is logged as an error, so the event stays unfinished and the bounded sweep tries
 * it again. An event with nothing pending is marked dispatched.
 */
export async function flushDispatch(deps: ProcessorDeps, tenantId: string, eventId: string): Promise<void> {
  const logger = deps.logger ?? silent;
  const row = await withTenant(deps.db, tenantId, async (tx) => {
    const [r] = await tx
      .select({ dispatch: inboundEvents.dispatch, dispatchedAt: inboundEvents.dispatchedAt })
      .from(inboundEvents)
      .where(eq(inboundEvents.id, eventId))
      .limit(1);
    return r;
  });
  if (!row || row.dispatchedAt) return;

  const save = (rest: InboundDispatchJob[]) =>
    withTenant(deps.db, tenantId, (tx) =>
      tx
        .update(inboundEvents)
        .set(rest.length ? { dispatch: rest } : { dispatch: rest, dispatchedAt: new Date(), error: null })
        .where(eq(inboundEvents.id, eventId)),
    );
  const pending = row.dispatch ?? [];
  const unsent: InboundDispatchJob[] = [];
  let failed = false;
  let failure: unknown;
  for (const [i, job] of pending.entries()) {
    const queue = queueFor(deps, job.queue);
    const options = JOB_OPTIONS[job.name];
    if (queue && options) {
      try {
        await queue.add(job.name, job.data, { ...options, jobId: job.jobId });
      } catch (err) {
        failed = true;
        failure ??= err;
        unsent.push(job);
        logger.warn(`could not enqueue ${job.name} for event ${eventId} (${err instanceof Error ? err.name : "unknown"})`);
        continue;
      }
    } else {
      // Kept in `dispatch`: another worker may have the queue (e.g. one with object storage).
      unsent.push(job);
      logger.error(`no queue ${job.queue} on this worker: ${job.name} of event ${eventId} is still owed`);
      continue;
    }
    await save([...unsent, ...pending.slice(i + 1)]);
  }
  if (failed) throw failure;
  if (pending.length === 0) await save([]);
}

export interface InboundSweepDeps {
  db: Database;
  provider: WhatsAppProvider;
  inboundQueue: Pick<Queue, "add" | "getJob">;
  logger?: Logger;
  now?: () => Date;
}

export interface InboundSweepResult {
  tenants: number;
  enqueued: number;
  failedTenants: number;
}

/** Job name the API gives an event, from the payload result that carries its dedupe key. */
function jobNameOf(provider: WhatsAppProvider, event: { provider: string; dedupeKey: string; payload: unknown }): string | undefined {
  const result = provider
    .parseWebhook(event.payload, { [BSP_HEADER]: event.provider })
    .find((r) => r.kind !== "ignored" && r.dedupeKey === event.dedupeKey);
  return result?.kind === "message" ? INGEST_MESSAGE_JOB : result?.kind === "account" ? INGEST_ACCOUNT_JOB : result ? INGEST_STATUS_JOB : undefined;
}

/** The event is old enough for its next sweep attempt: `INBOUND_SWEEP_MIN_AGE_MS * 2^n` after receipt. */
function dueForSweep(now: number): SQL {
  // The counter is capped here too: a hand-edited huge value must not overflow the interval.
  return sql`${inboundEvents.receivedAt} <= ${new Date(now).toISOString()}::timestamptz - make_interval(
    secs => ${INBOUND_SWEEP_MIN_AGE_MS / 1000}::double precision * power(2, least(${inboundEvents.sweepAttempts}, ${INBOUND_SWEEP_MAX_ATTEMPTS}))
  )`;
}

/**
 * Counts one replay of the event. Only the update that finds the counter where this sweep read it
 * applies, so two overlapping sweeps count a replay once. The one that brings the counter to the
 * maximum logs the event id, once: that line is the hook for a future alert.
 */
async function countReplay(deps: InboundSweepDeps, tenantId: string, event: { id: string; sweepAttempts: number }, logger: Logger): Promise<void> {
  const [row] = await withTenant(deps.db, tenantId, (tx) =>
    tx
      .update(inboundEvents)
      .set({ sweepAttempts: sql`${inboundEvents.sweepAttempts} + 1` })
      .where(and(eq(inboundEvents.id, event.id), eq(inboundEvents.sweepAttempts, event.sweepAttempts)))
      .returning({ sweepAttempts: inboundEvents.sweepAttempts }),
  );
  if (row?.sweepAttempts === INBOUND_SWEEP_MAX_ATTEMPTS) {
    logger.error(`inbound event ${event.id} is on its last sweep attempt; if it fails, nothing retries it`);
  }
}

async function sweepTenant(deps: InboundSweepDeps, tenantId: string, now: number): Promise<number> {
  const logger = deps.logger ?? silent;
  let after: { receivedAt: Date; id: string } | undefined;
  let enqueued = 0;
  for (;;) {
    const events = await withTenant(deps.db, tenantId, (tx) =>
      tx
        .select({
          id: inboundEvents.id,
          receivedAt: inboundEvents.receivedAt,
          provider: inboundEvents.provider,
          dedupeKey: inboundEvents.dedupeKey,
          payload: inboundEvents.payload,
          dispatch: inboundEvents.dispatch,
          sweepAttempts: inboundEvents.sweepAttempts,
        })
        .from(inboundEvents)
        .where(
          and(
            // The two fixed bounds give the index its range; the one that depends on each row's
            // attempts only filters.
            lt(inboundEvents.receivedAt, new Date(now - INBOUND_SWEEP_MIN_AGE_MS)),
            gt(inboundEvents.receivedAt, new Date(now - INBOUND_SWEEP_MAX_AGE_MS)),
            // Only what the inbound worker can handle: a BSP event tied to a channel. `ignored:` rows
            // are audit-only and the payment and email providers have their own workers.
            inArray(inboundEvents.provider, channelProvider.enumValues),
            isNotNull(inboundEvents.channelConnectionId),
            notLike(inboundEvents.dedupeKey, "ignored:%"),
            // Unfinished: the predicate of inbound_events_unfinished_idx.
            inboundEventUnfinished(inboundEvents),
            // A permanent failure is never replayed; any other recorded error is.
            or(isNull(inboundEvents.error), notLike(inboundEvents.error, `${UNRECOVERABLE_ERROR_PREFIX}%`)),
            lt(inboundEvents.sweepAttempts, INBOUND_SWEEP_MAX_ATTEMPTS),
            dueForSweep(now),
            ...(after ? [sql`(${inboundEvents.receivedAt}, ${inboundEvents.id}) > (${after.receivedAt}, ${after.id}::uuid)`] : []),
          ),
        )
        .orderBy(asc(inboundEvents.receivedAt), asc(inboundEvents.id))
        .limit(SWEEP_PAGE),
    );
    for (const event of events) {
      // Only message ingest owes jobs; anything else needs its payload to tell the job name.
      const name = event.dispatch?.length ? INGEST_MESSAGE_JOB : jobNameOf(deps.provider, event);
      if (!name) {
        logger.warn(`inbound event ${event.id} has no actionable result; left untouched`);
        continue;
      }
      // A job BullMQ still holds (queued, running, in backoff) is left in place and uses no
      // attempt. One it finished with (failed, completed) swallows add(), so it is removed first.
      const stale = await deps.inboundQueue.getJob(event.id);
      if (stale) {
        if (!((await stale.isFailed()) || (await stale.isCompleted()))) continue;
        await stale.remove();
      }
      const data: InboundJobData = { eventId: event.id, tenantId };
      await deps.inboundQueue.add(name, data, { ...INBOUND_JOB_OPTIONS, jobId: event.id });
      enqueued++;
      await countReplay(deps, tenantId, event, logger);
    }
    if (events.length < SWEEP_PAGE) return enqueued;
    after = events.at(-1)!;
  }
}

/**
 * One sweep pass: for each active tenant (own withTenant transaction) re-enqueues the BSP events
 * received between 60 s and 24 h ago that are unfinished (never processed, or with downstream jobs
 * not handed over), at most `INBOUND_SWEEP_MAX_ATTEMPTS` times each and never after a permanent
 * failure. A job BullMQ still holds (queued, running, in backoff) is left in place.
 */
export async function runInboundSweep(deps: InboundSweepDeps): Promise<InboundSweepResult> {
  const logger = deps.logger ?? silent;
  const rows = await deps.db.execute<{ tenant_id: string }>(sql`select tenant_id from follow_up_tenant_ids()`);
  const now = (deps.now?.() ?? new Date()).getTime();
  const res: InboundSweepResult = { tenants: rows.length, enqueued: 0, failedTenants: 0 };
  for (const { tenant_id: tenantId } of rows) {
    try {
      res.enqueued += await sweepTenant(deps, tenantId, now);
    } catch (err) {
      // One tenant failing (bad data, enqueue down) must not starve the others; the next tick retries.
      res.failedTenants++;
      logger.warn(`inbound sweep failed for a tenant (${err instanceof Error ? err.name : "unknown"})`);
    }
  }
  return res;
}

export interface InboundSweepWorkerOptions extends InboundSweepDeps {
  connection: ConnectionOptions;
  queueName?: string;
}

/** Worker for the sweep queue (concurrency 1: one sweep at a time per process). */
export function createInboundSweepWorker(opts: InboundSweepWorkerOptions): Worker {
  const { connection, queueName = INBOUND_SWEEP_QUEUE_NAME, ...deps } = opts;
  return new Worker(
    queueName,
    async (job: Job) => {
      if (job.name !== INBOUND_SWEEP_TICK_JOB) throw new UnrecoverableError("unknown job name");
      return runInboundSweep(deps);
    },
    { connection, concurrency: 1 },
  );
}

/** Registers (idempotently) the repeatable sweep. */
export async function scheduleInboundSweep(queue: Pick<Queue, "upsertJobScheduler">, everyMs = INBOUND_SWEEP_EVERY_MS): Promise<void> {
  await queue.upsertJobScheduler(
    INBOUND_SWEEP_SCHEDULER_ID,
    { every: everyMs },
    { name: INBOUND_SWEEP_TICK_JOB, data: {}, opts: { removeOnComplete: { count: 100 }, removeOnFail: { count: 500 } } },
  );
}
