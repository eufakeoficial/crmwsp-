import type { InboundDispatchJob, Transaction } from "@crmwsp/db";
import { OWNER_COMMAND_JOB, OWNER_MODE_QUEUE_NAME, ownerCommandJobId, type OwnerCommandJobData } from "./queue.js";
import { routeOwnerInbound, type OwnerInbound, type OwnerRouteResult } from "./routing.js";

/* Thin seam used by processors.ts (kept here so the ingest pipeline only gains two calls). */

export function ownerModeHook(tx: Transaction, m: OwnerInbound): Promise<OwnerRouteResult | null> {
  return routeOwnerInbound(tx, m);
}

/** The job the ingest records for a new owner command; the worker hands it over after the commit. */
export function ownerCommandJob(tenantId: string, commandId: string): InboundDispatchJob {
  const data: OwnerCommandJobData = { tenantId, commandId };
  return { queue: OWNER_MODE_QUEUE_NAME, name: OWNER_COMMAND_JOB, data, jobId: ownerCommandJobId(commandId) };
}
