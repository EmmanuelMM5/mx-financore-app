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
| `$env:AUTH_MODE='dev'; npm run dev` | Servidor local en `127.0.0.1:3000`. |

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

## Pendiente (no resuelto en FC-00)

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
