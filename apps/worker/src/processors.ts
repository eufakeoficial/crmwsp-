import {
  adAttributions,
  enqueueWebhookEvent,
  attachments,
  contacts,
  conversations,
  inboundEvents,
  isTenantAiPaused,
  isUuid,
  llmConnections,
  messages,
  withTenant,
  type Database,
  type InboundDispatchJob,
  type Transaction,
  isActiveChatConnection,
} from "@crmwsp/db";
import { OPT_OUT_CONFIRMATION_TEXT } from "@crmwsp/domain";
import { BSP_HEADER, type InboundWebhookResult, type NormalizedInboundMessage, type WhatsAppProvider } from "@crmwsp/whatsapp";
import { UnrecoverableError, type Queue } from "bullmq";
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { UNRECOVERABLE_ERROR_PREFIX, flushDispatch, isEventProcessed } from "./inbound-dispatch.js";
import {
  AI_QUEUE_NAME,
  AI_TURN_JOB,
  OUTBOUND_QUEUE_NAME,
  SEND_MESSAGE_JOB,
  aiTurnJobId,
  type SendMessageJobData,
  type AiTurnJobData,
  type InboundJobData,
} from "./queue.js";
import { previousStatusesFor } from "./status.js";
import { applyBroadcastStatus, recordMarketingOptOut } from "./broadcasts/consent.js";
import { cancelFollowUpsForConversation } from "./followups/pg-store.js";
import { contactAutomationsPaused, routeInbound } from "./inbox/routing.js";
import { MEDIA_QUEUE_NAME, STORE_MEDIA_JOB, storeMediaJobId, type StoreMediaJobData } from "./media/job.js";
import { ownerCommandJob, ownerModeHook } from "./owner-mode/ingest-hook.js";
import { orderExtractionJob } from "./order-extraction/queue.js";
import { isSubscriptionRestricted } from "./subscription-billing/index.js";
import type { AlertMailer } from "./platform-alerts.js";

/** Minimal publisher (ioredis satisfies it). */
export interface EventPublisher {
  publish(channel: string, message: string): Promise<unknown>;
}

export interface Logger {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
}

export interface ProcessorDeps {
  db: Database;
  provider: WhatsAppProvider;
  publisher: EventPublisher;
  logger?: Logger;
  /** `ai` queue; when absent, ingest never schedules AI turns. */
  aiQueue?: Pick<Queue, "add">;
  /** `media` queue; when absent, inbound media is not copied to object storage. */
  mediaQueue?: Pick<Queue, "add">;
  /** `owner-mode` queue (F9); messages from verified owner phones never enter the customer pipeline. */
  ownerQueue?: Pick<Queue, "add">;
  /** `order-extraction` queue (F4); when absent, media messages are not scanned for orders. */
  orderExtractionQueue?: Pick<Queue, "add">;
  /** `outbound` queue; when absent, the one-time opt-out confirmation stays queued in the inbox. */
  outboundQueue?: Pick<Queue, "add">;
  /** Mailer for platform-admin alerts (critical Meta events); absent = no e-mail. */
  alertMailer?: AlertMailer;
}

export type InboxEventType = "message.received" | "message.created" | "message.status" | "conversation.updated";

export interface InboxEvent {
  type: InboxEventType;
  conversationId: string;
  messageId: string;
}

export interface IngestMessageResult {
  conversationId: string;
  messageId: string;
  duplicate: boolean;
  /** Set when the event was a customer reaction applied to this outbound message. */
  reactedMessageId?: string;
  /** Set when the message came from a verified owner phone (F9): no conversation was touched. */
  ownerCommandId?: string;
}

export interface IngestStatusResult {
  updated: boolean;
  messageId?: string;
  conversationId?: string;
}

export const tenantChannel = (tenantId: string): string => `tenant:${tenantId}:events`;

const silent: Logger = { info: () => {}, warn: () => {}, error: () => {} };

function assertJobData(data: unknown): InboundJobData {
  const d = data as Partial<InboundJobData> | null;
  if (!d || !isUuid(d.eventId) || !isUuid(d.tenantId)) {
    throw new UnrecoverableError("invalid job data");
  }
  return { eventId: d.eventId, tenantId: d.tenantId };
}

