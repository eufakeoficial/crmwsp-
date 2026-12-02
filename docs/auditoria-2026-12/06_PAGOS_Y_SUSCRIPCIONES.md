# 06 · Pagos y suscripciones

**Alcance y método.** Auditoría de solo lectura del 2026-12-02. Lo que está en `origin/main c01478c` es producción. En los módulos de dinero, la rama local solo añade la migración `0105_referrals_owner_policy.sql`; `git diff origin/main` sobre billing, payments, subscription-billing, commerce y payment-reviews no muestra otros cambios. Se trazaron todas las rutas que pueden conceder acceso de pago o marcar dinero como recibido (ruta → guard → servicio → SQL). No se ejecutaron tests, la base de datos ni la red; no se disparó ningún pago.

## Resumen

- No se encontró ninguna forma de obtener un plan sin pagar ni de cruzar dinero entre tenants.
- La invariante "`paid` solo por webhook, conciliación o marcado manual auditado" se cumple en el código y en la base de datos (restricciones CHECK). No hay ninguna ruta que la viole.
- El acceso de pago nunca depende de lo que diga el frontend ni de una redirección de checkout.
- Falta el ciclo de reembolsos y disputas: en la suscripción por tarjeta (PAG-02) y en los pedidos de los tenants (PAG-03).
- Los referidos no funcionan en producción hasta desplegar la migración 0105 (PAG-04); al desplegarla se abre un hueco pequeño de doble uso de créditos (PAG-01).

## Puntuación

**Pagos: 8,0 / 10.** El camino que activa planes con dinero es robusto y la invariante de pagado se cumple en código y en base de datos. Restan el ciclo de reembolsos y disputas ausente en Stripe SaaS y en los pedidos (PAG-02, PAG-03), los referidos rotos en producción (PAG-04) y el hueco de doble uso de créditos que aparece al corregir PAG-04 (PAG-01).

## Estados de pago y transiciones

### Suscripción SaaS (`subscription_charges`, NOWPayments y Stripe)

- Estados: `pending | paid | failed | expired | refunded`. Terminales: `paid` y `refunded` (`packages/billing/src/subscription.ts:35`).
- Conversión de estados de NOWPayments (`subscription.ts:85-100`):
  - `finished` o `confirmed` pasan a `paid` solo si `actually_paid >= pay_amount`, comparado en decimal exacto.
  - `partially_paid`, `sending`, `waiting` o cualquier valor desconocido dejan el cargo en `pending`.
  - `failed`, `expired` y `refunded` se copian tal cual.
- Transiciones permitidas:
  - De `pending`, `failed` o `expired` a cualquier estado, incluido `paid`. Un pago tardío tras `expired` se acepta; es intencional.
  - De `paid` solo a `refunded`: se borra `subscription_payments`, se recalculan los periodos apilados y se revoca la recompensa de referido (`0071_coupons.sql:436-476`).
  - `refunded` no admite más cambios.
- Los cargos con `verified_by='coupon'` nunca los modifica un aviso del proveedor (`0071:431`).
- **Transición sin protección:** la suscripción por tarjeta (Stripe) no tiene `paid → refunded`; ni reembolsos ni disputas se procesan (PAG-02).

### Cobros de los tenants a sus clientes (`orders` y `payments`)

- Pedido (`packages/domain/src/orders/state.ts:36-53`): `draft → pending_payment → paid → fulfilled → (shipped) → delivered`; cancelar solo desde `draft` o `pending_payment`.
- **El estado `refunded` existe, pero ninguna transición llega a él** (PAG-03).
- `payments.status` ∈ `pending | succeeded | failed | expired`.
- Restricciones CHECK: `verified_by ∈ {webhook, reconciliation}`; `succeeded` exige `verified_by` y `paid_at` (`packages/db/src/schema/payments.ts:86-89`).

## Todas las rutas que marcan "pagado" o activan un plan

