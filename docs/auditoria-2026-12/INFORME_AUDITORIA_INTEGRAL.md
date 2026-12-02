# Informe de auditoría integral · CRMWSP / Vende+ WSP

| | |
|---|---|
| **Fecha** | 2026-12-02 |
| **Producción auditada** | `origin/main` en `c01478c` |
| **Rama local auditada** | `fix/correcciones-criticas-auditoria` en `bd737ce` (3 commits por delante) más 25 rutas sin confirmar |
| **Método** | Solo lectura. Diez revisiones por área sobre el código real, con verificación independiente de los hallazgos más graves. No se modificó código, base de datos, entorno ni Git. No se enviaron mensajes ni se ejecutaron pagos |
| **Escala** | P0 bloquea la venta o arriesga pérdida de datos o dinero · P1 grave, corregir antes de escalar · P2 importante · P3 menor |
| **Estados** | CONFIRMADO (leído en el código) · HIPÓTESIS (requiere verificación, normalmente en producción) |
| **Esfuerzo** | S menos de 1 día · M de 1 a 3 días · L más de 3 días |

## Veredicto ejecutivo

CRMWSP es un producto con una base técnica mejor que la habitual en su etapa: aislamiento entre clientes de defensa en profundidad, cobros que solo se dan por buenos con verificación del proveedor, una IA que propone y no decide sobre dinero, y unos 2.300 tests. **No está listo para venderse en autoservicio.** Sí puede operarse con un grupo reducido de clientes acompañados, una vez resuelta la semana 0 del plan.

Los motivos, por orden de gravedad:

1. **El flujo comercial central está roto en producción (VEN-01, P0 confirmado).** El enlace de presupuesto que el cliente final recibe por WhatsApp no tiene página en la web.
2. **No hay evidencia de backups ni de recuperación (INF-04, P0 pendiente de verificar).** Puede estar resuelto en Railway; no consta.
3. **El aislamiento entre clientes depende de un rol de base de datos que nadie comprueba (MT-01, P1 hipótesis).** Verificarlo lleva minutos.
4. **La mensajería puede perder mensajes entrantes y duplicar salientes ante cortes breves** (WA-01, WA-02, WA-04, WRK-02).
5. **No hay observabilidad** (INF-03): los fallos se conocen cuando el cliente los reporta.
6. **La IA puede afirmar una cifra que no está en la fuente que cita** (IA-01) o un precio desactualizado (IA-02).
7. **La preparación comercial es incompleta**: activación larga, sin facturas, textos legales sin revisar.

No se encontró ninguna fuga de datos entre tenants, ninguna forma de obtener un plan sin pagar ni ninguna acción sensible que la IA ejecute sin aprobación.

## Identificación del código

- **Fuente de verdad:** `origin/main c01478c`, desplegado por Railway (api y worker) y Vercel (web).
- **No está en producción:** los commits `62af9ce` (política de dueño en referidos, migración 0105), `eead03c` (readiness) y `bd737ce` (marcador de despacho, migración 0106, ADR 0027), ni el trabajo sin confirmar del outbox (ADR 0028, migración 0107).
- **Riesgo de entrega:** el journal de migraciones está modificado y el SQL 0107 está sin seguimiento; deben confirmarse juntos (ARQ-02).
- **`.claude/worktrees/`:** 51 copias huérfanas de octubre de 2026, no activas y sin valor como fuente de verdad.
- **Ramas locales:** unas 122; 21 con commits que podrían ser únicos (hipótesis).
- **Auditorías anteriores:** eliminadas el 2026-12-02 a petición del propietario. Este conjunto de informes es la auditoría vigente.
- **Tamaño:** api 282 archivos y 35,3k líneas; web 454 y 35,8k; worker 108 y 16,1k; db 92 y 11,7k.

Detalle en [01_ARQUITECTURA.md](01_ARQUITECTURA.md).

## Matriz consolidada de hallazgos

Los hallazgos duplicados entre áreas aparecen una sola vez, con todos sus identificadores.

### P0

| ID(s) | Área | Severidad | Estado | Alcance | Resumen | Esfuerzo | Informe |
|---|---|---|---|---|---|---|---|
| VEN-01 | Ventas | P0 | CONFIRMADO | Producción | El enlace público del presupuesto (`/q/<token>`) no tiene página: el cliente recibe un 404 | S–M | 05 |
| INF-04 | Infraestructura | P0 pendiente de verificar | HIPÓTESIS | Producción | Sin evidencia de backups, PITR ni restauración probada | M | 09 |

