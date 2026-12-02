# 08 · Frontend, UX y UI

**Alcance y método.** Auditoría de solo lectura del 2026-12-02 sobre `apps/web` en `origin/main c01478c` (producción). Se leyeron unos 35 de los aproximadamente 470 archivos del frontend, elegidos por criticidad (layout, middleware, sesión, alta, onboarding, inbox, conexión de canal, facturación, sistema de diseño). De los archivos del frontend, 181 llevan `"use client"`. No se ejecutó la aplicación, no se midieron tiempos de carga ni tamaños de bundle y no se probó en dispositivos reales. Las conclusiones sobre rendimiento y móvil son hipótesis.

## Resumen

- El frontend es ordenado y seguro en lo revisado: cookie `__Host-` httpOnly, CSP, sin XSS, cliente de API centralizado.
- No hay límites de error ni estados de carga de App Router (`error.tsx`, `loading.tsx`, `not-found.tsx`, `global-error.tsx`): un error de render deja la pantalla en blanco (FE-01).
- La activación es el mayor problema de experiencia: entre el alta y el primer mensaje respondido hay de 8 a 12 acciones fuera del producto (UX-01).
- El alta no registra la aceptación de términos (UX-02).
- El inbox silencia errores y no refleja su estado en la URL (FE-07).
- Los tests e2e de la web usan una API simulada (FE-12).

## Puntuación

- **Frontend: 7,0 / 10.** Código limpio y consistente, seguridad correcta. Restan los límites de error, el panel entero en cliente con carga en `useEffect`, la validación manual y la cobertura e2e simulada.
- **UX / UI: 6,5 / 10.** Sistema de diseño coherente y buenos detalles de confianza. Restan la activación larga, los errores genéricos, las confirmaciones nativas, la densidad de navegación y la incertidumbre en móvil.

## Mapa de pantallas

- Sitio público: landing, precios, páginas legales, alta, verificación de correo, inicio de sesión.
- Panel (`/app`): inbox, contactos, embudo, presupuestos y pedidos, catálogo, agenda, difusiones, plantillas, conocimiento e IA, integraciones, equipo, facturación, desarrolladores, ajustes.
- Administración de plataforma.
- **No existe** la página pública de presupuesto `/q/[token]` (ver VEN-01 en el informe 05).

## Recorrido de alta y activación

Alta (5 a 7 campos, incluido el slug) → verificación de correo → posible estado `pending_approval` → asistente de 6 pasos. Para llegar al primer mensaje respondido, el usuario debe realizar de 8 a 12 acciones externas (cuenta en el BSP, aprobación de Meta, configuración del webhook, clave de IA, etc.). El progreso del asistente se guarda en `localStorage`.

## Hallazgos de frontend

### FE-01 · Sin límites de error ni estados de carga

- **ID:** FE-01
- **Categoría:** Robustez
- **Severidad:** P1
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** no existen `error.tsx`, `loading.tsx`, `not-found.tsx` ni `global-error.tsx`; `app/layout.tsx:46-58`.
- **Impacto:** un error de render deja la pantalla en blanco o la página de error por defecto, sin forma de recuperarse ni de reportarlo.
- **Escenario de fallo:** una respuesta inesperada de la API rompe un componente del inbox.
- **Solución:** añadir los cuatro archivos en la raíz y en `app/app`, con botón de reintento y envío del error al sistema de observabilidad.
- **Esfuerzo:** S
- **Dependencias:** INF-03 para el reporte de errores.
- **Pruebas necesarias:** test que fuerce un error de render y compruebe la pantalla de recuperación.

### FE-02 · Panel completo en cliente con carga en `useEffect`

- **ID:** FE-02
- **Categoría:** Arquitectura de render
- **Severidad:** P2
- **Estado:** CONFIRMADO (patrón) / HIPÓTESIS (magnitud)
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `app/app/(panel)/page.tsx:1-11`; `SessionProvider.tsx:45-73,125-130`.
- **Impacto:** cascadas de peticiones y pantallas vacías al cargar; sin caché ni deduplicación de datos.
- **Escenario de fallo:** conexión lenta.
- **Solución:** capa de datos con caché (por ejemplo, una librería de consultas) o carga en servidor para las vistas principales.
- **Esfuerzo:** L
- **Dependencias:** ninguna.
- **Pruebas necesarias:** medición de tiempos de carga antes y después.

### FE-03 · Middleware con comprobación de presencia de cookie (nota)