| Ruta | Verificación | Veredicto |
|---|---|---|
| IPN `POST webhooks/nowpayments` → `inbound_events` → worker `settleSubscriptionEvent` (`nowpayments-ipn.controller.ts:42-64`, `subscription-billing/index.ts:147-208`) | HMAC-SHA512 sobre el JSON con claves ordenadas, comparación en tiempo constante, 401 si falta el secreto. `decideSettlement` exige: order_id = identificador del cargo, mismo payment_id, `price_amount` y moneda exactos, precio guardado = precio del plan y periodo − descuento guardado, y `actually_paid >= pay_amount`. SQL `subscription_charge_apply` con `FOR UPDATE` y lock por tenant | webhook, correcto |
| Tick de conciliación cada 5 min (`index.ts:222-248`), que llama a `GET /payment/{id}` | Mismo camino; `verified_by='reconciliation'` por el prefijo de la clave de deduplicación | conciliación, correcto |
| Stripe SaaS `webhooks/stripe-billing` → `stripe_invoice_settle` (`0102:139-193`) | Firma de Stripe sobre el cuerpo sin procesar; `decideStripeInvoice` exige un price id configurado, importe exacto y moneda; idempotente por factura. La redirección de checkout no da acceso (`stripe.ts:97-101`) | webhook, correcto (sin reembolsos) |
| Cupón 100 % o `free_days`, y crédito de referidos 100 % (`subscription_coupon_grant`, `subscription_referral_grant`) | Precio calculado en el servidor; el SQL bloquea el cupón y vuelve a validar. Queda `verified_by='coupon'` y `price_amount=0`, permitido por CHECK | concesión sin dinero, correcta y auditada |
| Plataforma: `platform_record_payment`, `PUT platform/tenants/:id/plan`, extender o conceder trial (`0052:238-266`) | `platform_assert_admin_internal(p_actor)` y `platform_audit_events` | manual de administrador, auditado, correcto |
| Pedido del tenant pagado por webhook de Stripe o Mercado Pago → `applyPaymentEvent` (`apps/api/src/payments/payment-ledger.ts:81-153`) | Firma (Mercado Pago: HMAC más GET a la API con el token del tenant). La referencia debe ser de este tenant; importe y moneda deben coincidir con el snapshot del pago y con el total del pedido; deduplicación en la misma transacción | webhook, correcto |
| `POST orders/:id/mark-paid` y `POST payment-reviews/:id/approve` → `markPaidManuallyTx` (`orders.controller.ts:118-125`, `payment-reviews.controller.ts:132-141`) | `@Roles("owner","admin")`, motivo obligatorio, `writeAudit`. No crea una fila `payments` con `verified_by` | manual auditado (ADR 0012), correcto |
| IA / comprobante (`apps/worker/src/ai/receipt.ts:28-31`, `turn.ts:531`) | Solo crea una `payment_reviews`. No se encontró ninguna ruta de la IA hacia `mark_paid` | nunca marca pagado, correcto |

No se encontró ninguna ruta de tipo "otra" (violación de la invariante).

## Hallazgos

### PAG-02 · La suscripción por tarjeta (Stripe) ignora reembolsos y disputas

- **ID:** PAG-02
- **Categoría:** Activación y reembolsos
- **Severidad:** P2
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN, si la facturación con tarjeta está habilitada (no verificable)
- **Evidencia (archivos y líneas):** `apps/worker/src/subscription-billing/stripe.ts:65-103` solo maneja `invoice_paid`, `invoice_payment_failed`, `subscription_updated/deleted` y `checkout_completed`; `stripe_invoice_settle` crea el cargo como `paid` y no existe ningún camino `refunded` para `provider='stripe'`.
- **Impacto:** pérdida del periodo cobrado (hasta 890 USD en el plan anual) más una comisión de disputa por caso. La recompensa del referidor tampoco se revoca (`subscription_charge_refund_hook_internal` nunca se llama).
- **Escenario de fallo:** el tenant paga con tarjeta, recibe 30 o 365 días, abre una disputa o pide un reembolso desde Stripe y conserva el periodo completo.
- **Solución:** manejar `charge.refunded` y `charge.dispute.created`/`closed`, mapearlos al cargo por `invoice` y reutilizar la lógica de reembolso con reapilado de `subscription_charge_apply` (extraída a una función interna).
- **Esfuerzo:** M
- **Dependencias:** ninguna.
- **Pruebas necesarias:** worker y SQL para pagado → reembolsado, con reapilado y revocación del referido.

