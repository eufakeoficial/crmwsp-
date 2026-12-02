# 05 · CRM, ventas y presupuestos

**Alcance y método.** Auditoría de solo lectura del 2026-12-02 sobre `origin/main c01478c` (producción). Se revisaron el inbox y el CRM (búsqueda, listados, visibilidad, concurrencia, contactos) y el ciclo comercial completo (presupuesto → aceptación → pedido → pago → entrega). No se ejecutaron consultas, tests ni mediciones de rendimiento; los costes de consulta son estimaciones a partir del código y de los índices declarados. El archivo `odd/tasks/tokewoot-parity.md` marca tareas con "[x]", lo que significa fusionadas, no verificadas.

## Resumen

- **P0 confirmado:** el enlace público de presupuesto que se envía al cliente por WhatsApp (`/q/<token>`) no tiene página en la web. El cliente recibe un enlace roto y no puede aceptar el presupuesto (VEN-01). `ROADMAP.md:58` lo da por hecho.
- Un presupuesto enviado no puede cancelarse, revisarse ni caducar (VEN-02); varias combinaciones habituales bloquean la conversión a pedido (VEN-03, VEN-04).
- No existe reembolso ni cancelación de un pedido pagado (VEN-09 / PAG-03).
- El inbox no tiene índices adecuados para la búsqueda ni para el orden por actividad (CRM-01, CRM-02): funciona con pocos datos y se degrada con el volumen.
- La visibilidad `own` de los agentes no se aplica en contactos, panel lateral ni adjuntos (CRM-05).
- Lo que está bien: dinero en enteros, totales calculados en el servidor, snapshots, conversión idempotente e idempotencia de envíos.

## Puntuación

- **CRM / Inbox: 6,5 / 10.** Base correcta (idempotencia, ventana de 24 h, seguimientos, paginación por cursor, auditoría), sin P0. Restan la búsqueda y el orden sin índices, la visibilidad `own` incompleta, dos máquinas de estado, concurrencia de último en escribir y la distancia funcional frente a Chatwoot, Kommo y respond.io.
- **Ventas y presupuestos: 5,0 / 10.** El modelo de datos y el cálculo monetario son sólidos, pero el flujo central (el cliente acepta un presupuesto) está roto en producción y faltan transiciones básicas del ciclo de vida.

## Máquinas de estado

### Presupuesto

- Enum en `packages/db/src/schema/quotes.ts:32`. Transiciones en `quotes.controller.ts:237,303,370,462`, en el worker (`sales-actions.ts:160`), en el endpoint público (`public-quotes.controller.ts:39`) y en la extracción de pedidos (`order-extractions.controller.ts:237`).
- El estado `expired` existe en el enum, pero ningún proceso lo escribe.
- Hay estados sin salida: un presupuesto enviado no puede volver a borrador, cancelarse ni caducar.
- Las transiciones viven en los controladores, no en `packages/domain`.

### Pedido

- `packages/domain/src/orders/state.ts`, `orders.service.ts:212`, `pg-payment-ledger.ts:69-79`.
- `draft → pending_payment → paid → fulfilled → (shipped) → delivered`; cancelación solo desde `draft` o `pending_payment`.
- `refunded` es inalcanzable.

### Conversación

- Conviven dos máquinas: `status` (`open | pending | resolved`, `conversations.ts:8`) e `inbox_status` (`conversations.ts:36,53`). Ver CRM-07.

## Hallazgos de ventas y presupuestos

### VEN-01 · El enlace público del presupuesto no tiene página

