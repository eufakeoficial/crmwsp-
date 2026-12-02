import type { PublicQuote } from "@crmwsp/contracts";
import { describe, expect, it, vi } from "vitest";
import { ApiError } from "../../../lib/api";
import {
  COPY,
  availabilityOf,
  createPublicQuotePage,
  formatDiscount,
  formatQuantity,
  statusMessage,
  type AcceptError,
  type Availability,
  type PublicQuoteState,
} from "./public-quote";

const TOKEN = `11111111-1111-4111-8111-111111111111.${"s".repeat(43)}`;

const BASE: PublicQuote = {
  number: "P-0042",
  status: "sent",
  seller: "Estudio Norte",
  currency: "EUR",
  items: [{ description: "Diseño de logo", quantityMilli: 1500, unit: "h", unitPriceMinor: 10000, discountBp: 500, lineTotalMinor: 14250 }],
  subtotalMinor: 15000,
  discountMinor: 750,
  taxMinor: 2850,
  totalMinor: 17100,
  validUntil: "2026-12-31T23:59:59.000Z",
  notes: null,
  terms: null,
  canAccept: true,
};
const quote = (over: Partial<PublicQuote> = {}): PublicQuote => ({ ...BASE, ...over });
const accepted = (): PublicQuote => quote({ status: "accepted", canAccept: false });

/** A promise the test settles by hand, to hold a request open. */
function controlled<T>(): { promise: Promise<T>; resolve(value: T): void } {
  const settle = vi.fn<(value: T) => void>();
  const promise = new Promise<T>((resolve) => settle.mockImplementation(resolve));
  return { promise, resolve: settle };
}

function setup() {
  const view = vi.fn<(token: string) => Promise<PublicQuote>>();
  const accept = vi.fn<(token: string) => Promise<PublicQuote>>();
  const states: PublicQuoteState[] = [];
  const page = createPublicQuotePage({ view, accept }, TOKEN, (state) => states.push(state));
  return { view, accept, states, page, last: (): PublicQuoteState => states.at(-1)! };
}

describe("availabilityOf", () => {
  it("accepts only a sent quote the server still says is valid (ADR 0010)", () => {
    expect(availabilityOf(quote())).toBe("acceptable");
    expect(availabilityOf(quote({ canAccept: false }))).toBe("expired");
    expect(availabilityOf(quote({ status: "expired" }))).toBe("expired");
    expect(availabilityOf(quote({ status: "accepted" }))).toBe("accepted");
    for (const status of ["draft", "pending_approval", "approved", "rejected", "cancelled"] as const) {
      expect(availabilityOf(quote({ status, canAccept: false }))).toBe("unavailable");
    }
  });
});

describe("quantity and discount formatting", () => {
  it("shows thousandths with the separators of the quote currency", () => {
    expect(formatQuantity(1000, "EUR")).toBe("1");
    expect(formatQuantity(1500, "EUR")).toMatch(/^1\D5$/);
    expect(formatQuantity(250, "EUR")).toMatch(/^0\D25$/);
    expect(formatQuantity(1_500_000, "USD")).toBe("1,500");
  });

  it("shows basis points as a percentage", () => {
    expect(formatDiscount(500, "EUR")).toMatch(/^5\D?%$/);
    expect(formatDiscount(1250, "EUR")).toMatch(/^12\D5\D?%$/);
  });
});