### P1

| ID(s) | Área | Severidad | Estado | Alcance | Resumen | Esfuerzo | Informe |
|---|---|---|---|---|---|---|---|
| MT-01 | Multi-tenant | P1 | HIPÓTESIS | Producción | Sin control del rol de base de datos al arrancar; con el rol dueño el RLS no aísla | S | 02 |
| WA-01 | WhatsApp | P1 | CONFIRMADO | Producción | Un timeout o 5xx del BSP se reintenta y puede duplicar el mensaje | M | 03 |
| WA-02 | WhatsApp | P1 | CONFIRMADO | Producción | El limitador de webhooks cuenta antes de validar el token y puede devolver 429 a callbacks legítimos | S–M | 03 |
| WA-03, BD-01 | Migraciones | P1 | CONFIRMADO | Rama local | La migración 0107 bloquea `inbound_events` y exige desplegarse antes que el worker | S | 03, 07 |
| WA-04, WRK-01 | Workers | P1 | CONFIRMADO | Producción y rama local | Reintentos de unos 15 s; un evento con error queda fuera del barrido | S–M | 03, 07 |
| WRK-02, ESC-02 | Workers | P1 | CONFIRMADO | Producción | Sin barrido ni outbox de eventos entrantes | M | 07 |
| INF-03, WRK-03, ARQ-05 | Observabilidad | P1 | CONFIRMADO | Producción | Sin captura de errores, métricas, logs estructurados, DLQ ni alertas | M | 09, 07 |
| ESC-01, WRK-05 | Base de datos | P1 | CONFIRMADO | Producción | Pool de 10 conexiones por defecto y sin timeouts de Postgres | S–M | 07, 09 |
| INF-01 | Infraestructura | P1 | CONFIRMADO | Producción | Despliegue no definido como código ni condicionado a CI | S | 09 |
| INF-02 | Infraestructura | P1 | CONFIRMADO | Producción | Las migraciones no forman parte del despliegue | M | 09 |
| ARQ-02 | Entrega | P1 | CONFIRMADO | Rama local | Arreglos críticos sin integrar; par journal + SQL sin confirmar | S | 01 |
| IA-01 | IA | P1 | CONFIRMADO | Producción | La política de citas no comprueba que la cifra esté en el fragmento citado | M | 04 |
| IA-02 | IA | P1 | CONFIRMADO | Producción | Editar o archivar un producto no actualiza su fragmento de conocimiento | M | 04 |
| VEN-02 | Ventas | P1 | CONFIRMADO | Producción | Un presupuesto enviado no puede cancelarse, revisarse ni caducar | M | 05 |
| CRM-01 | Inbox | P1 | CONFIRMADO | Producción | Búsqueda del inbox con `ILIKE` sin índice | M | 05 |
| CRM-02 | Inbox | P1 | CONFIRMADO / HIPÓTESIS (coste) | Producción | Orden por actividad sin índice; contadores correlacionados | M | 05 |
| FE-01 | Frontend | P1 | CONFIRMADO | Producción | Sin límites de error ni estados de carga | S | 08 |
| UX-01, NEG-03 | Activación | P1 | CONFIRMADO | Producción | De 8 a 12 acciones externas antes de ver valor; prueba de 7 + 7 días | L | 08, 11 |
| NEG-04 | Negocio | P1 | HIPÓTESIS | Producción | No se encontró emisión de facturas a suscriptores | M–L | 11 |
| NEG-05 | Legal | P1 | CONFIRMADO (ausencias) | Producción | Textos legales sin revisar; sin acuerdo de tratamiento, exportación ni supresión | L | 11 |

### P2

