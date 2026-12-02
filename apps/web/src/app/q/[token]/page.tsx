"use client";

import type { PublicQuote } from "@crmwsp/contracts";
import { AlertCircle, AlertTriangle, CircleCheck, CircleSlash, Clock, Search, type LucideIcon } from "lucide-react";
import { useParams } from "next/navigation";
import { type RefObject, useEffect, useRef, useState } from "react";
import { Alert, Button, Card, Spinner, StatusCard, SuccessCard } from "@/components/ui";
import { cn } from "@/lib/cn";
import { formatDate, formatMoneyMinor } from "@/lib/format";
import { publicQuoteApi } from "./public-quote-api";
import {
  COPY,
  type Availability,
  type LoadFailure,
  type PublicQuoteState,
  createPublicQuotePage,
  formatDiscount,
  formatQuantity,
  statusMessage,
} from "./public-quote";

const FAILURE_ICON: Record<LoadFailure["kind"], LucideIcon> = {
  "not-found": Search,
  "rate-limited": AlertTriangle,
  error: AlertCircle,
};
const TITLE = "m-0 text-[clamp(26px,3vw,32px)] leading-[1.15] font-extrabold tracking-[-0.02em]";

/** `/q/<token>`: the quote a business sent by WhatsApp, and its accept button (ADR 0010). */
export default function PublicQuotePage() {
  const params = useParams<{ token: string }>();
  // Read once, then strip it from the address bar/history so it cannot leak (screenshots, history,
  // Referer) nor reach the trackers of the root layout, which read window.location.
  const [token] = useState(() => String(params.token ?? ""));
  const [state, setState] = useState<PublicQuoteState>({ status: "loading" });
  const [page] = useState(() => createPublicQuotePage(publicQuoteApi, token, setState));
  const confirmation = useRef<HTMLHeadingElement>(null);

  // GET only. Link previewers fetch this page without running JavaScript, so nothing here can
  // accept on their behalf; and it runs before the trackers mounted by the root layout read the URL.
  useEffect(() => {
    if (token && window.location.pathname !== "/q") window.history.replaceState(null, "", "/q");
    void page.load();
  }, [page, token]);

  // The accept button unmounts on success: send focus (and screen readers) to the confirmation.
  useEffect(() => {
    if (state.status === "accepted") confirmation.current?.focus();
  }, [state.status]);

  const shown =
    state.status === "accepted"
      ? { quote: state.quote, availability: "accepted" as const, acceptedNow: true }
      : state.status === "ready"
        ? { quote: state.quote, availability: state.availability, acceptedNow: false }
        : null;

  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-[680px] flex-col gap-3 p-3 sm:p-6">
      <p role="status" className="sr-only">
        {statusMessage(state)}
      </p>
      {state.status === "loading" ? <Loading /> : null}
      {state.status === "failed" ? <Failure failure={state.failure} onRetry={() => void page.load()} /> : null}
      {shown ? <QuoteDocument {...shown} confirmationRef={confirmation} /> : null}
      {state.status === "ready" && state.availability === "acceptable" ? (
        <Card>
          <Button variant="accent" size="lg" className="w-full" disabled={state.accepting} onClick={() => void page.accept()}>
            {state.accepting ? "Aceptando…" : "Aceptar presupuesto"}
          </Button>
          <p className="mt-3 mb-0 text-center text-sm text-muted">Al aceptar confirmas que estás de acuerdo con este presupuesto.</p>
          <div className="mt-4">
            <Alert>{state.acceptError ? COPY.acceptError[state.acceptError] : null}</Alert>
          </div>
        </Card>
      ) : null}
    </main>
  );
}

function Loading() {
  return (
    <Card>
      <h1 className={TITLE}>Presupuesto</h1>
      <p aria-busy="true" className="mt-4 mb-0 flex items-center gap-2 text-sm text-muted">
        <Spinner />
        {COPY.loading}
      </p>
    </Card>
  );
}

function Failure({ failure, onRetry }: { failure: LoadFailure; onRetry: () => void }) {
  const { title, text } = COPY.failure[failure.kind];
  const Icon = FAILURE_ICON[failure.kind];
  return (
    <Card>
      <span className="grid size-11 place-items-center rounded-xl bg-paper">
        <Icon aria-hidden className="size-5" />
      </span>
      <h1 className={cn(TITLE, "mt-4")}>{title}</h1>
      <p className="mt-2 mb-0 text-muted">{text}</p>
      {failure.kind === "not-found" ? null : (
        <Button variant="accent" size="lg" className="mt-6 w-full" onClick={onRetry}>
          Reintentar
        </Button>
      )}
    </Card>
  );
}

interface QuoteDocumentProps {
  quote: PublicQuote;
  availability: Availability;
  /** The customer accepted the quote on this screen: focus moves to the confirmation. */
  acceptedNow: boolean;
  confirmationRef: RefObject<HTMLHeadingElement | null>;
}

