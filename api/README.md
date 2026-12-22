# MX FinanCore API (FC-00)

Base del backend: dominio, contrato OpenAPI, autorización por asesor, consentimiento, idempotencia y mocks de proveedores. Sin APIs externas, sin despliegue y sin base de datos real (almacén en memoria).

## Comandos (desde `api/`)

| Comando | Qué hace |
|---|---|
| `npm install` | Instala dependencias (Node >= 22). |
| `npm test` | Pruebas con Vitest. |
| `npm run typecheck` | `tsc --noEmit`. |
| `npm run lint` | ESLint. |
| `npm run openapi:lint` | Valida `openapi/openapi.yaml`. |
| `$env:AUTH_MODE='dev'; npm run dev` | Servidor local en `127.0.0.1:3000` con persistencia en memoria. |
| `npm run db:migrate:status -- --target dev` | Estado de migraciones (solo lectura). |
| `npm run db:verify -- --target dev` | Verificación de solo lectura: migraciones al día y `booking_tokens.key_id` `NOT NULL`. Sale con código 1 si algo no cuadra. |

`AUTH_MODE=dev` es obligatorio: sin él el servidor no arranca. El servidor local no siembra tokens ni datos, así que toda ruta autenticada responde 401 hasta que exista un verificador real (Firebase).

## Configuración de secretos

- `CALENDAR_WEBHOOK_SECRET`: **sin valor por omisión**. Ausente => integración desactivada (`config.calendarWebhookSecret === null`, y ningún webhook se considera válido). Presente con menos de 32 caracteres => el servidor no arranca; el error no incluye el valor.
- Cualquier integración futura con webhook debe leer su secreto con `parseWebhookSecret(env, 'NOMBRE')` (`src/config.ts`) y **no registrar su ruta** si devuelve `null`.

## Estructura

- `src/shared/`: reloj inyectable, IDs/folios opacos, errores (Problem Details), zonas IANA, autenticación.
- `src/domain/`: tipos de entidades/estados, reglas de acceso, consentimientos, configuración de reservas (`booking-config.ts`), creación de solicitudes.
- `src/repositories.ts`: interfaces de persistencia (asíncronas; las operaciones atómicas están documentadas). `src/repositories/in-memory.ts`: implementación para pruebas y desarrollo.
- `src/providers/`: contratos `CalendarProvider` y `NotificationProvider`, más mocks.
- `src/app.ts`: rutas Fastify. `openapi/openapi.yaml`: contrato de lo implementado.

## Decisiones tomadas en FC-00

- Persistencia diferida: los servicios dependen de interfaces de repositorio; solo existe la implementación en memoria hasta decidir Firestore vs PostgreSQL. Una implementación real debe garantizar con transacciones o restricciones de unicidad las operaciones atómicas (`grantShare`, `revoke`, `create`).
- Consentimientos (FC-00.1): `POST /v1/consents` discrimina por `type`; hoy solo `SHARE_WITH_ADVISOR`. `advisorId` pertenece a esa variante, no al modelo base. El usuario sale del token. `version` debe ser la vigente (409 si no). Cambiar versión o alcance revoca el anterior como `SUPERSEDED`. Revocar es idempotente y un consentimiento ajeno da 404.
- Tras revocar, el prospecto sigue visible para el asesor con `consentStatus: REVOKED`; los datos compartidos futuros solo pueden devolverse con `ACTIVE`.
- Un asesor ajeno recibe 404 (no 403) al pedir un prospecto que no es suyo, para no revelar que existe.
- Los administradores no acceden a rutas de asesor ni a perfiles financieros.
- Solicitud: consentimiento propio, vigente y dirigido al mismo asesor; idempotente por `Idempotency-Key`; una sola solicitud activa por usuario y asesor.

## Configuración de reservas (FA-01)

