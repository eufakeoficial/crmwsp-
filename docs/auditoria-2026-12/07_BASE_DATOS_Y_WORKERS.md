# 07 · Base de datos y workers

**Alcance y método.** Auditoría de solo lectura del 2026-12-02 sobre `origin/main c01478c` (producción) y la rama local `fix/correcciones-criticas-auditoria`. Se revisaron el esquema Drizzle, las migraciones SQL, el cliente de base de datos, las colas BullMQ, los procesadores y el trabajo sin confirmar del outbox (ADR 0028, migración 0107). No se ejecutó ninguna migración, consulta ni test; no hubo conexión a Postgres ni a Redis.

## Resumen

- El esquema es sólido: FKs compuestas por tenant, CHECK abundantes, dinero en tipos exactos, bloqueos explícitos.
- Los workers son el punto débil: sin cola de mensajes muertos, sin alertas, sin retención y con recuperación incompleta ante cortes.
- Producción no tiene barrido de eventos entrantes: un evento guardado cuyo encolado falla se queda sin procesar (WRK-02).
- Los reintentos del worker de entrada duran unos 15 segundos y un evento con error queda fuera del barrido local (WRK-01 / WA-04).
- No hay timeouts de Postgres y el pool por defecto es de 10 conexiones (WRK-05 / ESC-01).
- La migración 0107 no es segura tal como está para una tabla grande (BD-01 / WA-03).

## Puntuación

- **Base de datos: 7,0 / 10.** Buen modelado e integridad. Restan migraciones sin estrategia para tablas grandes, ausencia de retención, FKs simples residuales y falta de borrado lógico y de baja de tenants.
- **Workers: 6,0 / 10.** Idempotencia y reclamos bien resueltos. Restan la recuperación ante cortes, la ausencia de DLQ y alertas, y la falta de equidad entre tenants.

## Inventario

- Unas 92 llamadas a `pgTable(`; 92 archivos SQL y entradas de journal hasta el índice 107, con huecos en la numeración.
- Unas 182 definiciones de índice, 295 líneas con CHECK y 235 con REFERENCES.
- `ON DELETE`: 151 cascade, 76 set null, 10 no action, 2 restrict.
- 80 FKs compuestas que incluyen el tenant.

**Discrepancia no reconciliada.** Otros auditores contaron 94 tablas con RLS y 103 `CREATE TABLE` con 91 migraciones. Las cifras no se reconciliaron.

## Colas

| Cola | Concurrencia | Reintentos | Backoff | `jobId` | Retención de fallidos |
|---|---|---|---|---|---|
| inbound | 5 | 5 | exponencial desde 1 s | identificador del evento | 7 días |
| inbound-sweep (solo rama local) | 1 | — | cada 60 s | — | — |
| outbound | 5 | No indicado por la auditoría | exponencial desde 2 s | identificador del mensaje | No indicado por la auditoría |
| ai | 3 | No indicado por la auditoría | exponencial desde 5 s | No indicado por la auditoría | No indicado por la auditoría |
| media | 3 | No indicado por la auditoría | exponencial desde 5 s | No indicado por la auditoría | No indicado por la auditoría |
| order-extraction | 2 | No indicado por la auditoría | exponencial desde 10 s | No indicado por la auditoría | No indicado por la auditoría |
| schedulers | 1 | — | — | `upsertJobScheduler` | — |

No existe cola de mensajes muertos (DLQ).

## Hallazgos

### WRK-01 · Reintentos de entrada cortos y eventos con error fuera del barrido

- **ID:** WRK-01 (alias WA-04; bloque completo en [03_WHATSAPP_E_INBOX.md](03_WHATSAPP_E_INBOX.md))
- **Categoría:** Recuperación ante caídas
- **Severidad:** P1
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN (reintentos); rama local (exclusión en el barrido)
- **Evidencia (archivos y líneas):** `inbound-dispatch.ts:31-36`; `webhooks.service.ts:70`; `worker.ts:36`; `inbound-dispatch.ts:177`.
- **Impacto:** pérdida silenciosa de mensajes entrantes.
- **Escenario de fallo:** corte de Postgres o Redis de más de unos 15 s.
- **Solución:** barrer errores transitorios con contador; backoff más largo; alerta.
- **Esfuerzo:** S
- **Dependencias:** ninguna.
- **Pruebas necesarias:** ver WA-04.

### WRK-02 · Producción no tiene barrido de eventos entrantes

- **ID:** WRK-02 (alias ESC-02)
- **Categoría:** Recuperación ante caídas
- **Severidad:** P1
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `webhooks.service.ts:57` (TODO); el fallo de `queue.add` se absorbe; el barrido y el outbox existen solo en la rama local sin confirmar.
- **Impacto:** un evento guardado en `inbound_events` cuyo encolado falla no se procesa nunca, salvo que el BSP reenvíe.
- **Escenario de fallo:** Redis no disponible unos segundos mientras llegan webhooks.
- **Solución:** desplegar el barrido y el outbox (ADR 0028) una vez corregidos WRK-01 y BD-01.
- **Esfuerzo:** M
- **Dependencias:** WRK-01, BD-01, ARQ-02.
- **Pruebas necesarias:** `inbound-dispatch.test.ts` en CI; prueba con Redis caído.