/** Validated inbound job data (shared by the account-event processor). */
export const parseInboundJobData = (data: unknown): InboundJobData => assertJobData(data);

export async function loadResult<K extends "message" | "status" | "account">(
  tx: Transaction,
  provider: WhatsAppProvider,
  eventId: string,
  kind: K,
): Promise<{ event: typeof inboundEvents.$inferSelect; result: Extract<InboundWebhookResult, { kind: K }> }> {
  // RLS restricts the read to the job's tenant: a forged tenantId simply finds nothing.
  const [event] = await tx.select().from(inboundEvents).where(eq(inboundEvents.id, eventId)).limit(1);
  if (!event) throw new UnrecoverableError("inbound event not found");
  const result = provider
    .parseWebhook(event.payload, { [BSP_HEADER]: event.provider })
    .find((r): r is Extract<InboundWebhookResult, { kind: K }> => r.kind === kind && r.dedupeKey === event.dedupeKey);
  if (!result) throw new UnrecoverableError(`inbound event has no ${kind} for its dedupe key`);
  return { event, result };
}

/** Closes the event; `dispatch` lists the jobs flushDispatch still has to hand over after commit. */
export async function markProcessed(tx: Transaction, eventId: string, dispatch: InboundDispatchJob[] = []): Promise<void> {
  const processedAt = new Date();
  await tx
    .update(inboundEvents)
    .set({ processedAt, error: null, dispatch, dispatchedAt: dispatch.length ? null : processedAt })
    .where(eq(inboundEvents.id, eventId));
}

function messageBody(m: NormalizedInboundMessage): string | null {
  if (m.text !== undefined) return m.text;
  if (m.media?.caption !== undefined) return m.media.caption;
  if (m.location) {
    const { latitude, longitude, name, address } = m.location;
    return [name, address, `${latitude},${longitude}`].filter(Boolean).join(" — ");
  }
  return null;
}

async function publish(deps: ProcessorDeps, tenantId: string, event: InboxEvent): Promise<void> {
  try {
    await deps.publisher.publish(tenantChannel(tenantId), JSON.stringify(event));
  } catch (err) {
    // Realtime is best effort: the data is committed; the inbox can refetch.
    (deps.logger ?? silent).warn(`publish failed (${err instanceof Error ? err.name : "unknown"})`);
  }
}

