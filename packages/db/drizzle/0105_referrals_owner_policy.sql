-- 0072 enabled and FORCED row level security on the referral tables but never created a policy for them.
-- Under FORCE, the table owner is subject to RLS as well, so the SECURITY DEFINER functions that run as
-- that owner (tenant_referral_code/record/summary, referral_decide_internal, email_recent_referral_rewards,
-- ...) were denied: every INSERT failed with 42501 and every SELECT returned zero rows. Same owner-only
-- "system_owner" policy that 0097 and 0103 gave trial_claims and coupons. The runtime role still has no
-- direct table privileges; it only reaches these tables through those functions.
DO $$
DECLARE
  t text;
  v_owner text;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'crmwsp_app')
     AND pg_has_role('crmwsp_app', current_user, 'MEMBER') THEN
    RAISE EXCEPTION 'crmwsp_app must not be a member of the migrator role %', current_user;
  END IF;
  FOREACH t IN ARRAY ARRAY['tenant_referral_codes', 'tenant_referrals', 'referral_rewards']
  LOOP
    SELECT pg_get_userbyid(c.relowner) INTO v_owner
    FROM pg_class c WHERE c.oid = format('public.%I', t)::regclass;
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = t AND policyname = 'system_owner') THEN
      EXECUTE format('CREATE POLICY "system_owner" ON public.%I AS PERMISSIVE FOR ALL TO %I USING (true) WITH CHECK (true)', t, v_owner);
    END IF;
  END LOOP;
END
$$;
