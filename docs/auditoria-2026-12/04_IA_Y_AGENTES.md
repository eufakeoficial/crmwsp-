# 04 · IA y agentes

**Alcance y método.** Auditoría de solo lectura del 2026-12-02 sobre `origin/main c01478c` (producción), salvo lo marcado como rama local. Se trazó el turno de IA de extremo a extremo, el gateway de proveedores y BYOK, la política de citas, las defensas contra inyección de instrucciones, el inventario de acciones, el modo dueño, los límites de coste y la auditoría de decisiones. No se ejecutó ningún LLM ni ningún test. No se trazaron la vía de "créditos del SaaS" (ADR 0008), el endpoint de aprobación de acciones ni el flujo completo de extracción de pedidos.

## Resumen

- La arquitectura de seguridad es superior a la media: el modelo solo propone acciones de un catálogo cerrado, una política determinista decide, y todo lo monetario exige aprobación humana.
- Los presupuestos toman el precio de la base de datos, nunca del texto generado.
- La regla "todo precio lleva cita" comprueba que el fragmento citado exista entre los recuperados, pero no que la cifra aparezca en él (IA-01).
- Editar o archivar un producto no actualiza su fragmento de conocimiento: el bot puede citar un precio distinto del que usa el presupuesto (IA-02).
- No hay datos vivos de stock ni de agenda; no hay agrupación de ráfagas de mensajes; el turno principal no fija `maxTokens`.
- No se encontró acceso a datos de otros tenants ni ejecución de acciones sensibles sin autorización.

## Puntuación

**IA: 7,5 / 10.** El modelo solo propone, la política determinista solo puede endurecerse, hay aprobación humana para lo monetario, el SSRF está cerrado, el aislamiento es por RLS y existen varias válvulas de parada. Restan: cifras no verificadas en código (IA-01), desfase entre producto y fragmento con posible cotización obsoleta (IA-02), ausencia de datos vivos de stock y agenda, y controles de coste y ráfagas incompletos (IA-05, IA-06). Resolver IA-01 e IA-02 la acerca a 9.

## Mapa del turno de IA

`processors.ts:376-410` (ingesta; decide si agenda el turno) → `inbound-dispatch.ts` (outbox, solo rama local) → job `ai-turn` → `ai/turn.ts:processAiTurn` (lock Redis por tenant y conversación, `lock.ts`) → `prepare()` (L358: estado; presupuesto L391; límite de plan L402; historial de 20 mensajes L87/410; playbook) → transcripción y visión → `retrieve()` (L505: búsqueda vectorial y, si no, de texto; filtra fuente activa y versión actual) → `buildAiTurnMessages` (`prompts/ai-turn.ts:129`) → `callModel` (L166: modelo económico, un reintento con el modelo fuerte) → `provider.chat` (`openai-compatible.ts`, salida estructurada estricta + Zod `ai-turn-schema.ts`) → `persist()` (L831: `sanitizeTurnReply` L862 → `evaluateTurn` L874 → acciones L886 → respuesta o borrador L946) → cola `outbound`.

## Hallazgos

### IA-01 · La política de citas no verifica que la cifra esté en el fragmento citado

- **ID:** IA-01
- **Categoría:** Fundamentación (grounding)
- **Severidad:** P1
- **Estado:** CONFIRMADO (ausencia de guarda)
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `packages/domain/src/ai-policy/policy.ts:145-161` (`validlyCited` solo comprueba que el `chunkId` esté en el conjunto recuperado); prompt en `ai-turn.ts:47-48`; detección de hechos por expresión regular (`policy.ts:132-138`).
- **Impacto:** el bot puede afirmar un precio, plazo o stock distinto del que consta en el conocimiento, y el mensaje se envía de forma automática.
- **Escenario de fallo:** el modelo cita un fragmento válido pero irrelevante, o mezcla precios de dos fragmentos, y dice "cuesta 90" cuando el fragmento dice 60. Con la expresión regular, "son 50 por sesión" sin símbolo ni palabra clave puede no detectarse como precio.
- **Solución:** validador determinista que extraiga las cifras (precio, porcentaje, días) de `reply.text` y de cada afirmación y exija que cada una aparezca, normalizada, en el contenido de algún fragmento citado; si no, borrador y derivación a humano. Añadirlo al simulador.
- **Esfuerzo:** M
- **Dependencias:** ninguna.
- **Pruebas necesarias:** tabla de casos adversarios (cifra cambiada, fragmento ajeno, moneda sin símbolo).

### IA-02 · Editar o archivar un producto no actualiza su fragmento de conocimiento