- **ID:** VEN-01
- **Categoría:** Flujo comercial
- **Severidad:** P0
- **Estado:** CONFIRMADO (verificado de forma independiente)
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `apps/api/src/sales/quotes.controller.ts:503` y `:564` construyen `${webBase()}/q/${token}`; `webBase` (`:112-113`) usa `PUBLIC_WEB_URL`, el primer valor de `WEB_ORIGINS` o `http://localhost:3000`. No existe ninguna ruta `apps/web/src/app/**/q/**` ni la hubo en el historial (`git log --all` vacío). `next.config.ts:69-70` solo reescribe `/api/:path*`; el matcher de `middleware.ts:53` cubre `/app`, `/app/:path*` y `/api/:path*`. La API pública sí existe (`apps/api/src/sales/public-quotes.controller.ts:20`, con tests en `sales.e2e.test.ts:579-622`). `ROADMAP.md:58` marca la funcionalidad como terminada.
- **Impacto:** el cliente final recibe por WhatsApp un enlace que responde 404. No puede ver ni aceptar el presupuesto. Afecta a la propuesta de valor central del producto y a la imagen del negocio del tenant.
- **Escenario de fallo:** cualquier envío de presupuesto desde el panel.
- **Solución:** crear la página pública `apps/web/src/app/q/[token]/page.tsx` que consuma `public/quotes`, con estados de cargando, caducado, ya aceptado y error; añadir un test e2e que siga el enlace real.
- **Esfuerzo:** S–M
- **Dependencias:** ninguna. Conviene resolver VEN-07 y VEN-12 en la misma entrega.
- **Pruebas necesarias:** e2e de extremo a extremo (enviar → abrir enlace → aceptar); test que falle si la URL generada no corresponde a una ruta existente.

### VEN-02 · Un presupuesto enviado no puede cancelarse, revisarse ni caducar

- **ID:** VEN-02
- **Categoría:** Ciclo de vida del presupuesto
- **Severidad:** P1
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `quotes.controller.ts:251,552`; el estado `expired` nunca se escribe.
- **Impacto:** los errores en un presupuesto enviado no se pueden corregir; los presupuestos antiguos siguen siendo aceptables.
- **Escenario de fallo:** se envía un presupuesto con un precio equivocado y el cliente lo acepta.
- **Solución:** transiciones de cancelar y revisar (nueva versión), y un job que caduque por `validUntil`. Mover la máquina de estados a `packages/domain`.
- **Esfuerzo:** M
- **Dependencias:** VEN-13.
- **Pruebas necesarias:** tests de transición en `domain`; test de caducidad.

### VEN-03 · Las cantidades fraccionarias bloquean la conversión a pedido

- **ID:** VEN-03
- **Categoría:** Conversión
- **Severidad:** P2
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `quotes.controller.ts:589`.
- **Impacto:** un presupuesto aceptado con cantidades como 1,5 horas no puede convertirse en pedido.
- **Escenario de fallo:** negocio de servicios que cotiza por horas o metros.
- **Solución:** admitir cantidades decimales en el pedido o validar al crear el presupuesto.
- **Esfuerzo:** M
- **Dependencias:** ninguna.
- **Pruebas necesarias:** No indicado por la auditoría.

### VEN-04 · Las líneas creadas por la IA no llevan variante

- **ID:** VEN-04
- **Categoría:** Conversión
- **Severidad:** P2
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `sales-actions.ts:210-218,202`; `quotes.controller.ts:600-606`.
- **Impacto:** los borradores generados por la IA no pueden convertirse en pedido sin edición manual.
- **Escenario de fallo:** el flujo "la IA propone, el humano aprueba, el cliente acepta" termina en un presupuesto no convertible.
- **Solución:** resolver la variante al crear la línea o permitir la conversión de líneas sin variante.
- **Esfuerzo:** M
- **Dependencias:** ninguna.
- **Pruebas necesarias:** No indicado por la auditoría.

### VEN-05 · El envío del presupuesto encola fuera de la transacción

- **ID:** VEN-05
- **Categoría:** Fiabilidad
- **Severidad:** P2
- **Estado:** HIPÓTESIS
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `quotes.controller.ts:542-543`.
- **Impacto:** el presupuesto puede quedar como enviado sin que el mensaje salga.
- **Escenario de fallo:** Redis no disponible entre el commit y el `queue.add`.
- **Solución:** outbox o barrido de mensajes `queued` sin job (ver WA-10).
- **Esfuerzo:** M
- **Dependencias:** WA-10.
- **Pruebas necesarias:** No indicado por la auditoría.

### VEN-06 · No se puede enviar un presupuesto fuera de la ventana de 24 horas

