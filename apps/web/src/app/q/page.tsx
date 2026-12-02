import { Card } from "@/components/ui";

/** The quote page (`/q/<token>`) removes the token from the address bar once read: a reload or a copied URL lands here. */
export default function PublicQuoteIndexPage() {
  return (
    <main className="mx-auto min-h-dvh w-full max-w-[680px] p-3 sm:p-6">
      <Card>
        <h1 className="m-0 text-[clamp(26px,3vw,32px)] leading-[1.15] font-extrabold tracking-[-0.02em]">No hay presupuesto en este enlace</h1>
        <p className="mt-2 mb-0 text-muted">El enlace que abriste ya no incluye el presupuesto. Vuelve a abrirlo desde el mensaje de WhatsApp que recibiste.</p>
      </Card>
    </main>
  );
}
