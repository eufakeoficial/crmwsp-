import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type DbHandle } from "../client.js";
import { runMigrations } from "../migrate.js";

const MIGRATOR_URL = process.env.DATABASE_URL_MIGRATOR;
const hasDb = Boolean(MIGRATOR_URL);

const TABLES = ["tenant_referral_codes", "tenant_referrals", "referral_rewards"];

/**
 * Same defect as coupons (0103) and trial_claims (0097): 0072 forces RLS on the referral tables but
 * never created a policy, so the table owner (which runs the SECURITY DEFINER referral functions)
 * could neither read nor write them under a non-superuser migrator. This is checked against the
 * catalog so it fails even when the local migrator role is a superuser that bypasses RLS.
 */
describe.skipIf(!hasDb)("referrals owner policy (0105)", () => {
  let migrator: DbHandle;

  beforeAll(async () => {
    await runMigrations(MIGRATOR_URL as string);
    migrator = createDb(MIGRATOR_URL as string, { max: 1 });
  });

  afterAll(async () => {
    await migrator?.close();
  });

  it.each(TABLES)("keeps FORCE RLS and grants the table owner an ALL policy on %s", async (table) => {
    const rows = await migrator.db.execute<{ force: boolean; owner_policy: boolean }>(sql`
      select c.relforcerowsecurity as force,
             exists (
               select 1 from pg_policies p
               where p.schemaname = 'public' and p.tablename = ${table} and p.cmd = 'ALL'
                 and pg_get_userbyid(c.relowner) = any (p.roles)
                 and p.qual = 'true' and p.with_check = 'true'
             ) as owner_policy
      from pg_class c where c.oid = to_regclass(${"public." + table})`);
    expect(rows[0]).toEqual({ force: true, owner_policy: true });
  });

  it("every table with forced row security has at least one policy", async () => {
    const rows = await migrator.db.execute<{ table: string }>(sql`
      select c.relname as table
      from pg_class c
      where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p') and c.relforcerowsecurity
        and not exists (select 1 from pg_policies p where p.schemaname = 'public' and p.tablename = c.relname)
      order by c.relname`);
    expect(rows.map((r) => r.table)).toEqual([]);
  });
});
