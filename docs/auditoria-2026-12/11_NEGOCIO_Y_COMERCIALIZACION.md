# 11 · Negocio y comercialización

**Alcance y método.** Auditoría de solo lectura del 2026-12-02. Se evaluó la preparación comercial a partir del código, de la documentación del repositorio y del inventario de funcionalidades. **No se evaluó la calidad jurídica de los textos legales**, no se consultaron datos reales de clientes, ingresos ni embudo, y la comparación de precios se basa en el estudio interno `docs/research/competencia-precios-2026-10.md`, no en una consulta actual.

## Resumen

- El producto tiene amplitud funcional notable (unas 30 áreas), pero su flujo comercial central está roto en producción: **VEN-01 (P0)**, el cliente final no puede abrir el presupuesto que recibe por WhatsApp.
- La activación depende de terceros (BSP, Meta) y el periodo de prueba es corto para ese recorrido (NEG-03 / UX-01).
- No se encontró emisión de facturas a los suscriptores (NEG-04, hipótesis).
- Los textos legales no han sido revisados por un profesional y faltan el acuerdo de tratamiento de datos, la exportación y la eliminación (NEG-05).
- Los precios están por debajo de la competencia de referencia y definidos en cuatro lugares del código (NEG-01).

## Puntuación

**Preparación comercial: 5,0 / 10.** El producto es vendible a un grupo reducido de clientes acompañados. No lo es todavía en autoservicio: lo impiden el enlace de presupuesto roto, la activación, la facturación, lo legal y la falta de herramientas de soporte y de observabilidad.

## Inventario de funcionalidades y madurez

| Área | Madurez |
|---|---|
| Inbox de WhatsApp | Sólida, con límites de rendimiento (informe 05) |
| Contactos, embudo y tareas | Funcional |
| IA con conocimiento y acciones aprobadas | Sólida, con huecos de fundamentación (informe 04) |
| Presupuestos | **Rota en producción**: el enlace público no tiene página (VEN-01) |
| Pedidos y pagos de clientes | Funcional; sin reembolsos |
| Suscripción SaaS (cripto y tarjeta) | Sólida; sin reembolsos ni disputas en tarjeta |
| Cupones | Sólida |
| Referidos | No funciona en producción (PAG-04) |
| Difusiones y plantillas | Funcional; sin control de calidad ni nivel de Meta |
| Seguimientos automáticos | Sólida |
| Agenda | A medias (4 de 8 tareas abiertas) |
| Simulador de IA | Parcial |
| Exportación a ERP | Parcial |
| Integración WooCommerce / WordPress | Funcional |
| API pública y claves | Funcional |
| Backoffice de plataforma | Funcional; sin suplantación controlada |
| Registro de cambios, centro de ayuda, página de estado | No existen |

## Planes

Start 49 USD y Pro 89 USD al mes; 5 y 15 usuarios; 2 y 4 números; 2.000 y 10.000 mensajes de IA; 10.000 y 30.000 contactos. Prueba de 7 + 7 días (`packages/billing/src/lifecycle.ts:13-14`). Los precios están por debajo de Respond.io (79 a 349) y Leadsales (97 a 247), según el estudio interno.

## Hallazgos

### NEG-03 · Activación dependiente de terceros con prueba corta

- **ID:** NEG-03 (alias UX-01; bloque de experiencia en [08_FRONTEND_UX_UI.md](08_FRONTEND_UX_UI.md))
- **Categoría:** Activación
- **Severidad:** P1
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `packages/billing/src/lifecycle.ts:13-14`; asistente de 6 pasos con 8 a 12 acciones externas.
- **Impacto:** los usuarios agotan la prueba antes de ver valor; el coste de adquisición se pierde.
- **Escenario de fallo:** la aprobación del número por Meta tarda más que la prueba.
- **Solución:** iniciar la prueba al conectar el canal, ofrecer una demostración inmediata y un servicio de conexión asistida.
- **Esfuerzo:** M
- **Dependencias:** decisión comercial.
- **Pruebas necesarias:** medición del embudo de activación.

### NEG-04 · Sin emisión de facturas a suscriptores

- **ID:** NEG-04
- **Categoría:** Facturación
- **Severidad:** P1
- **Estado:** HIPÓTESIS
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** no se encontró generación de facturas ni datos fiscales del cliente en el código revisado. Con tarjeta, Stripe puede emitir recibos; no se verificó su configuración.
- **Impacto:** los clientes empresariales necesitan factura; puede haber obligaciones fiscales incumplidas según la jurisdicción.
- **Escenario de fallo:** un cliente pide factura de su suscripción pagada en cripto.
- **Solución:** definir la obligación fiscal con un asesor; capturar datos fiscales y emitir factura o recibo por cada cobro.
- **Esfuerzo:** M–L
- **Dependencias:** asesoría fiscal.
- **Pruebas necesarias:** No indicado por la auditoría.

### NEG-05 · Textos legales sin revisar y sin acuerdo de tratamiento de datos

- **ID:** NEG-05
- **Categoría:** Legal / privacidad
- **Severidad:** P1
- **Estado:** CONFIRMADO (ausencias) — la calidad jurídica no se evaluó
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `apps/web/src/components/site/legal-content.ts`; no existen acuerdo de tratamiento de datos, exportación ni eliminación de datos (ver CRM-09 y BD-04); el alta no registra la aceptación (UX-02).
- **Impacto:** el SaaS trata datos personales de los clientes de sus clientes y los envía a proveedores de IA; sin base contractual clara hay riesgo regulatorio y comercial.
- **Escenario de fallo:** un cliente empresarial pide el acuerdo de tratamiento de datos antes de contratar, o un usuario final ejerce su derecho de supresión.
- **Solución:** revisión por un profesional; acuerdo de tratamiento de datos; lista de subencargados; procesos de exportación y supresión; registro de aceptación.
- **Esfuerzo:** L
- **Dependencias:** asesoría legal; CRM-09, BD-04, UX-02, WRK-04.
- **Pruebas necesarias:** No indicado por la auditoría.

