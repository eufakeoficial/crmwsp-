# 03 · WhatsApp e inbox

**Alcance y método.** Auditoría de solo lectura del 2026-12-02. Base: `origin/main c01478c` (producción) frente a la rama local `fix/correcciones-criticas-auditoria`. Se trazaron el ingreso de webhooks de Gupshup y 360dialog, la deduplicación, la recuperación ante caídas, el envío saliente, la ventana de 24 horas, las plantillas, los medios, las credenciales y el contrato `WhatsAppProvider`. Se incorporan además los hallazgos de tiempo real y concurrencia del inbox. No se ejecutaron tests, no se envió ningún mensaje ni se llamó a ningún proveedor. Producción **no** tiene el marcador de despacho (ADR 0027, migración 0106) ni el barrido y el outbox (ADR 0028, migración 0107).

## Resumen

- La entrada de eventos es disciplinada (token, función de base de datos, dedupe, RLS); la salida y la recuperación ante caídas son los puntos débiles.
- Un timeout o un 5xx del BSP se trata como reintentable: el cliente puede recibir el mismo mensaje dos veces (WA-01).
- El limitador de webhooks cuenta la petición antes de validar el token y puede devolver 429 a callbacks legítimos (WA-02, verificado).
- Un mensaje entrante puede perderse sin rastro si los reintentos se agotan durante un corte de más de unos 15 segundos (WA-04 / WRK-01, verificado).
- El trabajo sin confirmar (outbox 0107) va en la dirección correcta, pero no es seguro desplegarlo hasta corregir el orden de despliegue, el bloqueo de tabla y la exclusión de eventos con error.
- El contrato `WhatsAppProvider` es razonablemente neutral, con fugas de Gupshup en al menos doce puntos; añadir un tercer BSP exige tocar router, tipos, enum de base de datos, contratos, webhooks, worker y la interfaz de canales.

## Puntuación

**WhatsApp: 6,5 / 10.** A favor: ingestión disciplinada, IA idempotente, credenciales bien aisladas, SSRF controlado y cuota de difusión transaccional; el trabajo local (0106 y 0107) apunta a lo correcto. En contra: envíos duplicables ante timeouts, pérdida posible de entrantes por 429 o intentos agotados, estados perdidos, difusiones sin tope por nivel ni calidad de Meta, sin retención de datos y rotación de token que deja el canal sin servicio. La mayoría de los P1 se corrigen en pocos días.

## Hallazgos

### WA-01 · Un fallo incierto del BSP se reintenta y puede duplicar el mensaje

- **ID:** WA-01
- **Categoría:** Envío saliente
- **Severidad:** P1
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN; la rama local solo lo cubre en parte
- **Evidencia (archivos y líneas):** `packages/whatsapp/src/gupshup/provider.ts:451-458` y `:383-388`; `packages/whatsapp/src/dialog360/provider.ts` (`request`/`readJson`); `apps/worker/src/outbound.ts:260-271`, `:495-499`, `:527-533`.
- **Impacto:** el mismo mensaje puede llegar dos veces al cliente.
- **Escenario de fallo:** el BSP acepta el mensaje pero la petición da timeout (`AbortSignal.timeout` 15 s), error de red o JSON ilegible tras un 2xx. El adaptador lo marca `retryable:true`; `trackDispatch` lo anota como `providerFailed=true`, `releaseClaim` devuelve el reclamo y BullMQ reenvía hasta 5 veces. Un 502/504 queda igual. En producción, además, cualquier fallo tras el éxito del BSP provoca rollback y reenvío porque no existe el reclamo.
- **Solución:** taxonomía de error con tres clases: `definitive` (4xx), `safe-retry` (429, fallo de DNS o de conexión antes de enviar) y `uncertain` (timeout, 5xx, JSON inválido, reset tras enviar). `uncertain` termina en `send_uncertain` sin reintento; añadir un botón de reenvío manual.
- **Esfuerzo:** M
- **Dependencias:** desplegar la migración 0106 (commit `bd737ce`).
- **Pruebas necesarias:** timeout, 504 y 200 con cuerpo inválido, comprobando una sola llamada al BSP.