/** Ingests one inbound WhatsApp message. Idempotent: replays never duplicate rows. */
export async function processIngestMessage(deps: ProcessorDeps, data: unknown): Promise<IngestMessageResult> {
  const { eventId, tenantId } = assertJobData(data);

  const out = await withTenant(deps.db, tenantId, async (tx): Promise<IngestMessageResult> => {
    // A processed event is only resumed. Running the ingest again would hit the replay guard below,
    // which closes the event and would wipe the jobs it still owes.
    if (await isEventProcessed(tx, eventId)) return { conversationId: "", messageId: "", duplicate: true };

    const { event, result } = await loadResult(tx, deps.provider, eventId, "message");
    const m = result.message;
    const connectionId = event.channelConnectionId;
    if (!connectionId) throw new UnrecoverableError("inbound event has no channel connection");
    const now = new Date();

    // A customer reaction is not a message: it decorates the message it targets (and clears with an
    // empty emoji). Idempotent by construction; never creates contacts, conversations or AI turns.
    if (m.type === "reaction") {
      const emoji = m.reaction?.emoji.trim() ?? "";
      const [target] = m.reaction
        ? await tx
            .update(messages)
            .set(emoji ? { reaction: emoji, reactionBy: "contact" } : { reaction: null, reactionBy: null })
            .where(and(eq(messages.externalId, m.reaction.targetExternalId), eq(messages.direction, "outbound")))
            .returning({ id: messages.id, conversationId: messages.conversationId })
        : [];
      await markProcessed(tx, eventId);
      return {
        conversationId: target?.conversationId ?? "",
        messageId: target?.id ?? "",
        duplicate: true,
        ...(target ? { reactedMessageId: target.id } : {}),
      };
    }

    // Replay of an already ingested message (e.g. BullMQ removed the completed job and the BSP
    // retried): return before touching contacts/conversations, so a replay after the
    // conversation was resolved does not open a new, empty conversation.
    const [already] = await tx
      .select({ id: messages.id, conversationId: messages.conversationId })
      .from(messages)
      .where(eq(messages.externalId, m.externalId))
      .limit(1);
    if (already) {
      await markProcessed(tx, eventId);
      return { conversationId: already.conversationId, messageId: already.id, duplicate: true };
    }

    const owner = await ownerModeHook(tx, { tenantId, channelConnectionId: connectionId, fromE164: m.from, externalId: m.externalId, body: messageBody(m) });
    if (owner) {
      const jobs = !owner.duplicate && deps.ownerQueue ? [ownerCommandJob(tenantId, owner.commandId)] : [];
      await markProcessed(tx, eventId, jobs);
      return { conversationId: "", messageId: "", duplicate: owner.duplicate, ownerCommandId: owner.commandId };
    }

    const [contact] = await tx
      .insert(contacts)
      .values({ tenantId, phoneE164: m.from, ...(m.contactName ? { name: m.contactName } : {}) })
      .onConflictDoUpdate({
        target: [contacts.tenantId, contacts.phoneE164],
        set: {
          name: sql`coalesce(excluded.name, ${contacts.name})`,
          updatedAt: now,
        },
      })
      .returning({ id: contacts.id, inserted: sql<boolean>`(xmax = 0)` });
    if (!contact) throw new Error("contact upsert returned no row");
    if (contact.inserted) {
      await enqueueWebhookEvent(tx, tenantId, "contact.created", {
        contactId: contact.id,
        phoneE164: m.from,
        name: m.contactName ?? null,
      });
    }
    // "BAJA" / "STOP": revoke marketing consent (broadcast audiences exclude the contact).
    const optedOutNow = await recordMarketingOptOut(tx, tenantId, contact.id, messageBody(m), m.externalId);

    // Serialise conversation creation per (tenant, contact, connection): concurrent messages
    // from the same contact would otherwise race on conversations_one_unresolved_unique.
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`${tenantId}:${contact.id}:${connectionId}`}, 0))`,
    );
    const where = and(
      eq(conversations.contactId, contact.id),
      eq(conversations.channelConnectionId, connectionId),
      ne(conversations.status, "resolved"),
    );
    let [conversation] = await tx
      .select({ id: conversations.id, aiMode: conversations.aiMode })
      .from(conversations)
      .where(where)
      .limit(1);
    const conversationCreated = !conversation;
    if (!conversation) {
      [conversation] = await tx
        .insert(conversations)
        .values({ tenantId, contactId: contact.id, channelConnectionId: connectionId })
        .returning({ id: conversations.id, aiMode: conversations.aiMode });
    }
    if (!conversation) throw new Error("conversation upsert returned no row");

    const [inserted] = await tx
      .insert(messages)
      .values({
        tenantId,
        conversationId: conversation.id,
        direction: "inbound",
        type: m.type,
        body: messageBody(m),
        externalId: m.externalId,
        status: "received",
        author: "contact",
        sentAt: m.timestamp,
      })
      .onConflictDoNothing({
        target: [messages.tenantId, messages.externalId],
        where: sql`${messages.externalId} is not null`,
      })
      .returning({ id: messages.id, conversationId: messages.conversationId });

    if (!inserted) {
      // Duplicate delivery (unique (tenant_id, external_id)): idempotent success.
      const [existing] = await tx
        .select({ id: messages.id, conversationId: messages.conversationId })
        .from(messages)
        .where(eq(messages.externalId, m.externalId))
        .limit(1);
      if (!existing) throw new Error("duplicate message not found");
      await markProcessed(tx, eventId);
      return { conversationId: existing.conversationId, messageId: existing.id, duplicate: true };
    }

    await enqueueWebhookEvent(tx, tenantId, "message.received", {
      messageId: inserted.id,
      conversationId: inserted.conversationId,
      contactId: contact.id,
      type: m.type,
      body: messageBody(m),
      sentAt: m.timestamp.toISOString(),
    });

    let attachmentId: string | null = null;
    if (m.media) {
      // The bytes are copied to object storage by the `store-media` job, enqueued after commit.
      const [att] = await tx
        .insert(attachments)
        .values({
          tenantId,
          messageId: inserted.id,
          externalMediaId: m.media.externalMediaId ?? m.media.url ?? null,
          mimeType: m.media.mimeType ?? null,
        })
        .returning({ id: attachments.id });
      attachmentId = att?.id ?? null;
    }

    // Click-to-WhatsApp: first-touch attribution per contact. A later referral never overwrites it.
    if (m.referral) {
      await tx
        .insert(adAttributions)
        .values({
          tenantId,
          contactId: contact.id,
          conversationId: conversation.id,
          sourceId: m.referral.sourceId ?? null,
          sourceType: m.referral.sourceType ?? null,
          sourceUrl: m.referral.sourceUrl ?? null,
          headline: m.referral.headline ?? null,
          ctwaClid: m.referral.ctwaClid ?? null,
          firstMessageExternalId: m.externalId,
          firstSeenAt: m.timestamp,
        })
        .onConflictDoNothing({ target: [adAttributions.tenantId, adAttributions.contactId] });
    }

    const ts = m.timestamp.toISOString();
    await tx
      .update(conversations)
      .set({
        lastInboundAt: sql`greatest(coalesce(${conversations.lastInboundAt}, ${ts}::timestamptz), ${ts}::timestamptz)`,
        lastMessageAt: sql`greatest(coalesce(${conversations.lastMessageAt}, ${ts}::timestamptz), ${ts}::timestamptz)`,
        updatedAt: now,
      })
      .where(eq(conversations.id, conversation.id));

    // The contact replied: pending follow-ups of this conversation are no longer needed.
    await cancelFollowUpsForConversation(tx, conversation.id);

    // First opt-out: confirm once (inside the 24 h window the customer just opened) and run no AI turn.
    let confirmationMessageId: string | null = null;
    if (optedOutNow) {
      const [conf] = await tx
        .insert(messages)
        .values({
          tenantId,
          conversationId: conversation.id,
          direction: "outbound",
          type: "text",
          body: OPT_OUT_CONFIRMATION_TEXT,
          status: "queued",
          author: "system",
          // Keyed by the inbound message: a redelivery cannot create a second confirmation.
          clientMessageId: inserted.id,
        })
        .onConflictDoNothing({ target: [messages.tenantId, messages.clientMessageId], where: sql`${messages.clientMessageId} is not null` })
        .returning({ id: messages.id });
      confirmationMessageId = conf?.id ?? null;
    }

    // Inbox v2: open/reopen for a human and (auto-)assign when no automation owns the chat.
    await routeInbound(tx, {
      tenantId,
      conversationId: conversation.id,
      contactId: contact.id,
      channelConnectionId: connectionId,
      created: conversationCreated,
      now,
    });

    // An AI turn is scheduled only when the conversation has AI enabled and the tenant has an
    // active LLM connection whose last connection test passed.
    let scheduleAiTurn = false;
    if (deps.aiQueue && !optedOutNow && conversation.aiMode !== "off" && !(await contactAutomationsPaused(tx, contact.id, now))) {
      const [llm] = await tx
        .select({ id: llmConnections.id })
        .from(llmConnections)
        .where(and(isActiveChatConnection, eq(llmConnections.lastTestOk, true)))
        .limit(1);
      // A subscription lapsed past its grace period (ADR 0013) keeps ingesting but runs no AI.
      scheduleAiTurn = Boolean(llm) && !(await isTenantAiPaused(tx)) && !(await isSubscriptionRestricted(tx, now));
    }

    // Downstream jobs are recorded on the event and handed over after the commit (flushDispatch).
    const dispatch: InboundDispatchJob[] = [];
    if (confirmationMessageId && deps.outboundQueue) {
      const data: SendMessageJobData = { tenantId, messageId: confirmationMessageId };
      dispatch.push({ queue: OUTBOUND_QUEUE_NAME, name: SEND_MESSAGE_JOB, data, jobId: confirmationMessageId });
    }
    if (attachmentId && deps.mediaQueue) {
      const data: StoreMediaJobData = { tenantId, attachmentId };
      dispatch.push({ queue: MEDIA_QUEUE_NAME, name: STORE_MEDIA_JOB, data, jobId: storeMediaJobId(attachmentId) });
    }
    // F4: an order-candidate media message (audio/photo/PDF) goes to order extraction INSTEAD of the
    // AI turn; the extraction replies with the order or schedules the AI turn itself (one reply).
    if (scheduleAiTurn && deps.aiQueue) {
      const ids = { tenantId, conversationId: inserted.conversationId };
      const turn: AiTurnJobData = { ...ids, triggerMessageId: inserted.id };
      dispatch.push(
        (deps.orderExtractionQueue ? orderExtractionJob({ ...ids, messageId: inserted.id }, m.media?.mimeType) : null) ?? {
          queue: AI_QUEUE_NAME,
          name: AI_TURN_JOB,
          data: turn,
          jobId: aiTurnJobId(inserted.id),
        },
      );
    }

    await markProcessed(tx, eventId, dispatch);
    return { conversationId: conversation.id, messageId: inserted.id, duplicate: false };
  });

  if (out.reactedMessageId) {
    await publish(deps, tenantId, { type: "message.status", conversationId: out.conversationId, messageId: out.reactedMessageId });
  } else if (!out.duplicate && !out.ownerCommandId) {
    await publish(deps, tenantId, { type: "message.received", conversationId: out.conversationId, messageId: out.messageId });
  }
  await flushDispatch(deps, tenantId, eventId);
  return out;
}

/** Applies a delivery status, only when it moves the message forward. */
export async function processIngestStatus(deps: ProcessorDeps, data: unknown): Promise<IngestStatusResult> {
  const { eventId, tenantId } = assertJobData(data);
  const logger = deps.logger ?? silent;

  const out = await withTenant(deps.db, tenantId, async (tx): Promise<IngestStatusResult> => {
    const { result } = await loadResult(tx, deps.provider, eventId, "status");
    const s = result.status;
    const allowed = previousStatusesFor(s.status);
    let updated: { id: string; conversationId: string } | undefined;
    if (allowed.length > 0) {
      [updated] = await tx
        .update(messages)
        .set({
          status: s.status,
          ...(s.status === "failed" && s.error ? { error: { code: s.error.code, message: s.error.message } } : {}),
        })
        .where(and(eq(messages.externalId, s.externalId), inArray(messages.status, allowed)))
        .returning({ id: messages.id, conversationId: messages.conversationId });
      if (updated) await applyBroadcastStatus(tx, updated.id, s.status);
    }
    if (!updated) {
      const [exists] = await tx
        .select({ id: messages.id })
        .from(messages)
        .where(eq(messages.externalId, s.externalId))
        .limit(1);
      if (!exists) {
        // Status arrived before (or without) the outbound message row: nothing to update.
        logger.warn(`status ${s.status} for unknown message (event ${eventId})`);
      }
    }
    await markProcessed(tx, eventId);
    return updated ? { updated: true, messageId: updated.id, conversationId: updated.conversationId } : { updated: false };
  });

  if (out.updated && out.messageId && out.conversationId) {
    await publish(deps, tenantId, {
      type: "message.status",
      conversationId: out.conversationId,
      messageId: out.messageId,
    });
  }
  return out;
}

/**
 * Error text safe to persist: never driver messages (drizzle embeds query params there). A
 * failure BullMQ will not retry (UnrecoverableError) is marked with `UNRECOVERABLE_ERROR_PREFIX`,
 * which is what tells the sweep never to replay the event; every other failure is transient to it.
 */
export function safeErrorText(err: unknown): string {
  if (err instanceof UnrecoverableError) return `${UNRECOVERABLE_ERROR_PREFIX}${err.message}`.slice(0, 500);
  const e = err as { name?: unknown; code?: unknown; cause?: { code?: unknown } } | undefined;
  const code = e?.cause?.code ?? e?.code;
  const name = typeof e?.name === "string" ? e.name : "Error";
  return typeof code === "string" ? `${name} (pg ${code})` : name;
}

/**
 * Records the failure on inbound_events.error (own transaction; the failed one rolled back). The
 * sweep replays the event later unless the text marks the failure as permanent.
 */
export async function recordFailure(db: Database, data: unknown, err: unknown): Promise<void> {
  const d = data as Partial<InboundJobData> | null;
  if (!d || !isUuid(d.tenantId) || !isUuid(d.eventId)) return;
  const eventId = d.eventId;
  await withTenant(db, d.tenantId, (tx) =>
    tx.update(inboundEvents).set({ error: safeErrorText(err) }).where(eq(inboundEvents.id, eventId)),
  );
}