- **ID:** FE-03
- **Categoría:** Sesión
- **Severidad:** P3
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `middleware.ts:44-51`; cookie `__Host-` httpOnly; `tenantId` en `localStorage` (`lib/tenant.ts:8`).
- **Impacto:** ninguno de seguridad (la API valida la sesión y la membresía); puede mostrarse brevemente el panel con una sesión caducada.
- **Escenario de fallo:** No indicado por la auditoría.
- **Solución:** No indicado por la auditoría.
- **Esfuerzo:** No indicado por la auditoría.
- **Dependencias:** ninguna.
- **Pruebas necesarias:** No indicado por la auditoría.

### FE-04 · Progreso del onboarding en `localStorage`

- **ID:** FE-04
- **Categoría:** Estado
- **Severidad:** P2
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `lib/onboarding-api.ts:6-9,27-52`.
- **Impacto:** el progreso se pierde al cambiar de dispositivo o navegador y no es visible para soporte.
- **Escenario de fallo:** el usuario empieza en el móvil y continúa en el ordenador.
- **Solución:** derivar el progreso del estado real del servidor.
- **Esfuerzo:** M
- **Dependencias:** UX-01.
- **Pruebas necesarias:** No indicado por la auditoría.

### FE-05 · Validación manual y sin aviso de cambios sin guardar

- **ID:** FE-05
- **Categoría:** Formularios
- **Severidad:** P2
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `signup/page.tsx:41-52` (validación manual); `ConnectChannelPanel.tsx:40-47` sí usa el esquema compartido.
- **Impacto:** reglas duplicadas respecto a `packages/contracts`; pérdida de datos al salir de un formulario.
- **Escenario de fallo:** el servidor rechaza un valor que el formulario aceptó.
- **Solución:** validar con los esquemas Zod compartidos y añadir aviso de cambios sin guardar.
- **Esfuerzo:** M
- **Dependencias:** ninguna.
- **Pruebas necesarias:** No indicado por la auditoría.

### FE-06 · Confirmaciones con `window.confirm`

- **ID:** FE-06
- **Categoría:** Interacción
- **Severidad:** P2
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `agenda/ServicesPanel.tsx:116`, `ResourcesPanel.tsx:266`, `BookingsPanel.tsx:90`, `contacts/ContactsView.tsx:158`. Ya existen `ui/Dialog.tsx` y `lib/hooks/use-dialog.ts:16-61`.
- **Impacto:** diálogos nativos sin estilo, no accesibles de forma consistente y bloqueantes.
- **Escenario de fallo:** No indicado por la auditoría.
- **Solución:** sustituirlos por el diálogo propio.
- **Esfuerzo:** S–M
- **Dependencias:** ninguna.
- **Pruebas necesarias:** No indicado por la auditoría.

### FE-07 · Errores silenciados y estado del inbox fuera de la URL

- **ID:** FE-07
- **Categoría:** Inbox
- **Severidad:** P2
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `InboxView.tsx:122-124,130-132,138-140` (catch vacíos); `use-thread.ts:36-41` (50 mensajes); `InboxView.tsx:186-195` (URL no sincronizada).
- **Impacto:** el agente no sabe que una acción falló; no se puede compartir ni recuperar una conversación por enlace.
- **Escenario de fallo:** fallo de red al marcar o asignar una conversación.
- **Solución:** mostrar el error con opción de reintento; reflejar filtros y conversación en la URL.
- **Esfuerzo:** S–M
- **Dependencias:** ninguna.
- **Pruebas necesarias:** No indicado por la auditoría.

### FE-08 · Listas sin virtualización

- **ID:** FE-08
- **Categoría:** Rendimiento
- **Severidad:** P3
- **Estado:** HIPÓTESIS
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `use-conversation-list.ts`; `MessageTimeline.tsx:108-118`.
- **Impacto:** lentitud con listas largas.
- **Escenario de fallo:** conversación con miles de mensajes.
- **Solución:** virtualización cuando se mida el problema.
- **Esfuerzo:** No indicado por la auditoría.
- **Dependencias:** ninguna.
- **Pruebas necesarias:** No indicado por la auditoría.

### FE-09 · Fechas y zonas horarias inconsistentes