### WA-02 · El limitador de webhooks cuenta antes de validar el token

- **ID:** WA-02
- **Categoría:** Ingreso de webhooks
- **Severidad:** P1
- **Estado:** CONFIRMADO (código; verificado de forma independiente en `apps/api/src/webhooks/webhook-guard.middleware.ts:50`). El comportamiento de reintento de los BSP es HIPÓTESIS.
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `apps/api/src/webhooks/webhook-guard.middleware.ts:50-58`; `rate-limiter.ts:10-14` y `:33-38`; `apps/worker/src/broadcasts/index.ts:18-19`.
- **Impacto:** el limitador cuenta todas las peticiones, incluidas las de tokens válidos, con 600/min por token y 1200/min por IP, y responde 429 antes de validar el token.
- **Escenario de fallo:** una difusión al ritmo de la plataforma (300 envíos/min) genera unos 900 callbacks/min de sent/delivered/read, más las respuestas de clientes, y supera el tope por token. Como los BSP llegan desde pocas IP, el tope por IP actúa como tope global (20 eventos/s entre todos los tenants). Los mensajes entrantes pueden recibir 429.
- **Solución:** cobrar el límite solo a peticiones con token desconocido (401); para tokens válidos, un tope alto como válvula de seguridad; no devolver 429 a un token conocido sin haber persistido antes el evento.
- **Esfuerzo:** S–M
- **Dependencias:** ninguna.
- **Pruebas necesarias:** ráfaga de 2000 eventos con token válido sin 429; ráfaga de tokens falsos sí limitada.

### WA-03 · Despliegue de la migración 0107: orden y bloqueo de tabla

- **ID:** WA-03 (alias BD-01; relacionado con INF-02 por el orden de despliegue)
- **Categoría:** Migraciones / despliegue
- **Severidad:** P1
- **Estado:** CONFIRMADO (código)
- **Alcance:** solo rama local
- **Evidencia (archivos y líneas):** `apps/worker/src/processors.ts:129-134`; `packages/db/drizzle/0107_inbound_events_dispatch.sql`; el migrador de drizzle ejecuta todas las migraciones pendientes en una sola transacción (`drizzle-orm/pg-core/dialect.js:60`); `apps/worker/src/inbound-dispatch.ts:177`.
- **Impacto:** (1) Orden: `markProcessed` escribe `dispatch` y `dispatched_at` en todo evento procesado; si el worker se despliega antes que la migración, toda la ingestión falla, `recordFailure` guarda `error` en el primer intento y el barrido excluye esos eventos, que quedan varados. (2) Bloqueo: `ALTER TABLE ADD COLUMN` (x2), un `UPDATE` de toda la tabla y un `CREATE INDEX` sin `CONCURRENTLY` en una transacción mantienen `ACCESS EXCLUSIVE` hasta el commit; los INSERT de los webhooks quedan bloqueados (responden 503).
- **Escenario de fallo:** despliegue automático del worker antes de migrar; o migración sobre una tabla `inbound_events` grande, que no tiene retención.
- **Solución:** migración primero, worker después; índice `CONCURRENTLY` fuera de transacción; backfill en lotes, o evitarlo marcando como "heredados" los eventos anteriores a la migración; `lock_timeout` en la migración.
- **Esfuerzo:** S
- **Dependencias:** INF-02 (mecanismo de migración en el despliegue).
- **Pruebas necesarias:** ejecutar la migración sobre una copia con un volumen realista.

### WA-04 · Los eventos con error no entran en el barrido

