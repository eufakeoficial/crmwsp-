-- Job outbox of an inbound event (ADR 0028). The ingest transaction writes to `dispatch` the
-- downstream jobs it decided on; the worker hands them to their queues after the commit and removes
-- each one as it goes. `dispatched_at` is set when nothing is left to hand over. `sweep_attempts`
-- counts how many times the worker's sweep re-enqueued the event.
-- Columns on an existing table: RLS and grants are unchanged.
-- Every statement runs in the migrator's single transaction: fail fast instead of queueing behind
-- a long one, which would hold the webhook INSERTs until this transaction commits.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "inbound_events" ADD COLUMN "dispatch" jsonb;--> statement-breakpoint
ALTER TABLE "inbound_events" ADD COLUMN "dispatched_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "inbound_events" ADD COLUMN "sweep_attempts" integer NOT NULL DEFAULT 0;--> statement-breakpoint
-- Events the sweep looks for: never processed, or still holding jobs not handed over. Rows
-- processed before `dispatch` existed hold NULL there and owe nothing, so no row is rewritten.
-- The predicate must stay identical to `inboundEventUnfinished`
-- (packages/db/src/schema/inbound-events.ts) and to the worker's sweep query.
-- This index cannot be built CONCURRENTLY inside the migration's transaction. On a large table,
-- create it beforehand (outside a transaction) and this statement does nothing:
--   CREATE INDEX CONCURRENTLY IF NOT EXISTS "inbound_events_unfinished_idx" ON public."inbound_events" ("tenant_id","received_at")
--     WHERE "processed_at" IS NULL OR ("dispatch" IS NOT NULL AND "dispatch" <> '[]'::jsonb AND "dispatched_at" IS NULL);
CREATE INDEX IF NOT EXISTS "inbound_events_unfinished_idx" ON public."inbound_events" ("tenant_id","received_at") WHERE "processed_at" IS NULL OR ("dispatch" IS NOT NULL AND "dispatch" <> '[]'::jsonb AND "dispatched_at" IS NULL);