| ID(s) | Área | Severidad | Estado | Alcance | Resumen | Esfuerzo | Informe |
|---|---|---|---|---|---|---|---|
| SEC-01 | Seguridad | P2 | CONFIRMADO | Producción | Login sin límite por cuenta ni 2FA | M | 02 |
| MT-03, PAG-04 | Referidos | P2 | CONFIRMADO | Producción | Referidos inoperantes: tablas sin política de dueño (arreglo solo local) | S | 02, 06 |
| CRM-05 (F37) | Autorización | P2 | CONFIRMADO | Producción | La visibilidad `own` no se aplica en contactos, panel ni adjuntos | S–M | 05 |
| CRM-03 | Tiempo real | P2 | CONFIRMADO | Producción | SSE sin reanudación ni watchdog | S | 05 |
| CRM-06 | Inbox | P2 | CONFIRMADO | Producción | Responder no asigna ni pausa la IA | M | 05 |
| CRM-07 | Inbox | P2 | CONFIRMADO | Producción | Dos máquinas de estado de conversación | M–L | 05 |
| CRM-08 | Inbox | P2 | CONFIRMADO | Producción | Asignar y cambiar estado: gana el último | S | 05 |
| CRM-09 | Contactos | P2 | CONFIRMADO | Producción | Sin fusión, borrado ni anonimización | M–L | 05 |
| WA-05 | WhatsApp | P2 | CONFIRMADO | Producción | Estados que llegan antes de fijar `external_id` se pierden | M | 03 |
| WA-06 | WhatsApp | P2 | CONFIRMADO | Producción | Rotar el token del webhook deja el canal sin servicio | S–M | 03 |
| WA-07, SEC-03 | WhatsApp | P2 | CONFIRMADO | Producción | Webhook autenticado solo por un token guardado en claro | M | 03, 02 |
| WA-08 | Difusiones | P2 | CONFIRMADO | Producción | Las difusiones ignoran la calidad y el nivel de Meta | M | 03 |
| WA-10 | Difusiones | P2 | HIPÓTESIS | Producción | Jobs de difusión perdidos no se recuperan pasada una hora | S | 03 |
| WRK-04, WA-09, ARQ-07 | Retención | P2 | CONFIRMADO | Producción | Sin retención de `inbound_events`; filas ignoradas sin cerrar | M | 07 |
| BD-02 | Migraciones | P2 | HIPÓTESIS | Producción | No consta cómo se migran los esquemas en producción | — | 07 |
| IA-03 | IA | P2 | CONFIRMADO | Producción | Sin datos vivos de stock ni agenda | L | 04 |
| IA-04 | IA | P2 | CONFIRMADO | Producción | Inyección persistente mediante `update_contact_field` | S | 04 |
| IA-05 | IA | P2 | HIPÓTESIS | Producción | Sin agrupación de ráfagas de mensajes | M | 04 |
| IA-06, ESC-04 | IA / costes | P2 | CONFIRMADO | Producción | Sin `maxTokens`, sin tope en BYOK, sin equidad | S–M | 04, 09 |
| VEN-03 | Ventas | P2 | CONFIRMADO | Producción | Cantidades fraccionarias bloquean la conversión | M | 05 |
| VEN-04 | Ventas | P2 | CONFIRMADO | Producción | Líneas de IA sin variante no convertibles | M | 05 |
| VEN-05 | Ventas | P2 | HIPÓTESIS | Producción | Envío de presupuesto encolado fuera de la transacción | M | 05 |
| VEN-06 | Ventas | P2 | CONFIRMADO | Producción | No se puede enviar un presupuesto fuera de la ventana de 24 h | M | 05 |
| VEN-07 | Ventas | P2 | CONFIRMADO | Producción | La aceptación no notifica ni tiene efectos | S–M | 05 |
| VEN-08 | Ventas | P2 | CONFIRMADO | Producción | Una línea libre admite cualquier precio | S | 05 |
| VEN-09, PAG-03 | Pagos | P2 | CONFIRMADO | Producción | Sin reembolso ni cancelación de pedidos pagados | M–L | 05, 06 |
| PAG-02 | Pagos | P2 | CONFIRMADO | Producción (si hay tarjeta) | Stripe: reembolsos y disputas ignorados | M | 06 |
| INF-05 | Infraestructura | P2 | CONFIRMADO | Producción | Healthcheck sin dependencias; worker sin healthcheck | S | 09 |
| INF-06, ARQ-12 | Configuración | P2 | CONFIRMADO | Producción | Sin validación de variables de entorno; `.env.example` incompleto | M | 09 |
| INF-07 | Infraestructura | P2 | CONFIRMADO | Producción | Imágenes base sin fijar; nunca construidas | S | 09 |
| INF-08, WRK-08 | Redis | P2 | CONFIRMADO / HIPÓTESIS | Producción | Redis único; los límites de tasa degradan a abierto | S | 09, 07 |
| ESC-03 | Escalabilidad | P2 | HIPÓTESIS | Producción | Sockets SSE por instancia | — | 09 |
| TST-01 | Testing | P2 | CONFIRMADO | Repositorio | Sin umbrales de cobertura | — | 10 |
| TST-02 | Testing | P2 | CONFIRMADO | Repositorio | Tests de base de datos omitidos en silencio | — | 10 |
| TST-03 | Testing | P2 | CONFIRMADO | Rama local | Tests del outbox sin pasar por CI | — | 10 |
| TST-04 | Testing | P2 | CONFIRMADO | Repositorio | Sin pruebas de carga ni de fallo | — | 10 |
| TST-05, FE-12 | Testing | P2 | CONFIRMADO | Repositorio | E2E de la web con API simulada | — | 10, 08 |
| FE-02 | Frontend | P2 | CONFIRMADO / HIPÓTESIS (magnitud) | Producción | Panel en cliente con carga en `useEffect` | L | 08 |
| FE-04 | Frontend | P2 | CONFIRMADO | Producción | Progreso del onboarding en `localStorage` | M | 08 |
| FE-05 | Frontend | P2 | CONFIRMADO | Producción | Validación manual; sin aviso de cambios sin guardar | M | 08 |
| FE-06, UX-06 | Frontend | P2 | CONFIRMADO | Producción | `window.confirm` y confirmaciones inconsistentes | S–M | 08 |
| FE-07 | Frontend | P2 | CONFIRMADO | Producción | Errores silenciados en el inbox; estado fuera de la URL | S–M | 08 |
| UX-02 | Legal | P2 | CONFIRMADO | Producción | El alta no registra la aceptación de términos | S | 08 |
| UX-03 | UX | P2 | CONFIRMADO | Producción | Alta con 5 a 7 campos | S | 08 |
| UX-04 | UX | P2 | CONFIRMADO | Producción | Navegación densa | — | 08 |
| UX-05 | UX | P2 | CONFIRMADO | Producción | Errores genéricos | — | 08 |
| UX-08 | UX | P2 | HIPÓTESIS | Producción | Experiencia en móvil sin verificar | — | 08 |
| ARQ-01, INF-10 | Higiene | P2 | CONFIRMADO | Local | Copias huérfanas y artefactos sin ignorar | S | 01 |
| ARQ-04 | Arquitectura | P2 | CONFIRMADO | Producción | Constantes duplicadas entre API y worker | M | 01 |
| ARQ-06 | Seguridad | P2 | HIPÓTESIS | Producción | Limitador de autenticación posiblemente en memoria | S | 01 |
| ARQ-08 | Arquitectura | P2 | CONFIRMADO | Producción | Turno de IA en un archivo de 1.068 líneas | L | 01 |
| ARQ-09 | Arquitectura | P2 | HIPÓTESIS | Producción | Controladores con lógica de negocio | M | 01 |
| ARQ-11 | Documentación | P2 | CONFIRMADO | Documentación | Cifras de RLS contradictorias | S | 01 |
| NEG-01 | Negocio | P2 | CONFIRMADO | Producción | Precios definidos en cuatro lugares | S | 11 |
| NEG-06 | Negocio | P2 | CONFIRMADO | Producción | Riesgo de política de WhatsApp | — | 11 |
| NEG-07 | Negocio | P2 | CONFIRMADO | Producción | Herramientas de soporte insuficientes | M | 11 |

