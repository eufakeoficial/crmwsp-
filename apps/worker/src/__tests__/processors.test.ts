import { randomUUID } from "node:crypto";
import { attachments, contacts, conversations, inboundEvents, messages, withTenant, type DbHandle } from "@crmwsp/db";
import { GupshupProvider } from "@crmwsp/whatsapp";
import { UnrecoverableError } from "bullmq";
import { eq } from "drizzle-orm";
import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { STORE_MEDIA_JOB } from "../media/job.js";
import { EXTRACT_ORDER_JOB } from "../order-extraction/queue.js";
import { processIngestMessage, processIngestStatus, tenantChannel, type EventPublisher } from "../processors.js";
import { AI_QUEUE_NAME, AI_TURN_JOB, SEND_MESSAGE_JOB } from "../queue.js";
import { canAdvance } from "../status.js";
import { capturePublisher, makeCipher, seedAiTenant, type AiTenant } from "./ai-helpers.js";
import {
  APP_URL,
  MIGRATOR_URL,
  REDIS_URL,
  createDb,
  dropTenants,
  hasEnv,
  imagePayload,
  ingest,
  seedTenants,
  statusPayload,
  textPayload,
  type SeedTenant,
} from "./helpers.js";

describe("status ordering", () => {
  it("only moves forward; failed wins except after read", () => {
    expect(canAdvance("sent", "delivered")).toBe(true);
    expect(canAdvance("delivered", "sent")).toBe(false);
    expect(canAdvance("read", "failed")).toBe(false);
    expect(canAdvance("delivered", "failed")).toBe(true);
    expect(canAdvance("failed", "read")).toBe(false);
  });
});

