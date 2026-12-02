# 12 · Plan de correcciones

**Alcance y método.** Plan derivado de la auditoría de solo lectura del 2026-12-02 (`origin/main c01478c`, rama `fix/correcciones-criticas-auditoria` en `bd737ce` más trabajo sin confirmar). **Nada de este plan está implementado ni autorizado**: es una propuesta para decisión del propietario. Esfuerzo: S menos de 1 día, M de 1 a 3 días, L más de 3 días. Los identificadores remiten a los informes 01 a 11.

## Orden recomendado

1. Semana 0: verificaciones en producción, enlace de presupuesto y aterrizaje seguro de la rama.
2. Fases 1 a 8, en orden. Las fases agrupan el trabajo por área; dentro de cada una, las tareas P1 van primero.
3. La página `/q/[token]` (VEN-01) pertenece por área a la Fase 5, pero se adelanta a la Semana 0 por ser el único P0 confirmado.
4. La tarea F8-1 (observabilidad mínima) es P1 y es dependencia de F6-2 y F7-1: conviene adelantarla en cuanto termine la Semana 0, aunque por área pertenezca a la Fase 8.
5. Condición para vender en autoservicio: Semana 0, Fases 1 y 2, y las tareas P1 de las Fases 4 a 8.

## Semana 0 · Antes de cualquier otra cosa

### S0-1 · Verificar el rol de base de datos en Railway

- **Prioridad:** P1 (pasa a P0 si el rol es dueño o tiene BYPASSRLS)
- **Hallazgos que cubre:** MT-01
- **Problema:** si `DATABASE_URL` usa el rol dueño, el RLS no aísla nada.
- **Solución:** consultar en producción `current_user`, `rolsuper` y `rolbypassrls` para api y worker. Es una verificación; no requiere código.
- **Archivos afectados:** ninguno.
- **Dependencias:** acceso a Railway.
- **Riesgos:** ninguno; es de solo lectura.
- **Esfuerzo:** S
- **Criterios de aceptación:** api y worker se conectan con un rol que no es dueño, ni superusuario, ni tiene BYPASSRLS.
- **Tests requeridos:** ninguno en esta tarea (el control automático es la tarea F1-1).

### S0-2 · Verificar backups y recuperación

- **Prioridad:** P0 pendiente de verificar
- **Hallazgos que cubre:** INF-04
- **Problema:** no hay evidencia de backups, PITR ni restauración probada.
- **Solución:** comprobar la configuración en Railway, activar lo que falte, documentar RPO y RTO y hacer una restauración de prueba.
- **Archivos afectados:** un runbook nuevo en `docs/runbooks/`.
- **Dependencias:** acceso a Railway.
- **Riesgos:** la restauración de prueba debe hacerse en un entorno aislado.
- **Esfuerzo:** M
- **Criterios de aceptación:** existe un backup reciente, una restauración completada y un runbook.
- **Tests requeridos:** restauración de prueba documentada.

### S0-3 · Crear la página pública del presupuesto

- **Prioridad:** P0 (VEN-01 es el único P0 confirmado de la auditoría)
- **Hallazgos que cubre:** VEN-01 (y prepara VEN-07 y VEN-12)
- **Problema:** el enlace `/q/<token>` que recibe el cliente responde 404.
- **Solución:** página `apps/web/src/app/q/[token]/page.tsx` que consuma la API pública existente, con estados de carga, caducado, ya aceptado y error.
- **Archivos afectados:** `apps/web/src/app/q/[token]/` (nuevo); posible ajuste del matcher en `apps/web/src/middleware.ts`.
- **Dependencias:** confirmar `PUBLIC_WEB_URL` en producción.
- **Riesgos:** página pública sin autenticación: aplicar límite de tasa y no exponer datos más allá del presupuesto.
- **Esfuerzo:** S–M
- **Criterios de aceptación:** un presupuesto enviado desde el panel se abre y se acepta desde el enlace recibido.
- **Tests requeridos:** e2e de extremo a extremo; test que falle si la URL generada por la API no corresponde a una ruta de la web.

Nota: por área esta tarea pertenece a la Fase 5 (CRM, ventas y automatizaciones); se adelanta a la Semana 0.

### S0-4 · Aterrizar la rama de forma segura

