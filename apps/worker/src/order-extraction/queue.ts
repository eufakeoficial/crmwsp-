import type { InboundDispatchJob } from "@crmwsp/db";
import type { OrderSourceKind } from "@crmwsp/ai";

export const ORDER_EXTRACTION_QUEUE_NAME = "order-extraction";
export const EXTRACT_ORDER_JOB = "extract-order";
export const EXTRACT_ORDER_MAX_ATTEMPTS = 5;

/**
 * Runs instead of the AI turn for order candidates (it transcribes voice notes itself and persists
 * the transcript, so a later AI turn reuses it without a second charge).
 */
export const EXTRACT_ORDER_JOB_OPTIONS = {
  attempts: EXTRACT_ORDER_MAX_ATTEMPTS,
  backoff: { type: "exponential", delay: 10_000 },
  removeOnComplete: { age: 24 * 3600, count: 10_000 },
  removeOnFail: { age: 7 * 24 * 3600 },
} as const;

export const extractOrderJobId = (messageId: string): string => `extract-order-${messageId}`;

export interface ExtractOrderJobData {
  tenantId: string;
  conversationId: string;
  messageId: string;
}

/** Which F4 source a media mime type is, or null when it cannot carry an order. */
export function orderSourceOf(mimeType: string | null | undefined): OrderSourceKind | null {
  const m = (mimeType ?? "").toLowerCase().split(";")[0]!.trim();
  if (m.startsWith("audio/")) return "audio";
  if (m.startsWith("image/")) return "image";
  if (m === "application/pdf") return "pdf";
  return null;
}

/**
 * The job the ingest records for an order-candidate media message, or null when the mime type
 * cannot carry an order (the AI turn runs instead). The worker hands it over after the commit.
 */
export function orderExtractionJob(data: ExtractOrderJobData, mimeType: string | null | undefined): InboundDispatchJob | null {
  if (orderSourceOf(mimeType) === null) return null;
  return { queue: ORDER_EXTRACTION_QUEUE_NAME, name: EXTRACT_ORDER_JOB, data, jobId: extractOrderJobId(data.messageId) };
}