describe.skipIf(!hasEnv)("inbound processors (Postgres + Redis)", () => {
  let migrator: DbHandle;
  let app: DbHandle;
  let publisher: Redis;
  let A: SeedTenant;
  let B: SeedTenant;
  const published: Array<{ channel: string; message: string }> = [];
  const provider = new GupshupProvider();
  let deps: { db: DbHandle["db"]; provider: GupshupProvider; publisher: EventPublisher };

  beforeAll(async () => {
    migrator = createDb(MIGRATOR_URL as string, { max: 2 });
    app = createDb(APP_URL as string, { max: 12 });
    publisher = new Redis(REDIS_URL as string, { lazyConnect: true });
    [A, B] = (await seedTenants(migrator, 2)) as [SeedTenant, SeedTenant];
    deps = {
      db: app.db,
      provider,
      publisher: {
        publish: async (channel, message) => {
          published.push({ channel, message });
          return publisher.publish(channel, message);
        },
      },
    };
  });

  afterAll(async () => {
    if (migrator) {
      await dropTenants(migrator, [A?.tenantId, B?.tenantId].filter((x): x is string => Boolean(x)));
      await migrator.close();
    }
    await app?.close();
    publisher?.disconnect();
  });

  it("creates contact, conversation and message, and marks the event processed", async () => {
    const extId = `wamid-${randomUUID()}`;
    const eventId = await ingest(app, A.token, `msg:${extId}`, textPayload(extId, "5491100000001", "Hola", "Ana"));
    const res = await processIngestMessage(deps, { eventId, tenantId: A.tenantId });
    expect(res.duplicate).toBe(false);

    await withTenant(app.db, A.tenantId, async (tx) => {
      const [c] = await tx.select().from(contacts).where(eq(contacts.phoneE164, "+5491100000001"));
      expect(c?.name).toBe("Ana");
      const [cv] = await tx.select().from(conversations).where(eq(conversations.id, res.conversationId));
      expect(cv?.contactId).toBe(c?.id);
      expect(cv?.lastInboundAt).not.toBeNull();
      expect(cv?.lastMessageAt).not.toBeNull();
      const [m] = await tx.select().from(messages).where(eq(messages.id, res.messageId));
      expect(m).toMatchObject({ externalId: extId, body: "Hola", direction: "inbound", status: "received" });
      const [ev] = await tx.select().from(inboundEvents).where(eq(inboundEvents.id, eventId));
      expect(ev?.processedAt).not.toBeNull();
      expect(ev?.error).toBeNull();
    });
  });

  it("is idempotent when the job is replayed", async () => {
    const extId = `wamid-${randomUUID()}`;
    const eventId = await ingest(app, A.token, `msg:${extId}`, textPayload(extId, "5491100000002"));
    const first = await processIngestMessage(deps, { eventId, tenantId: A.tenantId });
    const second = await processIngestMessage(deps, { eventId, tenantId: A.tenantId });
    // A processed event is only resumed (no ingest, no ids); nothing is pending here.
    expect(second).toEqual({ conversationId: "", messageId: "", duplicate: true });
    expect(first.duplicate).toBe(false);
    const rows = await withTenant(app.db, A.tenantId, (tx) =>
      tx.select().from(messages).where(eq(messages.externalId, extId)),
    );
    expect(rows).toHaveLength(1);
  });

  it("stores media as an attachment pending download", async () => {
    const extId = `wamid-${randomUUID()}`;
    const eventId = await ingest(app, A.token, `msg:${extId}`, imagePayload(extId, "5491100000003"));
    const res = await processIngestMessage(deps, { eventId, tenantId: A.tenantId });
    const att = await withTenant(app.db, A.tenantId, (tx) =>
      tx.select().from(attachments).where(eq(attachments.messageId, res.messageId)),
    );
    expect(att).toHaveLength(1);
    expect(att[0]).toMatchObject({ mimeType: "image/jpeg", storageKey: null });
    expect(att[0]?.externalMediaId).toBeTruthy();
  });

  it("10 concurrent messages from one contact -> 1 conversation, 10 messages", async () => {
    const phone = "5491100000010";
    const ids = Array.from({ length: 10 }, () => `wamid-${randomUUID()}`);
    const events = await Promise.all(ids.map((id) => ingest(app, A.token, `msg:${id}`, textPayload(id, phone))));
    const results = await Promise.all(events.map((eventId) => processIngestMessage(deps, { eventId, tenantId: A.tenantId })));
    expect(new Set(results.map((r) => r.conversationId)).size).toBe(1);
    const convId = results[0]?.conversationId as string;
    const rows = await withTenant(app.db, A.tenantId, (tx) =>
      tx.select().from(messages).where(eq(messages.conversationId, convId)),
    );
    expect(rows).toHaveLength(10);
  });

  it("status delivered then sent stays delivered; unknown message is not an error", async () => {
    const extId = `wamid-${randomUUID()}`;
    const inEvent = await ingest(app, A.token, `msg:${extId}`, textPayload(extId, "5491100000020"));
    const { conversationId } = await processIngestMessage(deps, { eventId: inEvent, tenantId: A.tenantId });
    const outId = randomUUID();
    await withTenant(app.db, A.tenantId, (tx) =>
      tx.insert(messages).values({
        tenantId: A.tenantId,
        conversationId,
        direction: "outbound",
        type: "text",
        body: "Hi",
        externalId: outId,
        status: "queued",
        author: "user",
      }),
    );
    const delivered = await ingest(app, A.token, `status:${outId}:delivered`, statusPayload(outId, "delivered"));
    const sent = await ingest(app, A.token, `status:${outId}:sent`, statusPayload(outId, "sent"));
    expect((await processIngestStatus(deps, { eventId: delivered, tenantId: A.tenantId })).updated).toBe(true);
    expect((await processIngestStatus(deps, { eventId: sent, tenantId: A.tenantId })).updated).toBe(false);
    const [m] = await withTenant(app.db, A.tenantId, (tx) =>
      tx.select().from(messages).where(eq(messages.externalId, outId)),
    );
    expect(m?.status).toBe("delivered");

    const ghost = randomUUID();
    const ghostEvent = await ingest(app, A.token, `status:${ghost}:read`, statusPayload(ghost, "read"));
    await expect(processIngestStatus(deps, { eventId: ghostEvent, tenantId: A.tenantId })).resolves.toEqual({
      updated: false,
    });
  });

  it("concurrent statuses (sent, delivered, read) always end at read", async () => {
    const extId = `wamid-${randomUUID()}`;
    const inEvent = await ingest(app, A.token, `msg:${extId}`, textPayload(extId, "5491100000021"));
    const { conversationId } = await processIngestMessage(deps, { eventId: inEvent, tenantId: A.tenantId });
    for (let round = 0; round < 5; round++) {
      const outId = randomUUID();
      await withTenant(app.db, A.tenantId, (tx) =>
        tx.insert(messages).values({
          tenantId: A.tenantId, conversationId, direction: "outbound", type: "text", body: "Hi",
          externalId: outId, status: "queued", author: "user",
        }),
      );
      const evs = await Promise.all(
        (["read", "delivered", "sent"] as const).map((st) => ingest(app, A.token, `status:${outId}:${st}`, statusPayload(outId, st))),
      );
      await Promise.all(evs.map((eventId) => processIngestStatus(deps, { eventId, tenantId: A.tenantId })));
      const [m] = await withTenant(app.db, A.tenantId, (tx) => tx.select().from(messages).where(eq(messages.externalId, outId)));
      expect(m?.status).toBe("read");
    }
  });

  it("tenant A's message never shows up under withTenant(B)", async () => {
    const extId = `wamid-${randomUUID()}`;
    const eventId = await ingest(app, A.token, `msg:${extId}`, textPayload(extId, "5491100000030"));
    const res = await processIngestMessage(deps, { eventId, tenantId: A.tenantId });
    const seenByB = await withTenant(app.db, B.tenantId, (tx) =>
      tx.select().from(messages).where(eq(messages.id, res.messageId)),
    );
    expect(seenByB).toHaveLength(0);
    // A forged tenantId cannot read A's event either: unrecoverable, nothing written.
    const other = `wamid-${randomUUID()}`;
    const evA = await ingest(app, A.token, `msg:${other}`, textPayload(other, "5491100000031"));
    await expect(processIngestMessage(deps, { eventId: evA, tenantId: B.tenantId })).rejects.toBeInstanceOf(
      UnrecoverableError,
    );
  });

  it("forged tenantId writes nothing (no contact, no processed_at, no error)", async () => {
    const extId = `wamid-${randomUUID()}`;
    const phone = "5491100000050";
    const evA = await ingest(app, A.token, `msg:${extId}`, textPayload(extId, phone));
    await expect(processIngestMessage(deps, { eventId: evA, tenantId: B.tenantId })).rejects.toBeInstanceOf(
      UnrecoverableError,
    );
    for (const t of [A, B]) {
      const cs = await withTenant(app.db, t.tenantId, (tx) =>
        tx.select().from(contacts).where(eq(contacts.phoneE164, `+${phone}`)),
      );
      expect(cs).toHaveLength(0);
    }
    const [ev] = await withTenant(app.db, A.tenantId, (tx) =>
      tx.select().from(inboundEvents).where(eq(inboundEvents.id, evA)),
    );
    expect(ev?.processedAt).toBeNull();
    expect(ev?.error).toBeNull();
  });

  it("same phone in two tenants, concurrently: one conversation per tenant, no cross-talk", async () => {
    const phone = "5491100000060";
    const jobs: Array<Promise<{ conversationId: string }>> = [];
    for (const t of [A, B]) {
      for (let i = 0; i < 5; i++) {
        const id = `wamid-${randomUUID()}`;
        const eventId = await ingest(app, t.token, `msg:${id}`, textPayload(id, phone));
        jobs.push(processIngestMessage(deps, { eventId, tenantId: t.tenantId }));
      }
    }
    const res = await Promise.all(jobs);
    const convA = new Set(res.slice(0, 5).map((r) => r.conversationId));
    const convB = new Set(res.slice(5).map((r) => r.conversationId));
    expect(convA.size).toBe(1);
    expect(convB.size).toBe(1);
    expect([...convA][0]).not.toBe([...convB][0]);
  });

  it("replay after the conversation was resolved does not open a new conversation", async () => {
    const extId = `wamid-${randomUUID()}`;
    const phone = "5491100000070";
    const eventId = await ingest(app, A.token, `msg:${extId}`, textPayload(extId, phone));
    const first = await processIngestMessage(deps, { eventId, tenantId: A.tenantId });
    await withTenant(app.db, A.tenantId, (tx) =>
      tx.update(conversations).set({ status: "resolved" }).where(eq(conversations.id, first.conversationId)),
    );
    const again = await processIngestMessage(deps, { eventId, tenantId: A.tenantId });
    expect(again).toEqual({ conversationId: "", messageId: "", duplicate: true });
    const convs = await withTenant(app.db, A.tenantId, async (tx) => {
      const [c] = await tx.select().from(contacts).where(eq(contacts.phoneE164, `+${phone}`));
      return tx.select().from(conversations).where(eq(conversations.contactId, c?.id ?? ""));
    });
    expect(convs).toHaveLength(1);
  });

  it("a failing transaction leaves no partial rows", async () => {
    const extId = `wamid-${randomUUID()}`;
    const phone = "5491100000080";
    const eventId = await ingest(app, A.token, `msg:${extId}`, textPayload(extId, phone));
    // Provider that yields an invalid message type: contact/conversation are written first,
    // then the message insert fails on the enum, so everything must roll back.
    const broken = {
      ...provider,
      parseWebhook: (body: unknown, h: Record<string, string>) =>
        provider.parseWebhook(body, h).map((r) =>
          r.kind === "message" ? { ...r, message: { ...r.message, type: "bogus" as never } } : r,
        ),
    } as unknown as GupshupProvider;
    await expect(processIngestMessage({ ...deps, provider: broken }, { eventId, tenantId: A.tenantId })).rejects.toThrow();
    await withTenant(app.db, A.tenantId, async (tx) => {
      expect(await tx.select().from(contacts).where(eq(contacts.phoneE164, `+${phone}`))).toHaveLength(0);
      expect(await tx.select().from(messages).where(eq(messages.externalId, extId))).toHaveLength(0);
      const [ev] = await tx.select().from(inboundEvents).where(eq(inboundEvents.id, eventId));
      expect(ev?.processedAt).toBeNull();
    });
  });

  it("rejects invalid job data as unrecoverable", async () => {
    await expect(processIngestMessage(deps, { eventId: "x", tenantId: A.tenantId })).rejects.toBeInstanceOf(
      UnrecoverableError,
    );
  });

  it("publishes message.received on tenant:<id>:events", async () => {
    const sub = new Redis(REDIS_URL as string);
    const got = new Promise<string>((resolve) => sub.on("message", (_c, msg) => resolve(msg)));
    await sub.subscribe(tenantChannel(B.tenantId));
    const extId = `wamid-${randomUUID()}`;
    const eventId = await ingest(app, B.token, `msg:${extId}`, textPayload(extId, "5491100000040"));
    const res = await processIngestMessage(deps, { eventId, tenantId: B.tenantId });
    const msg = JSON.parse(await got) as unknown;
    expect(msg).toEqual({ type: "message.received", conversationId: res.conversationId, messageId: res.messageId });
    sub.disconnect();
  });
});