- **Prioridad:** P1
- **Hallazgos que cubre:** ARQ-02, WA-03 / BD-01, WA-04 / WRK-01, WRK-02 / ESC-02, WA-12, TST-03, INF-05, PAG-04 / MT-03, PAG-01
- **Problema:** tres commits y 25 rutas sin confirmar contienen arreglos críticos, pero el outbox tiene dos defectos y la migración 0107 no es segura.
- **Solución:** en este orden: (1) corregir la exclusión de eventos con error en el barrido; (2) reescribir la migración 0107 (índice concurrente, backfill por lotes o sin backfill, `lock_timeout`); (3) no descartar jobs cuando falta la cola; (4) corregir PAG-01 antes de activar referidos con 0105; (5) confirmar journal, SQL, schema, worker y tests en un solo commit; (6) CI en verde; (7) desplegar **la migración antes que el worker**.
- **Archivos afectados:** `apps/worker/src/inbound-dispatch.ts`, `apps/worker/src/processors.ts`, `apps/worker/src/worker.ts`, `packages/db/drizzle/0107_inbound_events_dispatch.sql`, `packages/db/drizzle/meta/_journal.json`, `packages/db/src/schema/inbound-events.ts`, tests del worker, funciones SQL de referidos.
- **Dependencias:** S0-1 y S0-2 completadas; mecanismo de migración manual mientras no exista F6-1.
- **Riesgos:** bloqueo de `inbound_events` durante la migración; worker desplegado antes que la migración.
- **Esfuerzo:** M
- **Criterios de aceptación:** un evento con error transitorio se recupera; la migración se ensaya sobre una copia con volumen real sin bloquear inserciones; referidos operativos sin doble uso de créditos.
- **Tests requeridos:** `inbound-dispatch.test.ts` ampliado; ensayo de migración; tests SQL de PAG-01; `referrals-owner-policy.test.ts`.

## Fase 1: seguridad y aislamiento multi-tenant

### F1-1 · Control del rol de base de datos al arrancar

- **Prioridad:** P1
- **Hallazgos que cubre:** MT-01
- **Problema:** nada impide arrancar con un rol que anula el RLS.
- **Solución:** comprobación al inicio de api y worker que aborte si el rol es dueño, superusuario o tiene BYPASSRLS.
- **Archivos afectados:** `packages/db/src/client.ts`, `apps/api/src/main.ts`, `apps/worker/src/index.ts`.
- **Dependencias:** S0-1.
- **Riesgos:** impedir el arranque en un entorno mal configurado (es el objetivo).
- **Esfuerzo:** S
- **Criterios de aceptación:** el arranque con la URL del migrador falla con un mensaje claro.
- **Tests requeridos:** test de arranque con rol indebido.

### F1-2 · Límite por cuenta y 2FA para administradores

- **Prioridad:** P2
- **Hallazgos que cubre:** SEC-01, ARQ-06
- **Problema:** login limitado solo por IP; sin 2FA.
- **Solución:** límite por correo con backoff que no permita bloquear cuentas ajenas; TOTP obligatorio para `platform_admins`; confirmar que el limitador usa Redis.
- **Archivos afectados:** `apps/api/src/auth/`.
- **Dependencias:** ninguna.
- **Riesgos:** bloqueo de usuarios legítimos.
- **Esfuerzo:** M
- **Criterios de aceptación:** un ataque distribuido contra una cuenta se frena; un administrador no entra sin segundo factor.
- **Tests requeridos:** tests de límite y de flujo TOTP.

### F1-3 · Visibilidad `own` uniforme

- **Prioridad:** P2
- **Hallazgos que cubre:** CRM-05 (F37), CRM-04
- **Problema:** contactos, panel y adjuntos no aplican la visibilidad del agente.
- **Solución:** función común de visibilidad aplicada en todos los endpoints.
- **Archivos afectados:** `apps/api/src/contacts/contacts.controller.ts`, `apps/api/src/inbox/inbox-v2.controller.ts`, `apps/api/src/inbox/attachments.controller.ts`.
- **Dependencias:** ninguna.
- **Riesgos:** ocultar datos que algún flujo necesita.
- **Esfuerzo:** S–M
- **Criterios de aceptación:** un agente `own` recibe 404 en recursos de conversaciones ajenas.
- **Tests requeridos:** tests de autorización por endpoint.

