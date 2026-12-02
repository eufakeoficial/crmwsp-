# 01 · Arquitectura

**Alcance y método.** Auditoría de solo lectura del monorepo (pnpm + Turborepo) realizada el 2026-12-02 sobre `origin/main c01478c` (producción) y la rama `fix/correcciones-criticas-auditoria` (`bd737ce` más trabajo sin confirmar). Se leyó el código real y se contrastó con `docs/ARCHITECTURE.md`, `docs/ROADMAP.md` (ambos de forma parcial), parte de las auditorías anteriores (eliminadas el 2026-12-02 a petición del propietario) y el estado de `odd/tasks`. No se leyeron todos los ADR, ni el resto de las auditorías anteriores, ni `docs/marketing/`, ni `graphify-out/`. No se ejecutó nada ni se modificó ningún archivo. Los tamaños de los controladores se midieron, pero su contenido no se leyó completo.

## Resumen

- Monolito modular con dirección de dependencias limpia, dominio sin IO y puertos reales para WhatsApp, pagos, IA y correo. No hay ningún problema concreto que justifique dividir servicios.
- La fuente de verdad del producto publicado es `origin/main c01478c`. Tres commits y 25 rutas sin confirmar no están en producción.
- El riesgo arquitectónico principal no está en el diseño sino en la entrega: el journal de migraciones y el SQL 0107 forman un par que debe confirmarse junto (ARQ-02).
- Nombres de cola, opciones de reintento y propósitos AAD de cifrado se duplican entre API y worker y se sincronizan por comentario (ARQ-04).
- El núcleo del producto (turno de IA) vive en el archivo más grande del repositorio (ARQ-08).
- La documentación de arquitectura y el roadmap están desfasados respecto al código (ARQ-10).

## Puntuación

- **Arquitectura: 8,0 / 10.** Monolito modular con dirección de dependencias limpia, dominio puro, puertos reales y RLS. Restan la duplicación de constantes entre API y worker (ARQ-04), los archivos grandes en el núcleo de IA (ARQ-08), la documentación desfasada (ARQ-10) y la falta de observabilidad (ARQ-05).
- **Backend (api + worker): 7,5 / 10.** Calidad de código alta y tests abundantes. Restan archivos grandes, configuración dispersa, la duda sobre el limitador de autenticación, trabajo crítico (outbox 0107, marcador contra reenvío) aún sin integrar en producción y la ausencia de observabilidad.

## Mapa de identificación del código

### Fuente de verdad

- **Producción (CONFIRMADO):** `origin/main` en `c01478c` (24-11-2026), desplegado por Railway y Vercel.
- **Rama actual:** `fix/correcciones-criticas-auditoria` (`bd737ce`), 3 commits por delante de producción:
  - `62af9ce` política de dueño en las tablas de referidos.
  - `eead03c` endpoint de readiness que comprueba Postgres y Redis.
  - `bd737ce` marcador de despacho para no reenviar un mensaje sin confirmar.
- Ninguno de esos commits, ni las 25 rutas sin confirmar, está en producción.

### Las 25 rutas sin confirmar

| Categoría | Rutas |
|---|---|
| Código en curso (outbox de eventos entrantes, ADR 0028) | `apps/worker/src/{index,processors,order-extraction/queue,owner-mode/ingest-hook}.ts`, `apps/worker/src/inbound-dispatch.ts` (nuevo), `packages/db/src/schema/inbound-events.ts` |
| Migración | `packages/db/drizzle/meta/_journal.json` modificado (+idx 107) y `packages/db/drizzle/0107_inbound_events_dispatch.sql` sin seguimiento |
| Tests | `owner-mode.test.ts`, `processors.test.ts`, `worker.test.ts`, `inbound-dispatch.test.ts`, `packages/ai/src/__tests__/__snapshots__/prompts.test.ts.snap` |
| Documentación y auditorías | Tres entradas de auditorías anteriores (eliminadas el 2026-12-02 a petición del propietario, después de esta auditoría), `docs/research/competencia-precios-2026-10.md`, `docs/marketing/brochure/`, `docs/adr/0028-outbox-de-jobs-en-eventos-entrantes-y-barrido.md`, 3 archivos en `odd/tasks/` |
| Artefactos de herramientas | `.atl/`, `graphify-out/`, `.claude/worktrees/` |

