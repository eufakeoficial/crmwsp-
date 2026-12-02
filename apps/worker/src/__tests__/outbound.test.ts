import { randomBytes, randomUUID } from "node:crypto";
import { createCipherBox, type CipherBox } from "@crmwsp/crypto";
import {
  broadcastRecipients,
  broadcasts,
  channelConnections,
  contacts,
  conversations,
  messages,
  messageTemplates,
  voiceSettings,
  type Database,
  type DbHandle,
  type Transaction,
} from "@crmwsp/db";
import { GupshupProvider, type WhatsAppProvider } from "@crmwsp/whatsapp";
import { Queue, QueueEvents } from "bullmq";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { MediaStore } from "../media/store.js";
import { createOutboundWorker, GUPSHUP_API_KEY_PURPOSE, processSendMessage } from "../outbound.js";
import type { EventPublisher } from "../processors.js";
import { createRedis, SEND_MESSAGE_JOB } from "../queue.js";
import { TTS_API_KEY_PURPOSE } from "../voice.js";
import { APP_URL, MIGRATOR_URL, REDIS_URL, createDb, dropTenants, hasEnv, seedTenants, type SeedTenant } from "./helpers.js";

const API_KEY = `gs-key-${randomUUID()}`;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe.skipIf(!hasEnv)("send-message processor (Postgres + Redis, mocked Gupshup fetch)", () => {
  let migrator: DbHandle;
  let app: DbHandle;
  let A: SeedTenant;
  let conversationId: string;
  let cipher: CipherBox;
  const published: Array<{ channel: string; message: string }> = [];
  const publisher: EventPublisher = {
    publish: async (channel, message) => {
      published.push({ channel, message });
      return 1;
    },
  };

  async function queuedMessage(text = "Hola desde el inbox", author: "user" | "ai" = "user"): Promise<string> {
    const [m] = await migrator.db
      .insert(messages)
      .values({
        tenantId: A.tenantId,
        conversationId,
        direction: "outbound",
        type: "text",
        body: text,
        status: "queued",
        author,
        clientMessageId: randomUUID(),
      })
      .returning({ id: messages.id });
    return m!.id;
  }

  async function load(id: string) {
    const [m] = await migrator.db.select().from(messages).where(eq(messages.id, id));
    return m!;
  }

  const UNCERTAIN = { code: "send_uncertain", message: "Delivery could not be confirmed. Check the phone before resending." };

  /** A sibling message already owns this external id: the update after the BSP call then violates the unique index. */
  async function takeExternalId(externalId: string): Promise<void> {
    await migrator.db.insert(messages).values({
      tenantId: A.tenantId,
      conversationId,
      direction: "inbound",
      type: "text",
      body: "dup",
      status: "received",
      author: "contact",
      externalId,
    });
  }

  const setDispatchedAt = (id: string, dispatchedAt: Date | null) =>
    migrator.db.update(messages).set({ dispatchedAt }).where(eq(messages.id, id));

  function sendDeps(fetchMock: unknown) {
    return { db: app.db, provider: new GupshupProvider({ fetch: fetchMock as typeof fetch }), publisher, cipher };
  }

  beforeAll(async () => {
    migrator = createDb(MIGRATOR_URL as string, { max: 2 });
    app = createDb(APP_URL as string);
    [A] = (await seedTenants(migrator, 1)) as [SeedTenant];
    // Test-only master key (equivalent to `openssl rand -base64 32`).
    cipher = createCipherBox({ keys: new Map([[1, randomBytes(32)]]), activeKeyId: 1 });
    await migrator.db
      .update(channelConnections)
      .set({
        externalAppId: "DemoApp",
        credentialsEncrypted: cipher.encrypt(API_KEY, { tenantId: A.tenantId, purpose: GUPSHUP_API_KEY_PURPOSE }),
      })
      .where(eq(channelConnections.id, A.connectionId));
    const [c] = await migrator.db
      .insert(contacts)
      .values({ tenantId: A.tenantId, phoneE164: "+5491155550000" })
      .returning({ id: contacts.id });
    const [conv] = await migrator.db
      .insert(conversations)
      .values({ tenantId: A.tenantId, contactId: c!.id, channelConnectionId: A.connectionId, lastInboundAt: new Date() })
      .returning({ id: conversations.id });
    conversationId = conv!.id;
  });

  afterAll(async () => {
    if (migrator) {
      await dropTenants(migrator, A ? [A.tenantId] : []);
      await migrator.close();
    }
    await app?.close();
  });

  it("calls Gupshup with the decrypted key, stores external_id and publishes; reprocessing does not resend", async () => {
    const fetchMock = vi.fn(async () => jsonResponse(200, { status: "submitted", messageId: "gs-ext-1" }));
    const logs: string[] = [];
    const logger = { info: (m: string) => logs.push(m), warn: (m: string) => logs.push(m), error: (m: string) => logs.push(m) };
    const deps = { db: app.db, provider: new GupshupProvider({ fetch: fetchMock as typeof fetch }), publisher, cipher, logger };
    const id = await queuedMessage("Texto secreto 123");

    const out = await processSendMessage(deps, { tenantId: A.tenantId, messageId: id });
    expect(out).toEqual({ outcome: "sent", externalId: `gs-ext-1` });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.gupshup.io/wa/api/v1/msg");
    expect((init.headers as Record<string, string>)["apikey"]).toBe(API_KEY);
    const form = new URLSearchParams(String(init.body));
    expect(form.get("destination")).toBe("5491155550000");
    expect(form.get("src.name")).toBe("DemoApp");
    expect(JSON.parse(form.get("message") ?? "{}")).toMatchObject({ type: "text", text: "Texto secreto 123" });

    const row = await load(id);
    expect(row).toMatchObject({ externalId: "gs-ext-1", status: "sent" });
    expect(row.sentAt).toBeInstanceOf(Date);
    expect(row.dispatchedAt).toBeInstanceOf(Date);
    expect(published.at(-1)).toEqual({
      channel: `tenant:${A.tenantId}:events`,
      message: JSON.stringify({ type: "message.status", conversationId, messageId: id }),
    });

    const again = await processSendMessage(deps, { tenantId: A.tenantId, messageId: id });
    expect(again).toEqual({ outcome: "skipped", reason: "already-sent" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(logs.join("\n")).not.toContain(API_KEY);
    expect(logs.join("\n")).not.toContain("Texto secreto");
  });

  it("two concurrent workers on the same message send it only once (dispatch claim)", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const fetchMock = vi.fn(async () => {
      await gate;
      return jsonResponse(200, { status: "submitted", messageId: "gs-ext-race" });
    });
    const deps = { db: app.db, provider: new GupshupProvider({ fetch: fetchMock as typeof fetch }), publisher, cipher };
    const id = await queuedMessage();
    const first = processSendMessage(deps, { tenantId: A.tenantId, messageId: id });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    // The second worker's claim waits for the row lock held by the first send transaction.
    const second = processSendMessage(deps, { tenantId: A.tenantId, messageId: id });
    release();
    expect(await first).toEqual({ outcome: "sent", externalId: "gs-ext-race" });
    expect(await second).toEqual({ outcome: "skipped", reason: "already-sent" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await load(id)).toMatchObject({ status: "sent", externalId: "gs-ext-race" });
  });

  it("a forged tenantId finds nothing (RLS)", async () => {
    const id = await queuedMessage();
    const deps = { db: app.db, provider: new GupshupProvider({ fetch: vi.fn() as unknown as typeof fetch }), publisher, cipher };
    await expect(processSendMessage(deps, { tenantId: randomUUID(), messageId: id })).rejects.toThrow(/message not found/);
  });

  describe("manual template from the inbox (messages.template_id)", () => {
    async function templateMessage(params: string[]): Promise<string> {
      const [tpl] = await migrator.db
        .insert(messageTemplates)
        .values({
          tenantId: A.tenantId,
          channelConnectionId: A.connectionId,
          name: `manual_${randomUUID().slice(0, 8)}`,
          language: "es",
          category: "utility",
          status: "approved",
          body: "Hola {{1}}, tu pedido {{2}} salió.",
          variables: [],
          externalId: "gs-tpl-manual",
        })
        .returning({ id: messageTemplates.id });
      const [m] = await migrator.db
        .insert(messages)
        .values({
          tenantId: A.tenantId,
          conversationId,
          direction: "outbound",
          type: "template",
          body: "Hola Ana, tu pedido P-1 salió.",
          status: "queued",
          author: "user",
          templateId: tpl!.id,
          templateParams: params,
        })
        .returning({ id: messages.id });
      return m!.id;
    }
    function fakeProvider() {
      const sendTemplate = vi.fn(async () => ({ externalId: `tpl-${randomUUID()}` }));
      const sendText = vi.fn();
      const provider = { sendTemplate, sendText, sendMedia: vi.fn(), downloadMedia: vi.fn() } as unknown as WhatsAppProvider;
      return { provider, sendTemplate, sendText };
    }

    it("sends the template stored on the message with its params", async () => {
      const f = fakeProvider();
      const id = await templateMessage(["Ana", "P-1"]);
      const out = await processSendMessage({ db: app.db, provider: f.provider, publisher, cipher }, { tenantId: A.tenantId, messageId: id });
      expect(out.outcome).toBe("sent");
      expect(f.sendTemplate).toHaveBeenCalledWith(expect.objectContaining({ apiKey: API_KEY }), "+5491155550000", "gs-tpl-manual", ["Ana", "P-1"]);
      expect(f.sendText).not.toHaveBeenCalled();
      expect((await load(id)).status).toBe("sent");
    });

    it("fails permanently when stored params do not match the placeholders", async () => {
      const f = fakeProvider();
      const id = await templateMessage(["Ana"]);
      const out = await processSendMessage({ db: app.db, provider: f.provider, publisher, cipher }, { tenantId: A.tenantId, messageId: id });
      expect(out).toEqual({ outcome: "failed" });
      expect(f.sendTemplate).not.toHaveBeenCalled();
      expect((await load(id)).status).toBe("failed");
    });
  });

  describe("dispatch marker (ADR 0027)", () => {
    const jobData = (id: string) => ({ tenantId: A.tenantId, messageId: id });

    it("never sends twice when the BSP accepted the message but a later step failed: it ends as send_uncertain", async () => {
      const fetchMock = vi.fn(async () => jsonResponse(200, { status: "submitted", messageId: "gs-ext-taken" }));
      const deps = sendDeps(fetchMock);
      const id = await queuedMessage();
      await takeExternalId("gs-ext-taken");

      await expect(processSendMessage(deps, jobData(id), { attemptsMade: 0, maxAttempts: 5 })).rejects.toThrow();
      expect(await load(id)).toMatchObject({ status: "queued", dispatchedAt: expect.any(Date) });

      for (const attemptsMade of [1, 2, 3]) {
        await expect(processSendMessage(deps, jobData(id), { attemptsMade, maxAttempts: 5 })).rejects.toThrow(/earlier attempt/);
      }
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(await load(id)).toMatchObject({ status: "queued", error: null });

      await expect(processSendMessage(deps, jobData(id), { attemptsMade: 4, maxAttempts: 5 })).resolves.toEqual({ outcome: "failed" });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(await load(id)).toMatchObject({ status: "failed", externalId: null, error: UNCERTAIN, dispatchedAt: expect.any(Date) });
      expect(published.at(-1)).toEqual({
        channel: `tenant:${A.tenantId}:events`,
        message: JSON.stringify({ type: "message.status", conversationId, messageId: id }),
      });
    });

    it("releases the claim on a provider error so the next attempt sends again", async () => {
      let calls = 0;
      const fetchMock = vi.fn(async () =>
        ++calls === 1 ? jsonResponse(503, {}) : jsonResponse(200, { status: "submitted", messageId: "gs-ext-after-503" }),
      );
      const deps = sendDeps(fetchMock);
      const id = await queuedMessage();

      await expect(processSendMessage(deps, jobData(id), { attemptsMade: 0, maxAttempts: 5 })).rejects.toThrow(/HTTP 503/);
      expect(await load(id)).toMatchObject({ status: "queued", dispatchedAt: null });

      await expect(processSendMessage(deps, jobData(id), { attemptsMade: 1, maxAttempts: 5 })).resolves.toEqual({ outcome: "sent", externalId: "gs-ext-after-503" });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(await load(id)).toMatchObject({ status: "sent", externalId: "gs-ext-after-503", dispatchedAt: expect.any(Date) });
    });

    it("releases the claim when the send fails before the provider is called, keeping the usual failure", async () => {
      const [B] = (await seedTenants(migrator, 1)) as [SeedTenant];
      try {
        const [c] = await migrator.db
          .insert(contacts)
          .values({ tenantId: B.tenantId, phoneE164: "+5491155550001" })
          .returning({ id: contacts.id });
        const [conv] = await migrator.db
          .insert(conversations)
          .values({ tenantId: B.tenantId, contactId: c!.id, channelConnectionId: B.connectionId, lastInboundAt: new Date() })
          .returning({ id: conversations.id });
        const [m] = await migrator.db
          .insert(messages)
          .values({ tenantId: B.tenantId, conversationId: conv!.id, direction: "outbound", type: "text", body: "Hola", status: "queued", author: "user" })
          .returning({ id: messages.id });
        const fetchMock = vi.fn();
        const deps = sendDeps(fetchMock);
        const data = { tenantId: B.tenantId, messageId: m!.id };

        await expect(processSendMessage(deps, data)).resolves.toEqual({ outcome: "failed" });
        expect(fetchMock).not.toHaveBeenCalled();
        const [row] = await migrator.db.select().from(messages).where(eq(messages.id, m!.id));
        expect(row).toMatchObject({ status: "failed", dispatchedAt: null, error: { code: "unrecoverable", message: "channel has no credentials" } });
        await expect(processSendMessage(deps, data)).resolves.toEqual({ outcome: "skipped", reason: "not-queued" });
      } finally {
        await dropTenants(migrator, [B.tenantId]);
      }
    });

    it("fails an old unconfirmed dispatch as send_uncertain without calling the provider", async () => {
      const fetchMock = vi.fn();
      const id = await queuedMessage();
      await setDispatchedAt(id, new Date(Date.now() - 3_600_000));

      await expect(processSendMessage(sendDeps(fetchMock), jobData(id))).resolves.toEqual({ outcome: "failed" });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(await load(id)).toMatchObject({ status: "failed", externalId: null, error: UNCERTAIN });
    });

    it("fails the pending broadcast recipient of an unconfirmed dispatch", async () => {
      const fetchMock = vi.fn();
      const id = await queuedMessage();
      const [tpl] = await migrator.db
        .insert(messageTemplates)
        .values({
          tenantId: A.tenantId,
          channelConnectionId: A.connectionId,
          name: `bc_${randomUUID().slice(0, 8)}`,
          language: "es",
          category: "utility",
          status: "approved",
          body: "Hola",
          variables: [],
          externalId: "gs-tpl-bc",
        })
        .returning({ id: messageTemplates.id });
      const [bc] = await migrator.db
        .insert(broadcasts)
        .values({ tenantId: A.tenantId, name: "Campaña", channelConnectionId: A.connectionId, templateId: tpl!.id, status: "sending" })
        .returning({ id: broadcasts.id });
      const [conv] = await migrator.db.select({ contactId: conversations.contactId }).from(conversations).where(eq(conversations.id, conversationId));
      const [rcp] = await migrator.db
        .insert(broadcastRecipients)
        .values({ tenantId: A.tenantId, broadcastId: bc!.id, contactId: conv!.contactId, phoneE164: "+5491155550000", messageId: id })
        .returning({ id: broadcastRecipients.id });
      await setDispatchedAt(id, new Date(Date.now() - 3_600_000));

      await expect(processSendMessage(sendDeps(fetchMock), jobData(id))).resolves.toEqual({ outcome: "failed" });
      expect(fetchMock).not.toHaveBeenCalled();
      const [recipient] = await migrator.db.select().from(broadcastRecipients).where(eq(broadcastRecipients.id, rcp!.id));
      expect(recipient).toMatchObject({ status: "failed", error: UNCERTAIN });
    });

    it("leaves a recent unconfirmed dispatch untouched to be retried later", async () => {
      const fetchMock = vi.fn();
      const id = await queuedMessage();
      await setDispatchedAt(id, new Date());
      const before = await load(id);

      await expect(processSendMessage(sendDeps(fetchMock), jobData(id), { attemptsMade: 1, maxAttempts: 5 })).rejects.toThrow(/earlier attempt/);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(await load(id)).toEqual(before);
    });

    it("claims again when the previous holder released the claim in between", async () => {
      const fetchMock = vi.fn(async () => jsonResponse(200, { status: "submitted", messageId: "gs-ext-race-release" }));
      const id = await queuedMessage();
      await setDispatchedAt(id, new Date());
      const transaction = app.db.transaction.bind(app.db);
      let transactions = 0;
      const db = {
        // The attempt that held the claim releases it right after this worker's own claim failed.
        transaction: async (fn: (tx: Transaction) => Promise<unknown>) => {
          const out = await transaction(fn);
          if (transactions++ === 0) await setDispatchedAt(id, null);
          return out;
        },
      } as unknown as Database;
      const deps = { ...sendDeps(fetchMock), db };

      await expect(processSendMessage(deps, jobData(id))).resolves.toEqual({ outcome: "sent", externalId: "gs-ext-race-release" });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(await load(id)).toMatchObject({ status: "sent", dispatchedAt: expect.any(Date) });
    });

    it("counts the voice path: an accepted voice note is never synthesized and sent twice", async () => {
      await migrator.db.insert(voiceSettings).values({
        tenantId: A.tenantId,
        apiKeyEncrypted: cipher.encrypt("tts-key", { tenantId: A.tenantId, purpose: TTS_API_KEY_PURPOSE }),
        voiceId: "voice-1",
        replyMode: "always",
      });
      try {
        const fetchMock = vi.fn(async () => jsonResponse(200, { status: "submitted", messageId: "gs-ext-voice" }));
        await takeExternalId("gs-ext-voice");
        const synthesize = vi.fn(async () => ({ audio: new Uint8Array([1, 2, 3]), mimeType: "audio/mpeg", characters: 5 }));
        const store: MediaStore = {
          put: async () => {},
          get: async () => ({ data: new Uint8Array(), contentType: null }),
          signedGetUrl: async () => "https://storage.test/voice",
        };
        const deps = { ...sendDeps(fetchMock), voice: { tts: { name: "fake", synthesize }, store } };
        const id = await queuedMessage("Hola, tu pedido está listo", "ai");

        await expect(processSendMessage(deps, jobData(id), { attemptsMade: 0, maxAttempts: 2 })).rejects.toThrow();
        const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
        expect(JSON.parse(new URLSearchParams(String(init.body)).get("message") ?? "{}")).toMatchObject({ type: "audio" });

        await expect(processSendMessage(deps, jobData(id), { attemptsMade: 1, maxAttempts: 2 })).resolves.toEqual({ outcome: "failed" });
        expect(synthesize).toHaveBeenCalledTimes(1);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(await load(id)).toMatchObject({ status: "failed", error: UNCERTAIN });
      } finally {
        await migrator.db.delete(voiceSettings).where(eq(voiceSettings.tenantId, A.tenantId));
      }
    });
  });

  describe("through the BullMQ worker", () => {
    const queueName = `outbound-test-${randomUUID()}`;
    let queue: Queue;
    let events: QueueEvents;

    beforeAll(async () => {
      queue = new Queue(queueName, { connection: createRedis(REDIS_URL as string) });
      events = new QueueEvents(queueName, { connection: createRedis(REDIS_URL as string) });
      await events.waitUntilReady();
    });

    afterAll(async () => {
      await queue?.obliterate({ force: true });
      await queue?.close();
      await events?.close();
    });

    async function run(fetchMock: typeof fetch, id: string) {
      const connection = createRedis(REDIS_URL as string);
      const worker = createOutboundWorker({
        connection,
        queueName,
        db: app.db,
        provider: new GupshupProvider({ fetch: fetchMock }),
        publisher,
        cipher,
      });
      try {
        const job = await queue.add(
          SEND_MESSAGE_JOB,
          { tenantId: A.tenantId, messageId: id },
          { jobId: id, attempts: 5, backoff: { type: "fixed", delay: 10 } },
        );
        const result = await job.waitUntilFinished(events, 15_000);
        return { result, job: await queue.getJob(id) };
      } finally {
        await worker.close();
        connection.disconnect();
      }
    }

    it("a 400 marks the message failed without retrying", async () => {
      const fetchMock = vi.fn(async () => jsonResponse(400, { status: "error", message: "Invalid destination" }));
      const id = await queuedMessage();
      const { result, job } = await run(fetchMock as unknown as typeof fetch, id);
      expect(result).toEqual({ outcome: "failed" });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(job?.attemptsMade).toBe(1);
      const row = await load(id);
      expect(row.status).toBe("failed");
      expect(row.externalId).toBeNull();
      expect(row.error).toEqual({ code: "provider_error", message: "Gupshup responded with HTTP 400: Invalid destination", status: 400 });
      expect(JSON.stringify(row.error)).not.toContain(API_KEY);
    });

    it("a 503 is retried with backoff and then succeeds", async () => {
      let calls = 0;
      const fetchMock = vi.fn(async () => {
        calls++;
        return calls < 3 ? jsonResponse(503, {}) : jsonResponse(200, { status: "submitted", messageId: "gs-ext-retry" });
      });
      const id = await queuedMessage();
      const { result, job } = await run(fetchMock as unknown as typeof fetch, id);
      expect(result).toEqual({ outcome: "sent", externalId: "gs-ext-retry" });
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(job?.attemptsMade).toBe(3);
      expect(await load(id)).toMatchObject({ status: "sent", externalId: "gs-ext-retry" });
    });

    it("a 503 on every attempt ends failed after 5 attempts", async () => {
      const fetchMock = vi.fn(async () => jsonResponse(503, {}));
      const id = await queuedMessage();
      const { result, job } = await run(fetchMock as unknown as typeof fetch, id);
      expect(result).toEqual({ outcome: "failed" });
      expect(fetchMock).toHaveBeenCalledTimes(5);
      expect(job?.attemptsMade).toBe(5);
      expect((await load(id)).status).toBe("failed");
    });

    it("never sends twice when the BSP accepted the message but a later step failed", async () => {
      const fetchMock = vi.fn(async () => jsonResponse(200, { status: "submitted", messageId: "gs-ext-taken-wq" }));
      const id = await queuedMessage();
      await takeExternalId("gs-ext-taken-wq");
      const { result, job } = await run(fetchMock as unknown as typeof fetch, id);
      expect(result).toEqual({ outcome: "failed" });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(job?.attemptsMade).toBe(5);
      expect(await load(id)).toMatchObject({ status: "failed", error: UNCERTAIN });
    });
  });
});
