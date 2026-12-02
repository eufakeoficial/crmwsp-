import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { boolean, index, integer, jsonb, pgTable, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";
import { channelConnections, channelProvider } from "./channel-connections.js";
import { tenants } from "./tenants.js";

/**
 * Raw webhook events. tenant_id is nullable because the tenant is resolved
 * from the webhook token at ingestion time. The app role cannot INSERT here:
 * ingestion goes through the SECURITY DEFINER function
 * `ingest_inbound_event` (see drizzle/0005_rls_messaging.sql).
 *
 * The DB enum also holds `nowpayments` (0062): SaaS subscription IPNs ingested by
 * `ingest_nowpayments_event` (tenant resolved from the charge, no channel connection). It is
 * not part of the TS `channelProvider` enum on purpose (channels never use it); code reading
 * those rows filters by provider in SQL.
 */

/** A job the worker still owes to `queue` on behalf of a processed event (ADR 0028). Ids only. */
export interface InboundDispatchJob {
  queue: string;
  name: string;
  data: unknown;
  jobId: string;
}

/**
 * An event the inbound worker still owes work to: never processed, or processed with jobs it has
 * not handed to their queues yet. Rows processed before `dispatch` existed hold NULL there and owe
 * nothing, which is why migration 0107 needs no backfill.
 *
 * This is the predicate of the partial index `inbound_events_unfinished_idx` and of the worker's
 * sweep. The migration repeats it literally, and all three copies must match for Postgres to use
 * that index. It may only call immutable functions.
 */
export function inboundEventUnfinished(c: { processedAt: SQLWrapper; dispatch: SQLWrapper; dispatchedAt: SQLWrapper }): SQL {
  return sql`(${c.processedAt} is null or (${c.dispatch} is not null and ${c.dispatch} <> '[]'::jsonb and ${c.dispatchedAt} is null))`;
}

export const inboundEvents = pgTable(
  "inbound_events",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    tenantId: uuid("tenant_id").references(() => tenants.id, { onDelete: "cascade" }),
    provider: channelProvider("provider").notNull(),
    dedupeKey: text("dedupe_key").notNull(),
    channelConnectionId: uuid("channel_connection_id").references(() => channelConnections.id, {
      onDelete: "set null",
    }),
    payload: jsonb("payload").$type<unknown>().notNull(),
    signatureValid: boolean("signature_valid").notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
    processedAt: timestamp("processed_at", { withTimezone: true }),
    /** Downstream jobs not handed to their queues yet; NULL = never recorded. */
    dispatch: jsonb("dispatch").$type<InboundDispatchJob[]>(),
    /** Set once `dispatch` is empty. */
    dispatchedAt: timestamp("dispatched_at", { withTimezone: true }),
    error: text("error"),
    /** Times the worker's sweep re-enqueued this event; the sweep stops at its own maximum. */
    sweepAttempts: integer("sweep_attempts").notNull().default(0),
  },
  (t) => [
    unique("inbound_events_provider_dedupe_unique").on(t.provider, t.dedupeKey),
    index("inbound_events_tenant_id_id_idx").on(t.tenantId, t.id),
    index("inbound_events_unfinished_idx")
      .on(t.tenantId, t.receivedAt)
      .where(inboundEventUnfinished(t)),
  ],
);

export type InboundEvent = typeof inboundEvents.$inferSelect;
export type NewInboundEvent = typeof inboundEvents.$inferInsert;