### PAG-03 · Los reembolsos y contracargos de clientes del tenant no cambian el pedido

- **ID:** PAG-03 (alias VEN-09)
- **Categoría:** Pagos del tenant
- **Severidad:** P2
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `payment-ledger.ts:109` devuelve `refund_not_handled`; `state.ts:42-43` (cancelar solo desde `draft` o `pending_payment`); ninguna transición lleva a `refunded`; `mercadopago/provider.ts:184` sí detecta `refunded`/`charged_back`; `release_stock` no repone stock de pedidos `committed` (comentario en `0015_sales_functions.sql:134`); un pago recibido sobre un pedido ya cancelado se registra como `invalid_order_state` (`payment-ledger.ts:141`).
- **Impacto:** lo pierde el negocio del tenant, no el SaaS; también produce informes falsos. Un pedido pagado, preparado o enviado no puede cancelarse ni reembolsarse en la aplicación.
- **Escenario de fallo:** el cliente paga, el pedido queda `paid`, llega un contracargo; el pedido sigue `paid`, el stock comprometido y las métricas de cobrado no se corrigen, y el dueño puede despachar mercancía ya revertida.
- **Solución:** transición `paid|fulfilled → refunded` (o un indicador `payment_reversed`) con notificación al equipo y evento de auditoría; liberar stock solo si el pedido no se despachó.
- **Esfuerzo:** M (L según el auditor de ventas, al incluir el flujo completo de devoluciones)
- **Dependencias:** ninguna.
- **Pruebas necesarias:** ledger con un evento `payment.refunded` sobre pedidos `paid` y `fulfilled`.

### PAG-04 · Los referidos no funcionan en producción

- **ID:** PAG-04 (mismo defecto que MT-03, informe 02)
- **Categoría:** Referidos y continuidad
- **Severidad:** P2
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN; la corrección `0105` existe solo en la rama local (commit `62af9ce`)
- **Evidencia (archivos y líneas):** `0072_referrals.sql:47-51` activa FORCE RLS sin crear política; `0105_referrals_owner_policy.sql:1-5` lo explica; `git ls-tree origin/main` no contiene `0105`.
- **Impacto:** `tenant_referral_code()` falla con 42501 y `GET billing/referrals` da error; `recordReferral` falla en silencio en el registro (`auth.service.ts:140`); las recompensas nunca se crean. La liquidación de pagos no se rompe. Se incumple la promesa comercial (20 % por referido) y se pierden atribuciones de altas.
- **Escenario de fallo:** cualquier alta por referido en producción.
- **Solución:** desplegar `0105`.
- **Esfuerzo:** S
- **Dependencias:** corregir PAG-01 antes o al mismo tiempo.
- **Pruebas necesarias:** `referrals-owner-policy.test.ts` (ya existe).

### PAG-01 · Los créditos de referido pueden usarse dos veces con un pago tardío