El snapshot de prompts figura como modificado, pero `git diff` no muestra cambio de contenido (solo aviso de LF/CRLF), según el auditor de IA.

### `.claude/worktrees/`

- Contiene 51 directorios: 50 `agent-*` y `main-deploy`.
- `git worktree list` solo muestra el checkout principal: ningún subdirectorio es un worktree vivo.
- Cada uno tiene un archivo `.git` con `gitdir: D:/01_EMPRESARIAL/CRMWSP/codigo/.git/worktrees/...`, ruta que ya no existe porque el repositorio se movió. Son copias huérfanas.
- Fechas entre el 20 y el 25 de octubre de 2026.
- `main-deploy` tiene 1.368 archivos y le faltan 211 de los que hoy están en git. Solo contiene 3 archivos que ya no están en el árbol: `apps/api/src/templates/sync-plan.ts`, su test y `apps/web/src/components/channels/ConnectChannelDialog.tsx`. HIPÓTESIS: ese código está también en la rama `feat/sync-plantillas-meta`.
- Conclusión: copias antiguas y duplicadas, no activas. No son fuente de verdad.

### Ramas locales

- Unas 122 ramas: 101 ya fusionadas en `origin/main`, 41 `--no-merged`.
- 3 con upstream `[gone]`; 84 sin upstream.
- De las 41 no fusionadas, 20 son equivalentes por patch a `main` (squash-merged).
- Otras 21 tienen commits únicos por patch-id, entre ellas `feat/alerta-envios-fallidos` (4), `feat/conexion-ia-audio`/`pr62` (5), `feat/ia-entiende-imagenes` (5), `feat/integracion` (1, del 25-10), `feat/modo-ia-conversacion` (2), `feat/paginas-legales` (3), `feat/perfil-whatsapp` (3), `feat/saldos-y-salud-canal` (6), `feat/sync-plantillas-meta` (5), `feat/validar-credenciales-gupshup` (3), `fix/calidad-respuestas-ia` (6), `pr24-actualizado` (5).
- HIPÓTESIS: casi todas están fusionadas por squash con otro patch-id. No se confirmó porque requiere red (`gh pr list --state merged`).

## Componentes y dependencias

| Componente | Responsabilidad | Dependencias internas | Archivos TS (git) | LOC TS |
|---|---|---|---|---|
| `apps/api` | NestJS/Fastify: REST, SSE y webhooks. 36 módulos, 66 controladores | 12 paquetes | 282 | 35,3k |
| `apps/web` | Next.js: landing, panel, admin | solo `contracts` | 454 | 35,8k |
| `apps/worker` | BullMQ: 17 workers | 10 paquetes | 108 | 16,1k |
| `packages/db` | Drizzle, RLS, `withTenant`; 91 migraciones SQL, 103 tablas (según este auditor) | ninguna | 92 | 11,7k |
| `packages/contracts` | Esquemas Zod compartidos | ninguna | 63 | 6,7k |
| `packages/domain` | Reglas puras | `contracts` | 78 | 6,4k |
| `packages/ai` | `LLMProvider`, prompts, sanitizador | `contracts` | 36 | 2,9k |
| `packages/whatsapp` | Gupshup y 360dialog tras `WhatsAppProvider` | `contracts` | 23 | 3,3k |
| `packages/payments` | Stripe, NOWPayments, MercadoPago, manual | `contracts` | 24 | 2,5k |
| `packages/billing` | Planes, límites, trial | ninguna | 16 | 1,6k |
| `integrations`, `knowledge`, `mailer`, `pdf`, `crypto`, `ui` | Resto | — | 10 / 10 / 8 / 9 / 2 / 1 | — |

- Tests: 314 archivos `.test.ts(x)`.
- Servicios externos: Gupshup, 360dialog, proveedores compatibles con OpenAI, Stripe, NOWPayments, MercadoPago, Resend, Meta Ads / CAPI, S3/R2, Postgres + pgvector, Redis.
- También existen `integrations/wordpress` (plugin) y `emailing/`.