- **ID:** VEN-06
- **Categoría:** Envío
- **Severidad:** P2
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `quotes.controller.ts:490-495`.
- **Impacto:** los presupuestos que tardan más de un día en prepararse no pueden enviarse por WhatsApp.
- **Escenario de fallo:** presupuesto elaborado dos días después del último mensaje del cliente.
- **Solución:** envío mediante plantilla aprobada con el enlace.
- **Esfuerzo:** M
- **Dependencias:** VEN-01; WA-14.
- **Pruebas necesarias:** No indicado por la auditoría.

### VEN-07 · La aceptación no tiene efectos posteriores

- **ID:** VEN-07
- **Categoría:** Flujo comercial
- **Severidad:** P2
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `public-quotes.controller.ts:50-60`.
- **Impacto:** al aceptar no se notifica al equipo, no se mueve la oportunidad ni se crea el pedido.
- **Escenario de fallo:** el cliente acepta y nadie se entera.
- **Solución:** notificación, evento en tiempo real y, de forma opcional, conversión automática.
- **Esfuerzo:** S–M
- **Dependencias:** VEN-01.
- **Pruebas necesarias:** No indicado por la auditoría.

### VEN-08 · Una línea libre admite cualquier precio

- **ID:** VEN-08
- **Categoría:** Control interno
- **Severidad:** P2
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `quote.service.ts:81-93,171,114`.
- **Impacto:** un agente puede fijar cualquier precio o descuento efectivo sin aprobación.
- **Escenario de fallo:** un agente cotiza por debajo del coste.
- **Solución:** límite por rol o aprobación para líneas libres y descuentos por encima de un umbral.
- **Esfuerzo:** S
- **Dependencias:** ninguna.
- **Pruebas necesarias:** No indicado por la auditoría.

### VEN-09 · No hay reembolso ni cancelación de un pedido pagado

- **ID:** VEN-09 (alias PAG-03; bloque completo en [06_PAGOS_Y_SUSCRIPCIONES.md](06_PAGOS_Y_SUSCRIPCIONES.md))
- **Categoría:** Ciclo de vida del pedido
- **Severidad:** P2
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `state.ts:42-43`; `0015_sales_functions.sql:134`; `payment-ledger.ts:141`.
- **Impacto:** un pedido pagado no puede revertirse en la aplicación; el stock y los informes quedan incorrectos.
- **Escenario de fallo:** devolución o contracargo.
- **Solución:** transición a `refunded` con reposición de stock condicionada.
- **Esfuerzo:** L
- **Dependencias:** PAG-03.
- **Pruebas necesarias:** ver PAG-03.

### VEN-10 · El envío se añade al convertir

- **ID:** VEN-10
- **Categoría:** Totales
- **Severidad:** P3
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `quotes.controller.ts:90-94`; `orders.service.ts:69`.
- **Impacto:** el total del pedido puede diferir del presupuesto aceptado.
- **Escenario de fallo:** se añade un coste de envío después de la aceptación.
- **Solución:** incluir el envío en el presupuesto.
- **Esfuerzo:** No indicado por la auditoría.
- **Dependencias:** ninguna.
- **Pruebas necesarias:** No indicado por la auditoría.

### VEN-11 · Redondeo de impuestos por línea

- **ID:** VEN-11
- **Categoría:** Cálculo monetario
- **Severidad:** P3
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `packages/domain/src/orders/money.ts:30-34`.
- **Impacto:** diferencias de céntimos frente al cálculo sobre el total. Ejemplo: 10 líneas de 5 céntimos al 10 % de IVA dan 0 de impuesto por línea frente a 5 sobre el total.
- **Escenario de fallo:** muchas líneas de importe pequeño.
- **Solución:** decidir y documentar la regla de redondeo según el régimen fiscal.
- **Esfuerzo:** No indicado por la auditoría.
- **Dependencias:** decisión fiscal del propietario.
- **Pruebas necesarias:** No indicado por la auditoría.

### VEN-12 · Robustez del enlace público

