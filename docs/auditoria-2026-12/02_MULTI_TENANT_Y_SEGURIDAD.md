# 02 · Multi-tenant y seguridad

**Alcance y método.** Auditoría de solo lectura del 2026-12-02 sobre la rama `fix/correcciones-criticas-auditoria` comparada con `origin/main c01478c` (producción). El alcance fue dirigido: se siguieron de extremo a extremo las rutas críticas (ruta → guard → servicio → consulta), pero no se recorrieron uno por uno los más de 90 controladores. No se ejecutaron tests, no hubo conexión a bases de datos ni llamadas de red. Se cruzó además el escaneo previo `CLAUDE-SECURITY-20261120-115518` (alcance `apps/api`, commit `dfe10be`; los directorios están ignorados por git).

## Resumen

- No se encontró ningún P0 confirmado en el código.
- El aislamiento multi-tenant es de defensa en profundidad: RLS forzado, GUC local a la transacción, tenant validado contra membresía y tests de aislamiento por tabla.
- El punto débil es de configuración: nada comprueba al arrancar el rol de Postgres. Si la aplicación se conecta con el rol dueño, todo el RLS queda anulado sin señal (MT-01, HIPÓTESIS hasta verificar en Railway).
- El login no tiene límite por cuenta ni 2FA, ni siquiera para administradores de plataforma (SEC-01).
- Los dos hallazgos más graves del escaneo de noviembre (F26 y F27) están corregidos. La mayoría de sus hallazgos de severidad baja no se volvieron a verificar.
- Tres correcciones de la auditoría previa existen solo en la rama local.

## Puntuación

- **Multi-tenancy: 8,5 / 10.** Defensa en profundidad real: FORCE RLS, GUC local a la transacción, funciones SECURITY DEFINER que toman el tenant de la fila y no del llamante, membresía validada en el guard y tests de aislamiento por tabla. Resta sobre todo la falta de un control del rol al arrancar: un solo error de configuración anula todo el RLS sin dar señal.
- **Seguridad: 7,5 / 10.** CSRF, cookies, SSRF, subidas, revelado de secretos y endpoints públicos están bien resueltos. Restan la falta de 2FA (crítica para administradores de plataforma), la falta de límite por cuenta en el login, la ausencia de un límite global y un `sql.raw` latente.

## Resolución del tenant y evaluación de RLS

- **Contexto de tenant.** `TenantGuard` lee la cabecera `x-tenant-id`, pero comprueba la membresía del usuario y que el tenant esté activo (`apps/api/src/auth/tenant.guard.ts:47-54`). Hay un test e2e: "cookie de A con x-tenant-id de B → 403" (`auth.e2e.test.ts:156`). El tenant no depende solo de un identificador aportado por el cliente.
- **`withTenant`.** Valida que el identificador sea UUID y usa `set_config(..., true)`, local a la transacción, por lo que no se filtra entre conexiones del pool (`packages/db/src/with-tenant.ts:23-43`).
- **RLS.** El auditor de seguridad lo encontró habilitado y forzado en las 94 tablas que contó; bookings y support lo activan con SQL dinámico (`0066:114-116`, `0075:78-86`). Las políticas de tenant llevan `WITH CHECK`. **El recuento de tablas difiere entre auditores (92, 94 y 103) y no se reconcilió**; la cobertura tabla a tabla no está demostrada.
- **Política de dueño.** Las migraciones crean `system_owner FOR ALL TO <dueño> USING (true)` en cada tabla (`packages/db/drizzle/0005_rls_messaging.sql:60-77`, `0066_bookings.sql:118`, `0075_support_tickets.sql:81`). Es el origen de MT-01.
- **Roles.** Por defecto se deniega escribir sin `@Roles` (`tenant.guard.ts:77-80`). "Ver como" es solo lectura, solo hacia roles inferiores y queda auditado.
- **Webhooks.** El tenant se resuelve en `ingest_inbound_event` (SECURITY DEFINER) solo a partir de `(provider, webhook_token)` (`0005_rls_messaging.sql:90-105`). Un token filtrado no permite escribir en otro tenant.
- **Workers.** El turno de IA, las búsquedas de conocimiento y los locks incluyen el tenant (ver informe 04). La enumeración de tenants de los schedulers usa funciones SECURITY DEFINER.
- **Archivos.** Los adjuntos se resuelven por identificador bajo RLS y se sirven con URL firmada de vida corta (`inbox/attachments.controller.ts:17-25`); la clave del objeto nunca viene del cliente.
- **Backoffice.** Todos los controladores `platform/*` llevan `PlatformAdminGuard`, que consulta la tabla en cada petición y responde 404 a quien no es administrador. Excepción intencional: el endpoint "¿soy admin?" (`platform.controller.ts:44`).