- `Advisor.bookingConfig` (nullable): `provider`, `pageUrl`, `timezone` IANA, `enabled`, `updatedAt`, `updatedBy`. Solo guarda un enlace público; nunca credenciales.
- `GET` y `PUT /v1/advisors/{id}/booking-config`: solo el asesor propietario o `platform_admin`. El `PUT` es un reemplazo completo: los cuatro campos son obligatorios y cualquier propiedad extra se rechaza. `updatedAt`/`updatedBy` los fija el servidor desde el reloj y el token. Repetir el mismo contenido es un no-op que conserva la auditoría del último cambio efectivo.
- Permisos: se deciden antes de consultar al asesor, así que usuarios, `admin` genérico y asesores ajenos reciben 403 aunque el id no exista. `platform_admin` (soporte de FinanCore) solo gestiona agenda: en las pruebas se verifica que no accede a prospectos, consentimientos ni a la vista de clientes sin consentimiento propio. El rol `admin` genérico no tiene permisos especiales; los administradores de despachos futuros tendrán alcance por organización (no hay modelo de organizaciones todavía, así que hoy cualquier `platform_admin` alcanza a cualquier asesor).
- Validación de `pageUrl`: HTTPS, sin credenciales ni puerto, máximo 2048 caracteres, hostname exacto de `ALLOWED_BOOKING_HOSTS` (`src/domain/booking-config.ts`). No se hacen peticiones de red ni se siguen redirecciones. Se guarda la URL normalizada.
- `GET /v1/advisors/{id}/booking` (vista para clientes, con la regla de consentimiento intacta) devuelve solo `advisorId`, `available`, `provider`, `bookingPageUrl` y `timezone`. `available` = configuración habilitada **y** asesor `ACTIVE`; no implica horarios libres. Si no, `available: false` y el resto `null`. Cambio de contrato respecto a FC-00: antes devolvía 200 con `bookingPageUrl` posiblemente nulo.
- `GOOGLE_CALENDAR` es el único proveedor configurable. `MockCalendarProvider` sigue siendo solo para pruebas internas.

## Política de datos en URLs, logs y errores

Definida en `docs/ARCHITECTURE.md` §8.1 y comprobada por `test/security-policy.test.ts`. En la API:
- Ids de ruta: `^[A-Za-z0-9_-]{1,64}$`, validados antes de cualquier handler (400 sin eco). `Idempotency-Key`: `^[A-Za-z0-9._:-]{1,128}$`.
- 404 de ruta y errores del framework (parámetro demasiado largo, URL mal formada) devuelven Problem Details genérico; antes repetían la URL, incluida la query.
- Logging activo solo si se pasa `logStream` a `buildApp` (`main.ts` usa la salida estándar): método, patrón de ruta, código y duración. Sin cabeceras, cuerpos, query ni direcciones. Los 5xx se registran por nombre de clase.
- Cambio de comportamiento: antes un id largo daba 414 con el valor en el cuerpo; ahora es 400 Problem. Un id malformado da 400 aunque no haya token.
- Los mensajes de configuración al arrancar (`AUTH_MODE`, `PORT`) ya no repiten el valor leído.
- `bookingToken` solo está diseñado (ARCHITECTURE §8.1, punto 8); se implementa con FA-03.

## Cómo verificar un enlace real de Google Calendar

`ALLOWED_BOOKING_HOSTS` (`src/domain/booking-config.ts`) contiene hoy `calendar.google.com` y `calendar.app.google`. Son candidatos aportados por el propietario del proyecto: **no están verificados** contra un enlace real y la ruta de la URL no se valida. No se añaden hosts ni formatos de ruta hasta completar este procedimiento (sin llamadas externas desde el código):

1. En Google Calendar (cuenta del asesor piloto), crear una página de citas. Según la ayuda de Google, el enlace se copia desde la opción de compartir de esa página.
2. Abrir el enlace copiado en una ventana privada, sin sesión iniciada. Debe mostrar horarios sin pedir inicio de sesión. Si no, la página no es pública y no sirve para FA-02/FA-03.
3. Registrar el enlace **tal cual se copió** (hostname y forma de la ruta). No inferir el formato de otros enlaces.
4. Comprobar su hostname sin red: `node -e "console.log(new URL(process.argv[1]).hostname)" "<enlace>"`. Si no está en `ALLOWED_BOOKING_HOSTS`, añadir solo ese hostname exacto, con su prueba en `test/booking-config.test.ts`.
5. Ejecutar el `PUT /v1/advisors/{id}/booking-config` en pruebas con ese enlace: debe aceptarlo y el `GET` devolver la URL normalizada. El servidor no sigue redirecciones: guarda el host copiado; el navegador del cliente sí las seguirá.
6. Anotar aquí el formato observado. Solo entonces decidir si se valida la ruta.

No pegar enlaces reales de asesores en el repositorio ni en pruebas.