- **ID:** FE-09
- **Categoría:** Formato
- **Severidad:** P3
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `lib/company-timezone.ts`; `billing/CardBillingPanel.tsx:63`; `team/PendingInvites.tsx:7`; `integrations/IntegrationsView.tsx:237`; `developers/DevelopersView.tsx:35`; `format.ts:66`.
- **Impacto:** fechas mostradas en zonas distintas según la pantalla.
- **Escenario de fallo:** No indicado por la auditoría.
- **Solución:** un único formateador con la zona de la empresa.
- **Esfuerzo:** No indicado por la auditoría.
- **Dependencias:** ninguna.
- **Pruebas necesarias:** No indicado por la auditoría.

### FE-10 · Huecos del sistema de diseño

- **ID:** FE-10
- **Categoría:** Sistema de diseño
- **Severidad:** P3
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `ui/Dialog.tsx:40,51-58`; `signup/page.tsx:140`; `globals.css:9-43`.
- **Impacto:** inconsistencias visuales y de accesibilidad puntuales.
- **Escenario de fallo:** No indicado por la auditoría.
- **Solución:** No indicado por la auditoría.
- **Esfuerzo:** No indicado por la auditoría.
- **Dependencias:** ninguna.
- **Pruebas necesarias:** No indicado por la auditoría.

### FE-11 · CSP con `'unsafe-inline'`

- **ID:** FE-11
- **Categoría:** Seguridad
- **Severidad:** P3
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `next.config.ts:24`. Los usos de `dangerouslySetInnerHTML` (`PaymentQr.tsx:16`, `JsonLd.tsx:90`) son seguros; no se encontró XSS.
- **Impacto:** la CSP ofrece menos protección frente a un XSS futuro.
- **Escenario de fallo:** No indicado por la auditoría.
- **Solución:** nonces en la CSP.
- **Esfuerzo:** No indicado por la auditoría.
- **Dependencias:** ninguna.
- **Pruebas necesarias:** No indicado por la auditoría.

### FE-12 · Tests e2e con API simulada

- **ID:** FE-12 (relacionado con TST-05, informe 10)
- **Categoría:** Testing
- **Severidad:** P2
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** unos 52 archivos y 279 casos; 10 specs de Playwright con API simulada (`playwright.config.ts:8-9,22`); `ci.yml:152-155`.
- **Impacto:** los e2e no detectan roturas de contrato entre web y API. El caso de VEN-01 (una URL sin página) no lo habría detectado ningún test.
- **Escenario de fallo:** cambio de contrato en la API que la web no refleja.
- **Solución:** al menos un recorrido e2e contra la API real en CI.
- **Esfuerzo:** No indicado por la auditoría.
- **Dependencias:** TST-05.
- **Pruebas necesarias:** No indicado por la auditoría.

### FE-13 · Fuentes y bundles

- **ID:** FE-13
- **Categoría:** Rendimiento
- **Severidad:** P3
- **Estado:** HIPÓTESIS
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `layout.tsx:13-21`.
- **Impacto:** posible peso excesivo en la carga inicial.
- **Escenario de fallo:** No indicado por la auditoría.
- **Solución:** medir con un analizador de bundle.
- **Esfuerzo:** No indicado por la auditoría.
- **Dependencias:** ninguna.
- **Pruebas necesarias:** No indicado por la auditoría.

## Hallazgos de UX

### UX-01 · Activación larga y dependiente de terceros

- **ID:** UX-01 (alias NEG-03)
- **Categoría:** Activación
- **Severidad:** P1
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `OnboardingWizard.tsx:31-38`; `ConnectChannelPanel.tsx:71-126`; `onboarding-api.ts:105-109`.
- **Impacto:** el periodo de prueba (7 + 7 días) puede agotarse antes de que el usuario vea valor.
- **Escenario de fallo:** el usuario se registra, no consigue conectar WhatsApp y abandona.
- **Solución:** modo demostración o simulador inmediato tras el alta; conexión guiada o asistida; el reloj del trial empieza al conectar el canal.
- **Esfuerzo:** L
- **Dependencias:** decisión comercial (NEG-03).
- **Pruebas necesarias:** medición del embudo de activación.

### UX-02 · El alta no registra la aceptación de términos

- **ID:** UX-02
- **Categoría:** Legal / alta
- **Severidad:** P2
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `signup/page.tsx:77-180`.
- **Impacto:** no hay constancia del consentimiento contractual.
- **Escenario de fallo:** disputa con un cliente sobre las condiciones.
- **Solución:** casilla obligatoria y registro de versión y fecha en el servidor.
- **Esfuerzo:** S
- **Dependencias:** NEG-05.
- **Pruebas necesarias:** No indicado por la auditoría.

### UX-03 · Alta con 5 a 7 campos, incluido el slug