## Hallazgos

### MT-01 · Sin control del rol de base de datos al arrancar

- **ID:** MT-01
- **Categoría:** Aislamiento multi-tenant / configuración
- **Severidad:** P1
- **Estado:** HIPÓTESIS (depende del rol real que usa `DATABASE_URL` en Railway)
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `packages/db/drizzle/0005_rls_messaging.sql:60-77` crea `system_owner FOR ALL TO <dueño> USING (true)` en cada tabla; mismo patrón en `0066_bookings.sql:118` y `0075_support_tickets.sql:81`. La migración solo impide que `crmwsp_app` sea miembro del rol migrador. Ni `apps/api` ni `apps/worker` comprueban `current_user`, `rolbypassrls` ni `rolsuper` al arrancar (búsqueda sin resultados).
- **Impacto:** todo el RLS quedaría anulado sin que nada falle; cualquier tenant vería los datos de todos los demás.
- **Escenario de fallo:** `DATABASE_URL` apunta por error al rol dueño (el migrador) o a `postgres`; la política `system_owner` deja pasar todo.
- **Solución:** al iniciar api y worker, consultar `current_user`, `rolbypassrls`, `rolsuper` y la propiedad de una tabla de negocio, y abortar si el rol es dueño, superusuario o tiene BYPASSRLS.
- **Esfuerzo:** S
- **Dependencias:** verificación previa en Railway del rol real.
- **Pruebas necesarias:** test de arranque con la URL del migrador, que debe fallar.

### SEC-01 · Login sin límite por cuenta ni 2FA

- **ID:** SEC-01
- **Categoría:** Autenticación
- **Severidad:** P2
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `apps/api/src/auth/auth.service.ts:165-167` limita solo por IP y por la combinación IP + email. No hay TOTP ni 2FA (búsqueda en `auth/` sin resultados). Un administrador de plataforma puede suspender tenants y cambiar planes (`platform.service.ts:122,131`).
- **Impacto:** compromiso de cuentas de propietario o de administrador de plataforma.
- **Escenario de fallo:** relleno de credenciales distribuido desde muchas IP contra un propietario o un administrador de plataforma.
- **Solución:** límite por email con backoff y 2FA obligatoria al menos para `platform_admins`.
- **Esfuerzo:** M
- **Dependencias:** ninguna. Considerar F35 del escaneo previo (bloqueo de cuentas ajenas mediante backoff por cuenta) al diseñar el límite.
- **Pruebas necesarias:** No indicado por la auditoría.

### MT-03 · Tablas de referidos sin política de dueño

- **ID:** MT-03 (mismo defecto que PAG-04, ver informe 06)
- **Categoría:** RLS / fiabilidad
- **Severidad:** P2 (de fiabilidad, no de fuga)
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN; la corrección está solo en la rama local (commit `62af9ce`)
- **Evidencia (archivos y líneas):** tablas `tenant_referral_codes`, `tenant_referrals` y `referral_rewards` con FORCE RLS y sin política de dueño.
- **Impacto:** los jobs de sistema sobre esas tablas fallan. Falla cerrado: no expone datos.
- **Escenario de fallo:** las funciones de referidos fallan o no ven filas en producción.
- **Solución:** desplegar `62af9ce`.
- **Esfuerzo:** S
- **Dependencias:** corregir PAG-01 antes o a la vez (informe 06).
- **Pruebas necesarias:** `referrals-owner-policy.test.ts` (ya existe).

### SEC-02 · `sql.raw` con datos interpolados en `startTrialIfEligible`

- **ID:** SEC-02
- **Categoría:** Inyección SQL (latente)
- **Severidad:** P3
- **Estado:** CONFIRMADO, no explotable hoy
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `apps/api/src/billing/plan-limits.service.ts:186`. Hoy los valores son `phone:<hash HMAC>` (línea 67).
- **Impacto:** ninguno hoy; riesgo latente.
- **Escenario de fallo:** alguien añade otra "identidad" que sí provenga del usuario y se abre una inyección SQL.
- **Solución:** pasar el array como parámetro: `${identities}::text[]`.
- **Esfuerzo:** S
- **Dependencias:** ninguna.
- **Pruebas necesarias:** No indicado por la auditoría.

### MT-02 · `app.worker_scope` puede fijarlo cualquier conexión del rol de la aplicación

- **ID:** MT-02
- **Categoría:** Frontera de privilegios
- **Severidad:** P3
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `0078_channel_quality_events.sql:94-105`; `apps/worker/src/platform-alerts.ts:19`.
- **Impacto:** bajo; solo se exponen correos de administradores de plataforma. Es una convención, no una frontera de privilegios.
- **Escenario de fallo:** código de la API fija el scope y lee los correos de los administradores.
- **Solución:** rol separado para el worker, o documentarlo como límite conocido.
- **Esfuerzo:** S / M
- **Dependencias:** ninguna.
- **Pruebas necesarias:** No indicado por la auditoría.