- **ID:** PAG-01
- **Categoría:** Referidos
- **Severidad:** P3
- **Estado:** CONFIRMADO (por código)
- **Alcance:** el código está en PRODUCCIÓN, pero hoy no es explotable porque los referidos no funcionan (PAG-04). Pasa a serlo al desplegar `0105`.
- **Evidencia (archivos y líneas):** `0072_referrals.sql:131-135` (el crédito vuelve a quedar libre si el cargo que lo retiene ya no está en `pending` o tiene más de 24 h); `0072:185` (la retención se mueve al cargo nuevo); `0093_coupon_over_cap_review.sql:52` (el consumo es `WHERE held_by_charge_id = <cargo> AND status='available'`); `subscription.ts:164-168` (`expired` o `failed` todavía pueden pasar a `paid`).
- **Impacto:** hasta un 80 % de una mensualidad (49 / 89 USD) por ciclo; requiere un pago tardío deliberado.
- **Escenario de fallo:** (1) el tenant con créditos crea el cargo A con descuento; (2) A pasa a `expired` o transcurren 24 h; (3) crea el cargo B, que retiene los mismos créditos; (4) paga A tarde: queda `paid` con descuento sin consumir nada; (5) paga B: consume los créditos. Resultado: dos meses con descuento por los mismos créditos.
- **Solución:** en `subscription_charge_paid_hook_internal`, si `s.referral_credits > 0` y se consumieron menos filas, consumir créditos libres equivalentes o marcar el cargo para revisión (`over_cap`, como en los cupones). Alternativa: no liberar la retención mientras el proveedor aún pueda liquidar el cargo.
- **Esfuerzo:** S
- **Dependencias:** PAG-04.
- **Pruebas necesarias:** tests SQL con A expirado → B retiene → A pagado → B pagado, verificando el total consumido.

### PAG-05 · Un pago manual seguido de un webhook deja el `payments` en `pending`

- **ID:** PAG-05
- **Categoría:** Trazabilidad
- **Severidad:** P3
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `payment-ledger.ts:136-141` (si el pedido ya está `paid` de forma manual, devuelve `already_paid` sin marcar el pago como `succeeded`); `owner-mode/handler.ts:108-112` (`paidSince` no lo cuenta).
- **Impacto:** el dinero queda registrado solo en el evento; posible doble cobro sin alerta.
- **Escenario de fallo:** el dueño aprueba el comprobante y después llega el pago real por el enlace.
- **Solución:** marcar el `payments` como `succeeded` (`verified_by` `webhook`) aunque el pedido ya esté pagado, y notificar un posible doble cobro.
- **Esfuerzo:** S
- **Dependencias:** ninguna.
- **Pruebas necesarias:** No indicado por la auditoría.

### PAG-06 · Retención de cupones limitados mediante cargos pendientes

- **ID:** PAG-06
- **Categoría:** Cupones
- **Severidad:** P3
- **Estado:** HIPÓTESIS
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** las retenciones de 24 h cuentan para `max_redemptions` (`0071:542-543`, `0093:1-7`); `per_tenant_limit` limita por tenant, pero dar de alta tenants es gratuito.
- **Impacto:** un cupón público de cupo limitado puede quedar "agotado" durante 24 h para los clientes reales.
- **Escenario de fallo:** N tenants gratuitos crean cargos pendientes con el cupón.
- **Solución:** retención corta (por ejemplo 30 min) para cargos sin `provider_payment_id`, o retener solo tras `attach`.
- **Esfuerzo:** S
- **Dependencias:** ninguna.
- **Pruebas necesarias:** medir cuántos tenants pueden registrarse por IP o correo y revisar el límite de tasa de `POST billing/subscription/charges`.

### PAG-07 · El tope de IA con créditos del SaaS se comprueba sin reserva atómica

- **ID:** PAG-07 (relacionado con IA-06, informe 04)
- **Categoría:** Límites
- **Severidad:** P3
- **Estado:** HIPÓTESIS
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `apps/worker/src/ai/plan-gate.ts:12` compara una instantánea (`checkLimit` sobre `usage.aiMessages`). No se verificó si `turn.ts` incrementa de forma atómica con tope.
- **Impacto:** turnos concurrentes pueden superar el tope por unos pocos mensajes.
- **Escenario de fallo:** No indicado por la auditoría.
- **Solución:** `consumeUsage` con tope, como en las difusiones.
- **Esfuerzo:** S
- **Dependencias:** ninguna.
- **Pruebas necesarias:** revisar el incremento en `turn.ts` (después de la línea ~402).

