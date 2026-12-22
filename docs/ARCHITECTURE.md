# MX FinanCore — ARCHITECTURE

Estado: propuesta técnica, NO decisión definitiva ni infraestructura desplegada | Versión 0.1

## 1. Principios
- MVP pequeño, mobile-first, modular y de bajo mantenimiento.
- FinanCore Personal/Aprende y Advisor comparten contratos de dominio, con permisos estrictos.
- No inventar estados a partir de enlaces abiertos: reservar, enviar, confirmar y asistir son eventos diferentes.
- Privacidad por diseño; consentimiento antes de compartir cuestionarios con un asesor.
- Google Cloud es la plataforma objetivo; Claude Code implementa en iteraciones revisables.

## 2. Stack candidato (validar con el piloto)
- Web: Next.js + TypeScript; evaluar una sola aplicación con rutas separadas Personal/Aprende/Advisor antes de dividir apps.
- API: Node.js + TypeScript, REST, OpenAPI 3.1; monolito modular desplegado en Cloud Run.
- Identidad: Firebase Authentication (Google y correo).
- Persistencia: Firestore candidato; comparar con Cloud SQL PostgreSQL según consultas, relaciones, aislamiento y costos.
- Frontend: Firebase Hosting/App Hosting según arquitectura elegida.
- Automatización: Cloud Tasks / Cloud Scheduler para trabajos idempotentes, según necesidades.
- Secretos: Secret Manager; registros y métricas: Cloud Logging/Monitoring.
- CI/CD: GitHub Actions con autenticación sin claves estáticas cuando sea viable; despliegue solo con aprobación.

No crear recursos ni activar facturación antes de revisar costos, cuotas y permisos.

## 3. Módulos lógicos
1. `assessment`: preguntas iniciales versionadas, respuestas y observaciones (sin puntuación de salud financiera).
2. `prequalification`: cuatro preguntas, rutas sugeridas y actualizaciones de intención/plazo.
3. `learning`: catálogo público/registrado, progreso, asistente guiado.
4. `identity-consent`: cuentas, consentimiento granular, preferencias y revocación.
5. `advisor-prospects`: asignación, folios, actividades, estados y aislamiento por asesor.
6. `booking`: adaptador de proveedor, solicitudes, confirmación verificable, reprogramaciones.
7. `notifications`: email primero, proveedor WhatsApp futuro; plantillas, reintentos y auditoría.
8. `analytics`: eventos mínimos agregados y métricas de citas.

## 4. Entidades mínimas
- `User`: id, authId, perfil mínimo, preferencias.
- `Advisor`: id, tenantId, estado, `bookingConfig` (nullable), contactChannels.
- `BookingConfig` (FA-01): provider (`GOOGLE_CALENDAR` en el MVP), pageUrl (HTTPS, host exacto permitido, sin credenciales ni puerto), timezone IANA, enabled, updatedAt, updatedBy. Solo un enlace público: nunca credenciales ni tokens. `Advisor.status` (lo habilita FinanCore) y `bookingConfig.enabled` (interruptor del asesor) son independientes; la reserva solo se ofrece si ambos están activos.
- Roles: `user`, `advisor`, `platform_admin` (soporte de FinanCore: solo gestiona configuración de agenda, sin acceso a cuestionarios, precalificaciones ni diagnósticos) y `admin` genérico, sin permisos especiales. Los administradores de despachos futuros tendrán alcance limitado por organización; aún no existe modelo de organizaciones.
- `Assessment`: id, userId opcional, questionVersion, answers, generatedAt.
- `Prequalification`: id, userId, objectives[], readiness, timeframe, expectation, updatedAt.
- `Consent`: id, userId, advisorId, purpose, scope, version, grantedAt, revokedAt.
- `ConsultationRequest`: id, opaqueFolio, userId, advisorId, source, status, consentId.
- `Appointment`: id, requestId, advisorId, provider, providerBookingId, startAtUTC, endAtUTC, timezone, bookingStatus, confirmationStatus, welcomeStatus, version.
- `Reminder`: id, appointmentId, appointmentVersion, kind, scheduledAt, status, providerMessageId.
- `Activity`: id, requestId, advisorId, kind, notes, nextActionAt, createdAt.
- `LearningProgress`: userId, lessonId, completedAt.