- **ID:** WA-04 (alias WRK-01)
- **Categoría:** Recuperación ante caídas
- **Severidad:** P1
- **Estado:** CONFIRMADO (verificado de forma independiente en `apps/worker/src/inbound-dispatch.ts:177`)
- **Alcance:** PRODUCCIÓN para los reintentos cortos (producción no tiene barrido); el hueco del barrido es de la rama local
- **Evidencia (archivos y líneas):** `apps/worker/src/worker.ts:35-37` (`recordFailure` en cada intento); `apps/worker/src/inbound-dispatch.ts:177` (exige `processedAt IS NOT NULL OR error IS NULL`); `INBOUND_JOB_OPTIONS` en `apps/worker/src/inbound-dispatch.ts:31-36` y `apps/api/src/webhooks/webhooks.service.ts:70`; backoff de 5 intentos en `webhooks.service.ts:20-25` (1+2+4+8 s, unos 15 s).
- **Impacto:** un mensaje entrante puede perderse sin rastro para el cliente y sin alerta.
- **Escenario de fallo:** un failover de Postgres o Redis de más de 15 s agota los intentos; como el primer fallo ya grabó `error`, el evento queda sin procesar y fuera del barrido.
- **Solución:** reintentar en el barrido los eventos con error transitorio, con un contador `sweep_attempts`, excluyendo solo los que empiecen por `unrecoverable:`; alargar el backoff (más de 8 intentos, hasta minutos); alertar por eventos sin procesar de más de 5 minutos.
- **Esfuerzo:** S–M
- **Dependencias:** ninguna.
- **Pruebas necesarias:** evento con error transitorio recuperado en el tick siguiente; evento irrecuperable que no entra en bucle; caída simulada de base de datos.

### WA-05 · Estados que llegan antes de fijar `external_id` se descartan

- **ID:** WA-05
- **Categoría:** Idempotencia y orden de estados
- **Severidad:** P2
- **Estado:** CONFIRMADO (el desajuste `gsId ?? id` en Gupshup es HIPÓTESIS, `parse.ts:200`)
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `apps/worker/src/processors.ts:447-458`; `apps/worker/src/outbound.ts:483-486`.
- **Impacto:** se pierden estados y el mensaje queda en un estado equivocado.
- **Escenario de fallo:** `externalId` se escribe solo al hacer commit; un `delivered` o `failed` que llegue antes no encuentra el mensaje, registra un aviso, se marca procesado y nunca se reintenta. La ruta de voz alarga la transacción.
- **Solución:** si el mensaje no existe y el evento tiene menos de unos 10 minutos, no marcarlo procesado y reencolar con retraso; o guardar el estado pendiente y aplicarlo al fijar `external_id`.
- **Esfuerzo:** M
- **Dependencias:** ninguna.
- **Pruebas necesarias:** No indicado por la auditoría.

### WA-06 · Rotar el token del webhook deja el canal sin servicio

- **ID:** WA-06
- **Categoría:** Webhooks
- **Severidad:** P2
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `apps/api/src/channels/channels.controller.ts:522-545` (rotación); para 360dialog existe `setWebhook` en `:402`.
- **Impacto:** tras rotar, el webhook del BSP sigue apuntando al token antiguo y todo se descarta con 401.
- **Escenario de fallo:** el 401 no genera alerta; el canal queda mudo hasta que alguien lo nota.
- **Solución:** en 360dialog, llamar a `setWebhook` al rotar; mantener el token anterior válido durante un periodo de gracia; mostrar la URL nueva y avisar ante 401 repetidos sobre un token que existió.
- **Esfuerzo:** S–M
- **Dependencias:** ninguna.
- **Pruebas necesarias:** No indicado por la auditoría.

### WA-07 · Autenticidad del webhook basada solo en un token guardado en claro

- **ID:** WA-07 (relacionado con SEC-03, informe 02)
- **Categoría:** Autenticación del webhook
- **Severidad:** P2
- **Estado:** CONFIRMADO (diseño); la disponibilidad de cabeceras personalizadas en 360dialog es HIPÓTESIS
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `packages/whatsapp/src/webhook-token.ts:3-8`; `packages/db/src/schema/channel-connections.ts:29`; `signature_valid` es siempre false (`webhooks.service.ts:63`).
- **Impacto:** la autenticidad depende de un token de 256 bits en la URL, guardado en claro; una filtración permite inyectar mensajes falsos en ese tenant.
- **Escenario de fallo:** la URL aparece en logs de un proxy (no verificable).
- **Solución:** guardar el hash del token; exigir además un secreto por cabecera si el BSP lo permite; comparar el token en la aplicación con `safeEqualToken` (hoy la comparación es `=` en SQL).
- **Esfuerzo:** M
- **Dependencias:** WA-06.
- **Pruebas necesarias:** No indicado por la auditoría.

