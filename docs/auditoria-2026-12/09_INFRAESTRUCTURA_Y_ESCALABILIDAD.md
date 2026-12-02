# 09 · Infraestructura y escalabilidad

**Alcance y método.** Auditoría de solo lectura del 2026-12-02 sobre el repositorio (`origin/main c01478c` y la rama local). **No hubo acceso a Railway ni a Vercel**: todo lo relativo a la configuración real de producción (backups, roles, variables, réplicas, Redis) es hipótesis hasta que el propietario lo verifique. No se hicieron pruebas de carga; la tabla de escalabilidad contiene estimaciones razonadas a partir del código, no mediciones.

## Resumen

- La infraestructura es la zona más débil del proyecto, sobre todo por lo que no consta en el repositorio.
- **P0 pendiente de verificar:** no hay evidencia de backups, recuperación a un punto en el tiempo ni objetivos RPO/RTO (INF-04).
- El despliegue no está definido como código y las migraciones no forman parte de él (INF-01, INF-02).
- No existe observabilidad: ni errores, ni métricas, ni trazas, ni logs estructurados (INF-03).
- El primer límite de escala es el pool de conexiones a Postgres (ESC-01).

## Puntuación

**Infraestructura: 5,0 / 10.** A favor: CI que reproduce el rol sin privilegios, Dockerfiles simples, apagado ordenado. En contra: despliegue no reproducible, migraciones fuera del pipeline, cero observabilidad, backups sin evidencia y configuración sin validar.

## Hallazgos de infraestructura

### INF-04 · Sin evidencia de backups ni de recuperación

- **ID:** INF-04
- **Categoría:** Continuidad
- **Severidad:** P0 (pendiente de verificar)
- **Estado:** HIPÓTESIS
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** no hay en el repositorio documentación, runbook ni configuración de backups, PITR, RPO o RTO, ni prueba de restauración.
- **Impacto:** si no existen backups, una pérdida de la base de datos supone la pérdida total de los datos de todos los clientes.
- **Escenario de fallo:** borrado accidental, migración defectuosa o incidente del proveedor.
- **Solución:** verificar en Railway los backups y el PITR; documentar RPO y RTO; hacer una restauración de prueba y repetirla de forma periódica.
- **Esfuerzo:** M
- **Dependencias:** acceso a Railway.
- **Pruebas necesarias:** restauración completa en un entorno aislado.

### INF-01 · Despliegue no definido como código

- **ID:** INF-01
- **Categoría:** Despliegue
- **Severidad:** P1
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** no existen `railway.json`, `nixpacks.toml` ni `vercel.json`; `ci.yml` solo tiene los jobs `verify` y `e2e-web`; `ARCHITECTURE.md:33`.
- **Impacto:** la configuración de producción vive solo en los paneles de Railway y Vercel; no es revisable ni reproducible, y el despliegue no depende de que CI pase.
- **Escenario de fallo:** un cambio manual en el panel rompe producción sin rastro.
- **Solución:** configuración de despliegue en el repositorio y despliegue condicionado a CI.
- **Esfuerzo:** S
- **Dependencias:** acceso a Railway y Vercel.
- **Pruebas necesarias:** despliegue desde cero en un entorno de staging.

### INF-02 · Las migraciones no forman parte del despliegue

- **ID:** INF-02 (relacionado con BD-02 y WA-03)
- **Categoría:** Despliegue
- **Severidad:** P1
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `infra/docker/Dockerfile.api:25` y `Dockerfile.worker:20` no ejecutan migraciones; `packages/db/package.json:14`.
- **Impacto:** el orden entre migración y código depende de una acción manual.
- **Escenario de fallo:** el worker nuevo arranca contra un esquema antiguo (caso concreto: migración 0107).
- **Solución:** paso de migración previo al despliegue, con el rol migrador, y que bloquee el despliegue si falla.
- **Esfuerzo:** M
- **Dependencias:** INF-01.
- **Pruebas necesarias:** despliegue de prueba con una migración pendiente.

### INF-03 · Sin observabilidad

- **ID:** INF-03 (alias WRK-03, ARQ-05)
- **Categoría:** Observabilidad
- **Severidad:** P1
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** no hay Sentry, OpenTelemetry, pino ni prom-client en el código; `ROADMAP.md:113`; `apps/worker/src/index.ts:58`; `main.ts:12`; PostHog solo en la web (`next.config.ts:11`). `ARCHITECTURE.md` los da por existentes.
- **Impacto:** los fallos en producción se conocen cuando un cliente los reporta; no hay datos para diagnosticar.
- **Escenario de fallo:** el worker deja de procesar y nadie lo sabe.
- **Solución:** mínimo viable: captura de errores en api, worker y web; logs estructurados con identificador de petición y tenant; alertas sobre jobs fallidos, eventos sin procesar y disponibilidad. No hace falta OpenTelemetry completo todavía.
- **Esfuerzo:** M
- **Dependencias:** ninguna.
- **Pruebas necesarias:** provocar un error y comprobar que llega la alerta.

