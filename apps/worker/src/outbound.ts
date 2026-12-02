import type { CipherBox } from "@crmwsp/crypto";
import { shouldSendVoiceReply, templateSendIssue, validateTemplateParams } from "@crmwsp/domain";
import {
  attachments,
  broadcastRecipients,
  broadcasts,
  channelConnections,
  contacts,
  conversations,
  followUps,
  isUuid,
  messages,
  messageTemplates,
  usageLedger,
  voiceSettings,
  withTenant,
  type Database,
  type Transaction,
} from "@crmwsp/db";
import type { SendResult, WhatsAppConnection, WhatsAppProvider } from "@crmwsp/whatsapp";
import { UnrecoverableError, Worker, type ConnectionOptions, type Job } from "bullmq";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import type { MediaStore } from "./media/store.js";
import { TTS_API_KEY_PURPOSE, sendVoiceOrText, type VoiceDeps } from "./voice.js";
import { alertInvalidCredentials, isProviderAuthError } from "./notifications/channel-credentials.js";
import { tenantChannel, type EventPublisher, type InboxEvent, type Logger } from "./processors.js";
import {
  OUTBOUND_QUEUE_NAME,
  SEND_MESSAGE_JOB,
  SEND_MESSAGE_MAX_ATTEMPTS,
  SEND_REACTION_JOB,
  type SendMessageJobData,
  type SendReactionJobData,
} from "./queue.js";

/** AAD purpose of the encrypted Gupshup API key (same as apps/api channels). */
export const GUPSHUP_API_KEY_PURPOSE = "gupshup_api_key";

export interface SendDeps {
  db: Database;
  provider: WhatsAppProvider;
  publisher: EventPublisher;
  cipher: CipherBox;
  logger?: Logger;
  /** Voice replies (TTS + object storage). Absent => AI replies always go as text. */
  voice?: VoiceDeps;
  /** Object storage used to sign outbound image URLs. */
  storage?: MediaStore;
}

export interface SendAttempt {
  /** Attempts already made before this one (BullMQ job.attemptsMade). */
  attemptsMade: number;
  maxAttempts: number;
}

export type SendMessageResult =
  | { outcome: "sent"; externalId: string }
  | { outcome: "skipped"; reason: "already-sent" | "not-queued" | "locked" }
  | { outcome: "failed" };

const silent: Logger = { info: () => {}, warn: () => {}, error: () => {} };

function assertSendData(data: unknown): SendMessageJobData {
  const d = data as Partial<SendMessageJobData> | null;
  if (!d || !isUuid(d.tenantId) || !isUuid(d.messageId)) throw new UnrecoverableError("invalid job data");
  return { tenantId: d.tenantId, messageId: d.messageId };
}

/** Provider errors expose `retryable`; anything else is treated as transient (DB, Redis). */
function isRetryable(err: unknown): boolean {
  const r = (err as { retryable?: unknown } | null)?.retryable;
  if (typeof r === "boolean") return r;
  if (err instanceof UnrecoverableError) return false;
  if ((err as { name?: unknown } | null)?.name === "DecryptionError") return false;
  return true;
}

/** Persistable error: provider messages are fixed strings without request data. */
function sanitizeError(err: unknown): Record<string, unknown> {
  const e = err as { name?: unknown; status?: unknown; message?: unknown; provider?: unknown } | null;
  if (e && (e.provider === "gupshup" || e.provider === "360dialog") && typeof e.message === "string") {
    return { code: "provider_error", message: e.message.slice(0, 200), ...(typeof e.status === "number" ? { status: e.status } : {}) };
  }
  if (e?.name === "DecryptionError") return { code: "credentials_unavailable" };
  if (err instanceof UnrecoverableError) return { code: "unrecoverable", message: err.message.slice(0, 200) };
  return { code: "internal_error" };
}

/** Template resolved for a type='template' message (via follow_ups.sent_message_id). */
export interface OutboundTemplate {
  externalId: string | null;
  name: string;
  language: string;
  status: string;
  variables: unknown[];
}