## Vista de clientes y fallback (FA-02)

`GET /v1/advisors/{id}/booking` conserva sus cinco campos. `available=false` cubre configuración ausente, deshabilitada o asesor inactivo, con la misma respuesta byte a byte en los tres casos: no se revela la causa interna. Las reglas de acceso no cambian (ajeno 403, sin consentimiento vigente 404, sin token 401), así que el fallback nunca sustituye a la autorización. La presentación (redirección, estados de carga y error, móvil) es frontend y queda fuera: aún no existe aplicación web.

## Sincronización de reservas (FA-03, Fase A)

Solo con mocks: no hay OAuth, llamadas a Google, planificador ni infraestructura. Ver `docs/ARCHITECTURE.md` §8.1 punto 8.

- Emisión: `POST /v1/consultation-requests/{id}/booking-token` (dueño de la solicitud). Lectura del asesor: `GET /v1/advisor/appointments` (cursor opaco, máx. 200). Estado de la conexión: `GET /v1/advisors/{id}/calendar-connection` (propietario o `platform_admin`, sin credenciales).
- Configuración: `BOOKING_TOKEN_HMAC_KEY` (>= 32 caracteres, sin valor por omisión; equivale a la clave `k1`) o, para rotar, `BOOKING_TOKEN_HMAC_KEYS` (JSON `{id: clave}`) con `BOOKING_TOKEN_HMAC_ACTIVE_KEY_ID`; `BOOKING_TOKEN_TTL_HOURS` (1 a 720, 72 por omisión); `CALENDAR_MAX_STALENESS_MINUTES` (15 a 10080, 1440 por omisión) y `CALENDAR_FIRST_SYNC_GRACE_MINUTES` (5 a 1440, 60 por omisión; solo seguimiento operativo).
- Motor: `src/domain/calendar-sync.ts`. Un ciclo por conexión (arrendamiento con dueño); `syncToken` avanza solo tras procesar y guardar todas las páginas; 410 fuerza una sincronización completa y una conciliación que verifica con `getEvent` y nunca cancela por simple ausencia; `AUTH_FAILED` pasa la conexión a `NEEDS_REAUTH` y apaga la vista de reservas (`available: false`, sin revelar la causa).
- Una conexión rota o deshabilitada no se confunde con ausencia de horarios para el asesor: lo ve en `calendar-connection`. El cliente recibe la misma respuesta de siempre.
- **Fase B2:** solo una conexión operativa (`ACTIVE`, con primera sincronización exitosa y reciente) ofrece reservas y emite códigos (`bookingConnectionState`). Conexión ausente, `NEEDS_REAUTH`, `DISABLED`, sin primera sincronización (incluso dentro del plazo de gracia, que solo sirve de seguimiento) o atrasada => `available=false` idéntico y 409 uniforme. No existe interruptor para desactivar la exigencia. Con `npm run dev` y sin conexiones, ningún asesor aparece disponible.
- **B2 no debe desplegarse aislada:** antes de usarla con asesores reales deben existir sincronización real y periódica y persistencia; sin ellas ninguna conexión se refresca y todas pasan a atrasadas a las 24 h.
- **Rotación de claves HMAC:** cada token guarda su `keyId`. Procedimiento: (1) en memoria, migrar los tokens heredados sin `keyId` a `k1` (`backfillLegacyKeyId`) antes de activar la rotación; en PostgreSQL no hay nada que migrar (`key_id` es `NOT NULL` desde 0001; `npm run db:verify` lo comprueba sin escribir); (2) añadir `k2` al llavero y marcarla activa, conservando `k1`; (3) retirar `k1` solo cuando no queden tokens utilizables con ella: el arranque falla si se retira una clave con tokens vigentes (`assertKeyringRetainsUsableTokens`; el error nombra solo el `keyId`). Nada de esto se registra en logs.
- Un evento cuyo código no se puede validar queda `UNMATCHED` y nunca `BOOKED`. Sin `event.created` queda `PENDING_VALIDATION`.

### B1.1c — migraciones PostgreSQL 18 (C1 y C2 hechos; **ninguna migración aplicada**)
Esta línea sustituye en la práctica a B1.1a/b: se usa la instalación manual de PostgreSQL 18 (servicio de Windows, puerto **54329**), **no** los scripts portables ni Docker.