### WRK-03 · Sin DLQ ni alertas de jobs fallidos

- **ID:** WRK-03 (alias INF-03, ARQ-05; la parte de observabilidad está en [09_INFRAESTRUCTURA_Y_ESCALABILIDAD.md](09_INFRAESTRUCTURA_Y_ESCALABILIDAD.md))
- **Categoría:** Operación
- **Severidad:** P1
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** no hay cola de mensajes muertos; faltan listeners `failed` en varios workers.
- **Impacto:** los jobs que agotan reintentos desaparecen sin aviso.
- **Escenario de fallo:** un proveedor caído durante minutos agota los reintentos de una cola.
- **Solución:** listener `failed` común que registre y alerte; vista de jobs fallidos con reproceso manual.
- **Esfuerzo:** M
- **Dependencias:** INF-03.
- **Pruebas necesarias:** test que fuerce el agotamiento de reintentos y compruebe la alerta.

### WRK-04 · Sin retención y eventos ignorados sin cerrar

- **ID:** WRK-04 (alias WA-09, ARQ-07)
- **Categoría:** Retención de datos
- **Severidad:** P2
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `webhooks.service.ts:56`; las filas con `error` que empieza por `ignored:` nunca se marcan como procesadas.
- **Impacto:** `inbound_events` crece sin límite con payloads completos (datos personales incluidos); el índice parcial del barrido crece con filas que nunca se cierran; agrava BD-01.
- **Escenario de fallo:** meses de operación con difusiones.
- **Solución:** job de retención (por ejemplo 30 a 90 días para eventos procesados), cerrar las filas `ignored:` y definir la política por escrito.
- **Esfuerzo:** M (S según el auditor de WhatsApp)
- **Dependencias:** NEG-05 (política de retención legal).
- **Pruebas necesarias:** test del job de retención.

### WRK-05 · Sin timeouts de Postgres y pool por defecto

- **ID:** WRK-05 (alias ESC-01)
- **Categoría:** Configuración de base de datos
- **Severidad:** P2 (P1 como límite de escala, ver informe 09)
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `packages/db/src/client.ts:28` (sin `statement_timeout`, `lock_timeout` ni `idle_in_transaction_session_timeout`); `client.ts:16` (pool por defecto 10); `createDb` sin `max` en `apps/worker/src/index.ts:76`, `apps/api/src/db/db.module.ts:14` y `webhooks.module.ts:98`.
- **Impacto:** una consulta lenta retiene una conexión de forma indefinida; el worker, con concurrencia total superior a 10, compite por el pool.
- **Escenario de fallo:** búsqueda del inbox sin índice (CRM-01) más ráfaga de webhooks.
- **Solución:** timeouts en la conexión; tamaño de pool configurable por proceso y dimensionado contra `max_connections`.
- **Esfuerzo:** S
- **Dependencias:** conocer `max_connections` en Railway.
- **Pruebas necesarias:** test de timeout; prueba de carga.

### BD-01 · La migración 0107 bloquea la tabla

- **ID:** BD-01 (alias WA-03; bloque completo en [03_WHATSAPP_E_INBOX.md](03_WHATSAPP_E_INBOX.md))
- **Categoría:** Migraciones
- **Severidad:** P2 según este auditor; P1 en la matriz consolidada por el riesgo de orden de despliegue
- **Estado:** CONFIRMADO
- **Alcance:** solo rama local
- **Evidencia (archivos y líneas):** `packages/db/drizzle/0107_inbound_events_dispatch.sql`; `drizzle-orm/pg-core/dialect.js:60`.
- **Impacto:** `ACCESS EXCLUSIVE` sobre `inbound_events` durante dos `ALTER`, un `UPDATE` completo y un índice no concurrente.
- **Escenario de fallo:** tabla grande en producción.
- **Solución:** índice `CONCURRENTLY`, backfill por lotes, `lock_timeout`.
- **Esfuerzo:** S
- **Dependencias:** INF-02.
- **Pruebas necesarias:** ensayo sobre una copia con volumen realista.

### BD-02 · Mecanismo de migración en el despliegue

- **ID:** BD-02 (relacionado con INF-02)
- **Categoría:** Migraciones
- **Severidad:** P2
- **Estado:** HIPÓTESIS
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `packages/db/src/migrate.ts`; los Dockerfile no ejecutan migraciones.
- **Impacto:** no consta cuándo ni con qué rol se migran los esquemas en producción.
- **Escenario de fallo:** código nuevo desplegado contra un esquema antiguo.
- **Solución:** paso de migración explícito y documentado, previo al despliegue.
- **Esfuerzo:** No indicado por la auditoría.
- **Dependencias:** INF-02.
- **Pruebas necesarias:** No indicado por la auditoría.

### BD-03 · FKs simples residuales