- **ID:** IA-02
- **Categoría:** Dinero / consistencia
- **Severidad:** P1
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `apps/api/src/commerce/products.controller.ts:150-160` (editar `priceMinor` solo actualiza `products` y sube `version`; no existe ningún `update(knowledgeChunks)` fuera de `embed.ts:58`, que solo toca embeddings); `ai/sales-actions.ts:181,197-204` (el presupuesto usa `product.priceMinor` si el producto está activo y enlazado, y si no, cae a `metadata.price_minor` del fragmento).
- **Impacto:** (a) el bot cita al cliente el precio antiguo mientras el presupuesto sale con el nuevo; (b) un producto archivado (`isActive=false`) sigue siendo recuperable y se cotiza con el precio del fragmento antiguo.
- **Escenario de fallo:** cambio de precio en el catálogo; el cliente recibe de palabra el precio antiguo. Solo lo frena la aprobación humana del presupuesto.
- **Solución:** regenerar o invalidar el fragmento (incremento de `knowledge_sources.version`) al editar o archivar un producto enlazado; en `createQuoteDraft`, rechazar con `no_price` si el fragmento pertenece a un producto no activo.
- **Esfuerzo:** M
- **Dependencias:** ninguna.
- **Pruebas necesarias:** editar el precio → el fragmento recuperado refleja el nuevo; archivar → no se cotiza.

### IA-03 · Sin datos vivos de stock ni de agenda

- **ID:** IA-03
- **Categoría:** Stock / disponibilidad
- **Severidad:** P2
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** no existe herramienta ni dato vivo de stock o agenda para la IA; stock, plazos y horarios provienen de texto estático (`ai-turn.ts:59-60`).
- **Impacto:** el bot puede afirmar disponibilidad falsa con una cita válida.
- **Escenario de fallo:** el documento de conocimiento está desfasado.
- **Solución:** mostrar en el prompt la fecha de actualización de cada fuente, caducidad configurable de fuentes, o una herramienta de lectura de stock y agenda.
- **Esfuerzo:** L
- **Dependencias:** ninguna.
- **Pruebas necesarias:** No indicado por la auditoría.

### IA-04 · Inyección de instrucciones persistente mediante `update_contact_field`

- **ID:** IA-04
- **Categoría:** Inyección de instrucciones
- **Severidad:** P2
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `policy.ts:68-71` (automático si la confianza declarada por el propio modelo supera el umbral); `contracts/ai.ts:36-42` (`field` libre de 1 a 100 caracteres, `value` hasta 1000); `actions.ts:51-56` (fusión en `contacts.extracted`); `turn.ts:143-150,681` (esas claves y valores se reinyectan en cada prompt como `customer_data`); `turn.ts:892` (solo se comprueba que `sourceMessageId` esté en contexto).
- **Impacto:** un cliente puede hacer que el modelo guarde "instrucciones" en su propio contacto que reaparecen en cada turno. Radio limitado a su conversación; no puede mover dinero.
- **Escenario de fallo:** mensaje del cliente diseñado para que el modelo persista texto de control.
- **Solución:** lista blanca de `field`, longitud máxima del valor y comprobación de que el valor aparece en el mensaje fuente.
- **Esfuerzo:** S
- **Dependencias:** ninguna.
- **Pruebas necesarias:** No indicado por la auditoría.

### IA-05 · Sin agrupación de ráfagas de mensajes

- **ID:** IA-05
- **Categoría:** Contexto / coste
- **Severidad:** P2
- **Estado:** HIPÓTESIS (no ejecutado)
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** no hay debounce ni coalescencia en el worker; `processors.ts:404-410` agenda un turno por mensaje entrante; `turn.ts:155-164` (`buildQuery` corta en el primer mensaje que no es del cliente); `turn.ts:626`.
- **Impacto:** hasta tres turnos y tres costes por una ráfaga de tres mensajes; los turnos segundo y tercero sin conocimiento pueden responder de más o derivar sin motivo.
- **Escenario de fallo:** el cliente envía tres mensajes seguidos.
- **Solución:** ventana de espera (retraso + job único por conversación) y omitir el turno si ya hay un mensaje de IA posterior al disparador.
- **Esfuerzo:** M
- **Dependencias:** ninguna.
- **Pruebas necesarias:** No indicado por la auditoría.

### IA-06 · Controles de coste incompletos