- **Bases y esquema:** `financore_dev` (desarrollo) y `financore_test` (pruebas), rol `financore_app`, esquema `financore` en ambas. `public` nunca se usa. Las pruebas destructivas solo en esquemas temporales `ft_<12 hex>` dentro de `financore_test`, con limpieza limitada al esquema propio.
- **Comandos (desde `api/`):** `npm run db:migrate:status -- --target dev` y `npm run db:migrate -- --target dev` (**simulación de solo lectura por omisión**). Aplicar exige `--apply --confirm-database financore_dev` **y** la autorización explícita del responsable; hasta ahora no se ha aplicado nada.
- **Configuración:** variables no secretas `PGPORT` (obligatoria; sin valor por omisión), `PGHOST` (solo 127.0.0.1, localhost o ::1), `PGUSER`, desde el entorno o `api/.env.local` (ignorado por Git, **sin contraseña**).
- **Contraseña:** solo en `%APPDATA%\postgresql\pgpass.conf` (fuera de OneDrive), formato `host:puerto:base:rol:contraseña`. **Verificado en el código de `pg` 8.23.1:** lee pgpass de forma nativa, pero lo marca obsoleto (se elimina en `pg` 9) y, en Windows, `pgpass` no comprueba permisos del archivo. Por eso el proyecto usa un lector propio que entrega la contraseña como función asíncrona (la vía que recomienda `pg`). Hay que restringir el archivo con `icacls` a tu usuario; el comando no puede garantizarlo.
- **Guardia:** antes de operar valida host de loopback, base y rol esperados; tras conectar verifica en el servidor `current_database()`, `current_user`, puerto, PostgreSQL 18, que el rol no sea superusuario y que la conexión sea loopback. Ningún error repite credenciales, rutas ni SQL (solo SQLSTATE).
- **Ejecutor:** `src/db/migrate.ts`. Checksum SHA-256 con saltos de línea normalizados, una transacción por migración (SQL + fila de `schema_migrations`), `pg_advisory_lock` de sesión **en la misma conexión** (clave derivada del esquema), `search_path` explícito (`"financore", pg_temp`), solo hacia adelante. Lint de migraciones: sin `CONCURRENTLY`, `public`, `search_path`, `CREATE SCHEMA`, `BEGIN/COMMIT` ni `DROP/TRUNCATE`.
- **`0001_init.sql`:** siete tablas; `key_id NOT NULL`; `lease_generation bigint NOT NULL DEFAULT 0`; únicos parciales (un consentimiento vigente por usuario y asesor, una solicitud abierta por usuario y asesor, un token vivo por solicitud, una cita `LINKED`+`BOOKED` por solicitud); CHECK que impiden `BOOKED` o `requestId` en citas no vinculadas; sin columnas de datos del invitado o del evento.
- **Pendiente (C3 a C6, esperan autorización):** pruebas de integridad y concurrencia contra `financore_test`, simulación y aplicación en `financore_dev`, y el cambio de `lease` con generación (B1.3).
- **Hallazgo de seguridad:** el servicio PostgreSQL 18 escuchaba en `0.0.0.0` y `::`; la decisión del responsable es restringirlo a localhost (se verifica en el servidor, no se modifica desde el proyecto).

### B1.1a — PostgreSQL portable local (solo scripts; nada ejecutado)
Scripts en `api/scripts/pg-local/` (PowerShell, solo ASCII). **Ninguno se ejecuta solo ni forma parte de `npm test`.** Estado: B1.1a escrito y revisado (sintaxis y patrones inseguros); sin binarios, sin cluster, sin migraciones, sin `pg`.