### WA-08 · Las difusiones ignoran la calidad y el nivel de Meta

- **ID:** WA-08
- **Categoría:** Difusiones / límites del proveedor
- **Severidad:** P2
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `apps/worker/src/channel-quality.ts:57-66` guarda `messagingLimit`, `qualityRating` y `accountStatus`, pero ningún envío los consulta; `apps/worker/src/queue.ts:37-42` (backoff de 2, 4, 8 y 16 s).
- **Impacto:** una difusión continúa sobre un número restringido o marcado; no hay tope diario de destinatarios únicos según el nivel de Meta; el ritmo es fijo (300/min por tenant) sin coordinación entre tenants del mismo BSP.
- **Escenario de fallo:** un 429 del BSP se agota en unos 30 s y el mensaje queda `failed` de forma permanente.
- **Solución:** pausar la difusión si el canal está restringido; aplicar el tope según el nivel; respetar `Retry-After` y usar un backoff más largo para 429.
- **Esfuerzo:** M
- **Dependencias:** WA-01 (taxonomía de errores).
- **Pruebas necesarias:** No indicado por la auditoría.

### WA-10 · Mensajes de difusión con job perdido no se recuperan pasada una hora

- **ID:** WA-10
- **Categoría:** Recuperación
- **Severidad:** P2
- **Estado:** HIPÓTESIS
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `apps/worker/src/broadcasts/pg-store.ts:117-133` solo reencola mensajes de difusión con menos de 1 hora.
- **Impacto:** el mensaje queda `queued` y el destinatario `pending`; la difusión nunca se completa.
- **Escenario de fallo:** Redis se reinicia sin persistencia y el job se pierde.
- **Solución:** barrido genérico de mensajes `queued` sin job, con un tope de edad.
- **Esfuerzo:** S
- **Dependencias:** conocer la persistencia de Redis en producción.
- **Pruebas necesarias:** reproducirlo con Redis reiniciado.

### WA-11 · El worker no vuelve a comprobar la ventana de 24 horas

- **ID:** WA-11
- **Categoría:** Ventana de atención
- **Severidad:** P3
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** la API la valida con el reloj de la base de datos (`conversations.controller.ts:389-404`) y la IA en `ai/turn.ts:209`; `processSendMessage` (`outbound.ts:427-431`) no la revisa.
- **Impacto:** un texto encolado que se envía o reintenta pasada la ventana lo rechaza el BSP y queda `failed`. No se envía fuera de ventana de forma silenciosa.
- **Escenario de fallo:** reintento tardío de un mensaje de texto libre.
- **Solución:** comprobar la ventana en el worker para mensajes de texto libre.
- **Esfuerzo:** S
- **Dependencias:** ninguna.
- **Pruebas necesarias:** No indicado por la auditoría.

### WA-12 · El outbox descarta jobs cuya cola no existe en el worker

- **ID:** WA-12
- **Categoría:** Outbox
- **Severidad:** P3
- **Estado:** CONFIRMADO
- **Alcance:** solo rama local
- **Evidencia (archivos y líneas):** `apps/worker/src/inbound-dispatch.ts:118-121`.
- **Impacto:** pérdida permanente y silenciosa del job (por ejemplo, `mediaQueue` ausente sin S3).
- **Escenario de fallo:** el worker que reanuda no tiene la cola de un job pendiente; lo descarta con un aviso y lo quita de `dispatch`.
- **Solución:** dejar el job pendiente y alertar en lugar de descartarlo.
- **Esfuerzo:** S
- **Dependencias:** ninguna.
- **Pruebas necesarias:** No indicado por la auditoría.

### WA-13 · Clave de dedupe global entre conexiones