export interface OutboundPayload {
  type: string;
  body: string | null;
  contactName: string | null;
  template: OutboundTemplate | null;
  /** Pre-resolved template params (broadcast recipients); otherwise derived from `template.variables`. */
  params?: string[] | null;
  imageKey?: string | null;
}

/** Fills template params from the variable names stored on message_templates.variables. */
export function resolveTemplateParams(variables: unknown[], ctx: { contactName: string | null }): string[] {
  return variables.map((v) => {
    if (v === "name" || v === "contact_name") {
      if (!ctx.contactName) throw new UnrecoverableError("template variable has no value");
      return ctx.contactName;
    }
    throw new UnrecoverableError("unsupported template variable");
  });
}

/** Params stored on the message by a manual inbox send; null when absent (variables path). */
export function manualTemplateParams(stored: unknown, templateBody: string | null): string[] | null {
  if (stored === null || stored === undefined) return null;
  if (!Array.isArray(stored) || !stored.every((p) => typeof p === "string")) {
    throw new UnrecoverableError("invalid template params");
  }
  if (templateBody === null || validateTemplateParams(templateBody, stored) !== null) {
    throw new UnrecoverableError("template params do not match the template");
  }
  return stored;
}

/** Picks the provider call for a message: approved templates go through sendTemplate, the rest as text. */
export async function dispatchOutbound(
  provider: WhatsAppProvider,
  conn: WhatsAppConnection,
  to: string,
  msg: OutboundPayload,
  storage?: MediaStore,
): Promise<SendResult> {
  if (msg.type === "template") {
    const t = msg.template;
    if (!t) throw new UnrecoverableError("template message without template");
    if (templateSendIssue(t)) throw new UnrecoverableError("template is not approved");
    if (!t.externalId) throw new UnrecoverableError("template has no external id");
    const params = msg.params ?? resolveTemplateParams(Array.isArray(t.variables) ? t.variables : [], { contactName: msg.contactName });
    return provider.sendTemplate(conn, to, t.externalId, params);
  }
  if (msg.type === "image") {
    if (!msg.imageKey) throw new UnrecoverableError("image message has no attachment key");
    if (!storage?.signedGetUrl) throw new UnrecoverableError("object storage is not configured for image sends");
    const url = await storage.signedGetUrl(msg.imageKey, 300);
    return provider.sendMedia(conn, to, { type: "image", url, ...(msg.body ? { caption: msg.body } : {}) });
  }
  if (!msg.body) throw new UnrecoverableError("message has no text");
  return provider.sendText(conn, to, msg.body);
}

/**
 * Voice-reply branch for AI text replies (T19). Returns the external id when the voice path handled
 * the send (as audio, or as its text fallback), or null to continue with the normal dispatch.
 */
async function maybeSendVoice(
  deps: SendDeps,
  tx: Transaction,
  m: {
    tenantId: string;
    messageId: string;
    conversationId: string;
    author: string;
    type: string;
    body: string | null;
    to: string;
    conn: WhatsAppConnection;
  },
): Promise<string | null> {
  if (!deps.voice || m.author !== "ai" || m.type !== "text" || !m.body) return null;
  const [vs] = await tx.select().from(voiceSettings).limit(1);
  if (!vs || vs.replyMode === "off") return null;
  const [lastIn] = await tx
    .select({ type: messages.type })
    .from(messages)
    .where(and(eq(messages.conversationId, m.conversationId), eq(messages.direction, "inbound")))
    .orderBy(desc(messages.createdAt))
    .limit(1);
  const apply = shouldSendVoiceReply({
    mode: vs.replyMode,
    configured: Boolean(vs.apiKeyEncrypted && vs.voiceId),
    author: m.author,
    messageType: m.type,
    lastInboundType: lastIn?.type ?? null,
  });
  if (!apply || !vs.apiKeyEncrypted || !vs.voiceId) return null;
  let ttsKey: string;
  try {
    ttsKey = deps.cipher.decrypt(vs.apiKeyEncrypted, { tenantId: m.tenantId, purpose: TTS_API_KEY_PURPOSE });
  } catch {
    (deps.logger ?? silent).warn(`voice reply ${m.messageId}: tts key unavailable, sending text`);
    return null;
  }
  const out = await sendVoiceOrText(
    deps.voice,
    deps.provider,
    m.conn,
    m.to,
    { tenantId: m.tenantId, messageId: m.messageId, text: m.body, apiKey: ttsKey, voiceId: vs.voiceId, modelId: vs.modelId },
    deps.logger ?? silent,
  );
  if (out.kind === "audio") {
    // The text stays in messages.body and is copied as the attachment transcript for the inbox.
    await tx.update(messages).set({ type: "audio" }).where(eq(messages.id, m.messageId));
    await tx.insert(attachments).values({
      tenantId: m.tenantId,
      messageId: m.messageId,
      storageKey: out.storageKey,
      mimeType: out.mimeType,
      sizeBytes: out.sizeBytes,
      transcript: m.body,
    });
    await tx.insert(usageLedger).values({
      tenantId: m.tenantId,
      kind: "tts_characters",
      quantity: String(out.characters),
      unit: "characters",
      currency: "USD",
      refType: "message",
      refId: m.messageId,
      meta: { provider: deps.voice.tts.name, model: vs.modelId },
    });
  }
  return out.send.externalId;
}

