import { type PublicQuote, quoteStatusSchema } from "@crmwsp/contracts";
import { ApiError } from "../../../lib/api";
import { CURRENCY_LOCALES } from "../../../lib/format";

/** What the customer can do with a loaded quote. */
export type Availability = "acceptable" | "accepted" | "expired" | "unavailable";

/** Why the quote could not be loaded. */
export type LoadFailure = { kind: "not-found" } | { kind: "rate-limited" } | { kind: "error" };

/** A failed accept request the customer can retry; the quote stays on screen. */
export type AcceptError = "rate-limited" | "error";

export type PublicQuoteState =
  | { status: "loading" }
  | { status: "failed"; failure: LoadFailure }
  | {
      status: "ready";
      quote: PublicQuote;
      availability: Availability;
      /** The accept request is in flight. */
      accepting: boolean;
      acceptError: AcceptError | null;
    }
  | { status: "accepted"; quote: PublicQuote };

const FAILURE_TEXT: Record<LoadFailure["kind"], { title: string; text: string }> = {
  "not-found": {
    title: "No encontramos este presupuesto",
    text: "El enlace está incompleto o el presupuesto ya no está disponible. Pide uno nuevo a quien te lo envió.",
  },
  "rate-limited": {
    title: "Demasiadas consultas",
    text: "Se hicieron muchas consultas en poco tiempo. Espera un minuto y vuelve a intentarlo.",
  },
  error: {
    title: "No pudimos cargar el presupuesto",
    text: "Comprueba tu conexión a internet y vuelve a intentarlo.",
  },
};

const ACCEPT_ERROR_TEXT: Record<AcceptError, string> = {
  "rate-limited": "Demasiados intentos. Espera un minuto y vuelve a intentarlo.",
  error: "No pudimos confirmar tu aceptación. Vuelve a intentarlo.",
};

/** Customer-facing copy. Each title is also what the live region announces. */
export const COPY = {
  loading: "Cargando presupuesto…",
  loaded: "Presupuesto cargado.",
  failure: FAILURE_TEXT,
  accepted: "Presupuesto aceptado",
  alreadyAccepted: "Presupuesto ya aceptado",
  expired: "Presupuesto vencido",
  unavailable: "Presupuesto no disponible",
  acceptError: ACCEPT_ERROR_TEXT,
} as const;

const AVAILABILITY_MESSAGE: Record<Availability, string> = {
  acceptable: COPY.loaded,
  accepted: COPY.alreadyAccepted,
  expired: COPY.expired,
  unavailable: COPY.unavailable,
};

/** Announcement for the live region. Empty when focus moves to the visible message instead. */
export function statusMessage(state: PublicQuoteState): string {
  switch (state.status) {
    case "loading":
      return COPY.loading;
    case "failed":
      return FAILURE_TEXT[state.failure.kind].title;
    case "ready":
      return AVAILABILITY_MESSAGE[state.availability];
    default:
      return "";
  }
}

/** ADR 0010: only a `sent` quote that is still valid can be accepted; `canAccept` is the server's verdict. */
export function availabilityOf(quote: PublicQuote): Availability {
  switch (quote.status) {
    case "accepted":
      return "accepted";
    case "sent":
      return quote.canAccept ? "acceptable" : "expired";
    case "expired":
      return "expired";
    default:
      return "unavailable";
  }
}

const localeOf = (currency: string): string => CURRENCY_LOCALES[currency] ?? "es";

/** Quantity in thousandths ("1,5"), with the separators of the quote's currency. */
export function formatQuantity(quantityMilli: number, currency: string): string {
  return new Intl.NumberFormat(localeOf(currency), { maximumFractionDigits: 3 }).format(quantityMilli / 1000);
}

/** Line discount in basis points (500 -> "5 %"). */
export function formatDiscount(discountBp: number, currency: string): string {
  return new Intl.NumberFormat(localeOf(currency), { style: "percent", maximumFractionDigits: 2 }).format(discountBp / 10_000);
}

/** Only the API's own JSON 404 means "unknown token": a 404 answered by anything else is a generic error. */
export function loadFailureOf(err: unknown): LoadFailure {
  if (err instanceof ApiError && err.code === "NOT_FOUND") return { kind: "not-found" };
  if (err instanceof ApiError && err.status === 429) return { kind: "rate-limited" };
  return { kind: "error" };
}

/** `details.reason` of the API's 409: `expired`, or the quote's current status. */
function conflictReason(err: unknown): string | null {
  if (!(err instanceof ApiError) || err.status !== 409 || typeof err.details !== "object" || err.details === null) return null;
  const { reason } = err.details as { reason?: unknown };
  return typeof reason === "string" ? reason : null;
}

const retryable = (quote: PublicQuote, acceptError: AcceptError): PublicQuoteState => ({
  status: "ready",
  quote,
  availability: availabilityOf(quote),
  accepting: false,
  acceptError,
});

/** The accept request failed: the API says why the quote is no longer acceptable, or the customer can retry. */
function afterFailedAccept(quote: PublicQuote, err: unknown): PublicQuoteState {
  if (err instanceof ApiError && err.code === "NOT_FOUND") return { status: "failed", failure: { kind: "not-found" } };
  if (err instanceof ApiError && err.status === 429) return retryable(quote, "rate-limited");
  const reason = quoteStatusSchema.safeParse(conflictReason(err));
  if (reason.success) {
    const updated = { ...quote, status: reason.data };
    return { status: "ready", quote: updated, availability: availabilityOf(updated), accepting: false, acceptError: null };
  }
  return retryable(quote, "error");
}

export interface PublicQuoteEndpoints {
  view(token: string): Promise<PublicQuote>;
  accept(token: string): Promise<PublicQuote>;
}

export interface PublicQuotePage {
  /** GET; repeated by the retry button and ignored while a request is running. */
  load(): Promise<void>;
  /** POST; only for an acceptable quote, never while a request is running, so a double tap sends one. */
  accept(): Promise<void>;
}

/** State of the public quote page, kept outside React so every transition is unit-tested. */
export function createPublicQuotePage(
  endpoints: PublicQuoteEndpoints,
  token: string,
  notify: (state: PublicQuoteState) => void,
): PublicQuotePage {
  let state: PublicQuoteState = { status: "loading" };
  let inFlight: "load" | "accept" | null = null;
  const set = (next: PublicQuoteState): void => {
    state = next;
    notify(next);
  };

  return {
    async load() {
      if (inFlight) return;
      inFlight = "load";
      if (state.status !== "loading") set({ status: "loading" });
      try {
        const quote = await endpoints.view(token);
        set({ status: "ready", quote, availability: availabilityOf(quote), accepting: false, acceptError: null });
      } catch (err) {
        set({ status: "failed", failure: loadFailureOf(err) });
      } finally {
        inFlight = null;
      }
    },
    async accept() {
      const current = state;
      if (inFlight || current.status !== "ready" || current.availability !== "acceptable") return;
      inFlight = "accept";
      set({ ...current, accepting: true, acceptError: null });
      try {
        const quote = await endpoints.accept(token);
        // Idempotent endpoint: anything but an accepted quote is not a confirmation.
        set(quote.status === "accepted" ? { status: "accepted", quote } : retryable(current.quote, "error"));
      } catch (err) {
        set(afterFailedAccept(current.quote, err));
      } finally {
        inFlight = null;
      }
    },
  };
}
