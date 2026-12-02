-- Referral credits spent twice (docs/auditoria-2026-12, finding PAG-01).
-- 0072 frees a credit when the charge holding it stops being `pending` or turns 24 h old, and the
-- next charge holds it again. The paid hook consumed only `held_by_charge_id = charge`, so a charge
-- paid after losing its hold (an expired or failed charge can still settle as paid) kept its
-- discount without consuming anything: the same credit discounted two months.
-- The hook now consumes the `referral_credits` the charge applied: its own hold first, then the
-- tenant's credits nobody holds, and only then credits another charge holds (that charge will be
-- flagged when it settles), oldest first within each group.
-- The money was received at the discounted price, so the settlement NEVER fails: credits that could
-- not be consumed are counted on the charge (`referral_credit_shortfall`, like
-- `coupon_redemptions.over_cap` in 0093) and audited as `referral.credit_shortfall`.

ALTER TABLE public."subscription_charges" ADD COLUMN "referral_credit_shortfall" integer NOT NULL DEFAULT 0;--> statement-breakpoint

-- Same as 0093 plus the referral credits re-check under their row locks.
-- Lock order: the coupon row, then the available credits of the tenant oldest first (created_at,
-- id), the order in which 0072 takes them. The charge row itself is already locked by the caller.
CREATE OR REPLACE FUNCTION public."subscription_charge_paid_hook_internal"(p_charge uuid)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  s public."subscription_charges"%ROWTYPE;
  v_max integer;
  v_code text;
  v_used integer;
  v_over boolean := false;
  v_count integer;
  -- Not `r`: the coupon query uses it as a table alias, and plpgsql reads `r."column"` as a field
  -- of a like-named variable.
  rec record;
  v_held uuid[] := '{}';
  v_free uuid[] := '{}';
  v_taken uuid[] := '{}';
  v_ids uuid[];
  v_short integer;
BEGIN
  SELECT * INTO s FROM public."subscription_charges" x WHERE x."id" = p_charge;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  IF s."coupon_id" IS NOT NULL THEN
    SELECT c."max_redemptions", c."code" INTO v_max, v_code FROM public."coupons" c WHERE c."id" = s."coupon_id" FOR UPDATE;
    IF v_max IS NOT NULL THEN
      SELECT pg_catalog.count(*)::integer INTO v_used FROM public."coupon_redemptions" r
      WHERE r."coupon_id" = s."coupon_id" AND r."charge_id" <> s."id";
      v_over := v_used >= v_max;
    END IF;
    INSERT INTO public."coupon_redemptions" ("tenant_id", "coupon_id", "charge_id", "discount_amount", "over_cap")
    VALUES (s."tenant_id", s."coupon_id", s."id", s."discount_amount", v_over)
    ON CONFLICT ("charge_id") DO NOTHING;
    GET DIAGNOSTICS v_count = ROW_COUNT;
    IF v_over AND v_count > 0 THEN
      INSERT INTO public."platform_audit_events" ("actor_id", "action", "tenant_id", "diff")
      VALUES (NULL, 'coupon.redemption_over_cap', s."tenant_id", pg_catalog.jsonb_build_object(
        'couponId', s."coupon_id", 'code', v_code, 'chargeId', s."id", 'maxRedemptions', v_max, 'redeemedBefore', v_used,
        'discountAmount', s."discount_amount"::text));
    END IF;
  END IF;
  IF s."referral_credits" > 0 THEN
    -- The callers settle a charge once; a replay must not consume the tenant's newer credits.
    IF s."referral_credit_shortfall" = 0
       AND NOT EXISTS (SELECT 1 FROM public."referral_rewards" w WHERE w."consumed_charge_id" = s."id") THEN
      -- v_held: credits this charge still holds; v_free: credits nobody holds; v_taken: credits
      -- another charge holds, used last. All rows are locked in one pass, oldest first.
      FOR rec IN
        SELECT w."id", w."held_by_charge_id" AS holder
        FROM public."referral_rewards" w
        WHERE w."tenant_id" = s."tenant_id" AND w."status" = 'available'
        ORDER BY w."created_at", w."id"
        FOR UPDATE
      LOOP
        IF rec.holder = s."id" THEN
          v_held := v_held || rec."id";
        ELSIF rec.holder IS NULL THEN
          v_free := v_free || rec."id";
        ELSE
          v_taken := v_taken || rec."id";
        END IF;
      END LOOP;
      v_ids := (v_held || v_free || v_taken)[1:s."referral_credits"];
      UPDATE public."referral_rewards" w
      SET "status" = 'consumed', "consumed_charge_id" = s."id", "held_by_charge_id" = s."id", "updated_at" = pg_catalog.now()
      WHERE w."id" = ANY (v_ids);
      v_short := s."referral_credits" - coalesce(pg_catalog.cardinality(v_ids), 0);
      IF v_short > 0 THEN
        UPDATE public."subscription_charges" x
        SET "referral_credit_shortfall" = v_short, "updated_at" = pg_catalog.now()
        WHERE x."id" = s."id";
        INSERT INTO public."platform_audit_events" ("actor_id", "action", "tenant_id", "diff")
        VALUES (NULL, 'referral.credit_shortfall', s."tenant_id", pg_catalog.jsonb_build_object(
          'chargeId', s."id", 'creditsApplied', s."referral_credits", 'creditsConsumed', s."referral_credits" - v_short,
          'creditsShort', v_short, 'discountMinor', pg_catalog.trunc(s."discount_amount" * 100)::bigint));
      END IF;
    END IF;
  END IF;
  IF s."verified_by" IN ('webhook', 'reconciliation') THEN
    PERFORM public."referral_decide_internal"(s."tenant_id", s."id");
  END IF;
END
$fn$;--> statement-breakpoint

REVOKE ALL ON FUNCTION public."subscription_charge_paid_hook_internal"(uuid) FROM PUBLIC;--> statement-breakpoint