async function publish(deps: SendDeps, tenantId: string, event: InboxEvent): Promise<void> {
  try {
    await deps.publisher.publish(tenantChannel(tenantId), JSON.stringify(event));
  } catch (err) {
    (deps.logger ?? silent).warn(`publish failed (${err instanceof Error ? err.name : "unknown"})`);
  }
}

/**
 * Lower bound for how long a claimed message may still be inside its provider call on another
 * worker: BSP HTTP timeout (15 s) + BullMQ stalled-job interval (30 s), rounded up.
 */
const DISPATCH_GRACE_MS = 60_000;

/** Error of a message the BSP may already have received. It is never sent again automatically. */
const SEND_UNCERTAIN_ERROR = {
  code: "send_uncertain",
  message: "Delivery could not be confirmed. Check the phone before resending.",
};

/** What an attempt learned about its provider calls. */
interface DispatchState {
  dispatched: boolean;
  providerFailed: boolean;
}

/** Provider view that records every send (voice replies included) in `state` for the attempt using it. */
function trackDispatch(provider: WhatsAppProvider): { provider: WhatsAppProvider; state: DispatchState } {
  const state: DispatchState = { dispatched: false, providerFailed: false };
  const track =
    <A extends unknown[]>(call: (...args: A) => Promise<SendResult>) =>
    async (...args: A): Promise<SendResult> => {
      state.dispatched = true;
      try {
        return await call(...args);
      } catch (err) {
        state.providerFailed = true;
        throw err;
      }
    };
  const tracked = Object.create(provider) as WhatsAppProvider;
  tracked.sendText = track(provider.sendText.bind(provider));
  tracked.sendMedia = track(provider.sendMedia.bind(provider));
  tracked.sendTemplate = track(provider.sendTemplate.bind(provider));
  return { provider: tracked, state };
}

/**
 * Claims the queued message for this attempt, or says why it could not: an earlier attempt
 * dispatched it without recording the outcome (`unconfirmed`), or there is nothing left to send.
 */
async function claimDispatch(db: Database, tenantId: string, messageId: string): Promise<{ claimed: boolean; unconfirmed: Date | null }> {
  for (;;) {
    const [claim] = await withTenant(db, tenantId, (tx) =>
      tx.update(messages)
        .set({ dispatchedAt: sql`now()` })
        .where(and(eq(messages.id, messageId), eq(messages.status, "queued"), isNull(messages.dispatchedAt)))
        .returning({ id: messages.id }),
    );
    if (claim) return { claimed: true, unconfirmed: null };
    const [row] = await withTenant(db, tenantId, (tx) =>
      tx.select({ status: messages.status, externalId: messages.externalId, dispatchedAt: messages.dispatchedAt })
        .from(messages)
        .where(eq(messages.id, messageId)),
    );
    if (row?.status !== "queued" || row.externalId !== null) return { claimed: false, unconfirmed: null };
    if (row.dispatchedAt !== null) return { claimed: false, unconfirmed: row.dispatchedAt };
    // The attempt that held the claim released it between the claim and this read: claim again.
  }
}