### NEG-01 · Precios definidos en cuatro lugares

- **ID:** NEG-01
- **Categoría:** Precios
- **Severidad:** P2
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `packages/billing/src/index.ts:41-48`; `landing/pricing-content.ts:20-21`; `billing/CardBillingPanel.tsx:10-11`; `packages/contracts/src/site-content.ts:30`.
- **Impacto:** un cambio de precio puede quedar incoherente entre la landing, el panel y lo que realmente se cobra.
- **Escenario de fallo:** la landing anuncia un precio y el cobro usa otro.
- **Solución:** una sola fuente (`packages/billing`) consumida por la web.
- **Esfuerzo:** S
- **Dependencias:** ninguna.
- **Pruebas necesarias:** test que compare los valores mostrados con el catálogo.

### NEG-06 · Cumplimiento de la política de WhatsApp

- **ID:** NEG-06
- **Categoría:** Riesgo de plataforma
- **Severidad:** P2
- **Estado:** CONFIRMADO (riesgo descrito en ADR 0021)
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** ADR 0021; WA-08 (las difusiones ignoran la calidad y el nivel).
- **Impacto:** la suspensión de un número por Meta deja al cliente sin servicio y genera bajas.
- **Escenario de fallo:** un tenant envía difusiones masivas y su número queda restringido.
- **Solución:** aplicar WA-08 y educar al cliente dentro del producto.
- **Esfuerzo:** No indicado por la auditoría.
- **Dependencias:** WA-08.
- **Pruebas necesarias:** No indicado por la auditoría.

### NEG-07 · Herramientas de soporte insuficientes

- **ID:** NEG-07
- **Categoría:** Operación comercial
- **Severidad:** P2
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `platform.service.ts:168`; no hay suplantación controlada, centro de ayuda, registro de cambios ni página de estado.
- **Impacto:** resolver una incidencia de un cliente exige acceso directo a la base de datos.
- **Escenario de fallo:** un cliente reporta que no recibe mensajes y soporte no puede ver su estado.
- **Solución:** vista de diagnóstico por tenant (canal, colas, últimos errores) y acceso de solo lectura auditado.
- **Esfuerzo:** M
- **Dependencias:** INF-03.
- **Pruebas necesarias:** No indicado por la auditoría.

### NEG-02 · Límites de plan

- **ID:** NEG-02
- **Categoría:** Planes
- **Severidad:** P3
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `packages/billing/src/index.ts:32-34`.
- **Impacto:** No indicado por la auditoría con detalle.
- **Escenario de fallo:** No indicado por la auditoría.
- **Solución:** No indicado por la auditoría.
- **Esfuerzo:** No indicado por la auditoría.
- **Dependencias:** ninguna.
- **Pruebas necesarias:** No indicado por la auditoría.

### NEG-08 · Analítica de producto

- **ID:** NEG-08
- **Categoría:** Analítica
- **Severidad:** P3
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** PostHog solo en la web; no hay eventos de activación en el servidor.
- **Impacto:** no se puede medir el embudo de activación ni la retención.
- **Escenario de fallo:** No indicado por la auditoría.
- **Solución:** definir y emitir los eventos de activación.
- **Esfuerzo:** No indicado por la auditoría.
- **Dependencias:** ninguna.
- **Pruebas necesarias:** No indicado por la auditoría.

### Hallazgos de otros informes con impacto comercial directo

| ID | Tema | Severidad | Informe |
|---|---|---|---|
| VEN-01 | **P0.** El enlace público del presupuesto no tiene página | P0 | [05_CRM_VENTAS_Y_PRESUPUESTOS.md](05_CRM_VENTAS_Y_PRESUPUESTOS.md) |
| INF-04 | **P0 pendiente de verificar.** Sin evidencia de backups | P0 | [09_INFRAESTRUCTURA_Y_ESCALABILIDAD.md](09_INFRAESTRUCTURA_Y_ESCALABILIDAD.md) |
| PAG-04 | Referidos inoperantes en producción | P2 | [06_PAGOS_Y_SUSCRIPCIONES.md](06_PAGOS_Y_SUSCRIPCIONES.md) |
| PAG-02 | Reembolsos y disputas de tarjeta ignorados | P2 | [06_PAGOS_Y_SUSCRIPCIONES.md](06_PAGOS_Y_SUSCRIPCIONES.md) |
| UX-02 | El alta no registra la aceptación de términos | P2 | [08_FRONTEND_UX_UI.md](08_FRONTEND_UX_UI.md) |

## Qué no construir todavía

Integraciones con ERP y contabilidad, más BSP o más pasarelas de pago, microservicios, Kubernetes y OpenTelemetry completo. Ninguno resuelve un problema actual del producto.

## Lo que está sólido

- Propuesta diferenciada: IA que propone y un humano que aprueba, con precios tomados de la base de datos.
- Cobro de la suscripción robusto (informe 06).
- Aislamiento entre clientes bien resuelto (informe 02).
- Precio competitivo frente a las referencias del estudio interno.

## No verificable

- Calidad jurídica de los textos legales.
- Obligaciones fiscales aplicables.
- Número de clientes, ingresos, conversión y bajas.
- Precios actuales de la competencia.
- Estado de las cuentas en los BSP y en Meta.
