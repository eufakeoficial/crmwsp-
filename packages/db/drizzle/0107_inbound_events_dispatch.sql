-- Job outbox of an inbound event (ADR 0028). The ingest transaction writes to `dispatch` the
-- downstream jobs it decided on; the worker hands them to their queues after the commit and removes
-- each one as it goes. `dispatched_at` is set when nothing is left to hand over.
-- Columns on an existing table: RLS and grants are unchanged.
ALTER TABLE "inbound_events" ADD COLUMN "dispatch" jsonb;--> statement-breakpoint
ALTER TABLE "inbound_events" ADD COLUMN "dispatched_at" timestamp with time zone;--> statement-breakpoint
-- Events processed before this column existed owe nothing: closing them keeps the worker's sweep
-- from replaying them once it is deployed.
UPDATE "inbound_events" SET "dispatched_at" = "processed_at" WHERE "processed_at" IS NOT NULL;--> statement-breakpoint
-- Events the sweep looks for: received 1 min to 24 h ago and not processed, or not dispatched yet.
CREATE INDEX "inbound_events_unfinished_idx" ON public."inbound_events" ("tenant_id","received_at") WHERE "processed_at" IS NULL OR "dispatched_at" IS NULL;