- **ID:** IA-06 (relacionado con PAG-07, informe 06)
- **Categoría:** Coste / límites
- **Severidad:** P2
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** (a) `turn.ts:173`: el turno principal no pasa `maxTokens`; (b) `plan-gate.ts:9-16`: con clave propia no hay tope de `ai_messages` (ADR 0008); el único tope es `monthlyBudgetMinor`, opcional (`ai-budget.ts:28`), que no se aplica si la moneda no es USD (`currencyMismatch`); (c) el presupuesto se lee en la fase 1 (L391) y el gasto se registra en la fase 3 (L836-839); (d) no hay tope por tenant ni cola con equidad.
- **Impacto:** sobregiro acotado por la concurrencia del worker; un tenant con ráfagas puede ocupar el worker. Con BYOK el coste lo asume el tenant.
- **Escenario de fallo:** turnos concurrentes de distintas conversaciones pasan el control antes de anotarse el coste.
- **Solución:** `maxTokens` (alrededor de 800), presupuesto por defecto en BYOK, límite de turnos por hora por conversación y por tenant, jobs por grupo.
- **Esfuerzo:** S–M
- **Dependencias:** ninguna.
- **Pruebas necesarias:** No indicado por la auditoría.

### IA-07 · Los fragmentos obsoletos se descartan después de recuperar

- **ID:** IA-07
- **Categoría:** Búsqueda / vigencia del conocimiento
- **Severidad:** P3
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `turn.ts:505-520` (se recuperan 8 fragmentos y después se descartan los de fuentes inactivas o versión antigua); `knowledge-search.ts:94-107` (`searchChunksText` no filtra por fuente activa en SQL).
- **Impacto:** pérdida de cobertura; no se sirven datos antiguos.
- **Escenario de fallo:** los 8 fragmentos devueltos son obsoletos y el turno corre sin conocimiento.
- **Solución:** filtrar por activo y versión en la consulta.
- **Esfuerzo:** S
- **Dependencias:** ninguna.
- **Pruebas necesarias:** No indicado por la auditoría.

### IA-08 · Auditoría de decisiones incompleta

- **ID:** IA-08
- **Categoría:** Trazabilidad
- **Severidad:** P3
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `turn.ts:1004-1010` (el `send_reply` automático guarda `text` y `citations`, pero no los `claims`; sí en el borrador, L966); solo `PROMPT_VERSION` en el ledger (`turn.ts:790`).
- **Impacto:** no se puede reconstruir por qué el modelo afirmó algo.
- **Escenario de fallo:** reclamación de un cliente por un precio dicho por el bot.
- **Solución:** guardar `claims` y `retrievedChunkIds` en `ai_actions.payload`.
- **Esfuerzo:** S
- **Dependencias:** ninguna.
- **Pruebas necesarias:** No indicado por la auditoría.

### IA-09 · El descuento aprobado se aplica al último borrador, no al propuesto

- **ID:** IA-09
- **Categoría:** Aprobaciones
- **Severidad:** P3
- **Estado:** CONFIRMADO
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** `sales-actions.ts:276-283`.
- **Impacto:** el descuento puede aplicarse a un presupuesto distinto.
- **Escenario de fallo:** el borrador cambia entre la propuesta y la ejecución.
- **Solución:** guardar `quoteId` en el payload al proponer.
- **Esfuerzo:** S
- **Dependencias:** ninguna.
- **Pruebas necesarias:** No indicado por la auditoría.

### IA-10 · Acciones pendientes duplicadas

- **ID:** IA-10
- **Categoría:** Aprobaciones
- **Severidad:** P3
- **Estado:** HIPÓTESIS
- **Alcance:** PRODUCCIÓN
- **Evidencia (archivos y líneas):** no hay deduplicación de `create_quote_draft` pendientes por conversación.
- **Impacto:** ruido de aprobaciones; requiere intervención humana en todo caso.
- **Escenario de fallo:** cada turno propone otro borrador.
- **Solución:** deduplicar propuestas pendientes por conversación.
- **Esfuerzo:** S
- **Dependencias:** ninguna.
- **Pruebas necesarias:** No indicado por la auditoría.

### IA-11 · Cambios locales en el encolado de turnos (informativo)

- **ID:** IA-11
- **Categoría:** Rama local
- **Severidad:** Informativo
- **Estado:** CONFIRMADO
- **Alcance:** solo rama local
- **Evidencia (archivos y líneas):** `inbound-dispatch.ts` y `processors.ts` (diff sin confirmar) cambian cómo se encolan los turnos y el marcador de despacho (ADR 0028). El snapshot `prompts.test.ts.snap` figura modificado, pero `git diff` no muestra cambio de contenido (solo aviso de LF/CRLF).
- **Impacto:** no se encontró en el diff un fallo de seguridad de IA; no hay cambio de prompt en la rama.
- **Escenario de fallo:** No indicado por la auditoría.
- **Solución:** No indicado por la auditoría.
- **Esfuerzo:** No indicado por la auditoría.
- **Dependencias:** ver informe 03.
- **Pruebas necesarias:** ejecutar los tests nuevos en CI.