- **Ubicación:** `%LOCALAPPDATA%\mx-financore\pg` (binarios, datos, secretos y log), **fuera de OneDrive** y del repositorio. Los scripts se niegan a usar una raíz bajo OneDrive. Puerto **54329**, solo **127.0.0.1**, **SCRAM-SHA-256**, una única regla en `pg_hba.conf`; sin `trust`, sin IPv6 y sin servicios de Windows, PATH, registro ni exclusiones de Microsoft Defender.
- **Scripts:** `pg-local-install.ps1` (descarga: exige `-Url` HTTPS de un host permitido y `-Sha256`; verifica firma Authenticode y versión 17.12; rechaza rutas del ZIP fuera del destino), `pg-local-init.ps1` (contraseña aleatoria en archivo con ACL solo del usuario; `initdb --pwfile`; sin registrar sentencias), `pg-local-start.ps1` (falla sin tocar nada si el puerto está ocupado; comprueba que solo escucha en loopback), `pg-local-stop.ps1` (solo este cluster), `pg-local-status.ps1` (0 correcto, 3 detenido, 1 problema) y `pg-local-clean.ps1` (con confirmación; `-All` borra también binarios; solo borra dentro de la raíz).
- **Integridad:** el hash que calcula el script **no es una prueba independiente**: se compara con el `-Sha256` que aporta la persona desde una fuente que ella verifique. No se versiona ningún `CHECKSUMS.txt` (confiaría en el primer uso).
- **Contraseña:** nunca en argumentos ni en pantalla; `psql` la recibe por `PGPASSWORD` solo en el entorno del proceso del script, que se borra al terminar.
- **Pruebas de BD (B1.1d, aún no existen):** `DATABASE_URL_TEST` solo se aceptará hacia 127.0.0.1 o localhost; cada prueba crea y limpia **solo** el esquema que creó (no se borran esquemas `test_*` ajenos).
- **Pendiente de confirmar antes de B1.1b:** el host exacto de descarga (el script usa `get.enterprisedb.com` por omisión, sin verificar), que la fuente esté enlazada por postgresql.org, y que el ZIP sea x64.

### B1.0 — contrato compartido de repositorios (hecho)
- `test/contract/repositories.contract.ts` + `test/contract/in-memory.fixture.ts`; `test/repositories.contract.test.ts` lo ejecuta contra memoria (49 casos, concurrencia incluida). Una implementación nueva solo aporta una `ContractFixture`.
### B1.4 — arranque con PostgreSQL (implementado; sin confirmar en Git)
- **Selección:** `PERSISTENCE=memory` (por omisión) o `PERSISTENCE=postgres` (explícito). Con `postgres`, `PGPORT` es obligatorio (variable no secreta, sin valor por omisión) y `PERSISTENCE_TARGET`, si se define, solo puede ser `dev`: `main.ts` apunta únicamente a `financore_dev`, esquema `financore`, y nunca a `financore_test`. La contraseña sale del archivo `pgpass`, nunca del entorno.
- **Orden de arranque (todo antes de `listen`):** configuración → pool con la guardia de B1.2 → `verifyPool` (base, rol, puerto, PostgreSQL 18, no superusuario, `search_path` sin `public`) → migraciones: esquema existente, **ninguna pendiente (incluida 0002)**, sin checksum distinto y sin versiones desconocidas → llavero frente a `countUsableByKeyId`. Si algo falla, se cierra el pool, se imprime un mensaje constante (sin SQL, valores ni credenciales) y el proceso sale con código 1. **El arranque nunca aplica migraciones**; eso sigue siendo `db:migrate --apply --confirm-database`.
- **Llavero:** configurado ⇒ estricto (aborta si retira una clave con códigos vigentes). Intencionalmente deshabilitado ⇒ arranca con una advertencia que solo indica cuántos códigos vigentes no podrán validarse.
- **Errores HTTP:** indisponibilidad de la base (SQLSTATE clases 08, 53 y 57, `40001`/`40P01` agotados y `55P03`; errores de red y espera agotada del pool) ⇒ **503** `service-unavailable` con `Retry-After: 5` y Problem Details genérico (mismo esquema, sin campos nuevos). Integridad (`23xxx`), invariantes y cualquier otro fallo ⇒ **500** sanitizado. El SQLSTATE solo va al log interno.
- **Cierre ordenado:** `SIGTERM` y `SIGINT` (y `SIGBREAK` en Windows): `app.close()` y después `pool.end()`, con límite de 10 s; vencido el límite o ante una segunda señal, el proceso sale con código 1. El `statement_timeout` del pool (15 s) es mayor que el límite: una transacción lenta puede quedar cortada al salir, y PostgreSQL la revierte completa (cada operación es `BEGIN..COMMIT`), sin datos parciales; la petición afectada se pierde. En Windows, `SIGTERM` no es fiable: usar Ctrl+C o Ctrl+Break.
- **`db:verify`:** solo lectura (`READ ONLY`). No hay `db:backfill`: `key_id` es `NOT NULL` desde 0001, ningún código puede carecer de `keyId` y el comando lo demuestra.
- **Variables no secretas de ejemplo (PowerShell):** `$env:AUTH_MODE='dev'; $env:PERSISTENCE='postgres'; $env:PGPORT='54329'; npm run dev`. Antes, `financore_dev` necesita la migración 0002 (pendiente; requiere autorización explícita).

