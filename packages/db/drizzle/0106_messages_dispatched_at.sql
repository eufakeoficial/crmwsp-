-- Dispatch marker of an outbound message (ADR 0027). The worker sets it right before calling the
-- BSP and clears it when the send will be retried; it stays set when the outcome of a dispatched
-- request was never recorded, so that message is never sent twice. NULL while the message waits.
-- Column on an existing tenant table: RLS and grants are unchanged.
ALTER TABLE "messages" ADD COLUMN "dispatched_at" timestamp with time zone;