/** Gives the claim back so a later attempt can send; a message that was sent keeps its marker. */
function releaseClaim(db: Database, tenantId: string, messageId: string): Promise<unknown> {
  return withTenant(db, tenantId, (tx) =>
    tx.update(messages).set({ dispatchedAt: null }).where(and(eq(messages.id, messageId), isNull(messages.externalId))),
  );
}

/** Fails a message whose request reached the BSP without a recorded outcome, like a permanent send failure. */
async function failUncertain(deps: SendDeps, tenantId: string, messageId: string): Promise<SendMessageResult> {
  const result = await withTenant(deps.db, tenantId, async (tx) => {
    const [row] = await tx
      .select({ conversationId: messages.conversationId, recipientId: broadcastRecipients.id })
      .from(messages)
      .leftJoin(broadcastRecipients, eq(broadcastRecipients.messageId, messages.id))
      .where(and(eq(messages.id, messageId), eq(messages.status, "queued"), isNull(messages.externalId)))
      .limit(1);
    if (!row) return { res: { outcome: "skipped", reason: "not-queued" } as SendMessageResult };
    const [failed] = await tx
      .update(messages)
      .set({ status: "failed", error: SEND_UNCERTAIN_ERROR })
      .where(and(eq(messages.id, messageId), eq(messages.status, "queued")))
      .returning({ id: messages.id });
    if (!failed) return { res: { outcome: "skipped", reason: "not-queued" } as SendMessageResult };
    if (row.recipientId) {
      await tx
        .update(broadcastRecipients)
        .set({ status: "failed", error: SEND_UNCERTAIN_ERROR, updatedAt: new Date() })
        .where(and(eq(broadcastRecipients.id, row.recipientId), eq(broadcastRecipients.status, "pending")));
    }
    return { res: { outcome: "failed" } as SendMessageResult, conversationId: row.conversationId };
  });
  if (result.res.outcome !== "failed") return result.res;
  (deps.logger ?? silent).warn(`send-message ${messageId} dispatched but unconfirmed: failed as send_uncertain`);
  if (result.conversationId) {
    await publish(deps, tenantId, { type: "message.status", conversationId: result.conversationId, messageId });
  }
  return result.res;
}

/**
 * Sends one queued outbound message through the BSP. Idempotent: a message that
 * already has an external_id (or is no longer queued) is never re-sent, and a request that reached
 * the BSP without a recorded outcome is failed as `send_uncertain` instead of sent again. The text
 * and the API key are never logged.
 */