### F1-4 · Endurecimientos menores

- **Prioridad:** P3
- **Hallazgos que cubre:** SEC-02, MT-02, IA-04, VEN-08, F28
- **Problema:** `sql.raw` latente, scope del worker, campo de contacto libre, precio libre sin control, `new RegExp` con entrada externa.
- **Solución:** parametrizar; lista blanca de campos; límite por rol en líneas libres; escapar o limitar la expresión regular.
- **Archivos afectados:** `apps/api/src/billing/plan-limits.service.ts`, `packages/contracts/src/ai.ts`, `apps/api/src/sales/quote.service.ts`, `packages/whatsapp/src/dialog360/provider.ts`.
- **Dependencias:** ninguna.
- **Riesgos:** bajos.
- **Esfuerzo:** M
- **Criterios de aceptación:** cada punto con su test.
- **Tests requeridos:** unitarios por caso.

## Fase 2: fiabilidad de WhatsApp y procesamiento de eventos

### F2-1 · Taxonomía de errores del proveedor

- **Prioridad:** P1
- **Hallazgos que cubre:** WA-01, WA-08, WA-11
- **Problema:** un timeout se reintenta y duplica el mensaje.
- **Solución:** clases `definitive`, `safe-retry` y `uncertain`; estado `send_uncertain` con reenvío manual; respeto de `Retry-After`; pausa de difusiones por calidad del canal.
- **Archivos afectados:** `packages/whatsapp/src/provider.ts`, `types.ts`, `gupshup/provider.ts`, `dialog360/provider.ts`, `apps/worker/src/outbound.ts`, `apps/worker/src/broadcasts/`.
- **Dependencias:** S0-4 (migración 0106 desplegada).
- **Riesgos:** mensajes que antes se reintentaban quedan pendientes de decisión humana.
- **Esfuerzo:** M
- **Criterios de aceptación:** ante timeout, 504 o cuerpo inválido hay una sola llamada al BSP.
- **Tests requeridos:** los tres casos, por proveedor.

### F2-2 · Limitador de webhooks solo para tokens desconocidos

- **Prioridad:** P1
- **Hallazgos que cubre:** WA-02
- **Problema:** callbacks legítimos pueden recibir 429.
- **Solución:** cobrar el límite a los 401; tope alto de seguridad para tokens válidos.
- **Archivos afectados:** `apps/api/src/webhooks/webhook-guard.middleware.ts`, `rate-limiter.ts`.
- **Dependencias:** ninguna.
- **Riesgos:** menor protección ante un token válido abusivo.
- **Esfuerzo:** S–M
- **Criterios de aceptación:** 2000 eventos con token válido sin 429.
- **Tests requeridos:** ráfaga válida y ráfaga de tokens falsos.

### F2-3 · Estados fuera de orden y rotación de token

- **Prioridad:** P2
- **Hallazgos que cubre:** WA-05, WA-06, WA-07, WA-10, WA-13, VEN-05
- **Problema:** estados perdidos; la rotación deja el canal mudo; jobs perdidos no se recuperan.
- **Solución:** reencolar estados sin mensaje; periodo de gracia y `setWebhook` al rotar; hash del token; barrido de mensajes `queued`.
- **Archivos afectados:** `apps/worker/src/processors.ts`, `apps/api/src/channels/channels.controller.ts`, `packages/whatsapp/src/webhook-token.ts`, `apps/worker/src/broadcasts/pg-store.ts`.
- **Dependencias:** S0-4.
- **Riesgos:** migración del token a hash.
- **Esfuerzo:** L
- **Criterios de aceptación:** un estado adelantado se aplica; rotar no interrumpe el servicio.
- **Tests requeridos:** por cada caso.

## Fase 3: pagos, suscripciones y consistencia

Los referidos (PAG-04 / MT-03 y PAG-01) pertenecen por área a esta fase, pero se resuelven en la tarea S0-4 porque su corrección ya está en la rama actual.

### F3-1 · Reembolsos y disputas