describe.skipIf(!hasEnv)("inbound dispatch: downstream jobs are owed by the event row (ADR 0028)", () => {
  let migrator: DbHandle;
  let app: DbHandle;
  let t: AiTenant;
  const cipher = makeCipher();
  const pub = capturePublisher();
  const provider = new GupshupProvider();
  const PHONE = "5491100000201";
  const resumed = { conversationId: "", messageId: "", duplicate: true };

  type Call = [name: string, data: unknown, opts: unknown];
  /** Queue that records every add; the first `failures` adds throw, as they would in a Redis outage. */
  const fakeQueue = (failures = 0) => {
    const calls: Call[] = [];
    return {
      calls,
      add: async (name: string, data: unknown, opts?: unknown) => {
        calls.push([name, data, opts]);
        if (calls.length <= failures) throw new Error("redis blip");
        return {} as never;
      },
    };
  };
  const receive = async (payload: (extId: string, phone: string) => unknown, phone = PHONE) => {
    const extId = `wamid-${randomUUID()}`;
    const eventId = await ingest(app, t.token, `msg:${extId}`, payload(extId, phone));
    return { extId, data: { eventId, tenantId: t.tenantId } };
  };
  const event = async (eventId: string) => (await migrator.db.select().from(inboundEvents).where(eq(inboundEvents.id, eventId)))[0];
  const messagesWith = (externalId: string) => migrator.db.select().from(messages).where(eq(messages.externalId, externalId));

  beforeAll(async () => {
    migrator = createDb(MIGRATOR_URL as string, { max: 2 });
    app = createDb(APP_URL as string, { max: 6 });
    t = await seedAiTenant(migrator, cipher);
    // An AI turn is scheduled only when the conversation has AI on.
    const [c] = await migrator.db
      .insert(contacts)
      .values({ tenantId: t.tenantId, phoneE164: `+${PHONE}`, name: "Ana" })
      .returning({ id: contacts.id });
    await migrator.db.insert(conversations).values({ tenantId: t.tenantId, contactId: c!.id, channelConnectionId: t.connectionId, aiMode: "auto" });
  });

  afterAll(async () => {
    if (migrator) {
      await dropTenants(migrator, [t?.tenantId].filter((x): x is string => Boolean(x)));
      await migrator.close();
    }
    await app?.close();
  });

  it("a failing add fails the ingest job; the retry hands over only the missing job and ingests nothing again", async () => {
    const media = fakeQueue();
    const ai = fakeQueue(1);
    const deps = { db: app.db, provider, publisher: pub.publisher, mediaQueue: media, aiQueue: ai };
    const { extId, data } = await receive((id, phone) => imagePayload(id, phone));
    await expect(processIngestMessage(deps, data)).rejects.toThrow("redis blip");

    // The ingest is committed; the job that went through is no longer owed, the other one still is.
    expect(media.calls.map(([name]) => name)).toEqual([STORE_MEDIA_JOB]);
    expect(await event(data.eventId)).toMatchObject({ processedAt: expect.any(Date), dispatchedAt: null });
    expect((await event(data.eventId))?.dispatch?.map((j) => j.name)).toEqual([AI_TURN_JOB]);
    expect(await messagesWith(extId)).toHaveLength(1);

    const published = pub.events.length;
    expect(await processIngestMessage(deps, data)).toEqual(resumed);
    const [m] = await messagesWith(extId);
    expect(ai.calls.map(([name]) => name)).toEqual([AI_TURN_JOB, AI_TURN_JOB]);
    expect(ai.calls.at(-1)).toEqual([
      AI_TURN_JOB,
      { tenantId: t.tenantId, conversationId: m?.conversationId, triggerMessageId: m?.id },
      expect.objectContaining({ jobId: `ai-turn-${m?.id}` }),
    ]);
    expect(media.calls).toHaveLength(1);
    expect(pub.events).toHaveLength(published);
    expect(await messagesWith(extId)).toHaveLength(1);
    expect(await event(data.eventId)).toMatchObject({ dispatch: [], dispatchedAt: expect.any(Date) });
  });

  it("an order-candidate photo goes to order extraction instead of the AI turn; a lost add is retried alone", async () => {
    const extraction = fakeQueue(1);
    const ai = fakeQueue();
    const deps = { db: app.db, provider, publisher: pub.publisher, mediaQueue: fakeQueue(), orderExtractionQueue: extraction, aiQueue: ai };
    const { extId, data } = await receive((id, phone) => imagePayload(id, phone));
    await expect(processIngestMessage(deps, data)).rejects.toThrow("redis blip");

    expect(await processIngestMessage(deps, data)).toEqual(resumed);
    const [m] = await messagesWith(extId);
    expect(extraction.calls.map(([name]) => name)).toEqual([EXTRACT_ORDER_JOB, EXTRACT_ORDER_JOB]);
    expect(extraction.calls.at(-1)).toEqual([
      EXTRACT_ORDER_JOB,
      { tenantId: t.tenantId, conversationId: m?.conversationId, messageId: m?.id },
      expect.objectContaining({ jobId: `extract-order-${m?.id}` }),
    ]);
    expect(ai.calls).toEqual([]);
  });

  it("the opt-out confirmation is owed by the event too", async () => {
    const outbound = fakeQueue(1);
    const deps = { db: app.db, provider, publisher: pub.publisher, outboundQueue: outbound };
    const { extId, data } = await receive((id, phone) => textPayload(id, phone, "BAJA"), "5491100000202");
    await expect(processIngestMessage(deps, data)).rejects.toThrow("redis blip");

    expect(await processIngestMessage(deps, data)).toEqual(resumed);
    const [inbound] = await messagesWith(extId);
    const confirmations = await migrator.db
      .select()
      .from(messages)
      .where(eq(messages.clientMessageId, inbound!.id));
    expect(confirmations).toHaveLength(1);
    expect(outbound.calls.map(([name]) => name)).toEqual([SEND_MESSAGE_JOB, SEND_MESSAGE_JOB]);
    expect(outbound.calls.at(-1)).toEqual([SEND_MESSAGE_JOB, { tenantId: t.tenantId, messageId: confirmations[0]!.id }, expect.objectContaining({ jobId: confirmations[0]!.id })]);
  });

  it("a processed event with pending jobs is resumed: nothing is ingested, only the owed job is sent", async () => {
    const { extId, data } = await receive((id, phone) => textPayload(id, phone), "5491100000203");
    const owed = {
      queue: AI_QUEUE_NAME,
      name: AI_TURN_JOB,
      data: { tenantId: t.tenantId, conversationId: randomUUID(), triggerMessageId: randomUUID() },
      jobId: `ai-turn-${randomUUID()}`,
    };
    await migrator.db.update(inboundEvents).set({ processedAt: new Date(), dispatch: [owed] }).where(eq(inboundEvents.id, data.eventId));
    const ai = fakeQueue();
    const published = pub.events.length;

    expect(await processIngestMessage({ db: app.db, provider, publisher: pub.publisher, aiQueue: ai }, data)).toEqual(resumed);
    expect(ai.calls).toEqual([[AI_TURN_JOB, owed.data, expect.objectContaining({ jobId: owed.jobId })]]);
    expect(await messagesWith(extId)).toHaveLength(0);
    expect(await migrator.db.select().from(contacts).where(eq(contacts.phoneE164, "+5491100000203"))).toHaveLength(0);
    expect(pub.events).toHaveLength(published);
    expect(await event(data.eventId)).toMatchObject({ dispatch: [], dispatchedAt: expect.any(Date) });
  });

  it("an event that owes nothing is closed in the same transaction, so the sweep never picks it up again", async () => {
    const out = randomUUID();
    const eventId = await ingest(app, t.token, `status:${out}:delivered`, statusPayload(out, "delivered"));
    expect((await event(eventId))?.dispatchedAt).toBeNull();

    await processIngestStatus({ db: app.db, provider, publisher: pub.publisher }, { eventId, tenantId: t.tenantId });
    expect(await event(eventId)).toMatchObject({ processedAt: expect.any(Date), dispatch: [], dispatchedAt: expect.any(Date) });
  });

  it("a processed event with nothing pending is a no-op on replay", async () => {
    const { data } = await receive((id, phone) => textPayload(id, phone), "5491100000204");
    await processIngestMessage({ db: app.db, provider, publisher: pub.publisher }, data);
    expect(await event(data.eventId)).toMatchObject({ dispatch: [], dispatchedAt: expect.any(Date) });

    const queue = fakeQueue();
    const published = pub.events.length;
    expect(await processIngestMessage({ db: app.db, provider, publisher: pub.publisher, aiQueue: queue }, data)).toEqual(resumed);
    expect(queue.calls).toEqual([]);
    expect(pub.events).toHaveLength(published);
  });

  it("a row processed before the outbox existed owes nothing: a replay resumes, ingests nothing and closes it", async () => {
    const { extId, data } = await receive((id, phone) => textPayload(id, phone), "5491100000205");
    // As migration 0107 leaves it: `dispatch` and `dispatched_at` are both NULL.
    await migrator.db.update(inboundEvents).set({ processedAt: new Date() }).where(eq(inboundEvents.id, data.eventId));
    const published = pub.events.length;

    expect(await processIngestMessage({ db: app.db, provider, publisher: pub.publisher }, data)).toEqual(resumed);
    expect(await messagesWith(extId)).toHaveLength(0);
    expect(await migrator.db.select().from(contacts).where(eq(contacts.phoneE164, "+5491100000205"))).toHaveLength(0);
    expect(pub.events).toHaveLength(published);
    expect(await event(data.eventId)).toMatchObject({ dispatch: [], dispatchedAt: expect.any(Date) });
  });
});