## Tabla de herramientas y acciones del modelo

Todas pasan por `aiActionSchema` estricto (`contracts/ai.ts:73`, sin campos extra), por `evaluateAction` (`policy.ts:107`: desconocida o mal formada = `deny`; las políticas del tenant solo pueden endurecer, L113-122) y se persisten en `ai_actions` antes de ejecutarse.

| Acción | Lectura / efecto | Qué cambia | Aprobación | Idempotencia | Autorización / tenant |
|---|---|---|---|---|---|
| `send_reply` (texto) | Efecto: envía WhatsApp al cliente | Mensaje saliente | Automático solo si la conversación está en `auto`, sin asignar, abierta, en ventana de 24 h, con menos de 4096 caracteres, citas válidas y confianza ≥ umbral (`turn.ts:205,951-956`, `policy.ts:213-250`); si no, borrador | `clientMessageId` determinista + `onConflictDoNothing` (`turn.ts:131,992`) y `replayGuard` (L341) | RLS `withTenant` |
| `draft_reply` | Sin efecto externo | Propuesta para humano | Humano | Igual | Igual |
| `update_contact_field` | Efecto interno | `contacts.extracted` (JSON) | Automático si confianza ≥ umbral y mensaje fuente en contexto | Fusión idempotente | Tenant por RLS; ver IA-04 |
| `create_task` | Efecto interno bajo | Tarea | Automático (con fecha pasada, aprobación) | `aiActionId` ligado | RLS |
| `move_stage` | Efecto interno | Etapa / oportunidad | Automático solo hasta `qualified` hacia adelante; el resto con aprobación (`policy.ts:77-85`) | Si ya está en la etapa: `unchanged` | RLS |
| `create_quote_draft` | Efecto interno (borrador) | Presupuesto en borrador con precios de la base de datos, no del LLM (`sales-actions.ts:202`) | Siempre aprobación; `deny` si el fragmento es desconocido (`policy.ts:86-91`) | Una ejecución por aprobación (`execute.ts:19-21`, FOR UPDATE + estado) | RLS; moneda mixta rechazada |
| `apply_discount` | Efecto interno | Porcentaje sobre el borrador | Aprobación; `deny` fuera de 0-50 % | Igual | Ver IA-09 |
| `send_template` | Efecto externo (proactivo) | Nada: nunca se ejecuta | Aprobación; queda `approved/deferred` (`actions.ts:67-69`) | No aplica | No aplica |
| `handoff` | Efecto interno | Conversación a `pending`, notificación | Siempre permitido; el tenant no puede bloquearlo (`policy.ts:113`) | Una vez por turno | RLS |
| `reaction` (emoji) | Efecto externo bajo | Reacción de WhatsApp | Automático, lista cerrada de 7 emojis, solo modo auto y ventana abierta (`turn.ts:1041`) | Una por mensaje | RLS |
| Comprobante / OCR | Efecto interno | Extrae datos para el revisor; "nunca marca pagado" (`turn.ts:531`) | Humano | Por disparador | RLS |
| Modo dueño (intérprete) | Solo clasifica en intenciones cerradas (`owner-mode.ts:29`) | Aprobar o rechazar una acción, pausar la IA, responder a un cliente | Las mutaciones exigen un código de 6 dígitos del mismo teléfono, con caducidad de 5 minutos (`handler.ts:442-466`); las lecturas son directas | El código se consume antes de ejecutar (L450) | Teléfono verificado + rol owner/admin (`db/owner-mode.ts:46-60`), nueva comprobación al ejecutar (L372-385), límite de tasa, auditoría |
| Pagos, reserva de citas, pedidos | No existe herramienta de pago ni de agenda. La extracción de pedidos solo crea un borrador de presupuesto con precios de catálogo ("no crea pedido ni pago", `order-extraction/flow.ts:27`) | — | — | — | — |

## Respuestas directas