- **ID:** VEN-12
- **Categoría:** Enlace público
- **Severidad:** P3
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `public-quotes.controller.ts:76-103`; `quotes.controller.ts:552-566`.
- **Impacto:** No indicado por la auditoría con detalle (gestión del token y de sus reenvíos).
- **Escenario de fallo:** No indicado por la auditoría.
- **Solución:** revisar caducidad y regeneración del token junto con VEN-01.
- **Esfuerzo:** No indicado por la auditoría.
- **Dependencias:** VEN-01.
- **Pruebas necesarias:** No indicado por la auditoría.

### VEN-13 · Se admite `validUntil` en el pasado

- **ID:** VEN-13
- **Categoría:** Validación
- **Severidad:** P3
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** No indicado por la auditoría.
- **Impacto:** presupuestos que nacen caducados.
- **Escenario de fallo:** No indicado por la auditoría.
- **Solución:** validar la fecha al crear y al enviar.
- **Esfuerzo:** S
- **Dependencias:** VEN-02.
- **Pruebas necesarias:** No indicado por la auditoría.

### VEN-14 · La extracción de pedidos puede sobrescribir un borrador

- **ID:** VEN-14
- **Categoría:** Extracción de pedidos
- **Severidad:** P3
- **Estado:** HIPÓTESIS
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `order-extractions.controller.ts:277-290,96-100`.
- **Impacto:** pérdida de ediciones manuales del borrador.
- **Escenario de fallo:** No indicado por la auditoría.
- **Solución:** No indicado por la auditoría.
- **Esfuerzo:** No indicado por la auditoría.
- **Dependencias:** ninguna.
- **Pruebas necesarias:** No indicado por la auditoría.

## Hallazgos de CRM e inbox

### CRM-01 · Búsqueda del inbox sin índice

- **ID:** CRM-01
- **Categoría:** Rendimiento
- **Severidad:** P1
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `inbox-v2.controller.ts:107-112` usa `ILIKE '%x%'` sobre `ct.name`, `ct.phone_e164` y un `EXISTS` sobre `sm.body`; no hay índice trigram ni GIN (el único GIN es el de `knowledge_chunks`).
- **Impacto:** cada búsqueda recorre mensajes del tenant; se degrada con el volumen y puede saturar el pool.
- **Escenario de fallo:** tenant con cientos de miles de mensajes y varios agentes buscando.
- **Solución:** `pg_trgm` con índice GIN o `tsvector`; `statement_timeout`; mínimo de 3 caracteres.
- **Esfuerzo:** M
- **Dependencias:** extensión `pg_trgm` disponible en producción.
- **Pruebas necesarias:** `EXPLAIN` y prueba de carga con datos sembrados.

### CRM-02 · Orden por actividad sin índice que lo respalde

- **ID:** CRM-02
- **Categoría:** Rendimiento
- **Severidad:** P1
- **Estado:** CONFIRMADO (índice) / HIPÓTESIS (coste real)
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `inbox.queries.ts:50,91` ordena por `ACTIVITY_US = (extract(epoch from coalesce(last_message_at, created_at))*1e6)::bigint`; los índices de `conversations.ts:47,51` no coinciden con esa expresión; `unread_count` es una subconsulta correlacionada; los contadores usan un `EXISTS` por conversación (`inbox-v2.controller.ts:147-149`).
- **Impacto:** el listado principal del producto ordena en memoria.
- **Escenario de fallo:** tenant con decenas de miles de conversaciones.
- **Solución:** columna `activity_at` con índice `(tenant_id, inbox_status, activity_at desc, id desc)` y `unread_count` desnormalizado.
- **Esfuerzo:** M
- **Dependencias:** migración con backfill.
- **Pruebas necesarias:** `EXPLAIN` antes y después; prueba de carga.

### CRM-03 · SSE sin reanudación

- **ID:** CRM-03
- **Categoría:** Tiempo real
- **Severidad:** P2
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `events.controller.ts:100-107`; `realtime.hub.ts:111`; `use-tenant-events.ts:72-77`.
- **Impacto:** eventos perdidos durante una desconexión; el agente puede ver un inbox desactualizado.
- **Escenario de fallo:** conexión móvil inestable o proxy que corta el stream sin cerrarlo.
- **Solución:** `onResync` también en la primera apertura, watchdog de unos 60 s y refetch al volver la pestaña a primer plano.
- **Esfuerzo:** S
- **Dependencias:** ninguna.
- **Pruebas necesarias:** No indicado por la auditoría.