- **Prioridad:** P2
- **Hallazgos que cubre:** PAG-02, PAG-03 / VEN-09, PAG-05, PAG-06, PAG-07
- **Problema:** ni la suscripción por tarjeta ni los pedidos procesan reembolsos.
- **Solución:** manejar los eventos de reembolso y disputa; transición a `refunded`; registrar el pago aunque el pedido ya esté pagado.
- **Archivos afectados:** `apps/worker/src/subscription-billing/stripe.ts`, funciones SQL de suscripción, `apps/api/src/payments/payment-ledger.ts`, `packages/domain/src/orders/state.ts`.
- **Dependencias:** ninguna. **Requiere revisión específica de lógica de dinero.**
- **Riesgos:** revocar acceso por un evento mal interpretado.
- **Esfuerzo:** L
- **Criterios de aceptación:** un reembolso en Stripe retira el periodo y revoca la recompensa del referido.
- **Tests requeridos:** worker y SQL de pagado → reembolsado; ledger con `payment.refunded`.

## Fase 4: IA, agentes y permisos de ejecución

### F4-1 · Verificación de cifras y vigencia del conocimiento

- **Prioridad:** P1
- **Hallazgos que cubre:** IA-01, IA-02, IA-07, IA-08
- **Problema:** las cifras no se contrastan con el fragmento citado; editar un producto no actualiza su fragmento.
- **Solución:** validador determinista de cifras; regenerar el fragmento al editar o archivar; filtrar vigencia en la consulta; guardar afirmaciones y fragmentos recuperados.
- **Archivos afectados:** `packages/domain/src/ai-policy/policy.ts`, `apps/api/src/commerce/products.controller.ts`, `apps/worker/src/ai/turn.ts`, `sales-actions.ts`, `knowledge-search.ts`.
- **Dependencias:** ninguna.
- **Riesgos:** más derivaciones a humano por falsos positivos.
- **Esfuerzo:** L
- **Criterios de aceptación:** una cifra que no está en el fragmento citado nunca se envía en automático.
- **Tests requeridos:** tabla de casos adversarios; test de edición y archivado de producto.

### F4-2 · Ráfagas y coste

- **Prioridad:** P2
- **Hallazgos que cubre:** IA-05, IA-06, ESC-04, WRK-07, IA-03
- **Problema:** un turno por mensaje; sin `maxTokens`; sin equidad.
- **Solución:** ventana de espera por conversación; `maxTokens`; presupuesto por defecto en BYOK; límites por tenant; fecha de actualización de las fuentes en el prompt.
- **Archivos afectados:** `apps/worker/src/processors.ts`, `apps/worker/src/ai/turn.ts`, `plan-gate.ts`.
- **Dependencias:** ninguna.
- **Riesgos:** respuestas algo más lentas por la espera.
- **Esfuerzo:** M
- **Criterios de aceptación:** tres mensajes seguidos generan un solo turno.
- **Tests requeridos:** ráfaga; tope de tokens.

### F4-3 · División del turno de IA

- **Prioridad:** P2
- **Hallazgos que cubre:** ARQ-08
- **Problema:** 1.068 líneas en un archivo.
- **Solución:** división por etapas, con tests de caracterización previos.
- **Archivos afectados:** `apps/worker/src/ai/turn.ts`.
- **Dependencias:** F4-1 y F4-2 terminadas.
- **Riesgos:** regresiones.
- **Esfuerzo:** L
- **Criterios de aceptación:** mismo comportamiento con la suite actual.
- **Tests requeridos:** caracterización.

## Fase 5: CRM, ventas y automatizaciones

La página pública del presupuesto (VEN-01) pertenece a esta fase y se adelanta a la Semana 0 (tarea S0-3).

### F5-1 · Ciclo de vida del presupuesto

- **Prioridad:** P1
- **Hallazgos que cubre:** VEN-02, VEN-07, VEN-12, VEN-13, VEN-06, ARQ-09
- **Problema:** sin cancelar, revisar ni caducar; la aceptación no avisa a nadie.
- **Solución:** máquina de estados en `packages/domain`; job de caducidad; notificación al aceptar; envío por plantilla fuera de la ventana.
- **Archivos afectados:** `packages/domain/src/`, `apps/api/src/sales/quotes.controller.ts`, `public-quotes.controller.ts`, worker de tareas periódicas.
- **Dependencias:** S0-3.
- **Riesgos:** presupuestos existentes en estados antiguos.
- **Esfuerzo:** L
- **Criterios de aceptación:** un presupuesto enviado puede cancelarse y revisarse; caduca solo; el equipo recibe aviso de la aceptación.
- **Tests requeridos:** tests de transición en dominio; e2e.