### P3

| ID(s) | Área | Estado | Resumen | Informe |
|---|---|---|---|---|
| SEC-02 | Seguridad | CONFIRMADO | `sql.raw` latente, no explotable hoy | 02 |
| MT-02 | Multi-tenant | CONFIRMADO | `app.worker_scope` es una convención, no una frontera | 02 |
| PAG-01 | Pagos | CONFIRMADO | Doble uso de créditos de referido; explotable al desplegar 0105 | 06 |
| PAG-05 | Pagos | CONFIRMADO | Pago manual seguido de webhook deja el pago en `pending` | 06 |
| PAG-06 | Pagos | HIPÓTESIS | Retención de cupones con cargos pendientes | 06 |
| PAG-07 | Pagos | HIPÓTESIS | Tope de IA sin reserva atómica | 06 |
| WA-11 | WhatsApp | CONFIRMADO | El worker no vuelve a comprobar la ventana de 24 h | 03 |
| WA-12 | WhatsApp | CONFIRMADO (local) | El outbox descarta jobs si falta la cola | 03 |
| WA-13 | WhatsApp | HIPÓTESIS | Clave de dedupe global | 03 |
| WA-14 | WhatsApp | CONFIRMADO | Plantillas solo con cuerpo de texto | 03 |
| IA-07 | IA | CONFIRMADO | Fragmentos obsoletos descartados tras recuperar | 04 |
| IA-08 | IA | CONFIRMADO | Auditoría de decisiones incompleta | 04 |
| IA-09 | IA | CONFIRMADO | Descuento aplicado al último borrador | 04 |
| IA-10 | IA | HIPÓTESIS | Propuestas pendientes duplicadas | 04 |
| IA-11 | IA | CONFIRMADO | Informativo: cambios locales de encolado | 04 |
| VEN-10 a VEN-14 | Ventas | CONFIRMADO (VEN-14 HIPÓTESIS) | Envío al convertir, redondeo, enlace, fecha pasada, extracción | 05 |
| CRM-04, CRM-10, CRM-11, CRM-12 | Inbox | CONFIRMADO | Streams por proceso, no leído compartido, contactos sin cursor, límites | 05 |
| BD-03, BD-04, BD-05 | Base de datos | CONFIRMADO (BD-05 HIPÓTESIS) | FKs simples, sin baja de tenants, sin índice vectorial | 07 |
| WRK-06, WRK-07 | Workers | CONFIRMADO | Apagado sin tiempo máximo; sin equidad | 07 |
| INF-09 | CI | CONFIRMADO | Sin escaneo de secretos | 09 |
| FE-03, FE-08, FE-09, FE-10, FE-11, FE-13 | Frontend | Mixto | Notas de sesión, virtualización, fechas, diseño, CSP, bundles | 08 |
| UX-07 | UX | CONFIRMADO | Señales de confianza | 08 |
| ARQ-03, ARQ-10 | Arquitectura | HIPÓTESIS / CONFIRMADO | Ramas locales; documentación desfasada | 01 |
| NEG-02, NEG-08 | Negocio | CONFIRMADO | Límites de plan; analítica | 11 |

