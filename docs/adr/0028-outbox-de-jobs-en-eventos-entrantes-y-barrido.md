# ADR 0028 — Outbox de jobs en eventos entrantes y barrido

- Estado: aceptada
- Fecha: 2026-11-25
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
   - no procesados y sin error registrado, o
   - procesados con `dispatched_at` nulo (jobs derivados sin entregar).

   Solo selecciona lo que este worker puede procesar: proveedor `gupshup` o `360dialog`, con
   conexión de canal y clave de deduplicación que no empiece por `ignored:`. Los eventos de pago
   y de correo nunca se barren. Un job que BullMQ sigue teniendo (en espera, en ejecución o
   esperando un reintento) se deja como está: `add()` con un id existente no hace nada. Un job que
   BullMQ dio por terminado (fallido o completado) se elimina antes, porque si no bloquearía el
   reencolado. El índice parcial `inbound_events_unfinished_idx` sobre `(tenant_id, received_at)`
   cubre exactamente esa búsqueda.
5. **Relleno inicial.** La migración fija `dispatched_at = processed_at` en los eventos ya
   procesados, para que el barrido no los vuelva a encolar al desplegar.

## Consecuencias

- Los jobs derivados pasan a entregarse "al menos una vez". Si el proceso muere entre un `add` con
  éxito y el UPDATE que quita el job de la lista, el reintento lo envía otra vez. Los `jobId`
  deterministas y los procesadores idempotentes (copiar adjuntos comprueba la clave de
  almacenamiento, la extracción de pedidos su registro) absorben la repetición mientras el primer
  job exista en BullMQ.
- Si falla el `add` de extracción de pedidos, antes se agendaba un turno de IA como respaldo;
  ahora el job de ingestión falla, se reintenta y la extracción se entrega tarde o temprano. Sigue
  habiendo una sola respuesta.
- Un evento al que no le llega la entrega se reintenta en rondas: cinco intentos de BullMQ y, cada
  minuto, cinco más durante 24 h. Si los cinco intentos de la ingestión fallan, el evento queda
  con error registrado y fuera del barrido, igual que hasta ahora.
- Al desplegar se vuelve a encolar una sola vez todo evento de WhatsApp de las últimas 24 h que
  siguiera sin procesar y sin error. Para los que ya estaban en la cola el reencolado no hace
  nada. Los eventos ya procesados por el worker anterior cuyos jobs derivados se perdieron no se
  recuperan: no quedó rastro de qué había que encolar.
- Si el worker que reanuda no tiene configurada la cola de un job pendiente (por ejemplo, sin
  almacenamiento de objetos), el job se descarta con un aviso en el registro.
- `dispatch` guarda solo identificadores, nunca contenido de mensajes.
- Los eventos de pago y de correo y las filas `ignored:` entran en el índice parcial aunque el
  barrido nunca los seleccione: sus procesadores no fijan `dispatched_at` y las filas de auditoría
  no se procesan. El índice crece con ellos, pero el barrido solo recorre la ventana de 24 h de
  cada tenant.
- Columnas en una tabla existente: heredan RLS y permisos, sin tabla nueva. El relleno inicial
  reescribe todas las filas ya procesadas, así que conviene aplicarlo fuera del horario de pico.
- Volver a ejecutar un evento ya procesado devuelve `duplicate: true` sin id de conversación ni de
  mensaje.