- **ID:** BD-03
- **Categoría:** Integridad
- **Severidad:** P3
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `messages.ts:34`; `conversations.ts:24`; `schema/messages.ts:63`.
- **Impacto:** esas relaciones no garantizan por sí mismas que ambas filas sean del mismo tenant (RLS lo cubre).
- **Escenario de fallo:** No indicado por la auditoría.
- **Solución:** convertirlas en FKs compuestas con `tenant_id`.
- **Esfuerzo:** No indicado por la auditoría.
- **Dependencias:** ninguna.
- **Pruebas necesarias:** No indicado por la auditoría.

### BD-04 · Sin borrado lógico ni baja de tenants

- **ID:** BD-04
- **Categoría:** Ciclo de vida de datos
- **Severidad:** P3
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** No indicado por la auditoría.
- **Impacto:** no hay proceso de exportación ni de eliminación de los datos de un tenant que se da de baja.
- **Escenario de fallo:** un cliente pide sus datos o su eliminación.
- **Solución:** proceso de baja con exportación y purga.
- **Esfuerzo:** No indicado por la auditoría.
- **Dependencias:** NEG-05.
- **Pruebas necesarias:** No indicado por la auditoría.

### BD-05 · Sin índice vectorial

- **ID:** BD-05
- **Categoría:** Rendimiento
- **Severidad:** P3
- **Estado:** HIPÓTESIS
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `schema/knowledge.ts:75`; migración `0010`.
- **Impacto:** búsqueda vectorial secuencial; aceptable con pocos fragmentos por tenant.
- **Escenario de fallo:** tenant con mucho conocimiento.
- **Solución:** índice HNSW o IVFFlat cuando el volumen lo justifique.
- **Esfuerzo:** No indicado por la auditoría.
- **Dependencias:** ninguna.
- **Pruebas necesarias:** No indicado por la auditoría.

### WRK-06 · Apagado sin tiempo máximo

- **ID:** WRK-06
- **Categoría:** Operación
- **Severidad:** P3
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `apps/worker/src/index.ts:342-350`.
- **Impacto:** un job colgado puede impedir el cierre ordenado hasta que la plataforma mate el proceso.
- **Escenario de fallo:** despliegue con un job de IA bloqueado.
- **Solución:** tiempo máximo de apagado.
- **Esfuerzo:** S
- **Dependencias:** ninguna.
- **Pruebas necesarias:** No indicado por la auditoría.

### WRK-07 · Sin equidad entre tenants

- **ID:** WRK-07
- **Categoría:** Aislamiento de carga
- **Severidad:** P3
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** colas compartidas sin grupos ni límites por tenant.
- **Impacto:** un tenant con mucha carga retrasa a los demás.
- **Escenario de fallo:** difusión grande o ráfaga de turnos de IA de un tenant.
- **Solución:** límites por tenant o colas por grupo.
- **Esfuerzo:** No indicado por la auditoría.
- **Dependencias:** ninguna.
- **Pruebas necesarias:** No indicado por la auditoría.

### WRK-08 · Redis como punto único de fallo

- **ID:** WRK-08 (relacionado con INF-08)
- **Categoría:** Disponibilidad
- **Severidad:** P3
- **Estado:** HIPÓTESIS
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `queue.ts:17`; `infra/docker-compose.dev.yml:71`.
- **Impacto:** colas, tiempo real, locks y límites dependen de una sola instancia cuya persistencia no se conoce.
- **Escenario de fallo:** reinicio de Redis sin persistencia.
- **Solución:** confirmar AOF y `noeviction`; barridos desde Postgres como red de seguridad.
- **Esfuerzo:** No indicado por la auditoría.
- **Dependencias:** acceso a Railway.
- **Pruebas necesarias:** No indicado por la auditoría.

## Evaluación del outbox sin confirmar

- **Aspectos correctos:** `dispatch` se escribe en la misma transacción; `isEventProcessed` (`inbound-dispatch.ts:70`); `jobId` deterministas; barrido por keyset con ventana de 60 s a 24 h.
- **Ocho problemas:** exclusión de eventos con error; migración insegura; solo cubre el fallo del `add`; coste O(tenants) por minuto; `flushDispatch` descarta el job si la cola no existe (`:119`); no se vuelve a publicar el evento de tiempo real (`processors.ts:419`); filas `ignored:`; barrido en cada instancia.
- **Veredicto:** desplegar después de corregir WRK-01 y BD-01. La evaluación detallada está en [03_WHATSAPP_E_INBOX.md](03_WHATSAPP_E_INBOX.md).

## Lo que está sólido

- Reclamo de envío saliente (`outbound.ts:284-309`).
- `pg_advisory_xact_lock` donde corresponde.
- `numeric(12,2)` y `bigint` para dinero.
- BullMQ 6.3.17 con comportamiento verificado en su código (`queue-base.js:79-91`).
- Índices coherentes con las consultas críticas revisadas, salvo los del inbox (informe 05).
- `safeErrorText` evita filtrar secretos en errores.
- 80 FKs compuestas por tenant.

## No verificable

- Volumen real de las tablas y planes de ejecución en producción.
- Configuración de Postgres (`max_connections`, backups, PITR) y de Redis (persistencia, política de expulsión).
- Cuándo y con qué rol se ejecutan las migraciones en producción.
- No se ejecutaron los tests de la rama local.