No duplicar expedientes financieros en cada módulo. Evitar datos innecesarios y diseñar política de retención.

## 5. Estados
- Reserva: `BOOKED`, `RESCHEDULED`, `CANCELLED`, `COMPLETED`, `NO_SHOW`.
- Bienvenida: `PENDING`, `SENT`, `FAILED` (SENT manual = asesor declaró contacto; no equivale a entrega verificada).
- Confirmación cliente: `PENDING`, `CONFIRMED`.
- Recordatorio: `SCHEDULED`, `SENT`, `FAILED`, `CANCELLED`.
- Solicitud: `REQUESTED`, `CONTACT_PENDING`, `CONTACT_CONFIRMED`, `APPOINTMENT_SCHEDULED`, `ASSESSMENT_IN_PROGRESS`, `CLOSED`; no forzar una única máquina de estados para todo.

## 6. Interfaces de integración
`CalendarProvider`: `getBookingPage(advisor)`, `verifyBooking(providerEvent)`, `getBooking(bookingId)`, `cancel/reschedule` cuando el proveedor lo permita, `verifyWebhook` si aplica.

`NotificationProvider`: `send(template, recipient, context, idempotencyKey)` y resultado rastreable; implementación inicial email; WhatsApp futura.

**Riesgo crítico:** una página externa de Google Calendar puede permitir reservar, pero no implica por sí sola que FinanCore reciba un evento verificable con folio. Antes de implementar FA-03, validar cómo obtener la confirmación y asociarla a la solicitud (webhook/API/conciliación autorizada). Si no es posible, limitar el MVP a reserva externa + conciliación explícita; nunca inventar `BOOKED`.

## 7. Contratos API candidatos
- `POST /v1/assessments`, `GET /v1/assessments/{id}/summary`
- `POST /v1/prequalifications`, `PATCH /v1/prequalifications/{id}`
- `POST /v1/consultation-requests`, `GET /v1/advisor/prospects`
- `GET /v1/advisor/prospects/{id}`, `POST /v1/advisor/prospects/{id}/activities`
- `GET /v1/advisors/{id}/booking`, `GET /v1/appointments/{id}`
- `POST /v1/appointments/{id}/confirm`, `POST /v1/appointments/{id}/outcome`
- `POST /v1/integrations/calendar/events` (verificación de autenticidad obligatoria)
- `POST /v1/consents`, `POST /v1/consents/{id}/revoke`

Definir OpenAPI, errores, autenticación, autorización y esquemas antes de programar endpoints.

## 8. Seguridad, privacidad y confiabilidad
- Autenticación para Aprende completo, solicitud y Advisor; verificar autorización en backend, no solo UI.
- Tenant/advisor isolation en cada lectura y escritura; pruebas negativas de acceso cruzado.
- IDs opacos, no secuenciales para enlaces; enlaces de confirmación con token corto, expiración y uso acotado.
- No colocar cuestionarios ni datos personales en URLs, logs, correos o WhatsApp.
- Datos de contacto y respuestas solo visibles tras consentimiento vigente; separar marketing.
- Idempotencia de creación de solicitud, reservas y recordatorios; deduplicar webhooks; outbox/reintentos según volumen.
- Horarios en UTC y zona IANA; tratar cambios de horario y reprogramaciones con versión de cita.
- Nunca cancelar una reserva por fallo de email o falta de confirmación de asistencia.
- Métricas de costo, volumen y errores desde piloto; revisar obligaciones legales mexicanas antes de producción.

### 8.1 Política transversal: datos en URLs, logs y errores
Objetivo: que datos personales, financieros, credenciales o respuestas de cuestionarios no aparezcan en URLs, logs ni mensajes de error. Aplica a todo endpoint, integración y tarea nueva.