export async function processSendMessage(
  deps: SendDeps,
  data: unknown,
  attempt: SendAttempt = { attemptsMade: 0, maxAttempts: SEND_MESSAGE_MAX_ATTEMPTS },
): Promise<SendMessageResult> {
  const { tenantId, messageId } = assertSendData(data);
  const lastAttempt = attempt.attemptsMade + 1 >= attempt.maxAttempts;

  // The claim commits before the BSP is called and survives rollbacks, so a dispatched message can
  // never look unsent. It is what stops two workers from sending the same message.
  const claim = await claimDispatch(deps.db, tenantId, messageId);
  if (claim.unconfirmed) {
    if (Date.now() - claim.unconfirmed.getTime() < DISPATCH_GRACE_MS && !lastAttempt) {
      // Possibly a duplicate job next to a slow first worker: retry later, touch nothing.
      (deps.logger ?? silent).warn(`send-message ${messageId}: an earlier attempt may still be sending it`);
      throw new Error(`send-message ${messageId}: an earlier attempt may still be sending it`);
    }
    return failUncertain(deps, tenantId, messageId);
  }

  // One transaction per attempt; the message row stays locked for the whole send.
  const { provider, state } = trackDispatch(deps.provider);
  const uncertain = () => state.dispatched && !state.providerFailed;
  const send = withTenant(deps.db, tenantId, async (tx) => {
    const [loaded] = await tx
      .select({
        status: messages.status,
        type: messages.type,
        direction: messages.direction,
        author: messages.author,
        body: messages.body,
        externalId: messages.externalId,
        conversationId: messages.conversationId,
        to: contacts.phoneE164,
        contactName: contacts.name,
        tplExternalId: messageTemplates.externalId,
        tplName: messageTemplates.name,
        tplLanguage: messageTemplates.language,
        tplStatus: messageTemplates.status,
        tplVariables: messageTemplates.variables,
        tplBody: messageTemplates.body,
        msgTemplateParams: messages.templateParams,
        connectionId: channelConnections.id,
        sourcePhone: channelConnections.phoneE164,
        provider: channelConnections.provider,
        appName: channelConnections.externalAppId,
        connectionStatus: channelConnections.status,
        credentials: channelConnections.credentialsEncrypted,
        recipientId: broadcastRecipients.id,
        recipientParams: broadcastRecipients.params,
        broadcastStatus: broadcasts.status,
      })
      .from(messages)
      .innerJoin(conversations, eq(conversations.id, messages.conversationId))
      .innerJoin(contacts, eq(contacts.id, conversations.contactId))
      .innerJoin(channelConnections, eq(channelConnections.id, conversations.channelConnectionId))
      // Template messages: messages.template_id (manual inbox send, T21) or one of the sources below.
      // Template messages come from follow-ups: follow_ups.sent_message_id -> message, template_id -> template.
      .leftJoin(followUps, eq(followUps.sentMessageId, messages.id))
      // Broadcast messages: broadcast_recipients.message_id -> message, broadcasts.template_id -> template.
      .leftJoin(broadcastRecipients, eq(broadcastRecipients.messageId, messages.id))
      .leftJoin(broadcasts, eq(broadcasts.id, broadcastRecipients.broadcastId))
      .leftJoin(
        messageTemplates,
        and(
          eq(messageTemplates.id, sql`coalesce(${messages.templateId}, ${followUps.templateId}, ${broadcasts.templateId})`),
          eq(messageTemplates.channelConnectionId, channelConnections.id),
        ),
      )
      .where(eq(messages.id, messageId))
      .limit(1)
      .for("update", { of: messages, skipLocked: true });
    if (!loaded) {
      // Either RLS hides it (forged tenantId) or another worker holds the lock.
      const [exists] = await tx.select({ id: messages.id }).from(messages).where(eq(messages.id, messageId));
      if (!exists) throw new UnrecoverableError("message not found");
      return { res: { outcome: "skipped", reason: "locked" } as SendMessageResult };
    }
    if (loaded.externalId) return { res: { outcome: "skipped", reason: "already-sent" } as SendMessageResult };
    if (loaded.status !== "queued" || loaded.direction !== "outbound") {
      return { res: { outcome: "skipped", reason: "not-queued" } as SendMessageResult };
    }

    try {
      if (loaded.broadcastStatus === "cancelled") throw new UnrecoverableError("broadcast cancelled");
      if (loaded.connectionStatus === "disabled") throw new UnrecoverableError("channel is disabled");
      if (!loaded.credentials || !loaded.appName) throw new UnrecoverableError("channel has no credentials");
      const apiKey = deps.cipher.decrypt(loaded.credentials, { tenantId, purpose: GUPSHUP_API_KEY_PURPOSE });
      const conn = { provider: loaded.provider, apiKey, appName: loaded.appName, sourcePhone: loaded.sourcePhone };
      const voiced = await maybeSendVoice({ ...deps, provider }, tx, {
        tenantId,
        messageId,
        conversationId: loaded.conversationId,
        author: loaded.author,
        type: loaded.type,
        body: loaded.body,
        to: loaded.to,
        conn,
      });
      if (voiced) {
        await tx
          .update(messages)
          .set({ externalId: voiced, status: "sent", sentAt: new Date(), error: null })
          .where(and(eq(messages.id, messageId), eq(messages.status, "queued")));
        return { res: { outcome: "sent", externalId: voiced } as SendMessageResult, conversationId: loaded.conversationId };
      }
      const [imageAttachment] = loaded.type === "image"
        ? await tx.select({ storageKey: attachments.storageKey }).from(attachments).where(eq(attachments.messageId, messageId)).limit(1)
        : [];
      const { externalId } = await dispatchOutbound(
        provider,
        conn,
        loaded.to,
        {
          type: loaded.type,
          body: loaded.body,
          imageKey: imageAttachment?.storageKey ?? null,
          contactName: loaded.contactName,
          params: loaded.recipientId
            ? (loaded.recipientParams ?? [])
            : manualTemplateParams(loaded.msgTemplateParams, loaded.tplBody),
          template:
            loaded.tplName !== null
              ? {
                  externalId: loaded.tplExternalId,
                  name: loaded.tplName,
                  language: loaded.tplLanguage ?? "",
                  status: loaded.tplStatus ?? "",
                  variables: loaded.tplVariables ?? [],
                }
              : null,
        },
        deps.storage,
      );
      await tx
        .update(messages)
        .set({ externalId, status: "sent", sentAt: new Date(), error: null })
        .where(and(eq(messages.id, messageId), eq(messages.status, "queued")));
      if (loaded.recipientId) {
        await tx
          .update(broadcastRecipients)
          .set({ status: "sent", sentAt: new Date(), updatedAt: new Date() })
          .where(and(eq(broadcastRecipients.id, loaded.recipientId), eq(broadcastRecipients.status, "pending")));
      }
      return { res: { outcome: "sent", externalId } as SendMessageResult, conversationId: loaded.conversationId };
    } catch (err) {
      if (uncertain() || (isRetryable(err) && !lastAttempt)) {
        (deps.logger ?? silent).warn(`send-message ${messageId} transient failure (attempt ${attempt.attemptsMade + 1})`);
        throw err; // rolls back; the claim stays whenever the BSP was already called
      }
      await tx
        .update(messages)
        .set({ status: "failed", error: sanitizeError(err) })
        .where(and(eq(messages.id, messageId), eq(messages.status, "queued")));
      if (loaded.recipientId) {
        const cancelled = loaded.broadcastStatus === "cancelled";
        await tx
          .update(broadcastRecipients)
          .set({ status: cancelled ? "skipped" : "failed", error: sanitizeError(err), updatedAt: new Date() })
          .where(and(eq(broadcastRecipients.id, loaded.recipientId), eq(broadcastRecipients.status, "pending")));
      }
      if (isProviderAuthError(err)) {
        await alertInvalidCredentials(tx, tenantId, loaded.connectionId, err, deps.logger ?? silent);
      }
      (deps.logger ?? silent).warn(`send-message ${messageId} failed permanently`);
      return { res: { outcome: "failed" } as SendMessageResult, conversationId: loaded.conversationId };
    }
  });

  let result: { res: SendMessageResult; conversationId?: string };
  try {
    result = await send;
  } catch (err) {
    if (uncertain()) {
      // The BSP may hold the message: keep the claim, no retry may send it again.
      if (isRetryable(err) && !lastAttempt) throw err;
      return failUncertain(deps, tenantId, messageId);
    }
    if (claim.claimed) await releaseClaim(deps.db, tenantId, messageId);
    throw err;
  }
  if (result.conversationId) {
    await publish(deps, tenantId, { type: "message.status", conversationId: result.conversationId, messageId });
  }
  if (claim.claimed && !uncertain()) await releaseClaim(deps.db, tenantId, messageId);
  return result.res;
}