- Ajustes aprobados para B1.1 a B1.5 (transacciones compartidas, fencing con generación, secuencia de idempotencia): ver `docs/ARCHITECTURE.md` §8.2.

### Pendientes para B1 (persistencia PostgreSQL)
- Restricciones transaccionales: unicidad de cita activa por solicitud, arrendamiento y transiciones atómicas.
- **B2 no debe desplegarse de forma aislada** antes de contar con sincronización real y periódica y persistencia.

### Pendientes de Fase B (obligatorios antes de un piloto con Google real)
1. ~~Conexión `ACTIVE` obligatoria~~ — **hecho en B2** (con primera sincronización exitosa y antigüedad máxima).
2. ~~Rotación de claves HMAC~~ — **hecho en B2** (`keyId`, llavero, migración de heredados y control de retiro). Falta guardar las claves en Secret Manager (B5/B6).
3. **Persistencia transaccional:** la unicidad por solicitud, el arrendamiento y las transiciones atómicas deben respaldarse con transacciones o restricciones de unicidad (Firestore o PostgreSQL, aún sin decidir).
4. **Validación del formato real de Google Calendar:** el campo «Código de reserva» en `description`, el significado de `created`, el comportamiento de una reprogramación y la compatibilidad de `fields` con `syncToken`.
5. **OAuth de solo lectura:** flujo con PKCE y `state`, scope mínimo verificado, bóveda de credenciales cifradas, revocación y reautorización.
6. **Control de cuotas:** límite de llamadas por asesor, espera creciente ante 403/429, y coste de la conciliación tras un 410 (una llamada `getEvent` por cita futura ausente).
7. Decidir si un evento que falla siempre debe ir a cuarentena en lugar de bloquear la conexión.
### Detalle de lo no verificado con Google real
- Formato real de `description` con el campo «Código de reserva» (el extractor es estricto y todo lo ambiguo es `UNMATCHED`; hoy solo se conoce el formato `<b>Folio FinanCore</b>`).
- Si `created` refleja el momento de la reserva y si una reprogramación conserva el `id`.
- Scope OAuth mínimo y su clasificación para la verificación de Google.
- Que `projectEvent` use solo `created`, `updated`, `status` y los campos mínimos, y que `fields` sea compatible con `syncToken`.


- **Formatos de enlace de Google Calendar sin verificar (FA-01).** `calendar.google.com` y `calendar.app.google` son candidatos del propietario del proyecto; una búsqueda en la documentación pública de Google no confirmó el formato exacto de los enlaces de páginas de citas. Hasta probarlo con una cuenta real, la lista solo valida el hostname, no la ruta. Pendiente: crear una página de citas, copiar su enlace y ajustar `ALLOWED_BOOKING_HOSTS` (y, si procede, añadir validación de ruta).
- `platform_admin` sin alcance por asesor ni auditoría persistente más allá de `updatedAt`/`updatedBy` del último cambio; no hay historial de versiones ni control de concurrencia (gana la última escritura).
- No hay endpoint para crear o habilitar asesores; en el servidor local no existen asesores, solo en pruebas.

- Proveedor de calendario y mecanismo de evento verificable (bloquea FA-03). `MockCalendarProvider` solo simula la verificación por HMAC.
- Verificador real de identidad (Firebase) y roles/claims.
- Texto legal de la versión `'1'` del consentimiento: requiere revisión jurídica. Finalidades futuras (marketing, comunicaciones educativas) no implementadas.
- No hay `GET /v1/consents` para que el usuario liste los suyos.
- Firestore vs PostgreSQL; proveedor de correo; retención y borrado.
- `index.html` (fuera del alcance de FC-00, no modificado) incumple PRODUCT.md: muestra un score en %, envía respuestas en la URL de `/signup`, promete devoluciones del SAT y ofrece consolidación de deudas. Debe corregirse en la historia del cuestionario inicial.
- `/health` genera una advertencia de `operation-4xx-response` en el lint de OpenAPI; es aceptable.