### Hallazgos relacionados tratados en otros informes

| ID | Tema | Severidad | Informe |
|---|---|---|---|
| NEG-04 | No se encontró generación de factura para suscriptores (HIPÓTESIS) | P1 | [11_NEGOCIO_Y_COMERCIALIZACION.md](11_NEGOCIO_Y_COMERCIALIZACION.md) |
| NEG-01 | Precios de planes en cuatro lugares | P2 | [11_NEGOCIO_Y_COMERCIALIZACION.md](11_NEGOCIO_Y_COMERCIALIZACION.md) |
| VEN-10 | Envío libre añadido al convertir un presupuesto | P3 | [05_CRM_VENTAS_Y_PRESUPUESTOS.md](05_CRM_VENTAS_Y_PRESUPUESTOS.md) |

## Lo que está sólido

- **La firma IPN falla cerrada:** si falta el secreto responde 401 y no guarda nada; exige hexadecimal de 128 caracteres, verifica la longitud y usa `timingSafeEqual` (`provider.ts:33-40`, `nowpayments-ipn.controller.ts:42-56`).
- **Aceptación estricta en NOWPayments:** order_id = identificador del cargo (UUID que resuelve el tenant en SQL, sin cruce entre tenants); payment_id fijo una vez adjuntado; precio y moneda exactos; el precio guardado debe coincidir con el de catálogo del plan y periodo, de modo que un pago mensual no puede conceder 365 días; pago parcial no es pagado; aritmética decimal exacta (`subscription.ts:139-169`).
- **Precio calculado siempre en el servidor:** el cliente solo envía plan, periodo y código (`subscription.service.ts:206-213`).
- **Idempotencia y orden de eventos:** deduplicación por `payment_id:status`; `FOR UPDATE` más lock por tenant; `paid` terminal salvo reembolso; el periodo nunca se concede dos veces (`0071:436-513`).
- **Cupones validados dentro del SQL** con bloqueo de la fila; los excesos sobre el cupo se registran y se marcan (`0093`).
- **Restricciones CHECK** en `payments.verified_by` y `succeeded` (`schema/payments.ts:86-89`) y en `subscription_charges.verified_by` y precio 0 solo para cupones (`0071:61-63`).
- **Ledger de pedidos** en una sola transacción: deduplicación, referencia del tenant, importe y moneda contra el pago y contra el pedido (`payment-ledger.ts:112-135`).
- **Trazabilidad:** cada activación queda en `platform_audit_events` con `chargeId` y `verifiedBy`; el evento sin procesar se guarda en `inbound_events`; `subscription_payments.reference` lleva el identificador del proveedor.
- **Restricciones aplicadas también en el worker:** el turno de IA no se programa si el tenant está restringido (`processors.ts:385`); BYOK no salta la restricción (`plan-gate.ts:13`).
- **Tipos de dinero:** `bigint` en unidades menores o `numeric(12,2)`; importes cripto como `numeric`.

## No verificable

- Si en producción están definidos `NOWPAYMENTS_IPN_SECRET`, `NOWPAYMENTS_API_KEY` (sin ella no hay conciliación), `STRIPE_WEBHOOK_SECRET`, los price id de Stripe y `TRIAL_IDENTITY_SECRET` (sin él, el trial se concede sin control por número).
- Si el cuerpo del IPN llega siempre como `application/json`; si no, la firma falla, aunque la conciliación lo cubre.
- Quiénes figuran en `platform_admins`.
- Si la facturación con tarjeta está activa en producción (determina el alcance real de PAG-02).
- Cuántos tenants anteriores al ciclo de vida (`setup_ends_at` nulo) quedan en `unbilled` y nunca se restringen (`lifecycle.ts:45`); es una decisión de negocio, no un fallo.