1. **Ids opacos.** Los recursos expuestos usan identificadores aleatorios (UUID v4 o folio de 80 bits), nunca derivados de datos personales. En rutas solo se aceptan `[A-Za-z0-9_-]` hasta 64 caracteres; otro valor da 400 sin repetirse.
2. **Tres identificadores distintos.** `consultationRequestId` (interno, ruta de Advisor), `folio` (público, visible para personas, 16 caracteres) y `bookingToken` (correlación con un proveedor externo). No se intercambian ni se derivan entre sí.
3. **Sin datos personales en rutas ni query strings.** Hoy ningún endpoint usa query. Los datos personales viajan en cuerpos JSON sobre HTTPS.
4. **Un id en la URL nunca sustituye a la autenticación ni a la autorización por recurso.** Conocer un id válido no concede acceso; cada lectura y escritura verifica rol, propiedad y consentimiento.
5. **Logs.** Solo método, patrón de ruta (`/v1/advisors/:id/booking`, no la URL real), código de estado y duración. Sin cabeceras, cuerpos, query, direcciones remotas ni ids de recursos. Los errores 5xx se registran por nombre de clase, sin mensaje ni pila, porque pueden contener datos del usuario.
6. **Errores.** Siempre Problem Details con texto estático: no repiten valores enviados por el cliente, también los 404 de ruta, los 400 de parámetros y los errores del framework.
7. **Sin credenciales ni tokens de autenticación en URLs.** La credencial va en `Authorization`.
8. **`bookingToken`** (implementado en FA-03 Fase A con mocks): referencia aleatoria de 128 bits, mostrada como 26 símbolos Crockford (`XXXX-XXXX-...`) para copiar y pegar en el campo externo «Código de reserva». Se guarda solo su HMAC-SHA256 con una clave del servidor (`BOOKING_TOKEN_HMAC_KEY`, sin valor por omisión: sin ella la emisión responde 503). Se muestra una sola vez (`Cache-Control: no-store`). **No concede acceso a ningún dato por sí mismo.** Es distinto del folio, que no viaja a terceros.
   - **Claves versionadas (B2):** el HMAC se calcula con una clave identificada por `keyId` (`BOOKING_TOKEN_HMAC_KEY` equivale a `k1`; para rotar, `BOOKING_TOKEN_HMAC_KEYS` + `BOOKING_TOKEN_HMAC_ACTIVE_KEY_ID`). La emisión usa la clave activa; la validación prueba las claves del llavero y exige que el `keyId` del token coincida. Los tokens heredados sin `keyId` se migran a `k1` antes de rotar en un entorno persistente. Una clave solo se retira cuando no quedan tokens utilizables con ella (el arranque falla si no). Ningún secreto ni hash aparece en logs ni en errores.
   - **Conexión operativa (B2):** `bookingConnectionState` es la única regla para ofrecer reservas (`GET /booking`) y emitir códigos. Solo `ACTIVE` con primera sincronización exitosa y `lastSuccessAt` dentro del umbral (1440 min por omisión) permite ofrecer reservas. `AWAITING_FIRST_SYNC` (dentro del plazo de gracia) y `FIRST_SYNC_OVERDUE` son seguimiento operativo, no disponibilidad. El cliente recibe siempre la misma respuesta de cinco campos. Una conexión atrasada sigue sincronizando para recuperarse y nunca cancela citas ni códigos ya emitidos. Sin interruptor para desactivar la exigencia.
   - **Precondición de despliegue:** B2 no se despliega aislada; requiere antes sincronización real y periódica (B6) y persistencia (B1), o todos los asesores quedarán no disponibles.
   - Estados: `ACTIVE` -> `LINKED` (primera vinculación) -> `REVOKED`. Se revoca al reemitir (`REISSUED`) y al revocar el consentimiento hacia ese asesor (`CONSENT_REVOKED`). `EXPIRED` se calcula (`expiresAt`, 72 h por omisión, configurable de 1 a 720 h) y solo impide vinculaciones nuevas: **nunca cancela ni modifica una cita ya vinculada**.
   - La caducidad se evalúa con `event.created` del proveedor, no con la hora de procesamiento. Si `created` falta, el evento queda `PENDING_VALIDATION`: no se sustituye por `updated` ni se vincula.
   - El asesor se deduce de la conexión con la que se leyó el calendario, nunca del contenido del evento. Un código de otro asesor, duplicado, caducado, revocado o ambiguo nunca produce `BOOKED`; queda `UNMATCHED` con un motivo uniforme, sin `requestId`.
   - `UNMATCHED` es irreversible para la sincronización. Una promoción futura a `LINKED` exigirá evidencia verificable, autorización e idempotencia; no existe todavía.
   - La proyección del evento (`projectEvent`) descarta descripción, título, asistentes, organizador y ubicación antes de que el dominio los vea. Nunca se guardan datos de eventos ajenos.