**Discrepancia no reconciliada.** Los auditores dieron recuentos de tablas distintos: 92 llamadas a `pgTable(` (auditor de base de datos), 94 tablas con RLS (auditor de seguridad) y 103 `CREATE TABLE` con 97 `ENABLE ROW LEVEL SECURITY` (este auditor). También difiere el número de migraciones (91 frente a 92 archivos `.sql`). No se reconcilió ninguna de las cifras.

### Archivos de mayor tamaño (sin tests)

| Archivo | LOC |
|---|---|
| `apps/worker/src/ai/turn.ts` | 1.068 |
| `apps/api/src/channels/channels.controller.ts` | 938 |
| `apps/web/src/components/inbox/InboxView.tsx` | 647 |
| `apps/worker/src/outbound.ts` | 642 |
| `apps/api/src/sales/quotes.controller.ts` | 638 |
| `apps/api/src/inbox/inbox-v2.controller.ts` | 548 |
| `apps/api/src/inbox/conversations.controller.ts` | 548 |
| `apps/worker/src/owner-mode/handler.ts` | 496 |
| `apps/worker/src/processors.ts` | 489 |
| `packages/whatsapp/src/gupshup/provider.ts` | 488 |
| `apps/web/src/components/landing/Sections.tsx` | 472 |
| `apps/web/src/components/landing/motion.tsx` | 437 |
| `apps/api/src/platform/platform.repository.ts` | 430 |
| `packages/db/scripts/seed-demo.ts` | 423 |
| `apps/web/src/components/app/integrations/IntegrationsView.tsx` | 422 |

El mayor archivo tiene 1.068 líneas y la mayoría está por debajo de 650. Para unas 90k LOC, la distribución es sana.

## Dirección de dependencias

Sin violaciones detectadas (CONFIRMADO):

- `packages/domain` no importa db, drizzle, pg, bullmq ni nest.
- `apps/web` solo depende de `@crmwsp/contracts`; no importa db ni drizzle.
- La API no importa del worker ni el worker de la API (solo menciones en comentarios).
- `@crmwsp/contracts` se importa desde 382 archivos.
- `apps/api/src/common/error.filter.ts` es el filtro global de errores.

## Puertos y adaptadores

- **Bien aplicado:** WhatsApp (`packages/whatsapp/src/{provider,router}.ts`, Gupshup y 360dialog), pagos (`packages/payments/src/types.ts` con 4 pasarelas), IA (`packages/ai/src/provider`), correo (`packages/mailer/src/resend.ts`).
- **Fuera de un puerto:** Meta Ads / CAPI, con `fetch(` directo en `apps/api/src/ads/meta-ads.client.ts`, `apps/worker/src/meta-ads/client.ts` y 2 llamadas en `apps/worker/src/index.ts`, y duplicado entre API y worker. Es una integración periférica; no es grave.
- El contrato `WhatsAppProvider` tiene fugas de conceptos de Gupshup; el detalle está en [03_WHATSAPP_E_INBOX.md](03_WHATSAPP_E_INBOX.md).

## Perspectiva de crecimiento

- Puntos calientes: `ai/turn.ts`, `outbound.ts`, `channels.controller.ts` y `quotes.controller.ts`.
- Con 17 workers en un solo proceso y un solo Redis, el riesgo es el aislamiento de fallos, no el rendimiento. Se resuelve con más procesos del mismo código, ya contemplado en los Dockerfiles `api` y `worker`.
- **No se recomiendan microservicios:** no se identificó ningún problema concreto que una división de servicios resuelva. Las mejoras propuestas son de monolito modular.

## Documentación frente a código

Ver ARQ-10. En resumen: `ARCHITECTURE.md` menciona NOWPayments como único cobro del SaaS (existe Stripe Billing), OpenAI como único proveedor (ADR 0008 admite cualquier compatible), WebSocket para el inbox (ADR 0007 elige SSE), API keys por tenant como pendientes (existe `apps/api/src/developers/`) y Sentry, OpenTelemetry y pino (no existen en el código).

## Hallazgos

### ARQ-02 · Trabajo crítico sin integrar y par journal + SQL sin confirmar