function QuoteDocument({ quote, availability, acceptedNow, confirmationRef }: QuoteDocumentProps) {
  const { currency } = quote;
  const business = quote.seller.trim();
  const validUntil = formatDate(quote.validUntil);
  const contact = business ? `Contacta con ${business}` : "Contacta con quien te envió el presupuesto";
  const notes = quote.notes?.trim();
  const terms = quote.terms?.trim();
  return (
    <>
      <Card>
        {business ? <p className="m-0 text-sm font-semibold text-muted">Presupuesto de</p> : null}
        <h1 className={cn(TITLE, "break-words")}>{business || "Presupuesto"}</h1>
        <p className="mt-1 mb-0 text-sm text-muted">
          N.º {quote.number} · Válido hasta {validUntil}
        </p>
        {availability === "accepted" ? (
          <SuccessCard icon={CircleCheck} className="mt-4">
            <h2 ref={confirmationRef} tabIndex={-1} className="m-0 text-[24px]">
              {acceptedNow ? COPY.accepted : COPY.alreadyAccepted}
            </h2>
            <p className="m-0 text-subtle">
              {acceptedNow
                ? `Aceptaste el presupuesto N.º ${quote.number}${business ? ` de ${business}` : ""}.`
                : "Ya aceptaste este presupuesto."}
            </p>
          </SuccessCard>
        ) : availability === "expired" ? (
          <div className="mt-4">
            <StatusCard tone="warning" icon={Clock} title={COPY.expired}>
              Venció el {validUntil} y ya no se puede aceptar. {contact} si aún te interesa.
            </StatusCard>
          </div>
        ) : availability === "unavailable" ? (
          <div className="mt-4">
            <StatusCard tone="danger" icon={CircleSlash} title={COPY.unavailable}>
              Este presupuesto ya no se puede aceptar. {contact} para más información.
            </StatusCard>
          </div>
        ) : null}
      </Card>

      <Card>
        <h2 className="m-0 text-lg">Detalle</h2>
        <ul className="m-0 mt-3 list-none p-0">
          {quote.items.map((item, index) => (
            <QuoteItem key={index} item={item} currency={currency} />
          ))}
        </ul>
        <dl className="m-0 grid grid-cols-[1fr_auto] gap-x-6 gap-y-1 border-t border-line pt-4 tabular-nums">
          <dt>Subtotal</dt>
          <dd className="m-0 text-right">{formatMoneyMinor(quote.subtotalMinor, currency)}</dd>
          {quote.discountMinor > 0 ? (
            <>
              <dt>Descuento</dt>
              <dd className="m-0 text-right">-{formatMoneyMinor(quote.discountMinor, currency)}</dd>
            </>
          ) : null}
          <dt>Impuestos</dt>
          <dd className="m-0 text-right">{formatMoneyMinor(quote.taxMinor, currency)}</dd>
          <dt className="font-extrabold">Total</dt>
          <dd className="m-0 text-right text-lg font-extrabold">{formatMoneyMinor(quote.totalMinor, currency)}</dd>
        </dl>
      </Card>

      {notes ? (
        <Card>
          <h2 className="m-0 text-lg">Notas</h2>
          <p className="m-0 mt-2 whitespace-pre-wrap break-words">{notes}</p>
        </Card>
      ) : null}
      {terms ? (
        <Card>
          <h2 className="m-0 text-lg">Condiciones</h2>
          <p className="m-0 mt-2 whitespace-pre-wrap break-words">{terms}</p>
        </Card>
      ) : null}
    </>
  );
}

function QuoteItem({ item, currency }: { item: PublicQuote["items"][number]; currency: string }) {
  return (
    <li className="border-b border-line py-3 last:border-b-0 last:pb-0">
      <p className="m-0 break-words font-semibold">{item.description}</p>
      <dl className="m-0 mt-1 grid grid-cols-[1fr_auto] gap-x-4 gap-y-0.5 text-sm tabular-nums">
        <dt className="text-muted">Cantidad</dt>
        <dd className="m-0 text-right">
          {formatQuantity(item.quantityMilli, currency)} {item.unit}
        </dd>
        <dt className="text-muted">Precio unitario</dt>
        <dd className="m-0 text-right">{formatMoneyMinor(item.unitPriceMinor, currency)}</dd>
        {item.discountBp > 0 ? (
          <>
            <dt className="text-muted">Descuento</dt>
            <dd className="m-0 text-right">{formatDiscount(item.discountBp, currency)}</dd>
          </>
        ) : null}
        <dt className="font-bold">Total</dt>
        <dd className="m-0 text-right font-bold">{formatMoneyMinor(item.lineTotalMinor, currency)}</dd>
      </dl>
    </li>
  );
}