9. **Minimización en integraciones externas** (incluido Google Calendar): solo el `calendarId` configurado; se descartan de inmediato los eventos ajenos; no se guardan títulos, descripciones ni invitados de eventos no vinculados; sin respuestas financieras ni datos de precalificación; el scope OAuth más acotado posible; tokens OAuth cifrados y en un gestor de secretos.
10. **Pruebas obligatorias** (`api/test/security-policy.test.ts`): sin eco de datos en errores, sin datos en logs, ids opacos y contrato OpenAPI conforme (sin query ni cookies, ids acotados, autenticación solo por cabecera).

**Orden de comprobaciones y no revelación de existencia.** Cada petición se evalúa en este orden: (1) forma del id de ruta, 400 sin repetir el valor; (2) autenticación, 401; (3) autorización y búsqueda del recurso. El paso 1 solo mira la forma del texto y no consulta datos, así que no distingue recursos existentes de inexistentes; un id bien formado da el mismo 401 sin token exista o no. En el paso 3, quien no tiene derecho sobre un recurso recibe la misma respuesta que si no existiera: 404 en lecturas de recursos de terceros (`/booking`, prospectos, revocación de consentimientos ajenos) y 403 uniforme, con id existente o no, cuando el rol entero no tiene acceso (`/booking-config`). Las pruebas comparan ambas respuestas byte a byte.

Deuda conocida: `index.html` incumple los puntos 1 y 3 (`/signup?data=` serializa el diagnóstico en la URL). Debe resolverse con la historia del cuestionario inicial, antes de cualquier piloto público.

### 8.2 Persistencia PostgreSQL (FA-03 B1): ajustes arquitectónicos

**Estado:** B1.0 hecho (contrato compartido de repositorios, solo en memoria). B1.1 a B1.5 **no están implementados**. Decisiones aprobadas: PostgreSQL como base objetivo; PostgreSQL portable para desarrollo local en Windows sin servicios permanentes (nada se descarga ni instala sin autorización); dependencias `pg` y `@types/pg` cuando corresponda; sin ORM.

**Contrato compartido (B1.0):** `test/contract/repositories.contract.ts` define las invariantes de las seis interfaces con una `ContractFixture` por backend. Corre contra memoria y, desde B1.2/B1.3, contra PostgreSQL 18 con una fixture que crea un esquema temporal `ft_<hex>` en `financore_test` (se activa definiendo `PGPORT`; sin ella se omite con aviso; la contraseña sale de `pgpass.conf`). No existen `DATABASE_URL_TEST` ni `npm run test:db`: esa propuesta inicial quedó sustituida. Una prueba de cobertura falla si una interfaz gana un método sin cubrir. El contrato crea los datos en el orden de las claves foráneas (asesor, consentimiento, solicitud, token o cita).

**Actualización B1.1c:** se usa PostgreSQL 18 instalado manualmente (puerto 54329), con `financore_dev`, `financore_test` y esquema `financore`; los scripts portables de B1.1a quedan sin uso. La contraseña va en `pgpass.conf` fuera de OneDrive con lector propio, porque `pg` 8 lo marca obsoleto. Ver `api/README.md` (B1.1c).

**B1.1 (decisiones aprobadas):** PostgreSQL 17.12 portable x64; binarios, datos, secretos y log en `%LOCALAPPDATA%\mx-financore\pg`; puerto 54329 solo en 127.0.0.1 con SCRAM-SHA-256; ejecutor de migraciones propio con checksum, transacción por migración y `pg_advisory_lock` **retenido en la misma conexión** que aplica las migraciones; `booking_tokens.key_id NOT NULL` desde `0001_init.sql` (no habrá `0002` para datos heredados inexistentes); `lease_generation` en el esquema desde `0001` (el cambio de firmas de `commit` y `release` llega en B1.3); las pruebas limpian solo los recursos que crean; no se añaden exclusiones automáticas a Microsoft Defender. B1.1a (scripts y documentación) está hecho; B1.1b a B1.1e, no.

Los siguientes puntos **cambian el dominio o sus interfaces** y por eso se presentan como impacto, no se implementan en B1.0:

1. **Transacciones compartidas acotadas.** Operaciones de negocio indivisibles: guardar cita + vincular token + actualizar solicitud (y, al cancelar, cancelar + devolver la solicitud). Propuesta: `Repositories.transaction(fn)`, donde `fn` recibe repositorios ligados a una sola transacción. Impacto: (a) nueva firma en `Repositories`; (b) `calendar-sync.ts` envuelve `save` + `markLinked` + `transition` en una transacción, y los efectos idempotentes de recuperación se conservan como segunda defensa; (c) la implementación en memoria no puede revertir, así que debe simularlo con una copia previa y restaurarla ante error, o el contrato de rollback se prueba solo contra PostgreSQL; (d) se añaden al contrato pruebas de rollback y de atomicidad entre repositorios. Transacciones cortas, sin llamadas a Google dentro, con orden de bloqueo fijo y reintento en `40001` y `40P01`.
2. **Fencing con generación creciente.** La comprobación solo por propietario no basta (un propietario puede reutilizar su identificador). Propuesta: `lease: { owner, until, generation }`; `acquireLease` incrementa `generation` de forma monótona y nunca la reutiliza; `commit` y `release` exigen la `generation` del arrendamiento obtenido, no solo `owner`; `runCalendarSync` guarda la `generation` recibida. Impacto: cambia `CalendarConnection.lease`, las firmas de `commit` y `release` y las pruebas de arrendamiento del contrato. En PostgreSQL: `UPDATE ... SET lease_generation = lease_generation + 1 ... WHERE lease_owner IS NULL OR lease_until <= $now` y `commit ... WHERE lease_generation = $g`.
3. **Secuencia de creación de solicitudes e idempotencia.** La clave foránea obliga a existir la solicitud antes que su fila de idempotencia, y las llamadas simultáneas con la misma clave no deben producir `active-duplicate` en lugar de `replayed`. Secuencia en una transacción: (1) `pg_advisory_xact_lock` sobre el par (usuario, clave) para serializar los reintentos; (2) leer `request_idempotency`: si existe, devolver `replayed`; (3) insertar la solicitud (el único parcial por usuario y asesor activo da `active-duplicate`; no se guarda la clave); (4) insertar la fila de idempotencia con clave primaria (usuario, clave). Claves distintas con el mismo usuario y asesor compiten por el único parcial. Sin cambio de interfaz: el contrato ya cubre ambos casos con concurrencia.
4. **`keyId` y `backfillLegacyKeyId`.** `booking_tokens.key_id` obligatorio; una base nueva nunca tiene tokens sin `keyId`. `backfillLegacyKeyId` es una operación **explícita, idempotente y verificable** (comando dedicado que informa cuántas filas cambió y comprueba que no quedan filas sin `keyId`); **nunca se ejecuta automáticamente al arrancar**. Al arrancar, `countUsableByKeyId` se evalúa contra PostgreSQL y el arranque falla si el llavero no contiene un `keyId` con tokens utilizables.
5. **Esquema.** Migraciones SQL versionadas hacia adelante, con checksum y bloqueo asesor; únicos parciales para (a) un consentimiento vigente por usuario y asesor, (b) una solicitud activa por usuario y asesor, (c) un token vigente por solicitud y (d) una cita `LINKED` y `BOOKED` por solicitud; `CHECK` que impiden `BOOKED` o `requestId` en citas `UNMATCHED` y `PENDING_VALIDATION`; sin columnas para descripción, título, asistentes ni datos del invitado.
6. **Cloud Run y Cloud SQL (sin aprovisionar).** `pg.Pool` con `max` pequeño y máximo de instancias acotado; reintentos solo sobre transacciones completas; `statement_timeout` e `idle_in_transaction_session_timeout`; nunca se registran sentencias, parámetros ni mensajes de la base (solo clase de error y SQLSTATE); migraciones como paso aparte, no al arrancar.

Entregas: B1.1 entorno local y migraciones; B1.2 asesores, consentimientos y solicitudes; B1.3 conexiones (con generación), tokens y citas (más `transaction`); B1.4 arranque y `backfill` explícito; B1.5 concurrencia real y recuperación ante fallos; B1.6 documentación y guía de despliegue.

