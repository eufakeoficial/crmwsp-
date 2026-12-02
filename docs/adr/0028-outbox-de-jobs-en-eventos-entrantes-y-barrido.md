# ADR 0028 — Outbox de jobs en eventos entrantes y barrido

- Estado: aceptada
- Fecha: 2026-11-25
- Enmienda: 2026-12-02 — barrido acotado y con reintento de errores transitorios; migración sin relleno inicial y con `lock_timeout`; los jobs sin cola no se descartan
- Relacionada: ADR 0004 (WhatsApp vía BSP), ADR 0012 (webhooks con token), ADR 0027 (marcador de despacho en envíos salientes)

## Contexto

La API guarda cada webhook en `inbound_events` y solo después lo encola en BullMQ con
`jobId = eventId`. Si el proceso muere entre las dos operaciones, o el encolado falla y el BSP no
reenvía, el evento queda guardado para siempre sin procesar: el mensaje del cliente nunca llega al
Inbox.

El worker tiene el mismo hueco al final. La ingestión es una sola transacción que termina
marcando el evento como procesado; después, y fuera de la transacción, encola los jobs derivados:
la confirmación de baja, la copia del adjunto, el comando del dueño, la extracción de pedido o el
turno de IA. Cada uno de esos encolados falla en silencio: se registra un aviso y se sigue. Una
caída de Redis justo después del commit deja el mensaje visible pero sin respuesta de IA y sin el
adjunto guardado, y no queda rastro para recuperarlo. Un reintento del job tampoco ayuda: como el
evento ya está procesado, la ingestión lo trata como duplicado y no vuelve a encolar nada.

Los eventos de pago (NOWPayments, Stripe) y de correo (Resend) comparten la tabla, cada uno con su
propio worker. Las filas `ignored:` son solo auditoría y no llevan ninguna acción.

## Decisión

1. **Lista de jobs en la propia fila del evento** (migración 0107). Dentro de la transacción de
   ingestión, el worker escribe en `inbound_events.dispatch` los jobs derivados que decide, cada
   uno con su cola, nombre, datos y `jobId`, y fija `processed_at` en el mismo UPDATE. Si no hay
   jobs, fija también `dispatched_at` ahí mismo. No se crea una tabla outbox: la fila ya existe y
   la lista es pequeña y transitoria.
2. **Entrega después del commit** (`flushDispatch`). El worker envía cada job pendiente a su cola
   y lo quita de `dispatch` en cuanto el `add` tiene éxito. Si un `add` falla, intenta los demás y
   luego relanza el error: el job de ingestión falla y BullMQ lo reintenta. Al quedar la lista
   vacía fija `dispatched_at`. Los `jobId` se derivan igual que antes (id del mensaje, del adjunto
   o del comando), así que una repetición se deduplica en BullMQ mientras el primer job siga
   existiendo.
3. **Reanudar en el reintento.** Si un job llega para un evento que ya tiene `processed_at`, la
   ingestión no se ejecuta: solo se entrega lo pendiente. Volver a ingerir pasaría por el guardia
   de duplicados, que cierra el evento y borraría la lista. Para eventos aún no procesados se
   mantiene el guardia actual: un mensaje ya ingerido con otro `eventId` no se vuelve a crear.
4. **Barrido cada 60 s** (job repetible de BullMQ, mismo patrón que el de seguimientos). Por cada
   tenant activo vuelve a encolar en la cola `inbound`, con `jobId = eventId`, los eventos
   recibidos entre hace 60 s y hace 24 h que estén sin terminar:

   - no procesados, hayan o no registrado un error, o
   - procesados con jobs derivados sin entregar (`dispatch` no está vacía y `dispatched_at` es
     nulo).

   Un evento sin terminar es exactamente esto: `processed_at IS NULL OR (dispatch IS NOT NULL AND
   dispatch <> '[]' AND dispatched_at IS NULL)`. Las filas procesadas antes de que existiera
   `dispatch` lo tienen a NULL y no deben nada. El predicado se define una sola vez, en
   `inboundEventUnfinished` (`packages/db/src/schema/inbound-events.ts`): lo usan el índice parcial
   `inbound_events_unfinished_idx`, sobre `(tenant_id, received_at)`, y la consulta del barrido, y
   la migración 0107 lo repite literalmente. Las tres copias deben coincidir para que Postgres
   utilice ese índice.

   Solo selecciona lo que este worker puede procesar: proveedor `gupshup` o `360dialog`, con
   conexión de canal y clave de deduplicación que no empiece por `ignored:`. Los eventos de pago
   y de correo nunca se barren. Un job que BullMQ sigue teniendo (en espera, en ejecución o
   esperando un reintento) se deja como está y no consume intentos. Un job que BullMQ dio por
   terminado (fallido o completado) se elimina antes, porque si no bloquearía el reencolado.

   **Errores permanentes.** El worker marca un fallo como permanente lanzando
   `UnrecoverableError` de BullMQ, que no reintenta. `recordFailure` lo guarda como
   `error = "unrecoverable: …"`. El barrido nunca vuelve a encolar un evento cuyo `error` empiece
   por ese prefijo. Cualquier otro error registrado (caída de Postgres o de Redis, timeout) se
   considera transitorio y se reintenta.

   **Reintento acotado.** Cada reencolado incrementa `inbound_events.sweep_attempts`. El intento
   `n` solo procede cuando el evento lleva al menos `60 s × 2^n` desde que se recibió (1, 2,
   4, … 256 minutos) y hay un máximo de `INBOUND_SWEEP_MAX_ATTEMPTS = 9` reencolados por evento:
   el último ocurre a las 4 h 16 min. Sumada la ventana de reintento del propio job, la
   recuperación cubre unos 4 h 18 min. El reencolado que agota el máximo deja una línea de error
   con el id del evento, una sola vez: es el punto de enganche de una alerta futura. El tope es el
   mismo para los eventos ya procesados cuyo `dispatch` sigue pendiente.
