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

## Estructura

- `src/shared/`: reloj inyectable, IDs/folios opacos, errores (Problem Details), zonas IANA, autenticación.
- `src/domain/`: tipos de entidades/estados, reglas de acceso, creación de solicitudes.
- `src/providers/`: contratos `CalendarProvider` y `NotificationProvider`, más mocks.
- `src/app.ts`: rutas Fastify. `openapi/openapi.yaml`: contrato de lo implementado.

## Decisiones tomadas en FC-00

- Persistencia diferida: `InMemoryStore` hasta decidir Firestore vs PostgreSQL.
- Un asesor ajeno recibe 404 (no 403) al pedir un prospecto que no es suyo, para no revelar que existe.
- Los administradores no acceden a rutas de asesor ni a perfiles financieros.
- Solicitud: consentimiento propio, vigente y dirigido al mismo asesor; idempotente por `Idempotency-Key`; una sola solicitud activa por usuario y asesor.

## Pendiente (no resuelto en FC-00)

- Proveedor de calendario y mecanismo de evento verificable (bloquea FA-03). `MockCalendarProvider` solo simula la verificación por HMAC.
- Verificador real de identidad (Firebase) y roles/claims.
- Firestore vs PostgreSQL; proveedor de correo; retención y borrado.
- `index.html` (fuera del alcance de FC-00, no modificado) incumple PRODUCT.md: muestra un score en %, envía respuestas en la URL de `/signup`, promete devoluciones del SAT y ofrece consolidación de deudas. Debe corregirse en la historia del cuestionario inicial.
- `/health` genera una advertencia de `operation-4xx-response` en el lint de OpenAPI; es aceptable.