| Pregunta | Respuesta | Fundamento |
|---|---|---|
| ¿Inventa precios? | Parcial | Los presupuestos no (salen de la base de datos). En texto libre la regla es de prompt + citas válidas, sin verificar cifras (IA-01) y con fragmentos antiguos (IA-02) |
| ¿Inventa disponibilidad? | Parcial | No tiene stock vivo; responde según documentos que pueden estar desfasados (IA-03) |
| ¿Promete servicios inexistentes? | Parcial | La regla 13 del prompt lo prohíbe; en código solo se detectan con expresión regular los hechos con forma de precio, stock, plazo o política |
| ¿Confunde clientes? | No, en lo trazado | Historial y contacto por conversación dentro de una transacción de tenant. Las ráfagas pueden mezclar turnos (IA-05, HIPÓTESIS) |
| ¿Accede a datos de otros tenants? | No | RLS + `currentTenant()` + claves por tenant |
| ¿Ejecuta acciones sin autorización? | No para lo sensible | Automático solo para tareas, etapas iniciales, campos de contacto y respuestas, todo auditado y acotado |
| ¿Repite operaciones? | No, en lo trazado | Identificadores deterministas, `replayGuard`, FOR UPDATE. Puede repetir coste de LLM en un reintento y duplicar propuestas pendientes (IA-10) |
| ¿Ignora instrucciones de negocio? | Parcial | Se inyectan como `business_instructions`, pero no hay verificación en código de su cumplimiento |
| ¿Usa documentos desactualizados? | Sí, en el caso de producto editado o archivado | IA-02. Para fuentes versionadas o eliminadas, no (`turn.ts:514-516`) |
| ¿Responde sin evidencia suficiente? | Rara vez | La guarda de citas lo bloquea, salvo cifras que no coinciden con la cita (IA-01) y respuestas no factuales según la expresión regular |

## Lo que está sólido

- **SSRF en BYOK:** solo https y puerto 443 en producción, sin credenciales ni query, nombres locales bloqueados (`url-safety.ts:97-119`); DNS resuelto antes de cada petición y fijado en el socket (`safe-fetch.ts:33-58`); rangos privados, de metadatos e IPv4 mapeados bloqueados (L15-71); redirecciones prohibidas (`safe-fetch.ts:58`, `openai-compatible.ts:296`); timeout de 30 s y tope de respuesta de 2 MiB (L123-124). Validado también al crear la conexión (`ai.controller.ts:58`). WooCommerce usa el mismo `createSafeFetch` (`integrations.module.ts:43`).
- **Clave BYOK:** descifrada solo al usarla, con AAD de tenant y propósito (`common.ts:87`); campo privado `#apiKey` y errores sin `cause` (`openai-compatible.ts:104,299`).
- **Aislamiento entre tenants:** todo el turno corre en `withTenant` + RLS; `currentTenant()` en las búsquedas (`knowledge-search.ts:77`); lock y `jobId` incluyen el tenant; no hay cachés compartidas.
- **Delimitación de datos:** bloques `<knowledge>`, `<customer_data>`, `<conversation>` declarados como datos (`ai-turn.ts:50`); `escapeData` neutraliza `<`, `>` y homoglifos (L71-81, 146, 153, 159); la foto se trata como dato (L63-67).
- **Idempotencia:** respuesta con identificador determinista, `replayGuard`, `persist` en una transacción con `FOR UPDATE` y revalidación de estado.
- **Parada humana:** `aiMode off`, conversación asignada o pendiente → solo borrador; pausa por contacto; pausa global del tenant (`isTenantAiPaused`, `processors.ts:385`); suscripción restringida, presupuesto o plan agotados → derivación.
- **Sin evidencia no responde:** sin fragmentos el prompt lo indica (`ai-turn.ts:141`); texto con forma de precio, plazo o stock sin cita válida bloquea la respuesta y deriva (`policy.ts:225-227`).
- **Fallos de proveedor:** degradan a derivación con motivo saneado (`common.ts:128`).
- **Carrera humano / IA:** `turn.ts:841-868` revalida bajo `FOR UPDATE` tras la llamada al LLM (modo, asignación, pausa) y degrada a borrador.

## No verificable

- La vía de "créditos del SaaS" (ADR 0008): `buildProvider` exige clave por conexión (`common.ts:86`) y `plan-gate` menciona "sin clave propia", pero no se encontró dónde se resuelve una clave de plataforma. No se sabe cómo se contabilizan ni protegen esos créditos.
- Calidad real del modelo y eficacia de las expresiones regulares frente a textos reales.
- Evaluaciones: existe un simulador (`apps/api/src/ai/simulator.service.ts`, `domain/ai-simulator`) y tests de política y sanitizador, pero solo 2 tests mencionan inyección; no se encontró una suite de evaluación de seguridad con modelo real.
- Verificación del teléfono del dueño y autenticidad del remitente (depende del webhook).
- Endpoint de aprobación (`apps/api/src/ai/ai-actions.controller.ts`).
- Datos personales a terceros: el prompt envía nombre y teléfono del contacto al proveedor LLM (`turn.ts:681`) y el texto de la conversación; no hay minimización ni redacción. Los logs revisados no incluyen contenido de mensajes, sin comprobación exhaustiva.