- **ID:** WA-13 (mismo tema que F5 del escaneo previo)
- **Categoría:** Deduplicación
- **Severidad:** P3
- **Estado:** HIPÓTESIS
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `ON CONFLICT (provider, dedupe_key)` global (0052); `webhooks.service.ts:65`.
- **Impacto:** si la clave ya pertenece a otra conexión, el evento se descarta con 200 sin registrar nada.
- **Escenario de fallo:** un tenant con token válido reserva claves de identificadores ajenos. Los identificadores de mensaje no son adivinables; riesgo bajo.
- **Solución:** registrar el caso o incluir la conexión en la clave.
- **Esfuerzo:** S
- **Dependencias:** ninguna.
- **Pruebas necesarias:** test con dos tenants y la misma clave.

### WA-14 · Plantillas limitadas al cuerpo de texto

- **ID:** WA-14
- **Categoría:** Plantillas
- **Severidad:** P3
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `dialog360/provider.ts` (`submitTemplate`) envía solo el componente BODY; `gupshup/provider.ts:208-216` usa `templateType: "TEXT"`. Aspecto positivo: el envío exige plantilla `approved` con `external_id` y parámetros validados (`outbound.ts:140-147`).
- **Impacto:** no se admiten cabeceras con medios, botones ni pie; una plantilla pausada puede enviarse hasta la siguiente sincronización.
- **Escenario de fallo:** No indicado por la auditoría.
- **Solución:** No indicado por la auditoría (ampliar componentes y acortar la sincronización de estados).
- **Esfuerzo:** M
- **Dependencias:** ninguna.
- **Pruebas necesarias:** No indicado por la auditoría.

### Hallazgos relacionados tratados en otros informes

| ID | Alias | Tema | Severidad | Informe |
|---|---|---|---|---|
| WA-09 | WRK-04, ARQ-07 | Sin retención de `inbound_events`; filas `ignored:` sin cerrar | P2 | [07_BASE_DATOS_Y_WORKERS.md](07_BASE_DATOS_Y_WORKERS.md) |
| WRK-02 | ESC-02 | Producción sin barrido ni outbox | P1 | [07_BASE_DATOS_Y_WORKERS.md](07_BASE_DATOS_Y_WORKERS.md) |
| VEN-05 | — | Envío de presupuesto sin outbox (HIPÓTESIS) | P2 | [05_CRM_VENTAS_Y_PRESUPUESTOS.md](05_CRM_VENTAS_Y_PRESUPUESTOS.md) |
| VEN-06 | — | Presupuesto no enviable fuera de la ventana de 24 h | P2 | [05_CRM_VENTAS_Y_PRESUPUESTOS.md](05_CRM_VENTAS_Y_PRESUPUESTOS.md) |

## Tiempo real y concurrencia del inbox

Estos hallazgos se documentan completos en [05_CRM_VENTAS_Y_PRESUPUESTOS.md](05_CRM_VENTAS_Y_PRESUPUESTOS.md) y [08_FRONTEND_UX_UI.md](08_FRONTEND_UX_UI.md); aquí se resumen por su relación con la mensajería.

| ID | Severidad | Estado | Resumen | Evidencia |
|---|---|---|---|---|
| CRM-03 | P2 | CONFIRMADO | SSE sin `id:` ni `Last-Event-ID`; la recuperación de huecos depende de un refetch tras reconectar; el cliente no tiene watchdog | `events.controller.ts:100-107`, `realtime.hub.ts:111`, `use-tenant-events.ts:72-77` |
| CRM-04 | Bajo | CONFIRMADO | Redis pub/sub por tenant (correcto para varias instancias); el límite de 5 streams es por proceso; el stream entrega eventos de todo el tenant a agentes con visibilidad `own` (solo identificadores) | `realtime.hub.ts`, `events.controller.ts:35` |
| CRM-06 | P2 | CONFIRMADO (código) | El envío de un agente no asigna la conversación ni cambia el modo de IA; dos agentes pueden responder a la vez sin aviso | `conversations.controller.ts:361-452` |
| CRM-08 | P2 | CONFIRMADO | `assign` y `setStatus` usan `FOR UPDATE` sin comparar versión: gana el último | `inbox-v2.controller.ts:213-228`, `:258-273`, `:300` |
| FE-07 | P2 | CONFIRMADO | Errores silenciados en el inbox; el estado de filtros y la conversación seleccionada no se reflejan en la URL | `InboxView.tsx:122-124,130-132,138-140`, `use-thread.ts:36-41` |