### INF-05 · Healthchecks incompletos

- **ID:** INF-05
- **Categoría:** Disponibilidad
- **Severidad:** P2
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `Dockerfile.api:24` usa `/health`; `/health/ready` existe solo en la rama local (`eead03c`); el worker no tiene healthcheck.
- **Impacto:** la plataforma considera sana una API sin base de datos, y no detecta un worker colgado.
- **Escenario de fallo:** Postgres caído con la API respondiendo 200 en `/health`.
- **Solución:** desplegar el readiness y añadir un healthcheck al worker.
- **Esfuerzo:** S
- **Dependencias:** ARQ-02.
- **Pruebas necesarias:** No indicado por la auditoría.

### INF-06 · Sin esquema central de variables de entorno

- **ID:** INF-06 (alias ARQ-12)
- **Categoría:** Configuración
- **Severidad:** P2
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** 71 usos de `process.env` en 40 archivos; `webhooks.module.ts:67`; `infra/README.md:62`; `apps/worker/src/index.ts:137`. En `.env.example` faltan `INTERNAL_PROXY_SECRET`, `TRIAL_IDENTITY_SECRET`, `RESEND_WEBHOOK_SECRET`, `TRUST_PROXY_HOPS`, `INBOUND_CONCURRENCY`, `AI_CONCURRENCY`, `POLICY_MONITOR_DISABLED`, `NEXT_PUBLIC_SITE_URL` y las variables de PostHog y Meta Pixel.
- **Impacto:** una variable ausente desactiva una función de seguridad o de negocio sin error (por ejemplo, el control de trial por número o la conciliación de pagos).
- **Escenario de fallo:** despliegue sin `TRIAL_IDENTITY_SECRET`.
- **Solución:** esquema Zod de entorno validado al arrancar en api, worker y web; completar `.env.example`.
- **Esfuerzo:** M
- **Dependencias:** ninguna.
- **Pruebas necesarias:** test de arranque con variables ausentes.

### INF-07 · Imágenes base sin fijar

- **ID:** INF-07
- **Categoría:** Cadena de suministro
- **Severidad:** P2
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN (si se usan los Dockerfile)
- **Evidencia (archivos y líneas):** `Dockerfile.api:3` y `Dockerfile.worker:3` usan `node:22-slim` sin digest; el README indica que las imágenes nunca se han construido.
- **Impacto:** builds no reproducibles; Dockerfiles posiblemente no funcionales.
- **Escenario de fallo:** No indicado por la auditoría.
- **Solución:** fijar versión y digest; construir las imágenes en CI.
- **Esfuerzo:** S
- **Dependencias:** ninguna.
- **Pruebas necesarias:** build en CI.

### INF-08 · Redis único con degradación abierta

- **ID:** INF-08 (relacionado con WRK-08)
- **Categoría:** Disponibilidad / seguridad
- **Severidad:** P2
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `common/rate-limit-store.ts:5-6`.
- **Impacto:** si Redis cae, los límites de tasa pasan a memoria por proceso, y colas y tiempo real se detienen.
- **Escenario de fallo:** caída de Redis durante un ataque de fuerza bruta.
- **Solución:** alerta al entrar en modo degradado; decidir caso por caso si falla abierto o cerrado.
- **Esfuerzo:** S
- **Dependencias:** INF-03.
- **Pruebas necesarias:** No indicado por la auditoría.

### INF-09 · Sin escaneo de secretos ni análisis estático en CI

- **ID:** INF-09
- **Categoría:** CI
- **Severidad:** P3
- **Estado:** CONFIRMADO
- **Alcance:** repositorio
- **Evidencia (archivos y líneas):** `ci.yml`.
- **Impacto:** un secreto confirmado por error no se detecta.
- **Escenario de fallo:** No indicado por la auditoría.
- **Solución:** escaneo de secretos y auditoría de dependencias en CI.
- **Esfuerzo:** No indicado por la auditoría.
- **Dependencias:** ninguna.
- **Pruebas necesarias:** No indicado por la auditoría.

### INF-10 · Higiene del repositorio