### SEC-03 · Webhooks de BSP autenticados solo por token en la URL

- **ID:** SEC-03 (relacionado con WA-07, informe 03)
- **Categoría:** Webhooks
- **Severidad:** P3
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `apps/api/src/webhooks/webhooks.controller.ts:79-114`; `0005_rls_messaging.sql:90-105`. Mitigaciones existentes: límite por token e IP (`rate-limiter.ts:34`), tamaño máximo de 1 MiB y piso de tiempo uniforme en los 401.
- **Impacto:** inyección de mensajes falsos, limitada al tenant de ese token.
- **Escenario de fallo:** se filtra una URL de webhook.
- **Solución:** rotación del token desde la interfaz; firma HMAC cuando el BSP la ofrezca.
- **Esfuerzo:** No indicado por la auditoría.
- **Dependencias:** WA-06 (la rotación actual deja el canal sin servicio).
- **Pruebas necesarias:** No indicado por la auditoría.

### Hallazgos de seguridad tratados en otros informes

| ID | Tema | Severidad | Informe |
|---|---|---|---|
| CRM-05 (alias F37) | La visibilidad `own` no se aplica a contactos, panel ni adjuntos | P2 | [05_CRM_VENTAS_Y_PRESUPUESTOS.md](05_CRM_VENTAS_Y_PRESUPUESTOS.md) |
| WA-02 | El limitador de webhooks cuenta antes de validar el token | P1 | [03_WHATSAPP_E_INBOX.md](03_WHATSAPP_E_INBOX.md) |
| WA-07 | Token de webhook guardado en claro y comparado en SQL | P2 | [03_WHATSAPP_E_INBOX.md](03_WHATSAPP_E_INBOX.md) |
| IA-04 | Inyección persistente mediante `update_contact_field` | P2 | [04_IA_Y_AGENTES.md](04_IA_Y_AGENTES.md) |
| VEN-08 | Un agente puede fijar cualquier precio con una línea libre | P2 | [05_CRM_VENTAS_Y_PRESUPUESTOS.md](05_CRM_VENTAS_Y_PRESUPUESTOS.md) |
| ARQ-06 | Limitador de autenticación posiblemente en memoria (HIPÓTESIS) | P2 | [01_ARQUITECTURA.md](01_ARQUITECTURA.md) |
| FE-11 | CSP con `'unsafe-inline'` en scripts | P3 | [08_FRONTEND_UX_UI.md](08_FRONTEND_UX_UI.md) |

## Estado de las auditorías anteriores

Se refiere a las auditorías anteriores (eliminadas el 2026-12-02 a petición del propietario).

- **Se mantiene correcto:** RLS con `set_config` local, cifrado envelope AES-GCM con AAD, dedupe en `inbound_events` y regla de pagos solo por webhook o conciliación (sus fortalezas 1 a 5).
- **Sigue abierto:** punto 6, no hay limitador global de la API (solo puntuales); rotación de la KEK sin job programado (dato de la auditoría previa, no verificado en esta).
- **Corregido solo en la rama local, no en producción:** T1 política de dueño en referidos (`62af9ce`); T2 readiness (`eead03c`); T3 marcador de despacho (`bd737ce`); T4 outbox de eventos entrantes (sin confirmar en git).
- **No detectado por la auditoría previa:** MT-01 y la falta de límite por cuenta en el login.

## Estado del escaneo `CLAUDE-SECURITY-20261120-115518`

El escaneo cubrió solo `apps/api` en el commit `dfe10be`. Salvo donde se indica, sus hallazgos **no se volvieron a verificar** en esta auditoría.

