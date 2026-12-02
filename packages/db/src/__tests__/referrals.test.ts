import { randomUUID } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type DbHandle } from "../client.js";
import { runMigrations } from "../migrate.js";
import { subscriptionCharges, subscriptionPayments, tenants } from "../schema/index.js";
import { dangerouslyWithoutTenant, withTenant } from "../with-tenant.js";

const MIGRATOR_URL = process.env.DATABASE_URL_MIGRATOR;
const APP_URL = process.env.DATABASE_URL;
const hasDb = Boolean(MIGRATOR_URL && APP_URL);

type ReferralSummary = {
  code: string;
  referred: number;
  pending: number;
  rewarded: number;
  rejected: number;
  credits_available: number;
  credits_used: number;
};

/** Referral summary of a tenant through the app role (its own counters only). */
const summaryOf = (app: DbHandle, tenantId: string) =>
  withTenant(app.db, tenantId, async (tx) => {
    const [r] = await tx.execute<ReferralSummary>(sql`select * from public.tenant_referral_summary()`);
    if (!r) throw new Error("no summary");
    return r;
  });

describe.skipIf(!hasDb)("referrals (0072): reward on first paid charge, anti-abuse, idempotency", () => {
  let migrator: DbHandle;
  let app: DbHandle;
  const suffix = randomUUID().slice(0, 8);
  const ids: Record<"ref" | "good" | "sameIp" | "other", string> = { ref: "", good: "", sameIp: "", other: "" };

  const summary = (tenantId: string) => summaryOf(app, tenantId);

  const payMonthly = (tenantId: string) =>
    withTenant(app.db, tenantId, async (tx) => {
      const [c] = await tx.execute<{ id: string }>(sql`select public.subscription_charge_create('start', 49::numeric, 'usd', 'usdtbsc', null, 30) as id`);
      const id = c?.id ?? "";
      await tx.execute(sql`select public.subscription_charge_attach(${id}::uuid, ${String(Date.now()) + String(Math.floor(Math.random() * 1000))}, '0xabc', 49, 'usdtbsc', 'waiting')`);
      await tx.execute(sql`select * from public.subscription_charge_apply(${id}::uuid, 'paid', 'webhook', 'finished', 49::numeric, null)`);
      return id;
    });

  beforeAll(async () => {
    await runMigrations(MIGRATOR_URL as string);
    migrator = createDb(MIGRATOR_URL as string, { max: 1 });
    app = createDb(APP_URL as string, { max: 1 });
    await dangerouslyWithoutTenant(migrator.db, async (tx) => {
      const rows = await tx
        .insert(tenants)
        .values((["ref", "good", "sameIp", "other"] as const).map((k) => ({ slug: `rf-${k.toLowerCase()}-${suffix}`, name: `Ref ${k}` })))
        .returning({ id: tenants.id, slug: tenants.slug });
      for (const r of rows) {
        const k = (["ref", "good", "sameIp", "other"] as const).find((x) => r.slug.startsWith(`rf-${x.toLowerCase()}-`));
        if (k) ids[k] = r.id;
      }
    });
    const signals = (id: string, ip: string, email: string) =>
      withTenant(app.db, id, (tx) => tx.execute(sql`select public.tenant_signup_signals_record(${id}::uuid, ${ip}::inet, ${email})`));
    await signals(ids.ref, "10.0.0.1", `ref-${suffix}@x.com`);
    await signals(ids.good, "10.0.0.2", `good-${suffix}@x.com`);
    await signals(ids.sameIp, "10.0.0.1", `same-${suffix}@x.com`);
  });

  afterAll(async () => {
    if (migrator) {
      const all = Object.values(ids).filter(Boolean);
      if (all.length) await dangerouslyWithoutTenant(migrator.db, (tx) => tx.delete(tenants).where(inArray(tenants.id, all)));
      await migrator.close();
    }
    if (app) await app.close();
  });

  it("records referrals at signup; self-referral is impossible", async () => {
    const { code } = await summary(ids.ref);
    expect(code).toMatch(/^[A-Z0-9]{8}$/);
    const rec = async (tenant: string, c: string) => {
      const [r] = await withTenant(app.db, tenant, (tx) => tx.execute<{ ok: boolean }>(sql`select public.tenant_referral_record(${tenant}::uuid, ${c}) as ok`));
      return r?.ok;
    };
    // 0094: without (or with another tenant's) context nothing is recorded.
    const [noCtx] = await app.db.execute<{ ok: boolean }>(sql`select public.tenant_referral_record(${ids.other}::uuid, ${code}) as ok`);
    expect(noCtx?.ok).toBe(false);
    const [wrongCtx] = await withTenant(app.db, ids.good, (tx) =>
      tx.execute<{ ok: boolean }>(sql`select public.tenant_referral_record(${ids.other}::uuid, ${code}) as ok`),
    );
    expect(wrongCtx?.ok).toBe(false);
    expect(await rec(ids.ref, code)).toBe(false);
    expect(await rec(ids.good, code.toLowerCase())).toBe(true);
    expect(await rec(ids.sameIp, code)).toBe(true);
    expect(await rec(ids.other, "ZZZZZZZZ")).toBe(false);
    expect((await summary(ids.ref)).pending).toBe(2);
  });

  it("rewards only on the referred tenant's first paid charge, once", async () => {
    await payMonthly(ids.good);
    await payMonthly(ids.good);
    const s = await summary(ids.ref);
    expect(s.rewarded).toBe(1);
    expect(s.credits_available).toBe(1);
  });

  it("no reward when the referred tenant shares the signup IP", async () => {
    await payMonthly(ids.sameIp);
    const s = await summary(ids.ref);
    expect(s.rejected).toBe(1);
    expect(s.credits_available).toBe(1);
  });

  it("a referral credit discounts 20% of the next monthly charge and is held by it", async () => {
    const charge = await withTenant(app.db, ids.ref, async (tx) => {
      const [r] = await tx.execute<{ id: string }>(sql`select public.subscription_charge_create_with_referral('start', 49::numeric, 'usdtbsc', null) as id`);
      const [row] = await tx.select().from(subscriptionCharges).where(sql`${subscriptionCharges.id} = ${r?.id ?? ""}`);
      return row;
    });
    expect(charge).toMatchObject({ priceAmount: "39.20", discountAmount: "9.80", referralCredits: 1 });
    expect((await summary(ids.ref)).credits_available).toBe(0);
  });
});