5. **Ventana de reintento del job.** `INBOUND_JOB_OPTIONS` (idéntica en la API y en el worker)
   da a cada job ocho intentos con retroceso exponencial (1 + 2 + … + 64 s, unos 2 minutos), para
   que un corte breve se supere sin llegar al barrido.
6. **Migración sin relleno.** La migración 0107 solo añade las columnas (`dispatch`,
   `dispatched_at`, `sweep_attempts`) y el índice parcial; no reescribe filas, porque las
   anteriores no deben nada. Empieza con `SET LOCAL lock_timeout = '5s'` y crea el índice con
   `CREATE INDEX IF NOT EXISTS`. Debe aplicarse antes de desplegar el worker: `markProcessed`
   escribe esas columnas en cada evento que procesa.

## Consecuencias

- Los jobs derivados pasan a entregarse "al menos una vez". Si el proceso muere entre un `add` con
  éxito y el UPDATE que quita el job de la lista, el reintento lo envía otra vez. Los `jobId`
  deterministas y los procesadores idempotentes (copiar adjuntos comprueba la clave de
  almacenamiento, la extracción de pedidos su registro) absorben la repetición mientras el primer
  job exista en BullMQ.
- Si falla el `add` de extracción de pedidos, antes se agendaba un turno de IA como respaldo;
  ahora el job de ingestión falla, se reintenta y la extracción se entrega tarde o temprano. Sigue
  habiendo una sola respuesta.
- Un evento que falla se reintenta en dos niveles: BullMQ lo intenta ocho veces en unos 2 minutos
  y, si sigue sin procesarse, el barrido lo vuelve a encolar hasta nueve veces durante unas
  4 h 18 min, con esperas que se duplican. Agotado el tope, el evento queda sin terminar y con una
  línea de error que lleva su id; recuperarlo exige reencolarlo a mano. Lo mismo vale para el que
  tiene un fallo permanente, que no se reintenta en absoluto.
- Al desplegar, el primer barrido vuelve a encolar todo evento de WhatsApp de las últimas 24 h que
  esté sin terminar, incluidos los que tengan un error transitorio; si vuelven a fallar, se
  reintentan con el mismo tope. Los que tengan un error permanente no se tocan. Para los que ya
  estaban en la cola el reencolado no hace nada. Los eventos ya procesados por el worker anterior
  cuyos jobs derivados se perdieron no se recuperan: no quedó rastro de qué había que encolar.
- Si el worker que reanuda no tiene configurada la cola de un job pendiente (por ejemplo, sin
  almacenamiento de objetos), el job no se descarta: queda en `dispatch`, se registra un error y
  el evento sigue sin terminar, así que el barrido lo reintenta (con el mismo tope) hasta que lo
  recoja un worker con esa cola.
- `dispatch` guarda solo identificadores, nunca contenido de mensajes.
- Las filas `ignored:` y los eventos de pago y de correo sin procesar también cumplen
  `processed_at IS NULL` y entran en el índice parcial aunque el barrido nunca los seleccione;
  cualquier fila procesada sin jobs pendientes sale de él. El índice crece con ellos, pero el
  barrido solo recorre la ventana de 24 h de cada tenant.
- Columnas en una tabla existente: heredan RLS y permisos, sin tabla nueva, y la migración no
  reescribe filas. `ALTER TABLE` y `CREATE INDEX` toman bloqueos que detienen los INSERT de los
  webhooks mientras duran. Con `lock_timeout` la migración falla a los 5 s en lugar de ponerse en
  cola detrás de una transacción larga. En una tabla grande, para no detener los INSERT mientras se
  construye el índice, conviene crearlo antes (fuera de una transacción) con el comando siguiente,
  que es el de la migración con `CONCURRENTLY`; la migración lo encuentra y su sentencia no hace
  nada:

  ```sql
  CREATE INDEX CONCURRENTLY IF NOT EXISTS "inbound_events_unfinished_idx" ON public."inbound_events" ("tenant_id","received_at")
    WHERE "processed_at" IS NULL OR ("dispatch" IS NOT NULL AND "dispatch" <> '[]'::jsonb AND "dispatched_at" IS NULL);
  ```
- Volver a ejecutar un evento ya procesado devuelve `duplicate: true` sin id de conversación ni de
  mensaje.