## Evaluación del trabajo sin confirmar (outbox 0107 / ADR 0028)

Esta sección fusiona la valoración del auditor de WhatsApp y la del auditor de base de datos y workers.

### Qué resuelve bien

- Cierra la ventana "commit hecho, `add` falló": `markProcessed` guarda en la misma transacción la lista `dispatch` (identificadores, sin datos sensibles) y `flushDispatch` la vacía tras cada `add`. Cubre IA, medios, comando del dueño, extracción de pedidos y confirmación de baja.
- Cierra el hueco de la API: evento guardado pero nunca encolado.
- La reanudación es segura: `isEventProcessed` (`inbound-dispatch.ts:70-74`, `processors.ts:163`) evita repetir la ingesta; los `jobId` deterministas hacen inocuo repetir un `add`.
- No hay riesgo de doble respuesta de IA por el barrido (idempotencia de `ai/turn.ts`).
- El barrido es razonable: ventana de 60 s a 24 h, paginado por keyset (`received_at`, `id`); un tenant que falla no bloquea a los demás; solo elimina un job `failed` o `completed` antes de reencolar.
- El índice parcial coincide con el predicado de la consulta del barrido.

### Qué deja abierto

1. WA-04 / WRK-01: los eventos con `error` no se barren, y el error se graba en cada intento.
2. WA-03 / BD-01: orden de despliegue y bloqueo de tabla.
3. WA-12: pérdida silenciosa por cola ausente (`inbound-dispatch.ts:119`).
4. WA-05: estados fuera de orden, que el barrido no puede arreglar porque ya están procesados.
5. WA-09 / WRK-04: filas `ignored:` e índice parcial sin retención.
6. El outbox solo cubre el fallo del `add`. Si el job ya está en Redis y Redis pierde datos, el job se pierde; los jobs de IA, medios y extracción de pedidos no tienen barrido propio.
7. Sin métricas ni alertas del backlog (eventos sin procesar de más de N minutos, `failedTenants`, eventos de más de 24 h abandonados).
8. Ventana de barrido de 24 h: lo anterior se abandona sin aviso.
9. Los eventos ya procesados antes del despliegue con jobs perdidos no se recuperan (lo reconoce el ADR).
10. Barrido secuencial por tenant cada minuto: N consultas por tick; crece linealmente con los tenants. El contador `enqueued` también cuenta eventos cuyo `add` se ignora.
11. En la reanudación (`duplicate: true`) no se vuelve a publicar `message.received` al tiempo real (`processors.ts:419`).
12. El barrido corre en cada instancia del worker; es seguro por `jobId`, pero multiplica consultas.
13. Los tests nuevos (`inbound-dispatch.test.ts`) no han pasado por CI ni se ejecutaron en esta auditoría; no se confirmó que cubran la concurrencia entre el barrido y el job original.

### Veredicto

El diseño es correcto, está bien acotado y es claramente mejor que producción. Resuelve la pérdida por fallo de encolado. No resuelve la pérdida por agotamiento de intentos (WA-04), que es el escenario más probable en un corte de base de datos. Con WA-03 y WA-04 corregidos es seguro desplegarlo.

## Contrato `WhatsAppProvider`

**Calidad.** La interfaz es razonablemente neutral (`packages/whatsapp/src/provider.ts`, `router.ts`), con un enrutador por `conn.provider` y tipos normalizados (`types.ts`). Carencias:

- El error solo expone un booleano `retryable`, sin distinguir `uncertain`, `rateLimited`, `retryAfter` ni `auth`. De ahí WA-01 y WA-08.
- `WhatsAppConnection` mezcla conceptos de Gupshup.
- El analizador de payloads de Meta vive en el directorio de Gupshup, y 360dialog lo importa de ahí.

**Fugas de Gupshup fuera del adaptador:**