- **ID:** INF-10 (alias ARQ-01; bloque completo en [01_ARQUITECTURA.md](01_ARQUITECTURA.md))
- **Categoría:** Higiene
- **Severidad:** P3 (P2 en la matriz consolidada)
- **Estado:** CONFIRMADO
- **Alcance:** entorno local
- **Evidencia (archivos y líneas):** `.github/SETUP_NOTES.md`; directorios `CLAUDE-SECURITY-*`; `graphify-out/`; copias en `.claude/worktrees/`.
- **Impacto:** ruido y riesgo de confirmar artefactos.
- **Escenario de fallo:** ver ARQ-01.
- **Solución:** ver ARQ-01.
- **Esfuerzo:** S
- **Dependencias:** decisión del propietario.
- **Pruebas necesarias:** ver ARQ-01.

## Hallazgos de escalabilidad

### ESC-01 · Pool de conexiones por defecto

- **ID:** ESC-01 (alias WRK-05; bloque completo en [07_BASE_DATOS_Y_WORKERS.md](07_BASE_DATOS_Y_WORKERS.md))
- **Categoría:** Escalabilidad
- **Severidad:** P1
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `packages/db/src/client.ts:16`; `apps/worker/src/index.ts:76`; `apps/api/src/db/db.module.ts:14`; `webhooks.module.ts:98`.
- **Impacto:** primer cuello de botella al crecer.
- **Escenario de fallo:** concurrencia del worker superior al pool.
- **Solución:** pool configurable y timeouts.
- **Esfuerzo:** M
- **Dependencias:** conocer `max_connections`.
- **Pruebas necesarias:** prueba de carga.

### ESC-02 · Sin barrido de entrantes en producción

- **ID:** ESC-02 (alias WRK-02; bloque completo en [07_BASE_DATOS_Y_WORKERS.md](07_BASE_DATOS_Y_WORKERS.md))
- **Categoría:** Fiabilidad
- **Severidad:** P1
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** ver WRK-02.
- **Impacto:** ver WRK-02.
- **Escenario de fallo:** ver WRK-02.
- **Solución:** ver WRK-02.
- **Esfuerzo:** M
- **Dependencias:** ver WRK-02.
- **Pruebas necesarias:** ver WRK-02.

### ESC-03 · Conexiones SSE por instancia

- **ID:** ESC-03
- **Categoría:** Escalabilidad
- **Severidad:** P2
- **Estado:** HIPÓTESIS
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `events/sse.ts:23`; `worker/src/index.ts:348`.
- **Impacto:** cada agente conectado mantiene un socket abierto en la API.
- **Escenario de fallo:** miles de agentes simultáneos.
- **Solución:** medir antes de actuar.
- **Esfuerzo:** No indicado por la auditoría.
- **Dependencias:** ninguna.
- **Pruebas necesarias:** prueba de carga de conexiones.

### ESC-04 · Controles de coste parciales

- **ID:** ESC-04 (relacionado con IA-06)
- **Categoría:** Costes
- **Severidad:** P2
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `packages/db/src/plan-usage.ts:84`; `ai.controller.ts:50`.
- **Impacto:** el consumo de IA, almacenamiento y mensajes no está limitado de forma uniforme.
- **Escenario de fallo:** un tenant consume recursos compartidos por encima de lo que paga.
- **Solución:** ver IA-06.
- **Esfuerzo:** No indicado por la auditoría.
- **Dependencias:** IA-06.
- **Pruebas necesarias:** No indicado por la auditoría.

## Estimación de escalabilidad

Son estimaciones a partir del código, no mediciones.

| Tenants activos | Primer límite previsible |
|---|---|
| 100 | Ninguno relevante |
| 500 | Pool de base de datos, concurrencia fija de los workers y tareas periódicas que recorren todos los tenants |
| 1.000 | Colas compartidas de IA y de salida; límites de los proveedores |
| 5.000 | Postgres y Redis de instancia única |
| 10.000 | Particionado o sharding, sockets SSE y almacenamiento de objetos |

## Puntos únicos de fallo

Postgres único, Redis único, un solo proceso worker con 17 workers, un BSP principal por tenant y la clave maestra de cifrado.

## Lo que está sólido

- CI con `pgvector:pg16` y un rol `NOBYPASSRLS` que reproduce producción (`ci.yml:15-20,88-110`).
- Apagado ordenado (`main.ts:26`, `worker/src/index.ts:345-352`).
- Tareas periódicas con `upsertJobScheduler`, seguras con varias instancias.

## No verificable

- Backups, PITR y pruebas de restauración.
- Rol de base de datos y variables de entorno efectivas.
- Número de réplicas, recursos y región.
- Persistencia y política de expulsión de Redis.
- Configuración de dominios, TLS y cabeceras en Vercel.
- Cualquier cifra de rendimiento.