- **ID:** ARQ-02
- **Categoría:** Entrega y continuidad
- **Severidad:** P1
- **Estado:** CONFIRMADO
- **Alcance:** solo rama local (el riesgo se materializa al desplegar)
- **Evidencia (archivos y líneas):** `git status`, `git log origin/main..HEAD`; `packages/db/drizzle/meta/_journal.json` modificado; `packages/db/drizzle/0107_inbound_events_dispatch.sql` sin seguimiento; `odd/tasks/correcciones-criticas-auditoria.md` con 5 tareas abiertas.
- **Impacto:** dos arreglos de datos y dinero (política RLS de referidos, marcador contra reenvío) y el endpoint de readiness no están en producción. El outbox del ADR 0028 está a medias.
- **Escenario de fallo:** un commit parcial deja el journal sin el SQL, o al revés, y `db:migrate` falla en el despliegue automático desde `main`.
- **Solución:** confirmar journal, SQL, schema, worker y tests en un solo commit; después integrar mediante PR. Revisar el SQL de 0107 antes del merge (ver WA-03 / BD-01 en el informe 03).
- **Esfuerzo:** S
- **Dependencias:** ADR 0028; correcciones de WA-03 / BD-01 y WA-04 / WRK-01.
- **Pruebas necesarias:** `db:migrate` sobre una base vacía y sobre una copia con datos; `inbound-dispatch.test.ts`.

### ARQ-01 · Copias huérfanas y artefactos sin ignorar en el repositorio

- **ID:** ARQ-01 (alias INF-10)
- **Categoría:** Higiene del repositorio
- **Severidad:** P2
- **Estado:** CONFIRMADO
- **Alcance:** entorno local de desarrollo
- **Evidencia (archivos y líneas):** `.claude/worktrees/*/.git` apunta a `D:/01_EMPRESARIAL/CRMWSP/codigo/.git/worktrees/…`, que no existe; `git worktree list` solo muestra el principal; `.gitignore` no cubre `.claude/worktrees`, `graphify-out` ni `.atl`. Además: `.github/SETUP_NOTES.md` es una nota temporal. Las auditorías anteriores, que estaban duplicadas, fueron eliminadas el 2026-12-02 a petición del propietario.
- **Impacto:** unas 51 copias con `node_modules`. Linters, `vitest`, `tsc` o `rg` sin exclusiones las recorren y pueden recoger tests duplicados. `git status --ignored` produce 9,6 MB de avisos.
- **Escenario de fallo:** un `git add -A` incorpora las copias al índice.
- **Solución:** tras la confirmación del propietario, borrar las copias con un script controlado y añadir las tres rutas a `.gitignore`, además de `git worktree prune`.
- **Esfuerzo:** S
- **Dependencias:** decisión del propietario.
- **Pruebas necesarias:** `git status` limpio; `pnpm lint && pnpm test` sin recoger rutas bajo `.claude`.

### ARQ-04 · Constantes duplicadas entre API y worker

- **ID:** ARQ-04
- **Categoría:** Contratos entre módulos
- **Severidad:** P2
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `apps/worker/src/queue.ts:26,36` ("keep in sync with apps/api/src/inbox/outbound.constants.ts"); `apps/api/src/ai/ai.constants.ts:1,8,15,34`; `apps/worker/src/inbound-dispatch.ts:30`; `apps/worker/src/outbound.ts:36`; `apps/worker/src/voice.ts:6`; `apps/api/src/ai/simulator.service.ts:68` replica `isInvalidOutput`.
- **Impacto:** nombres de cola, opciones de reintento y propósitos AAD de cifrado se sincronizan por comentario.
- **Escenario de fallo:** un cambio en un lado y no en el otro rompe colas o el descifrado de claves (AAD distinto equivale a datos ilegibles).
- **Solución:** mover nombres de cola, `JobOptions` y `AAD_PURPOSE` a un paquete compartido (`contracts` o uno nuevo). Mientras tanto, un test que compare ambos lados.
- **Esfuerzo:** M
- **Dependencias:** ninguna.
- **Pruebas necesarias:** test de contrato de nombres y opciones; test de ida y vuelta de cifrado API → worker.