- `packages/whatsapp/src/types.ts:106` (unión `"gupshup" | "360dialog"`) y `:112-114` (`partnerAppId`, `partnerToken`).
- `packages/whatsapp/src/router.ts:34` (nombres fijos).
- `packages/whatsapp/src/dialog360/provider.ts:3` (importa `parseV3` desde `../gupshup/parse.js`).
- `apps/api/src/webhooks/inbound-event-store.ts:4` (`BspProvider`).
- `apps/api/src/webhooks/webhooks.controller.ts:79` y `:100`: un controlador y una ruta por BSP.
- `apps/api/src/webhooks/webhooks.module.ts:59`: rutas literales `/webhooks/gupshup` y `/webhooks/360dialog`.
- `apps/worker/src/outbound.ts:37` y `:436`: `GUPSHUP_API_KEY_PURPOSE` para todos los BSP; también en `:589` y en `apps/worker/src/templates/sync.ts:10` y `:52`.
- `apps/worker/src/outbound.ts:82`: `sanitizeError` con nombres de proveedor fijos.
- `apps/worker/src/notifications/channel-credentials.ts:7` y `:12`.
- `apps/api/src/channels/channels.controller.ts:52-57,90-148`: verificador, billetera y partner de Gupshup.
- `apps/api/src/whatsapp-profile/whatsapp-profile.controller.ts:96`: solo Gupshup.
- `packages/db/src/schema/channel-connections.ts` (columnas `gupshupAppId`, `partnerTokenEncrypted`) y el enum `channel_provider`.
- `packages/contracts/src/channels.ts` y `errors.ts`.

**Para añadir un tercer BSP hay que modificar:** el router, `types.ts`, el enum de base de datos (con migración), `contracts`, el webhook (controlador, módulo y hook de cuerpo), `inbound-event-store`, el mapeo de errores en el worker, la lógica de plantillas y el controlador y la interfaz de conexión de canales.

## Lo que está sólido

- **Token del webhook:** 32 bytes aleatorios en base64url, expresión regular estricta (`webhooks.constants.ts:20-24`); 401 uniforme con piso de 150 ms y jitter (`webhooks.controller.ts:44-53`).
- **Función de ingesta:** `ingest_inbound_event` SECURITY DEFINER (0052:514-574) exige tenant activo, conexión no deshabilitada y proveedor coincidente; límite de 1 MiB en la ruta y en la función (`webhooks.module.ts:59`, 0052:543).
- **Idempotencia de entrada:** se guarda el evento antes de encolar y se reencola cuando ya existía (`webhooks.service.ts:61-74`); si falla se responde 503; mensajes únicos por `(tenant, external_id)` (`processors.ts:257-286`).
- **Estados solo hacia adelante** (`status.ts`) y lock por contacto y conexión al crear conversaciones (`processors.ts:235`).
- **Una sola respuesta de IA por mensaje** (`ai/turn.ts:342-351`, `aiReplyClientMessageId`); envíos manuales idempotentes por `clientMessageId`.
- **Credenciales:** cifradas con AAD que incluye `tenantId` y propósito (`outbound.ts:436`); el cliente se construye por mensaje, sin caché cruzada.
- **Medios:** Gupshup solo https, lista de hosts permitidos, sin redirecciones, límite en streaming (`gupshup/provider.ts:300-362`); 360dialog re-enraíza la URL al host propio.
- **Difusiones:** revalidan el consentimiento al enviar (`broadcasts/engine.ts:56`) y consumen la cuota del plan en la misma transacción (`broadcasts.controller.ts:277`).
- **Escaneo previo:** F26 (toma de control de un canal 360dialog ajeno) y F27 (limitador con cubo global) están corregidos; ver informe 02.

## No verificable

- Política de reintentos de Gupshup y 360dialog ante 429 o 5xx (clave del impacto real de WA-02).
- Si 360dialog admite cabeceras personalizadas en el webhook (WA-07).
- Configuración de Redis (persistencia AOF, `noeviction`), que condiciona WA-04 y WA-10.
- Logs del proxy de Railway con la ruta que contiene el token.
- Cabeceras con las que se sirven los adjuntos desde el almacenamiento.
- Estado real de las migraciones en producción y volumen de `inbound_events`.
- Intervalo de la sincronización de plantillas.
- No se ejecutaron tests.