### Escaneo de seguridad de noviembre (`CLAUDE-SECURITY-20261120-115518`)

F26 y F27 están corregidos. F29 tiene un tope de profundidad. F28 sigue presente en el código y no se volvió a verificar su explotabilidad. F37 sigue abierto (CRM-05). El resto de hallazgos de severidad baja no se volvió a verificar. Detalle en [02_MULTI_TENANT_Y_SEGURIDAD.md](02_MULTI_TENANT_Y_SEGURIDAD.md).

## Puntos sólidos

- Aislamiento por RLS forzado con `withTenant` y tenant validado contra la membresía.
- `paid` solo por webhook, conciliación o marcado manual auditado, reforzado con restricciones en la base de datos.
- Precio de la suscripción calculado en el servidor y verificación estricta del pago.
- IA con catálogo cerrado de acciones, política determinista y aprobación humana para lo monetario.
- Protección SSRF correcta en BYOK e integraciones.
- Idempotencia de webhooks, de envíos y de respuestas de IA.
- Secretos cifrados con AAD por tenant; sin secretos en el repositorio.
- Dirección de dependencias limpia; dominio sin entrada ni salida.
- 314 archivos de test, 24 de aislamiento; CI con un rol sin privilegios.

## Las quince preguntas del veredicto

| # | Pregunta | Respuesta |
|---|---|---|
| 1 | ¿Cuál es el estado real del proyecto? | Núcleo sólido (aislamiento, cobros, IA acotada, unos 2.300 tests), operación inmadura (INF-01, INF-02, INF-03, INF-04) y demasiada superficie de producto para su grado de acabado: unas 30 áreas, varias a medias. Madurez global 6,5 |
| 2 | ¿Está preparado para producción? | Solo con pocos tenants y vigilancia manual. No de forma responsable mientras no haya backups verificados (INF-04) ni alertas (INF-03), y mientras un corte breve pueda perder mensajes entrantes (WA-04 / WRK-01, WRK-02) |
| 3 | ¿Está preparado para clientes de pago? | El cobro de la suscripción es fiable, pero el flujo de presupuesto no cierra: el cliente final no puede abrir el enlace que recibe (VEN-01, P0). Faltan además facturas (NEG-04, hipótesis) y base legal (NEG-05, UX-02) |
| 4 | ¿Está preparado para cientos de empresas? | Todavía no. Se saturan primero el pool de base de datos (ESC-01 / WRK-05), las colas compartidas sin equidad (WRK-07) y la búsqueda y el orden del inbox sin índice (CRM-01, CRM-02). Es una estimación: no hubo pruebas de carga (TST-04) |
| 5 | ¿Está preparado para miles de empresas? | No. Postgres y Redis son de instancia única (INF-08, WRK-08), no hay particionado ni retención (WRK-04 / WA-09) y los sockets SSE viven en cada instancia (ESC-03, hipótesis) |
| 6 | ¿El aislamiento multi-tenant es seguro? | En el código, sí: RLS forzado, tenant validado contra la membresía y tests de aislamiento; no se encontró ninguna fuga. Depende de un ajuste del rol de base de datos en Railway que no se pudo ver (MT-01). Dentro de un mismo tenant, la visibilidad `own` es incompleta (CRM-05) |
| 7 | ¿La integración WhatsApp es robusta? | La entrada es disciplinada (token, dedupe, RLS), aunque el limitador puede rechazar callbacks legítimos (WA-02). La salida puede duplicar mensajes ante un timeout (WA-01) y la recuperación ante caídas está a medias: sin barrido en producción (WRK-02) y con dos defectos en el trabajo local (WA-03 / BD-01, WA-04) |
| 8 | ¿La IA está correctamente limitada? | Sí en las acciones: catálogo cerrado, política determinista y aprobación humana para todo lo monetario. Parcialmente en lo que dice sobre precios: no se comprueba que la cifra esté en el fragmento citado (IA-01) y un producto editado conserva su fragmento antiguo (IA-02). Controles de coste incompletos (IA-05, IA-06) |
| 9 | ¿Los pagos son fiables? | Sí para activar: `paid` solo por webhook, conciliación o marcado manual auditado, sin ninguna vía para obtener un plan sin pagar. No para revertir: Stripe ignora reembolsos y disputas (PAG-02) y los pedidos no tienen reembolso (PAG-03 / VEN-09). Los referidos no funcionan en producción (PAG-04) |
| 10 | ¿La arquitectura es mantenible? | Sí. Monolito modular con dependencias limpias y dominio puro; nada justifica microservicios. Deuda acotada: constantes duplicadas entre API y worker (ARQ-04), turno de IA en un archivo de 1.068 líneas (ARQ-08) y documentación desfasada (ARQ-10) |
| 11 | ¿Qué funcionalidades están incompletas? | Página de aceptación del presupuesto (VEN-01) y su ciclo de vida (VEN-02); reembolsos (PAG-02, PAG-03); agenda (4 de 8 tareas abiertas); simulador A/B; exportación a ERP; fusión y supresión de contactos (CRM-09); colisión entre agentes y con la IA (CRM-06, CRM-08); referidos (PAG-04) |
| 12 | ¿Qué riesgos podrían ocasionar pérdidas económicas? | Ventas que no cierran (VEN-01); mensajes duplicados o perdidos (WA-01, WA-04, WRK-02); precios desactualizados dichos por el bot (IA-01, IA-02); disputas de Stripe sin procesar (PAG-02); pérdida de datos sin backup (INF-04); doble uso de créditos de referido al activar la migración 0105 (PAG-01) |
| 13 | ¿Qué debe corregirse inmediatamente? | Las dos verificaciones en Railway (rol de base de datos, MT-01; backups, INF-04), la página `/q/[token]` (VEN-01) y terminar y desplegar la rama actual con sus dos defectos corregidos (ARQ-02, WA-03, WA-04, PAG-01). Es la Semana 0 del plan |
| 14 | ¿Qué falta para alcanzar un estándar enterprise? | Observabilidad (INF-03), recuperación ante desastres probada (INF-04), 2FA (SEC-01), acuerdo de tratamiento y supresión de datos (NEG-05, CRM-09, BD-04), facturación (NEG-04), suplantación controlada para soporte (NEG-07), página de estado y pruebas de carga (TST-04) |
| 15 | ¿Qué no merece la pena desarrollar todavía? | Integraciones con ERP, más BSP o más pasarelas de pago, microservicios, OpenTelemetry completo y más funciones de Ads. Ninguna resuelve un problema actual |