describe.skipIf(!hasDb)("referrals (0108): a credit is never spent twice by a charge paid after losing its hold", () => {
  let migrator: DbHandle;
  let app: DbHandle;
  const suffix = randomUUID().slice(0, 8);
  // Credit holders: `two` and `race` start with two credits, `one` with a single credit, `outsider`
  // with a credit that no other tenant's settlement may touch.
  const ids: Record<"two" | "one" | "race" | "outsider", string> = { two: "", one: "", race: "", outsider: "" };
  const seeds: string[] = [];
  let seq = 0;
  // The charge of `one` that settled with an uncovered discount.
  let flagged = "";

  const summary = (tenantId: string) => summaryOf(app, tenantId);

  /** One available credit for `owner`, as if the first charge of a referred tenant had settled. */
  const seedCredit = async (owner: string) => {
    const [t] = await dangerouslyWithoutTenant(migrator.db, (tx) =>
      tx.insert(tenants).values({ slug: `rf2-seed-${seeds.length}-${suffix}`, name: "Rf2 seed" }).returning({ id: tenants.id }),
    );
    if (!t) throw new Error("seed failed");
    seeds.push(t.id);
    await dangerouslyWithoutTenant(migrator.db, (tx) =>
      tx.execute(sql`insert into public.referral_rewards (tenant_id, referred_tenant_id) values (${owner}::uuid, ${t.id}::uuid)`),
    );
  };

  type Reward = { status: string; heldBy: string | null; consumedBy: string | null };

  /** Rewards of a tenant, oldest first. Platform table: read with the migrator role. */
  const rewards = async (tenantId: string): Promise<Reward[]> => {
    const rows = await migrator.db.execute<Reward>(
      sql`select status, held_by_charge_id as "heldBy", consumed_charge_id as "consumedBy" from public.referral_rewards where tenant_id = ${tenantId}::uuid order by created_at, id`,
    );
    return [...rows];
  };

  const charge = async (id: string) => {
    const [row] = await dangerouslyWithoutTenant(migrator.db, (tx) => tx.select().from(subscriptionCharges).where(sql`${subscriptionCharges.id} = ${id}`));
    return row;
  };

  /** Provider order id of a new invoice (digits only, unique inside this suite). */
  const orderId = () => {
    seq += 1;
    return `${Date.now()}${String(seq).padStart(3, "0")}`;
  };

  /** Pending charge discounted by one credit (20% off the `start` month), its provider invoice attached. */
  const createWithCredit = (tenantId: string) =>
    withTenant(app.db, tenantId, async (tx) => {
      const [r] = await tx.execute<{ id: string }>(sql`select public.subscription_charge_create_with_referral('start', 49::numeric, 'usdtbsc', null) as id`);
      const id = r?.id ?? "";
      await tx.execute(sql`select public.subscription_charge_attach(${id}::uuid, ${orderId()}, '0xabc', 39.2, 'usdtbsc', 'waiting')`);
      return id;
    });

  /** Applies a provider status as the worker does: `expired` drops the hold of a charge, `paid` settles it. */
  const apply = (tenantId: string, id: string, status: "expired" | "paid") =>
    withTenant(app.db, tenantId, async (tx) => {
      const [r] =
        status === "paid"
          ? await tx.execute<{ outcome: string }>(
              sql`select outcome from public.subscription_charge_apply(${id}::uuid, 'paid', 'webhook', 'finished', 39.2::numeric, null)`,
            )
          : await tx.execute<{ outcome: string }>(sql`select outcome from public.subscription_charge_apply(${id}::uuid, 'expired', null, 'expired', null, null)`);
      return r?.outcome ?? "not_found";
    });

  type ShortfallAudit = {
    tenantId: string;
    diff: { chargeId: string; creditsApplied: number; creditsConsumed: number; creditsShort: number; discountMinor: number };
  };

  /** Platform review rows (`referral.credit_shortfall`) of a charge. */
  const shortfallAudits = async (chargeId: string): Promise<ShortfallAudit[]> => {
    const rows = await migrator.db.execute<ShortfallAudit>(
      sql`select tenant_id as "tenantId", diff from public.platform_audit_events where action = 'referral.credit_shortfall' and diff->>'chargeId' = ${chargeId}`,
    );
    return [...rows];
  };

  /** Runs the paid hook again for a charge. Internal function: only the migrator can call it. */
  const replay = (chargeId: string) =>
    dangerouslyWithoutTenant(migrator.db, (tx) => tx.execute(sql`select public.subscription_charge_paid_hook_internal(${chargeId}::uuid)`));

  beforeAll(async () => {
    await runMigrations(MIGRATOR_URL as string);
    migrator = createDb(MIGRATOR_URL as string, { max: 1 });
    app = createDb(APP_URL as string, { max: 4 });
    for (const k of Object.keys(ids) as (keyof typeof ids)[]) {
      const [t] = await dangerouslyWithoutTenant(migrator.db, (tx) =>
        tx.insert(tenants).values({ slug: `rf2-${k}-${suffix}`, name: `Rf2 ${k}` }).returning({ id: tenants.id }),
      );
      if (!t) throw new Error("seed failed");
      ids[k] = t.id;
    }
    for (const owner of [ids.two, ids.two, ids.one, ids.outsider, ids.race, ids.race]) await seedCredit(owner);
  });

  afterAll(async () => {
    if (migrator) {
      const all = [...Object.values(ids), ...seeds].filter(Boolean);
      if (all.length) await dangerouslyWithoutTenant(migrator.db, (tx) => tx.delete(tenants).where(inArray(tenants.id, all)));
      await migrator.close();
    }
    if (app) await app.close();
  });

  it("A expired, B holds the same credits, both are paid: each discount consumes its own credits", async () => {
    // A charge holds every free credit of the tenant (up to 5): here both.
    const a = await createWithCredit(ids.two);
    expect(await apply(ids.two, a, "expired")).toBe("expired");
    const b = await createWithCredit(ids.two);
    // The hold of the expired charge is free again: the new charge took both credits.
    expect((await rewards(ids.two)).map((r) => r.heldBy)).toEqual([b, b]);
    // Two credits earned later, held by nobody.
    await seedCredit(ids.two);
    await seedCredit(ids.two);

    expect(await apply(ids.two, a, "paid")).toBe("paid");
    expect(await charge(a)).toMatchObject({ status: "paid", referralCredits: 2, referralCreditShortfall: 0 });
    // Paid after losing its hold, A consumes the credits nobody holds before touching B's.
    expect(await rewards(ids.two)).toEqual([
      { status: "available", heldBy: b, consumedBy: null },
      { status: "available", heldBy: b, consumedBy: null },
      { status: "consumed", heldBy: a, consumedBy: a },
      { status: "consumed", heldBy: a, consumedBy: a },
    ]);

    expect(await apply(ids.two, b, "paid")).toBe("paid");
    // B still has its own hold: 4 credits for 4 credits of discount, nothing flagged.
    expect(await charge(b)).toMatchObject({ status: "paid", referralCredits: 2, referralCreditShortfall: 0 });
    expect((await rewards(ids.two)).map((r) => r.consumedBy)).toEqual([b, b, a, a]);
    expect(await summary(ids.two)).toMatchObject({ credits_available: 0, credits_used: 4 });
    expect(await shortfallAudits(a)).toHaveLength(0);
    expect(await shortfallAudits(b)).toHaveLength(0);
  });

  it("A expired, B holds the only credit, both are paid: the late one still settles and is flagged", async () => {
    const a = await createWithCredit(ids.one);
    expect(await apply(ids.one, a, "expired")).toBe("expired");
    const b = await createWithCredit(ids.one);
    expect(await apply(ids.one, b, "paid")).toBe("paid");
    expect(await apply(ids.one, a, "paid")).toBe("paid");
    flagged = a;

    // The money arrived at the discounted price: the period is granted, the settlement never fails.
    expect(await charge(a)).toMatchObject({ status: "paid", verifiedBy: "webhook", referralCredits: 1, referralCreditShortfall: 1 });
    const payments = await dangerouslyWithoutTenant(migrator.db, (tx) => tx.select().from(subscriptionPayments).where(eq(subscriptionPayments.chargeId, a)));
    expect(payments).toHaveLength(1);
    expect(await charge(b)).toMatchObject({ referralCreditShortfall: 0 });
    expect(await rewards(ids.one)).toEqual([{ status: "consumed", heldBy: b, consumedBy: b }]);
    // One credit consumed for two discounts: the uncovered one is on record for the platform.
    expect(await shortfallAudits(a)).toEqual([
      { tenantId: ids.one, diff: { chargeId: a, creditsApplied: 1, creditsConsumed: 0, creditsShort: 1, discountMinor: 980 } },
    ]);
    expect(await shortfallAudits(b)).toHaveLength(0);
  });

  it("the review flag is invisible to other tenants and read-only for the app role", async () => {
    const seen = (tenantId: string) =>
      withTenant(app.db, tenantId, (tx) => tx.select().from(subscriptionCharges).where(sql`${subscriptionCharges.id} = ${flagged}`));
    // The tenant sees its own flagged charge; another tenant does not see it at all.
    expect((await seen(ids.one))[0]).toMatchObject({ tenantId: ids.one, referralCreditShortfall: 1 });
    expect(await seen(ids.two)).toHaveLength(0);
    // A short settlement never consumes another tenant's credit.
    expect(await rewards(ids.outsider)).toEqual([{ status: "available", heldBy: null, consumedBy: null }]);
    expect(await summary(ids.outsider)).toMatchObject({ credits_available: 1, credits_used: 0 });
    // subscription_charges stays read-only for the app role: the tenant cannot clear the flag.
    await expect(
      withTenant(app.db, ids.one, (tx) => tx.update(subscriptionCharges).set({ referralCreditShortfall: 0 }).where(sql`${subscriptionCharges.id} = ${flagged}`)),
    ).rejects.toThrow();
    expect(await charge(flagged)).toMatchObject({ referralCreditShortfall: 1 });
  });

  it("a charge paid with its own hold consumes exactly that credit, and a replay consumes nothing more", async () => {
    await seedCredit(ids.two);
    const single = await createWithCredit(ids.two);
    const newest = async () => (await rewards(ids.two)).at(-1);
    expect(await newest()).toMatchObject({ status: "available", heldBy: single, consumedBy: null });

    expect(await apply(ids.two, single, "paid")).toBe("paid");
    expect(await charge(single)).toMatchObject({ status: "paid", referralCredits: 1, referralCreditShortfall: 0 });
    expect(await newest()).toMatchObject({ status: "consumed", heldBy: single, consumedBy: single });
    expect(await shortfallAudits(single)).toHaveLength(0);

    // The hook stays idempotent like the coupon redemption: a replay takes no newer credit and
    // never flags an already settled charge a second time.
    await seedCredit(ids.two);
    await replay(single);
    await replay(flagged);
    expect(await newest()).toMatchObject({ status: "available", heldBy: null, consumedBy: null });
    expect(await shortfallAudits(flagged)).toHaveLength(1);
    expect(await summary(ids.two)).toMatchObject({ credits_available: 1, credits_used: 5 });
  });

  it("two charges that lost and re-took the same credits settle concurrently", async () => {
    const a = await createWithCredit(ids.race);
    expect(await apply(ids.race, a, "expired")).toBe("expired");
    const b = await createWithCredit(ids.race);
    // Enough unheld credits for A whichever settlement runs first.
    await seedCredit(ids.race);
    await seedCredit(ids.race);
    expect(await Promise.all([apply(ids.race, a, "paid"), apply(ids.race, b, "paid")])).toEqual(["paid", "paid"]);
    expect((await Promise.all([charge(a), charge(b)])).map((c) => c?.referralCreditShortfall)).toEqual([0, 0]);
    const rows = await rewards(ids.race);
    expect(rows.map((r) => r.status)).toEqual(["consumed", "consumed", "consumed", "consumed"]);
    expect(rows.filter((r) => r.consumedBy === a)).toHaveLength(2);
    expect(rows.filter((r) => r.consumedBy === b)).toHaveLength(2);
    expect(await summary(ids.race)).toMatchObject({ credits_available: 0, credits_used: 4 });
    expect(await shortfallAudits(a)).toHaveLength(0);
    expect(await shortfallAudits(b)).toHaveLength(0);
  });
});
