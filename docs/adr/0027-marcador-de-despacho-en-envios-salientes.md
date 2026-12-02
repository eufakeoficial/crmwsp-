# ADR 0027 — Marcador de despacho en envíos salientes

- Estado: aceptada
- Fecha: 2026-11-25
- Relacionada: ADR 0004 (WhatsApp vía BSP), ADR 0026 (envío de imágenes desde el Inbox)

## Contexto

El worker envía cada mensaje saliente en una sola transacción: bloquea la fila de `messages`, llama
al BSP por HTTP y solo después escribe `external_id` y `status = 'sent'`. Si algo falla después de
que el BSP aceptó el mensaje (un UPDATE posterior, el commit, o el proceso que muere), la
transacción se deshace y la fila vuelve a `queued`. BullMQ reintenta y el cliente recibe el mismo
mensaje dos veces. En el último intento la fila queda `failed` aunque el mensaje sí se entregó.

El caso más real es la respuesta de voz: después de la llamada al BSP todavía escribe el adjunto y
el uso en `usage_ledger`. La fila no guarda nada que diga si una petición ya salió hacia el
proveedor, así que el reintento no puede distinguir "no se envió" de "se envió y no lo registré".

## Decisión

Política: en cuanto una petición se despachó al BSP y su resultado no quedó registrado, el sistema
no la vuelve a enviar nunca de forma automática. El mensaje pasa a `failed` con
`error.code = "send_uncertain"`. Si el proveedor devolvió un error, se mantiene el reintento de hoy.

1. **Columna `messages.dispatched_at`** (migración 0106). Es nula mientras el mensaje espera un
   intento y queda fijada en los enviados.
2. **Reclamo.** Antes de la transacción de envío, el worker hace en su propia transacción corta
   `UPDATE messages SET dispatched_at = now() WHERE id = $1 AND status = 'queued' AND
   dispatched_at IS NULL RETURNING id`. Sin fila devuelta, este intento no llama al proveedor. El
   UPDATE atómico sustituye al bloqueo de fila como guardia contra dos workers, y como se confirma
   antes de la llamada sobrevive a cualquier rollback.
3. **Seguimiento.** Cada intento usa una vista del proveedor que envuelve `sendText`, `sendMedia` y
   `sendTemplate` (también las llamadas indirectas de la ruta de voz): anota "despachado" justo antes
   de la llamada y "el proveedor falló" si la llamada rechaza.
4. **Al terminar el intento.**
   - No se despachó nada, o el proveedor falló: se libera el reclamo (`dispatched_at = NULL` en la
     fila sin `external_id`) y se relanza el error. BullMQ reintenta igual que antes.
   - Se despachó algo y el proveedor no falló: se conserva el reclamo. Se relanza mientras queden
     reintentos; en el último intento la fila pasa a `failed` con `send_uncertain`.
5. **Intento sin reclamo** que encuentra `status = 'queued'`, `external_id` nulo y `dispatched_at`
   fijado: un intento anterior despachó la petición y nunca confirmó el resultado. Nunca se llama
   al proveedor.
   - Si `dispatched_at` es más reciente que la ventana de gracia y no es el último intento, se lanza
     un error reintentable sin tocar la fila: puede ser un job duplicado mientras el primer worker
     sigue dentro de una llamada lenta.
   - En cualquier otro caso el mensaje pasa a `failed` con `send_uncertain`, su destinatario de
     difusión pendiente a `failed`, y se publica `message.status`.
6. **Ventana de gracia: 60 s**, el timeout HTTP del BSP (15 s) más el intervalo de jobs stalled de
   BullMQ (30 s, valor por defecto), redondeado hacia arriba. Se mide desde el reclamo, así que la
   síntesis de voz (hasta 20 s, antes de la llamada) también queda dentro.
7. **Sin reenvío automático.** El BSP no ofrece una clave de idempotencia para reenviar con
   seguridad: un reintento es un mensaje nuevo para él. Marcar como incierta una entrega que sí
   ocurrió se comprueba mirando el teléfono; un duplicado no se puede deshacer.

## Consecuencias

- Un fallo `send_uncertain` puede ser un mensaje que sí se entregó. El error guardado lleva la
  misma forma que los del proveedor (`code` + `message`, en inglés) y el Inbox lo muestra como
  "No se pudo enviar: …". Todavía no hay botón de reenvío: el agente comprueba el teléfono y, si
  hace falta, escribe el mensaje de nuevo.
- Una caída entre el reclamo y la llamada al proveedor también acaba en `send_uncertain`, aunque el
  mensaje no llegara a salir: es indistinguible de una caída durante la llamada.
- Si el BSP acepta la petición pero la respuesta se pierde (error de red, timeout), el proveedor
  reporta un fallo y el envío se reintenta como hoy: en ese caso el duplicado sigue siendo posible.
- Un fallo posterior al BSP consume hoy la cadena de reintentos (unos 30 s) antes de quedar
  `failed`, porque los intentos dentro de la ventana de gracia se posponen.
- Cada envío hace una transacción corta más antes de llamar al BSP; los que fallan sin despachar,
  una más después.
- Si falla la liberación del reclamo (base de datos caída justo entonces), el siguiente intento ve
  el mensaje como no confirmado y puede acabar en `send_uncertain` aunque el proveedor lo hubiera
  rechazado. No se reenvía, pero el error es impreciso.
- Columna en una tabla existente: hereda RLS y permisos, sin tabla nueva.