### F5-2 · Conversión a pedido sin bloqueos

- **Prioridad:** P2
- **Hallazgos que cubre:** VEN-03, VEN-04, VEN-10, VEN-11, VEN-14, IA-09, IA-10
- **Problema:** cantidades fraccionarias y líneas de IA impiden convertir.
- **Solución:** admitir decimales o validarlos antes; resolver variantes; fijar el presupuesto objetivo en las acciones de IA.
- **Archivos afectados:** `apps/api/src/sales/`, `apps/worker/src/ai/sales-actions.ts`, `packages/domain/src/orders/`.
- **Dependencias:** decisión fiscal sobre el redondeo.
- **Riesgos:** cambios en totales de pedidos nuevos.
- **Esfuerzo:** L
- **Criterios de aceptación:** todo presupuesto aceptado es convertible.
- **Tests requeridos:** casos de conversión por tipo de línea.

### F5-3 · Rendimiento del inbox

- **Prioridad:** P1
- **Hallazgos que cubre:** CRM-01, CRM-02, CRM-11, BD-05
- **Problema:** búsqueda y orden sin índice.
- **Solución:** `pg_trgm` o `tsvector`; columna `activity_at` con índice; contador desnormalizado; cursor en contactos.
- **Archivos afectados:** migraciones nuevas, `apps/api/src/inbox/inbox.queries.ts`, `inbox-v2.controller.ts`, `contacts.controller.ts`.
- **Dependencias:** F6-1 (migraciones seguras).
- **Riesgos:** migración con backfill en tablas grandes.
- **Esfuerzo:** L
- **Criterios de aceptación:** planes de ejecución con índice y tiempos medidos con datos sembrados.
- **Tests requeridos:** `EXPLAIN`; carga.

### F5-4 · Concurrencia y tiempo real

- **Prioridad:** P2
- **Hallazgos que cubre:** CRM-03, CRM-06, CRM-07, CRM-08, CRM-10, FE-07
- **Problema:** último en escribir; eventos perdidos; errores silenciados.
- **Solución:** versión en asignar y cambiar estado; resincronización y watchdog; asignación al responder; errores visibles; estado en la URL.
- **Archivos afectados:** `apps/api/src/inbox/`, `apps/web/src/components/inbox/`, `apps/web/src/lib/hooks/`.
- **Dependencias:** decisión de producto sobre CRM-06 y CRM-07.
- **Riesgos:** cambios de comportamiento visibles para los agentes.
- **Esfuerzo:** L
- **Criterios de aceptación:** dos agentes no se pisan sin aviso.
- **Tests requeridos:** concurrencia; reconexión.

### F5-5 · Contactos: fusión y supresión

- **Prioridad:** P2
- **Hallazgos que cubre:** CRM-09, BD-04, BD-03
- **Problema:** sin fusión ni anonimización.
- **Solución:** fusión de contactos y anonimización que conserve el historial.
- **Archivos afectados:** `apps/api/src/contacts/`, esquema y migraciones.
- **Dependencias:** F8-3.
- **Riesgos:** pérdida de datos por fusión errónea.
- **Esfuerzo:** L
- **Criterios de aceptación:** una solicitud de supresión se atiende sin borrar el historial comercial.
- **Tests requeridos:** fusión y anonimización con aislamiento de tenant.

## Fase 6: base de datos, workers e infraestructura

### F6-1 · Despliegue como código y migraciones en el pipeline

- **Prioridad:** P1
- **Hallazgos que cubre:** INF-01, INF-02, BD-02, INF-05, INF-07
- **Problema:** despliegue no reproducible; migraciones manuales; healthchecks incompletos.
- **Solución:** configuración de Railway y Vercel en el repositorio; paso de migración previo; readiness en la API y healthcheck en el worker; imágenes fijadas.
- **Archivos afectados:** archivos de configuración nuevos; `infra/docker/`; `.github/workflows/ci.yml`.
- **Dependencias:** acceso a Railway y Vercel.
- **Riesgos:** un error de configuración detiene los despliegues.
- **Esfuerzo:** M
- **Criterios de aceptación:** un despliegue con migración pendiente migra primero y se detiene si falla.
- **Tests requeridos:** despliegue de prueba en staging.