## Puntuaciones

| Área | Nota (0–10) |
|---|---|
| Arquitectura | 8,0 |
| Seguridad | 7,5 |
| Multi-tenancy | 8,5 |
| Backend | 7,5 |
| Frontend | 7,0 |
| WhatsApp | 6,5 |
| IA | 7,5 |
| CRM / Inbox | 6,5 |
| Ventas y presupuestos | 5,0 |
| Pagos | 8,0 |
| Base de datos | 7,0 |
| Workers | 6,0 |
| Infraestructura | 5,0 |
| Testing | 7,0 |
| UX / UI | 6,5 |
| Preparación comercial | 5,0 |
| **Madurez global** | **6,5** |

## Límites de esta auditoría

- Sin acceso a Railway ni a Vercel: nada de la configuración real de producción se verificó.
- Sin mediciones de rendimiento ni pruebas de carga; las cifras de escala son estimaciones.
- Se siguieron las rutas críticas, no todos los controladores ni todos los archivos.
- Del frontend se leyeron unos 35 de 470 archivos.
- Solo se ejecutaron los tests de `packages/domain` (400 de 400).
- No se evaluó la calidad jurídica de los textos legales.
- El recuento de tablas difiere entre revisiones (92, 94 y 103) y no se reconcilió.
- No se llamó a ningún proveedor externo ni se usó ningún LLM.