- **ID:** UX-03
- **Categoría:** Alta
- **Severidad:** P2
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `signup/page.tsx:78-175`.
- **Impacto:** fricción en la conversión.
- **Escenario de fallo:** No indicado por la auditoría.
- **Solución:** reducir campos y generar el slug automáticamente.
- **Esfuerzo:** S
- **Dependencias:** ninguna.
- **Pruebas necesarias:** No indicado por la auditoría.

### UX-04 · Densidad de la navegación

- **ID:** UX-04
- **Categoría:** Navegación
- **Severidad:** P2
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `nav-items.ts:50-101,23,85-87,27,90`.
- **Impacto:** muchas secciones visibles para un usuario nuevo.
- **Escenario de fallo:** No indicado por la auditoría.
- **Solución:** ocultar secciones según plan y progreso.
- **Esfuerzo:** No indicado por la auditoría.
- **Dependencias:** ninguna.
- **Pruebas necesarias:** No indicado por la auditoría.

### UX-05 · Mensajes de error genéricos

- **ID:** UX-05
- **Categoría:** Mensajes
- **Severidad:** P2
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `messages.ts:11-35,33,56-63,83-100`; `InboxView.tsx:287,293,302`.
- **Impacto:** el usuario no sabe qué hacer ante un fallo.
- **Escenario de fallo:** error del BSP mostrado como "algo salió mal".
- **Solución:** mensajes con causa y siguiente paso para los errores más frecuentes.
- **Esfuerzo:** No indicado por la auditoría.
- **Dependencias:** ninguna.
- **Pruebas necesarias:** No indicado por la auditoría.

### UX-06 · Confirmaciones inconsistentes y sin deshacer

- **ID:** UX-06
- **Categoría:** Interacción
- **Severidad:** P2
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `Composer.tsx:68,104`.
- **Impacto:** acciones irreversibles con distinto nivel de confirmación.
- **Escenario de fallo:** No indicado por la auditoría.
- **Solución:** criterio único (ver FE-06).
- **Esfuerzo:** No indicado por la auditoría.
- **Dependencias:** FE-06.
- **Pruebas necesarias:** No indicado por la auditoría.

### UX-07 · Señales de confianza y estado

- **ID:** UX-07
- **Categoría:** Confianza
- **Severidad:** P3
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `TenantStatusGate.tsx:8-21`; `lib/channel-health.ts`; `AiStatusPill.tsx`.
- **Impacto:** existen indicadores de estado; podrían ser más visibles.
- **Escenario de fallo:** No indicado por la auditoría.
- **Solución:** No indicado por la auditoría.
- **Esfuerzo:** No indicado por la auditoría.
- **Dependencias:** ninguna.
- **Pruebas necesarias:** No indicado por la auditoría.

### UX-08 · Experiencia en móvil

- **ID:** UX-08
- **Categoría:** Responsive
- **Severidad:** P2
- **Estado:** HIPÓTESIS
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `globals.css:142-149,7`.
- **Impacto:** los dueños de pequeños negocios trabajan sobre todo desde el móvil; el inbox no se probó en dispositivos.
- **Escenario de fallo:** No indicado por la auditoría.
- **Solución:** pruebas en dispositivos reales.
- **Esfuerzo:** No indicado por la auditoría.
- **Dependencias:** ninguna.
- **Pruebas necesarias:** recorrido en móvil de alta, inbox y presupuesto.

## Lo que está sólido

- Reconexión del stream de eventos (`use-tenant-events.ts:78-85`).
- Estructura del panel (`PanelShell.tsx:26-33`).
- Envío optimista y conciliación en el hilo (`use-thread.ts:87-108`); línea de tiempo (`MessageTimeline.tsx:55-72,101`); lista de conversaciones (`use-conversation-list.ts:21-39`).
- Cliente de API centralizado (`lib/api.ts:94-102`).
- Middleware (`middleware.ts:24-38`) y cabeceras de seguridad (`next.config.ts:17-37`).
- Preferencia de movimiento reducido (`globals.css:123`).
- Consentimiento de cookies y seguimiento condicionado (`lib/consent.ts`, `Tracking.tsx`).
- Página interna de sistema de diseño (`design/page.tsx:9`).

## No verificable

- Tiempos de carga, tamaño de bundles y métricas web.
- Comportamiento en móvil y con lectores de pantalla.
- Los aproximadamente 435 archivos del frontend que no se leyeron.
- Cabeceras efectivas servidas por Vercel.