**B1.2 (cerrado, commit `33d15f8`):** adaptadores PostgreSQL de asesores, consentimientos y solicitudes (`src/repositories/postgres/`), fábrica del pool (`src/db/pool.ts`, misma guardia que las migraciones) y migración `0002` (`consultation_requests.created_at`, NOT NULL sin valor por omisión, generado por el servidor). `listByAdvisor` ordena por `created_at DESC, id DESC`. `grantShare` rechaza `grantedAt` futuro con `ConsentInvariantError` (cierra la divergencia memoria/PostgreSQL). El contrato B1.0 corre contra memoria y PostgreSQL por grupos (asesores, consentimientos, solicitudes). `main.ts` sigue usando memoria hasta B1.4. El alta de asesores queda fuera: la gestionará `PLATFORM_ADMIN` más adelante. `0002` está aplicada solo en esquemas temporales de `financore_test`; `financore_dev` sigue en `0001` hasta autorización explícita.

**B1.3 (implementado, sin confirmar en Git):** adaptadores PostgreSQL de conexiones, tokens y citas; el contrato B1.0 completo (seis grupos) corre contra memoria y PostgreSQL. Reglas fijadas:
- **Fencing (decisión A):** `LeaseRef { owner, generation }`. `acquireLease` incrementa la generación (monótona, nunca reutilizada); `commit` y `release` exigen propietario, generación y arrendamiento no liberado; **no comprueban caducidad** (solo los titulares escriben la fila; un ciclo tardío sin reemplazo es inocuo, y un reemplazo —incluso del mismo propietario— lo rechaza la generación). Las horas llegan por parámetro; ninguna consulta usa `now()`.
- **`AppointmentRepository.save`:** `conflict` precede a `duplicate-active`; ambos son resultados, sin cambios parciales. El mismo `id` con otra pareja (asesor, proveedor, id externo) es `conflict` y no sobrescribe. La versión se guarda tal como llega (sin exigir `esperada + 1`). `requestId`, `tokenId` y tipo de enlace son identidad inmutable en una actualización (`AppointmentInvariantError`); el flujo legítimo `UNMATCHED` a `LINKED` **no** actualiza una cita existente (crea otra), así que no hay contradicción. Una cita `LINKED` nueva debe referir una solicitud y un token del mismo asesor (y el token a esa solicitud); si no, `AppointmentInvariantError` sin datos. No hay `0003`: lo valida el adaptador dentro de la transacción.
- **Concurrencia:** bloqueos asesor `tokreq:<solicitud>` y `apptreq:<solicitud>` (orden fijo), `INSERT ... ON CONFLICT DO NOTHING` sin objetivo (no depende de nombres de restricción) y transacciones en `READ COMMITTED` explícito.
- **Tokens heredados:** capacidad `supportsLegacyTokens` de la fixture; en PostgreSQL (`key_id NOT NULL`) no existen y `backfillLegacyKeyId` devuelve 0.
- **Fuera de B1.3:** `transaction(fn)` (B1.5). `financore_dev` sigue en `0001`; `0002` pendiente allí.

**B1.4 (implementado, sin confirmar en Git):** arranque y operación con PostgreSQL.
- `PERSISTENCE=memory` por omisión; `postgres` explícito y solo contra `financore_dev` (el destino `test` queda prohibido en `main.ts`). `createRuntime` (`src/runtime.ts`) construye y verifica la persistencia antes de `listen`; `src/db/startup.ts` comprueba identidad del servidor, migraciones (ninguna pendiente, checksums iguales, sin versiones desconocidas) y llavero. Nunca migra por sí mismo.
- `PersistenceError` de indisponibilidad ⇒ 503 + `Retry-After`; integridad e invariantes ⇒ 500 sanitizado (el manejador de errores de `app.ts`). OpenAPI documenta el 503 con el esquema `Problem` existente.
- Cierre ordenado (`src/shutdown.ts`): `app.close()` → `pool.end()`, 10 s; una transacción interrumpida se revierte en PostgreSQL. `db:verify` es de solo lectura; no existe `db:backfill`.

## 9. Estrategia de implementación
FC-00: estructura, dominio, OpenAPI, mocks y tests. Luego FA-01/02; resolver factibilidad de FA-03 antes de notificaciones. Después FA-04–07, FA-08–10, y FA-11. PR pequeños, revisión de diffs, pruebas y aprobación antes de despliegue.

## 10. Decisiones técnicas abiertas
Proveedor de calendario del asesor piloto; mecanismo de eventos verificables; Firestore vs PostgreSQL; mecanismo de correo y límites; cómo sincronizar reserva externa con usuario/folio; políticas de retención y borrado; alcance de integración de Google Calendar/Workspace según licencias.