### F6-2 · DLQ, retención y timeouts

- **Prioridad:** P1
- **Hallazgos que cubre:** WRK-03, WRK-04 / WA-09 / ARQ-07, WRK-05 / ESC-01, WRK-06
- **Problema:** jobs fallidos invisibles, tablas sin retención, sin timeouts.
- **Solución:** listener `failed` común con alerta; job de retención; timeouts y pool configurable; apagado con tiempo máximo.
- **Archivos afectados:** `apps/worker/src/index.ts`, `apps/worker/src/queue.ts`, `packages/db/src/client.ts`, job nuevo de retención.
- **Dependencias:** F8-1 (canal de alertas); política de retención (F8-3).
- **Riesgos:** borrar datos que aún se necesiten.
- **Esfuerzo:** M
- **Criterios de aceptación:** un job que agota reintentos genera alerta; `inbound_events` deja de crecer sin límite.
- **Tests requeridos:** agotamiento de reintentos; job de retención; timeout.

### F6-3 · Validación de entorno e higiene

- **Prioridad:** P2
- **Hallazgos que cubre:** INF-06 / ARQ-12, INF-09, ARQ-01 / INF-10, ARQ-03, ARQ-10, ARQ-11, ARQ-04
- **Problema:** variables sin validar, artefactos sin ignorar, documentación desfasada, constantes duplicadas.
- **Solución:** esquema Zod de entorno; `.env.example` completo; `.gitignore`; limpieza de copias huérfanas con confirmación del propietario; actualizar documentación; constantes compartidas con test de contrato.
- **Archivos afectados:** `.env.example`, `.gitignore`, `docs/ARCHITECTURE.md`, `docs/ROADMAP.md`, `packages/contracts/`, `apps/api/src/ai/ai.constants.ts`, `apps/worker/src/queue.ts`.
- **Dependencias:** decisión del propietario sobre el borrado de copias y ramas.
- **Riesgos:** borrar trabajo único en ramas no fusionadas.
- **Esfuerzo:** M
- **Criterios de aceptación:** el arranque falla con una variable obligatoria ausente; `git status` limpio.
- **Tests requeridos:** arranque con variables ausentes; test de contrato de colas.

## Fase 7: frontend, UX/UI y onboarding

### F7-1 · Límites de error y estados de carga

- **Prioridad:** P1
- **Hallazgos que cubre:** FE-01
- **Problema:** pantalla en blanco ante un error.
- **Solución:** `error.tsx`, `loading.tsx`, `not-found.tsx` y `global-error.tsx`.
- **Archivos afectados:** `apps/web/src/app/`, `apps/web/src/app/app/`.
- **Dependencias:** F8-1 para el reporte.
- **Riesgos:** bajos.
- **Esfuerzo:** S
- **Criterios de aceptación:** un error de render muestra una pantalla con reintento.
- **Tests requeridos:** error de render forzado.

### F7-2 · Activación

- **Prioridad:** P1
- **Hallazgos que cubre:** UX-01 / NEG-03, FE-04, UX-03, NEG-08
- **Problema:** de 8 a 12 acciones externas antes de ver valor.
- **Solución:** demostración inmediata; progreso derivado del servidor; alta más corta; eventos de activación.
- **Archivos afectados:** `apps/web/src/components/onboarding/`, `apps/web/src/app/signup/`, `packages/billing/src/lifecycle.ts`.
- **Dependencias:** decisión comercial sobre el inicio de la prueba.
- **Riesgos:** cambio en las reglas de la prueba.
- **Esfuerzo:** L
- **Criterios de aceptación:** un usuario nuevo ve la IA responder en la primera sesión.
- **Tests requeridos:** e2e del alta; medición del embudo.

### F7-3 · Consistencia de interfaz

- **Prioridad:** P2
- **Hallazgos que cubre:** FE-05, FE-06, UX-04, UX-05, UX-06, FE-09, FE-10, FE-02, FE-08, FE-11, FE-13, UX-07, UX-08
- **Problema:** validación manual, diálogos nativos, errores genéricos, fechas inconsistentes.
- **Solución:** esquemas compartidos; diálogo propio; mensajes con siguiente paso; formateador único; pruebas en móvil.
- **Archivos afectados:** `apps/web/src/components/`, `apps/web/src/lib/`.
- **Dependencias:** ninguna.
- **Riesgos:** bajos.
- **Esfuerzo:** L
- **Criterios de aceptación:** ningún `window.confirm`; fechas en la zona de la empresa.
- **Tests requeridos:** unitarios y recorrido en móvil.

