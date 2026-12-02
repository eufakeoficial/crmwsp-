# 10 · Testing y calidad

**Alcance y método.** Auditoría de solo lectura del 2026-12-02. Se inventariaron los tests del monorepo y la configuración de CI. **Solo se ejecutó una suite**: `CI=true pnpm --filter @crmwsp/domain test`, con resultado de 34 de 34 archivos y 400 de 400 casos en 1,70 s, sin cambios en `git status`. No se ejecutaron los tests de api, worker, db ni web, porque requieren Postgres o Redis. No se midió cobertura.

## Resumen

- La base de tests es amplia para el tamaño del proyecto: 314 archivos y unos 2.339 casos, con 24 archivos de aislamiento entre tenants.
- No hay umbrales de cobertura, ni pruebas de carga, ni pruebas de fallo de dependencias.
- Los tests que necesitan base de datos se omiten en silencio cuando esta no está disponible (TST-02).
- Los e2e de la web usan una API simulada: ningún test recorre el producto real de extremo a extremo (TST-05). Por eso un defecto como VEN-01 (enlace de presupuesto sin página) llegó a producción.
- Los tests nuevos del outbox están sin confirmar y no han pasado por CI (TST-03).

## Puntuación

**Testing: 7,0 / 10.** Volumen, disciplina (sin `.skip` ni `.only`) y aislamiento de tenants bien cubierto. Restan la ausencia de e2e reales, de umbrales de cobertura, de pruebas de carga y de fallo, y de pruebas de migración con datos.

## Inventario

| Paquete | Archivos de test |
|---|---|
| api | 74 |
| web | 62 |
| db | 40 |
| worker | 37 |
| domain | 34 |
| contracts | 17 |
| ai | 15 |
| whatsapp | 10 |
| billing | 9 |
| payments | 9 |
| otros | 7 |

- Total: 314 archivos, unos 2.339 casos.
- 24 archivos `*isolation*`.
- Ningún `.skip` ni `.only`.
- Web: unos 52 archivos unitarios con 279 casos y 10 specs de Playwright.

## Flujos críticos sin test

- Migraciones aplicadas sobre una base con datos.
- Recorrido real: alta → conexión de canal → mensaje entrante → respuesta.
- Recorrido real: envío de presupuesto → enlace público → aceptación.
- Restauración de un backup.
- Carga.
- Caída de proveedor, de Redis o de Postgres.
- Dos réplicas del worker en paralelo.

## Hallazgos

### TST-01 · Sin umbrales de cobertura

- **ID:** TST-01
- **Categoría:** Calidad
- **Severidad:** P2
- **Estado:** CONFIRMADO
- **Alcance:** repositorio
- **Evidencia (archivos y líneas):** no hay configuración de umbrales en la configuración de tests ni en `ci.yml`.
- **Impacto:** la cobertura puede bajar sin que nadie lo note.
- **Escenario de fallo:** código de pagos nuevo sin tests que pasa CI.
- **Solución:** umbrales por paquete, empezando por `domain`, `payments` y `billing`.
- **Esfuerzo:** No indicado por la auditoría.
- **Dependencias:** ninguna.
- **Pruebas necesarias:** No indicado por la auditoría.

### TST-02 · Tests de base de datos omitidos en silencio

- **ID:** TST-02
- **Categoría:** Fiabilidad de la suite
- **Severidad:** P2
- **Estado:** CONFIRMADO
- **Alcance:** repositorio
- **Evidencia (archivos y líneas):** `describe.skipIf` en `ads-isolation.test.ts:28` y `worker.test.ts:9`; CI define la base de datos en `ci.yml:19-20`.
- **Impacto:** en local, los tests de aislamiento pueden no ejecutarse y la suite aparece en verde. Si CI perdiera la variable, ocurriría lo mismo allí.
- **Escenario de fallo:** cambio en la configuración de CI que deja sin ejecutar los tests de RLS.
- **Solución:** en CI, fallar si la base de datos no está disponible, en lugar de omitir.
- **Esfuerzo:** No indicado por la auditoría.
- **Dependencias:** ninguna.
- **Pruebas necesarias:** No indicado por la auditoría.

### TST-03 · Tests locales del worker sin confirmar

- **ID:** TST-03
- **Categoría:** Rama local
- **Severidad:** P2
- **Estado:** CONFIRMADO
- **Alcance:** solo rama local
- **Evidencia (archivos y líneas):** `apps/worker/src/__tests__/inbound-dispatch.test.ts` (sin seguimiento) y tres tests modificados.
- **Impacto:** el trabajo crítico del outbox no ha pasado por CI.
- **Escenario de fallo:** se integra con tests que nunca se ejecutaron contra Postgres y Redis reales.
- **Solución:** confirmarlos junto con el código (ARQ-02) y exigir CI en verde.
- **Esfuerzo:** No indicado por la auditoría.
- **Dependencias:** ARQ-02.
- **Pruebas necesarias:** ejecución en CI.

### TST-04 · Sin pruebas de carga ni de fallo

- **ID:** TST-04
- **Categoría:** Resiliencia
- **Severidad:** P2
- **Estado:** CONFIRMADO
- **Alcance:** repositorio
- **Evidencia (archivos y líneas):** no existen scripts ni configuración de carga o caos.
- **Impacto:** los límites reales del sistema se desconocen; las estimaciones del informe 09 no están validadas.
- **Escenario de fallo:** primera difusión grande en producción.
- **Solución:** prueba de carga mínima de webhooks e inbox, y pruebas con Redis y Postgres caídos.
- **Esfuerzo:** No indicado por la auditoría.
- **Dependencias:** entorno de staging.
- **Pruebas necesarias:** No indicado por la auditoría.

### TST-05 · E2E de la web con API simulada

- **ID:** TST-05 (relacionado con FE-12, informe 08)
- **Categoría:** Cobertura de integración
- **Severidad:** P2
- **Estado:** CONFIRMADO
- **Alcance:** repositorio
- **Evidencia (archivos y líneas):** `ci.yml:126`; `playwright.config.ts:8-9,22`.
- **Impacto:** nada verifica que web y API encajen. VEN-01 es el ejemplo: la API genera una URL para la que la web no tiene página, y todos los tests pasan.
- **Escenario de fallo:** cambio de contrato o de ruta.
- **Solución:** un conjunto pequeño de e2e contra la pila real en CI: alta, inbox y presupuesto público.
- **Esfuerzo:** No indicado por la auditoría.
- **Dependencias:** ninguna.
- **Pruebas necesarias:** No indicado por la auditoría.

## Calidad del código

- TypeScript estricto; 0 `@ts-ignore`; 5 usos de `any` fuera de tests; 3 `eslint-disable`; 2 TODO reales.
- 46 `.catch(() => undefined)`, casi todos en limpieza de streams.
- CI ejecuta lint, typecheck y tests con Postgres (pgvector) y un rol sin privilegios de bypass.

## Lo que está sólido

- Tests de aislamiento de tenants obligatorios y presentes (24 archivos).
- Reglas de dominio puras y rápidas de probar (400 casos en 1,70 s).
- Tests e2e de la API para flujos de venta y autenticación.
- Snapshots de prompts versionados.

## No verificable

- Resultado de las suites de api, worker, db y web (no se ejecutaron).
- Cobertura real.
- Estabilidad de la suite en CI (no se consultó el historial de ejecuciones).