### CRM-04 · Límites de streams por proceso y eventos a agentes `own`

- **ID:** CRM-04
- **Categoría:** Tiempo real
- **Severidad:** P3
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `events.controller.ts:35` (límite `perUser` por proceso); el diseño de Redis pub/sub por tenant es correcto.
- **Impacto:** el límite de streams se multiplica por réplica; un agente con visibilidad `own` recibe los identificadores de eventos de todo el tenant.
- **Escenario de fallo:** No indicado por la auditoría.
- **Solución:** filtrar eventos por visibilidad; contar streams en Redis.
- **Esfuerzo:** No indicado por la auditoría.
- **Dependencias:** CRM-05.
- **Pruebas necesarias:** No indicado por la auditoría.

### CRM-05 · La visibilidad `own` no se aplica en todos los accesos

- **ID:** CRM-05 (alias F37 del escaneo previo)
- **Categoría:** Autorización
- **Severidad:** P2
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `contacts.controller.ts:30-52`; `inbox-v2.controller.ts:472-476` (panel) y `:184-208` (pausa de automatizaciones); `attachments.controller.ts:18-27`.
- **Impacto:** un agente restringido a sus conversaciones puede ver contactos, el panel y adjuntos de conversaciones ajenas dentro de su mismo tenant.
- **Escenario de fallo:** agente con visibilidad `own` que consulta por identificador.
- **Solución:** aplicar el mismo filtro de visibilidad en esos endpoints mediante una función común.
- **Esfuerzo:** S–M
- **Dependencias:** ninguna.
- **Pruebas necesarias:** tests de autorización por rol y visibilidad en cada endpoint.

### CRM-06 · El envío de un agente no asigna ni pausa la IA

- **ID:** CRM-06
- **Categoría:** Colaboración humano / IA
- **Severidad:** P2
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `conversations.controller.ts:361-452,91-104`; `inbox-v2.ts:26`; `turn.ts:205-206`. Parte sólida: `turn.ts:841-868`.
- **Impacto:** el agente y la IA, o dos agentes, pueden responder a la vez.
- **Escenario de fallo:** un agente responde manualmente y la IA contesta el siguiente mensaje en automático.
- **Solución:** al enviar, asignar la conversación al agente o cambiar el modo de IA, según una preferencia del tenant.
- **Esfuerzo:** M
- **Dependencias:** decisión de producto.
- **Pruebas necesarias:** No indicado por la auditoría.

### CRM-07 · Dos máquinas de estado para la conversación

- **ID:** CRM-07
- **Categoría:** Modelo de datos
- **Severidad:** P2
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `conversations.ts:8` frente a `:36,53`; 409 por `23505` en `conversations.controller.ts:352`.
- **Impacto:** estados incoherentes y lógica duplicada.
- **Escenario de fallo:** No indicado por la auditoría.
- **Solución:** unificar en una sola máquina de estados.
- **Esfuerzo:** M–L
- **Dependencias:** migración.
- **Pruebas necesarias:** No indicado por la auditoría.

### CRM-08 · Bloqueo optimista solo en PATCH

- **ID:** CRM-08
- **Categoría:** Concurrencia
- **Severidad:** P2
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `conversations.controller.ts:285-305,337-339` (PATCH con versión); `inbox-v2.controller.ts:213-228` (`assign`), `:258-273` (`setStatus`), `:300` (`markUnread`).
- **Impacto:** en asignación y cambio de estado gana el último en escribir, sin aviso.
- **Escenario de fallo:** dos agentes asignan la misma conversación a la vez.
- **Solución:** comparar versión en esos endpoints.
- **Esfuerzo:** S
- **Dependencias:** ninguna.
- **Pruebas necesarias:** test de concurrencia.

### CRM-09 · Sin fusión, borrado ni anonimización de contactos