### ARQ-08 · Archivo de gran tamaño en el turno de IA

- **ID:** ARQ-08
- **Categoría:** Mantenibilidad
- **Severidad:** P2
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `apps/worker/src/ai/turn.ts` (1.068 LOC); `apps/worker/src/outbound.ts` (642 LOC).
- **Impacto:** el núcleo del producto (responder y citar) es el archivo más difícil de cambiar y de probar; hay lógica de negocio en el worker en lugar de en `packages/domain`.
- **Escenario de fallo:** cada funcionalidad nueva de IA agranda el archivo y aumenta el riesgo de regresión.
- **Solución:** dividir por etapas (carga de contexto, política y citas, ejecución de acciones, persistencia) y mover las reglas puras a `domain`, de forma incremental.
- **Esfuerzo:** L
- **Dependencias:** ninguna.
- **Pruebas necesarias:** conservar los tests actuales y añadir tests de caracterización antes de dividir.

### ARQ-09 · Controladores con posible lógica de negocio

- **ID:** ARQ-09
- **Categoría:** Separación de responsabilidades
- **Severidad:** P2
- **Estado:** HIPÓTESIS (solo se midieron tamaños; el auditor de ventas sí confirmó que las transiciones de presupuestos viven en controladores, ver informe 05)
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `channels.controller.ts` (938), `quotes.controller.ts` (638), `inbox-v2.controller.ts` y `conversations.controller.ts` (548 cada uno).
- **Impacto:** los controladores grandes suelen mezclar validación, reglas y persistencia, lo que dificulta reutilizar lógica en el worker.
- **Escenario de fallo:** No indicado por la auditoría.
- **Solución:** extraer a servicios.
- **Esfuerzo:** M por controlador
- **Dependencias:** ninguna.
- **Pruebas necesarias:** No indicado por la auditoría.

### ARQ-11 · Auditorías previas con cifras contradictorias

- **ID:** ARQ-11
- **Categoría:** Documentación
- **Severidad:** P2
- **Estado:** CONFIRMADO
- **Alcance:** documentación
- **Evidencia (archivos y líneas):** las auditorías anteriores (eliminadas el 2026-12-02 a petición del propietario) sostenían "RLS en 96 de 103 tablas"; el recuento de este auditor da 97 `ENABLE ROW LEVEL SECURITY` y 103 `CREATE TABLE`, sin correspondencia tabla a tabla verificada. Una de ellas llevaba una fecha anterior al código que citaba. En el momento de la auditoría convivían tres auditorías sin confirmar en git.
- **Impacto:** decisiones basadas en cifras contradictorias.
- **Escenario de fallo:** No indicado por la auditoría.
- **Solución:** la eliminación de las auditorías anteriores resuelve la duplicidad documental. Queda pendiente un script que cuente tablas con y sin RLS, porque las cifras de esta misma auditoría tampoco coinciden entre auditores.
- **Esfuerzo:** S
- **Dependencias:** ninguna.
- **Pruebas necesarias:** No indicado por la auditoría.

### ARQ-06 · Limitador de autenticación posiblemente en memoria

- **ID:** ARQ-06
- **Categoría:** Seguridad operativa
- **Severidad:** P2
- **Estado:** HIPÓTESIS
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `apps/api/src/auth/rate-limiter.ts:23` conserva "TODO(F1): move to Redis (shared across API replicas)"; una auditoría anterior (eliminada el 2026-12-02 a petición del propietario) afirmaba que `StoreRateLimiter` ya existe sobre Redis. Nota: `apps/api/src/common/rate-limit-store.ts` está respaldado por Redis con degradación (fail-open) a memoria por proceso. No se leyó qué `CounterStore` se instancia en producción.
- **Impacto:** si se usa el almacén en memoria, con más de una réplica el límite se multiplica.
- **Escenario de fallo:** No indicado por la auditoría.
- **Solución:** comprobar el cableado en `AuthModule`.
- **Esfuerzo:** S
- **Dependencias:** ninguna.
- **Pruebas necesarias:** No indicado por la auditoría.

### ARQ-03 · Ramas locales sin upstream