## Fase 8: escalabilidad, observabilidad y preparación comercial

### F8-1 · Observabilidad mínima

- **Prioridad:** P1
- **Hallazgos que cubre:** INF-03 / WRK-03 / ARQ-05, INF-08, FE-01 (reporte)
- **Problema:** no hay errores, métricas ni logs estructurados.
- **Solución:** captura de errores en api, worker y web; logs estructurados con tenant e identificador de petición; alertas de jobs fallidos, eventos sin procesar y disponibilidad.
- **Archivos afectados:** `apps/api/src/main.ts`, `apps/worker/src/index.ts`, `apps/web/src/app/`.
- **Dependencias:** elección de proveedor (decisión del propietario); justificar la dependencia nueva.
- **Riesgos:** filtrar datos personales o secretos a un tercero: saneamiento obligatorio.
- **Esfuerzo:** M
- **Criterios de aceptación:** un error provocado llega como alerta en minutos.
- **Tests requeridos:** test de saneamiento de datos sensibles.

### F8-2 · Tests de integración reales, cobertura y carga

- **Prioridad:** P2
- **Hallazgos que cubre:** TST-01, TST-02, TST-04, TST-05, FE-12
- **Problema:** e2e simulados; sin carga ni fallo; sin umbrales.
- **Solución:** e2e contra la pila real (alta, inbox, presupuesto público); fallo en CI si falta la base de datos; umbrales en paquetes de dinero; prueba de carga mínima.
- **Archivos afectados:** `.github/workflows/ci.yml`, `apps/web/playwright.config.ts`, configuración de tests.
- **Dependencias:** entorno de staging.
- **Riesgos:** CI más lento.
- **Esfuerzo:** L
- **Criterios de aceptación:** un defecto como VEN-01 hace fallar CI.
- **Tests requeridos:** los descritos.

### F8-3 · Legal, facturación y soporte

- **Prioridad:** P1
- **Hallazgos que cubre:** NEG-05, NEG-04, UX-02, NEG-01, NEG-02, NEG-06, NEG-07
- **Problema:** textos sin revisar, sin acuerdo de tratamiento de datos, sin facturas, precios duplicados, sin herramientas de soporte.
- **Solución:** revisión profesional; acuerdo y lista de subencargados; registro de aceptación; factura o recibo por cobro; precios desde una sola fuente; vista de diagnóstico por tenant.
- **Archivos afectados:** `apps/web/src/components/site/legal-content.ts`, `apps/web/src/app/signup/`, `packages/billing/src/index.ts`, `apps/api/src/platform/`.
- **Dependencias:** asesoría legal y fiscal (externa).
- **Riesgos:** plazos de terceros.
- **Esfuerzo:** L
- **Criterios de aceptación:** un cliente empresarial puede firmar el acuerdo, recibir factura y ser atendido sin acceso directo a la base de datos.
- **Tests requeridos:** registro de aceptación; coherencia de precios.

## Hallazgos sin tarea asignada

- CRM-12, FE-03 e IA-11 son informativos o de prioridad mínima; no requieren acción.
- SEC-03 queda cubierto por F2-3 (WA-06 y WA-07). WRK-08 depende de verificar la configuración de Redis en Railway. ESC-03 requiere medir antes de actuar. WA-14 (componentes de plantilla) es una ampliación funcional a planificar aparte.
- Los hallazgos de severidad baja del escaneo de noviembre que no se volvieron a verificar (informe 02) deben revisarse antes de planificarlos.

## Decisiones que corresponden al propietario

1. Autorizar o no cada bloque de este plan.
2. Proveedor de observabilidad.
3. Regla de inicio del periodo de prueba.
4. Borrado de copias huérfanas y ramas locales.
5. Comportamiento al responder un agente (asignar, pausar la IA o ninguno).
6. Regla fiscal de redondeo y obligación de facturar.
7. Política de retención de datos.