- **ID:** CRM-09
- **Categoría:** Datos de contacto / privacidad
- **Severidad:** P2
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `contacts_tenant_phone_unique`; `normalizePhoneE164` (`packages/domain/src/contacts/index.ts:7`); `conversations.contact_id` con `ON DELETE CASCADE`.
- **Impacto:** no se pueden resolver duplicados ni atender una solicitud de supresión de datos sin borrar en cascada las conversaciones.
- **Escenario de fallo:** un cliente final ejerce su derecho de supresión.
- **Solución:** fusión de contactos y anonimización que conserve el historial comercial.
- **Esfuerzo:** M–L
- **Dependencias:** NEG-05.
- **Pruebas necesarias:** No indicado por la auditoría.

### CRM-10 · Estado de no leído compartido

- **ID:** CRM-10
- **Categoría:** Inbox
- **Severidad:** P3
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `conversations.controller.ts:229-246`; `inbox.queries.ts:73-75`.
- **Impacto:** el no leído es por conversación, no por agente.
- **Escenario de fallo:** un agente abre la conversación y desaparece el aviso para los demás.
- **Solución:** No indicado por la auditoría.
- **Esfuerzo:** No indicado por la auditoría.
- **Dependencias:** ninguna.
- **Pruebas necesarias:** No indicado por la auditoría.

### CRM-11 · `GET /contacts` sin cursor

- **ID:** CRM-11
- **Categoría:** Paginación
- **Severidad:** P3
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `contacts.controller.ts:30-43`.
- **Impacto:** listados incompletos o lentos con muchos contactos (los planes admiten 10.000 y 30.000).
- **Escenario de fallo:** No indicado por la auditoría.
- **Solución:** paginación por cursor como en conversaciones.
- **Esfuerzo:** S
- **Dependencias:** ninguna.
- **Pruebas necesarias:** No indicado por la auditoría.

### CRM-12 · Límites de notas y recordatorios

- **ID:** CRM-12
- **Categoría:** Funcionalidad
- **Severidad:** P3
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** No indicado por la auditoría (notas con máximo de 500; recordatorios por usuario).
- **Impacto:** limitación funcional menor.
- **Escenario de fallo:** No indicado por la auditoría.
- **Solución:** No indicado por la auditoría.
- **Esfuerzo:** No indicado por la auditoría.
- **Dependencias:** ninguna.
- **Pruebas necesarias:** No indicado por la auditoría.

## Distancia funcional frente a Chatwoot, Kommo y respond.io

No se encontraron: SLA, presencia de agentes, equipos y enrutamiento por habilidades, CSAT, etiquetas de conversación, macros, vistas guardadas, fusión de contactos, informes por agente ni notificaciones push.

## Lo que está sólido

- Idempotencia de envíos por `clientMessageId` (`conversations.controller.ts:377-444`).
- Ventana de 24 horas calculada con el reloj de la base de datos (`:389`).
- Seguimientos con `FOR UPDATE SKIP LOCKED` y `decideDispatch` (`followups/engine.ts`, `packages/domain/src/followups/index.ts:150-160`).
- Paginación por cursor en conversaciones (`:168-185`); `writeAudit`; roles y respuestas 404.
- Dinero en `bigint`; totales calculados en el servidor (`quote.service.ts:62-63,114-117`); snapshots (ADR 0010); bloqueos; `0015_sales_functions.sql:72-75`.
- Conversión de presupuesto a pedido idempotente (`quotes.controller.ts:578-583`).
- Extracción de pedidos: `packages/ai/src/order-extraction.ts:73`, `0045_order_extractions.sql:19`.
- Agenda sin solapes por restricción `bookings_no_overlap` (`bookings.queries.ts:142-143`).

## No verificable

- Coste real de las consultas del inbox en producción (no se ejecutó `EXPLAIN` ni carga).
- Volumen de datos por tenant.
- Valor de `PUBLIC_WEB_URL` y `WEB_ORIGINS` en producción (determina a qué dominio apunta el enlace roto).
- Las funcionalidades marcadas como terminadas en `odd/tasks/tokewoot-parity.md` no se verificaron una a una.