- **ID:** ARQ-03
- **Categoría:** Higiene del repositorio
- **Severidad:** P3
- **Estado:** HIPÓTESIS
- **Alcance:** entorno local
- **Evidencia (archivos y líneas):** 84 ramas sin upstream; 21 con commits únicos por patch-id.
- **Impacto:** ruido y riesgo de perder trabajo que sí sea único (por ejemplo `feat/integracion`, `feat/paginas-legales`).
- **Escenario de fallo:** No indicado por la auditoría.
- **Solución:** confirmar con `gh pr list --state merged` (requiere red), archivar con tags las dudosas y borrar las demás.
- **Esfuerzo:** S
- **Dependencias:** acceso a red.
- **Pruebas necesarias:** No indicado por la auditoría.

### ARQ-10 · Documentación desfasada

- **ID:** ARQ-10
- **Categoría:** Documentación
- **Severidad:** P3
- **Estado:** CONFIRMADO
- **Alcance:** documentación
- **Evidencia (archivos y líneas):** `docs/ARCHITECTURE.md` indica "Pagos SaaS: NOWPayments (cripto)" y existe Stripe Billing (ADR 0022, `apps/api/src/billing/card-billing.service.ts`, `stripe-billing-webhook.controller.ts`, `docs/runbooks/stripe-billing.md`); indica "IA: OpenAI como único proveedor" (ADR 0008 admite cualquier compatible); indica "WebSocket" (ADR 0007 elige SSE); indica "API keys por tenant (pendiente)" (existe `apps/api/src/developers/`). Hay dos ADR con prefijo 0022. `ROADMAP` está fechado 2026-10-23 y marca "sin cobro de suscripción".
- **Impacto:** quien se incorpore al proyecto parte de una descripción incorrecta.
- **Escenario de fallo:** No indicado por la auditoría.
- **Solución:** actualizar `ARCHITECTURE.md` y `ROADMAP.md`; renumerar uno de los ADR 0022.
- **Esfuerzo:** S
- **Dependencias:** ninguna.
- **Pruebas necesarias:** No indicado por la auditoría.

### Hallazgos de arquitectura tratados en otros informes

| ID | Alias | Severidad | Informe |
|---|---|---|---|
| ARQ-05 | INF-03, WRK-03 (observabilidad ausente) | P1 | [09_INFRAESTRUCTURA_Y_ESCALABILIDAD.md](09_INFRAESTRUCTURA_Y_ESCALABILIDAD.md) |
| ARQ-07 | WRK-04, WA-09 (eventos ignorados sin cerrar, sin retención) | P2 | [07_BASE_DATOS_Y_WORKERS.md](07_BASE_DATOS_Y_WORKERS.md) |
| ARQ-12 | INF-06 (configuración dispersa, sin validación de entorno) | P2 | [09_INFRAESTRUCTURA_Y_ESCALABILIDAD.md](09_INFRAESTRUCTURA_Y_ESCALABILIDAD.md) |

## Lo que está sólido

- Dirección de dependencias limpia y `domain` sin IO.
- Puertos de WhatsApp, pagos, IA y correo con varias implementaciones.
- Código disciplinado: `any`/`as any` en 5 sitios de código que no es de test; 0 `@ts-ignore` y `@ts-expect-error`; 3 `eslint-disable` (todos `no-control-regex`); 2 TODO/FIXME/HACK reales; 46 `.catch(() => undefined)`, casi todos en limpieza de streams.
- 314 archivos de test, 28 ADR y trabajo registrado en `odd/tasks`.
- Aislamiento por RLS con `withTenant` (`packages/db/src/with-tenant.ts`).
- Cifrado envelope AES-256-GCM con AAD (`packages/crypto`).
- Idempotencia de webhooks con `inbound_events` y `dedupe_key`.

## No verificable

- Estado real de producción (Railway, Vercel): sin acceso ni red.
- Si las ramas con commits únicos ya están incorporadas por squash (requiere `gh`).
- Cobertura real de RLS tabla a tabla.
- Qué `CounterStore` usa el limitador de autenticación en producción.
- Contenido de `docs/marketing/`, de `graphify-out/` y de los ADR no leídos.