describe("createPublicQuotePage", () => {
  it("loads with a GET and derives what the customer can do", async () => {
    const t = setup();
    t.view.mockResolvedValue(quote());
    await t.page.load();
    expect(t.view).toHaveBeenCalledTimes(1);
    expect(t.view).toHaveBeenCalledWith(TOKEN);
    expect(t.accept).not.toHaveBeenCalled();
    // The page starts in "loading", so the first load only notifies its outcome.
    expect(t.states.map((s) => s.status)).toEqual(["ready"]);
    expect(t.last()).toMatchObject({ status: "ready", availability: "acceptable", accepting: false, acceptError: null });
  });

  it("tells an unknown token, a rate limit and any other failure apart", async () => {
    const t = setup();
    t.view.mockRejectedValueOnce(new ApiError("NOT_FOUND", "Not found", 404));
    await t.page.load();
    expect(t.last()).toEqual({ status: "failed", failure: { kind: "not-found" } });

    t.view.mockRejectedValueOnce(new ApiError("RATE_LIMITED", "Too many requests", 429));
    await t.page.load();
    expect(t.last()).toEqual({ status: "failed", failure: { kind: "rate-limited" } });

    // A 404 that is not the API's own JSON answer (proxy, wrong rewrite) must not read as "unknown token".
    const generic = [
      new ApiError("INTERNAL_ERROR", "Request failed with status 404", 404),
      new ApiError("NETWORK_ERROR", "Network request failed", 0),
      new Error("boom"),
    ];
    for (const err of generic) {
      t.view.mockRejectedValueOnce(err);
      await t.page.load();
      expect(t.last()).toEqual({ status: "failed", failure: { kind: "error" } });
    }
  });

  it("retries after a failure", async () => {
    const t = setup();
    t.view.mockRejectedValueOnce(new ApiError("NETWORK_ERROR", "Network request failed", 0));
    t.view.mockResolvedValueOnce(quote());
    await t.page.load();
    await t.page.load();
    expect(t.states.map((s) => s.status)).toEqual(["failed", "loading", "ready"]);
  });

  it("ignores overlapping loads (React strict mode runs the effect twice)", async () => {
    const t = setup();
    const pending = controlled<PublicQuote>();
    t.view.mockReturnValueOnce(pending.promise);
    const first = t.page.load();
    void t.page.load();
    expect(t.view).toHaveBeenCalledTimes(1);
    pending.resolve(quote());
    await first;
    expect(t.last().status).toBe("ready");
  });

  it("never accepts before the quote is loaded", async () => {
    const t = setup();
    await t.page.accept();
    expect(t.accept).not.toHaveBeenCalled();
  });

  it("offers no way to accept a quote the server says is not acceptable", async () => {
    const notAcceptable: Partial<PublicQuote>[] = [{ status: "accepted" }, { canAccept: false }, { status: "cancelled", canAccept: false }];
    for (const over of notAcceptable) {
      const t = setup();
      t.view.mockResolvedValue(quote(over));
      await t.page.load();
      await t.page.accept();
      expect(t.accept).not.toHaveBeenCalled();
    }
  });

  it("sends one accept request for a double click", async () => {
    const t = setup();
    const pending = controlled<PublicQuote>();
    t.view.mockResolvedValue(quote());
    t.accept.mockReturnValueOnce(pending.promise);
    await t.page.load();
    const first = t.page.accept();
    void t.page.accept();
    void t.page.accept();
    expect(t.accept).toHaveBeenCalledTimes(1);
    expect(t.accept).toHaveBeenCalledWith(TOKEN);
    expect(t.last()).toMatchObject({ status: "ready", accepting: true });

    pending.resolve(accepted());
    await first;
    expect(t.last()).toEqual({ status: "accepted", quote: accepted() });
    // Accepted: a further click does nothing.
    await t.page.accept();
    expect(t.accept).toHaveBeenCalledTimes(1);
  });

  it("shows why the quote can no longer be accepted (409) and keeps it on screen", async () => {
    const cases: { reason: string; availability: Availability }[] = [
      { reason: "expired", availability: "expired" },
      { reason: "cancelled", availability: "unavailable" },
      { reason: "accepted", availability: "accepted" },
    ];
    for (const { reason, availability } of cases) {
      const t = setup();
      t.view.mockResolvedValue(quote());
      t.accept.mockRejectedValueOnce(new ApiError("CONFLICT", "This quote can no longer be accepted", 409, { reason }));
      await t.page.load();
      await t.page.accept();
      expect(t.last()).toMatchObject({ status: "ready", availability, accepting: false, acceptError: null });
      await t.page.accept();
      expect(t.accept).toHaveBeenCalledTimes(1);
    }
  });

  it("keeps the accept button after a failed request so the customer can retry", async () => {
    const t = setup();
    const failures: [unknown, AcceptError][] = [
      [new ApiError("RATE_LIMITED", "Too many requests", 429), "rate-limited"],
      [new ApiError("NETWORK_ERROR", "Network request failed", 0), "error"],
      // A 409 without a quote status as reason, or a non-JSON proxy answer.
      [new ApiError("CONFLICT", "Conflict", 409), "error"],
      [new ApiError("INTERNAL_ERROR", "Request failed with status 503", 503), "error"],
    ];
    t.view.mockResolvedValue(quote());
    await t.page.load();
    for (const [err, acceptError] of failures) {
      t.accept.mockRejectedValueOnce(err);
      await t.page.accept();
      expect(t.last()).toMatchObject({ status: "ready", availability: "acceptable", accepting: false, acceptError });
    }
    // Accepting is idempotent on the API, so the retry is safe.
    t.accept.mockResolvedValueOnce(accepted());
    await t.page.accept();
    expect(t.last().status).toBe("accepted");
  });

  it("does not report success unless the API answered with an accepted quote", async () => {
    const t = setup();
    t.view.mockResolvedValue(quote());
    t.accept.mockResolvedValueOnce(quote());
    await t.page.load();
    await t.page.accept();
    expect(t.last()).toMatchObject({ status: "ready", availability: "acceptable", acceptError: "error" });
  });

  it("shows not found when the quote disappears between the load and the accept", async () => {
    const t = setup();
    t.view.mockResolvedValue(quote());
    t.accept.mockRejectedValueOnce(new ApiError("NOT_FOUND", "Not found", 404));
    await t.page.load();
    await t.page.accept();
    expect(t.last()).toEqual({ status: "failed", failure: { kind: "not-found" } });
  });
});

describe("statusMessage", () => {
  it("announces the title of every state, except the acceptance that receives focus", () => {
    const ready = (availability: Availability): PublicQuoteState => ({ status: "ready", quote: quote(), availability, accepting: false, acceptError: null });
    expect(statusMessage({ status: "loading" })).toBe(COPY.loading);
    expect(statusMessage({ status: "failed", failure: { kind: "not-found" } })).toBe(COPY.failure["not-found"].title);
    expect(statusMessage({ status: "failed", failure: { kind: "rate-limited" } })).toBe(COPY.failure["rate-limited"].title);
    expect(statusMessage({ status: "failed", failure: { kind: "error" } })).toBe(COPY.failure.error.title);
    expect(statusMessage(ready("acceptable"))).toBe(COPY.loaded);
    expect(statusMessage(ready("accepted"))).toBe(COPY.alreadyAccepted);
    expect(statusMessage(ready("expired"))).toBe(COPY.expired);
    expect(statusMessage(ready("unavailable"))).toBe(COPY.unavailable);
    expect(statusMessage({ status: "accepted", quote: accepted() })).toBe("");
  });
});