## Decisiones del propietario

1. Verificar en Railway el rol de base de datos y los backups (minutos; cambia la gravedad de MT-01 e INF-04).
2. Autorizar o no la semana 0 del plan y, después, cada fase.
3. Elegir proveedor de observabilidad.
4. Definir cuándo empieza el periodo de prueba.
5. Encargar la revisión legal y fiscal.
6. Decidir el borrado de las copias huérfanas y de las ramas locales.

## Índice de informes

| Informe | Contenido |
|---|---|
| [01_ARQUITECTURA.md](01_ARQUITECTURA.md) | Identificación del código, componentes, dependencias |
| [02_MULTI_TENANT_Y_SEGURIDAD.md](02_MULTI_TENANT_Y_SEGURIDAD.md) | RLS, autenticación, estado del escaneo previo |
| [03_WHATSAPP_E_INBOX.md](03_WHATSAPP_E_INBOX.md) | Webhooks, envío, outbox, contrato de proveedor |
| [04_IA_Y_AGENTES.md](04_IA_Y_AGENTES.md) | Turno de IA, citas, acciones, costes |
| [05_CRM_VENTAS_Y_PRESUPUESTOS.md](05_CRM_VENTAS_Y_PRESUPUESTOS.md) | Inbox, contactos, presupuestos, pedidos |
| [06_PAGOS_Y_SUSCRIPCIONES.md](06_PAGOS_Y_SUSCRIPCIONES.md) | Rutas de pago, suscripción, cupones, referidos |
| [07_BASE_DATOS_Y_WORKERS.md](07_BASE_DATOS_Y_WORKERS.md) | Esquema, migraciones, colas |
| [08_FRONTEND_UX_UI.md](08_FRONTEND_UX_UI.md) | Frontend, activación, interfaz |
| [09_INFRAESTRUCTURA_Y_ESCALABILIDAD.md](09_INFRAESTRUCTURA_Y_ESCALABILIDAD.md) | Despliegue, observabilidad, escala |
| [10_TESTING_Y_CALIDAD.md](10_TESTING_Y_CALIDAD.md) | Inventario de tests y huecos |
| [11_NEGOCIO_Y_COMERCIALIZACION.md](11_NEGOCIO_Y_COMERCIALIZACION.md) | Madurez funcional, planes, legal |
| [12_PLAN_DE_CORRECCIONES.md](12_PLAN_DE_CORRECCIONES.md) | Semana 0 y ocho fases |