export type SendReactionResult = { outcome: "sent" } | { outcome: "skipped"; reason: "stale" | "not-found" } | { outcome: "failed" };

function assertReactionData(data: unknown): SendReactionJobData {
  const d = data as Partial<SendReactionJobData> | null;
  if (!d || !isUuid(d.tenantId) || !isUuid(d.messageId) || typeof d.emoji !== "string" || d.emoji.length > 32) {
    throw new UnrecoverableError("invalid job data");
  }
  return { tenantId: d.tenantId, messageId: d.messageId, emoji: d.emoji };
}

/**
 * Sends an emoji reaction to an inbound message. The reaction is already stored on the row (so the
 * inbox shows it); the job only delivers it. A job whose emoji no longer matches the row is stale
 * and skipped. A permanent failure clears the stored reaction so the inbox never claims a reaction
 * the customer did not get.
 */
export async function processSendReaction(
  deps: SendDeps,
  data: unknown,
  attempt: SendAttempt = { attemptsMade: 0, maxAttempts: SEND_MESSAGE_MAX_ATTEMPTS },
): Promise<SendReactionResult> {
  const { tenantId, messageId, emoji } = assertReactionData(data);
  const result = await withTenant(deps.db, tenantId, async (tx) => {
    const [loaded] = await tx
      .select({
        direction: messages.direction,
        externalId: messages.externalId,
        reaction: messages.reaction,
        reactionBy: messages.reactionBy,
        conversationId: messages.conversationId,
        to: contacts.phoneE164,
        sourcePhone: channelConnections.phoneE164,
        provider: channelConnections.provider,
        appName: channelConnections.externalAppId,
        connectionStatus: channelConnections.status,
        credentials: channelConnections.credentialsEncrypted,
      })
      .from(messages)
      .innerJoin(conversations, eq(conversations.id, messages.conversationId))
      .innerJoin(contacts, eq(contacts.id, conversations.contactId))
      .innerJoin(channelConnections, eq(channelConnections.id, conversations.channelConnectionId))
      .where(eq(messages.id, messageId))
      .limit(1);
    if (!loaded || loaded.direction !== "inbound" || !loaded.externalId) {
      return { res: { outcome: "skipped", reason: "not-found" } as SendReactionResult };
    }
    if ((loaded.reaction ?? "") !== emoji || loaded.reactionBy === "contact") {
      return { res: { outcome: "skipped", reason: "stale" } as SendReactionResult };
    }
    try {
      if (loaded.connectionStatus === "disabled") throw new UnrecoverableError("channel is disabled");
      if (!loaded.credentials || !loaded.appName) throw new UnrecoverableError("channel has no credentials");
      const apiKey = deps.cipher.decrypt(loaded.credentials, { tenantId, purpose: GUPSHUP_API_KEY_PURPOSE });
      await deps.provider.sendReaction(
        { provider: loaded.provider, apiKey, appName: loaded.appName, sourcePhone: loaded.sourcePhone },
        { to: loaded.to, messageExternalId: loaded.externalId, emoji },
      );
      return { res: { outcome: "sent" } as SendReactionResult, conversationId: loaded.conversationId };
    } catch (err) {
      const lastAttempt = attempt.attemptsMade + 1 >= attempt.maxAttempts;
      if (isRetryable(err) && !lastAttempt) {
        (deps.logger ?? silent).warn(`send-reaction ${messageId} transient failure (attempt ${attempt.attemptsMade + 1})`);
        throw err;
      }
      if (emoji !== "") {
        await tx
          .update(messages)
          .set({ reaction: null, reactionBy: null })
          .where(and(eq(messages.id, messageId), eq(messages.reaction, emoji)));
      }
      (deps.logger ?? silent).warn(`send-reaction ${messageId} failed permanently`);
      return { res: { outcome: "failed" } as SendReactionResult, conversationId: loaded.conversationId };
    }
  });
  if (result.conversationId && result.res.outcome === "failed") {
    await publish(deps, tenantId, { type: "message.status", conversationId: result.conversationId, messageId });
  }
  return result.res;
}

export interface OutboundWorkerOptions extends SendDeps {
  connection: ConnectionOptions;
  queueName?: string;
  concurrency?: number;
}

export function createOutboundWorker(opts: OutboundWorkerOptions): Worker {
  const { connection, queueName = OUTBOUND_QUEUE_NAME, concurrency = 5, ...deps } = opts;
  return new Worker(
    queueName,
    async (job: Job) => {
      if (job.name === SEND_REACTION_JOB) {
        return processSendReaction(deps, job.data, {
          attemptsMade: job.attemptsMade,
          maxAttempts: job.opts.attempts ?? 1,
        });
      }
      if (job.name !== SEND_MESSAGE_JOB) throw new UnrecoverableError("unknown job name");
      return processSendMessage(deps, job.data, {
        attemptsMade: job.attemptsMade,
        maxAttempts: job.opts.attempts ?? 1,
      });
    },
    { connection, concurrency },
  );
}