| Hallazgo | Severidad original | Estado actual |
|---|---|---|
| F26 · Conexión 360dialog sin comprobación de propiedad del canal | MEDIUM | **CORREGIDO.** Estado de conexión de un solo uso y `channel_external_owned_elsewhere` (migración 0090, `channels.controller.ts:289-396`) |
| F27 · Limitador de webhooks con clave sobre `req.url` recortada | MEDIUM | **CORREGIDO.** `requestPath` usa `originalUrl` (`webhook-guard.middleware.ts`). Persiste el problema distinto descrito en WA-02 |
| F28 · ReDoS con el cuerpo de plantilla | MEDIUM | **Sigue presente** el `new RegExp` en `packages/whatsapp/src/dialog360/provider.ts:98`. Explotabilidad no verificada de nuevo |
| F29 · Expansión exponencial de segmentos anidados | MEDIUM | Existe un tope de profundidad `MAX_SEGMENT_DEPTH = 3` en `apps/api/src/contacts/filter-sql.ts:20,224`. La expansión residual por ramificación no se verificó |
| F37 · `GET /attachments/:id/url` sin visibilidad de conversación | LOW | **Abierto.** Equivale a CRM-05 |
| F1, F2 · `order-extractions` ignora la visibilidad `own` | LOW | No verificado de nuevo |
| F30 · El alta revela si un correo ya está registrado | LOW | No verificado de nuevo |
| F3 · Credenciales de WooCommerce redirigibles cambiando la URL de la tienda | LOW | No verificado de nuevo |
| F4, F31 · Clave LLM no ligada a su destino al cambiar `baseUrl` | LOW | No verificado de nuevo |
| F32, F40 · Seguimientos ignoran la visibilidad `own` | LOW | No verificado de nuevo |
| F33, F38 · SSE sin revalidar estado del tenant ni membresía | LOW | No verificado de nuevo (relacionado con CRM-04) |
| F34 · Identificador de evento de Stripe sin sanear en logs | LOW | No verificado de nuevo |
| F35 · Bloqueo de cuentas ajenas mediante backoff por cuenta | LOW | No verificado de nuevo. **Contradicción no reconciliada:** SEC-01 indica que hoy solo hay límite por IP y por IP + email |
| F36 · Oráculo de códigos de cupón sin límite de intentos | LOW | No verificado de nuevo |
| F39 · `GET /ai/actions` ignora la visibilidad `own` | LOW | No verificado de nuevo |
| F5 · Claves de dedupe globales entre tenants | LOW | No verificado de nuevo (mismo tema que WA-13, HIPÓTESIS) |
| F6 · Tickets de correo atribuidos por remitente no autenticado | LOW | No verificado de nuevo |
| F41 · Oráculo temporal de enumeración de usuarios en login | LOW | No verificado de nuevo |
| F42 · PDF no confiable procesado en el mismo proceso | LOW | No verificado de nuevo |

## Lo que está sólido

- **`withTenant`:** valida UUID y usa `set_config(..., true)` (`packages/db/src/with-tenant.ts:23-43`).
- **Tenant del cliente siempre validado:** `apps/api/src/auth/tenant.guard.ts:47-54`; test en `auth.e2e.test.ts:156`.
- **CSRF:** cookie `__Host-` con `HttpOnly; Secure; SameSite=Lax` (`auth/session-token.ts:44`) más comprobación de Origin y Fetch-Metadata (`common/csrf.ts`).
- **SSRF en el `baseUrl` de BYOK:** `createSafeFetch` valida la IP resuelta dentro del `lookup` del socket (sin TOCTOU), rechaza IP privadas o reservadas y usa `redirect:"error"` (`packages/ai/src/provider/safe-fetch.ts`, `openai-compatible.ts:122,296`).
- **Descarga de medios:** Gupshup solo acepta `https://*.gupshup.io`, con tests contra hosts falsos y http; en 360dialog el identificador de media pasa por una expresión regular.
- **Revelado de la API key del canal:** pide la contraseña de nuevo, límite de 5 intentos por hora contando los fallidos, hash ficticio para no filtrar por tiempo, auditoría y descifrado con AAD atada al tenant (`apps/api/src/channels/api-key-reveal.ts`).
- **API pública:** claves con scopes; cada consulta corre dentro de `withTenant(p.tenantId)` (`developers/public-api.controller.ts:42-60`). Presupuestos públicos y asistente con límite por IP; la IP se obtiene de un número fijo de saltos de proxy o de una cabecera firmada con HMAC (`common/client-ip.ts`).
- **Subida de imágenes:** se valida el contenido real del archivo (magic bytes), no el MIME declarado (`commerce/media.controller.ts:45-93`).
- **Otros:** no hay `.env` versionados; no hay bull-board, `/metrics` ni Swagger expuestos; los dos `dangerouslySetInnerHTML` son seguros; si `NODE_ENV` no está definido, la API se trata como producción (`main.ts:10-12`).

## No verificable

- Qué rol usa realmente `DATABASE_URL` en Railway (API y worker) y si `crmwsp_app` tiene NOBYPASSRLS. Es lo que decide si MT-01 es real.
- Que `WEB_ORIGINS`, `INTERNAL_PROXY_SECRET`, `TRUST_PROXY_HOPS` y `TRIAL_IDENTITY_SECRET` estén configurados en producción.
- Dónde reside la clave maestra de cifrado y quién tiene acceso.
- La política del bucket S3/R2 (privado y sin listado público).
- Las cabeceras CSP efectivas en Vercel.
- Los controladores no recorridos uno por uno.
