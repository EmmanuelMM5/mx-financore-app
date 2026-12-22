# MX FinanCore — BACKLOG

Estado: plan de trabajo inicial para Claude Code | Versión 0.1

## Reglas de ejecución
- Trabajar UNA tarea por iteración, primero inspeccionar repo y presentar plan/diff esperado.
- No sobrescribir `index.html` existente sin autorización. No alterar preguntas aprobadas.
- Pruebas unitarias/integración para happy path, errores, permisos y duplicados; documentar comandos y resultados reales.
- Sin desplegar ni contratar servicios sin aprobación. Cada PR debe indicar riesgos, decisiones y pasos de verificación.
- Las tareas de agenda dependen de una reserva verificable del proveedor. No asumir que abrir un enlace crea cita.

## Dependencias y prioridades
| ID | Prioridad | Depende de | Resultado |
|---|---|---|---|
| FC-00 | P0 | Ninguna | Proyecto, dominio, contratos, mocks, permisos |
| FA-01 | P0 | FC-00 | Agenda de asesor configurable |
| FA-02 | P0 | FA-01 | Página móvil de horarios publicados |
| FA-03 | P0 | FA-02, validación proveedor | Reserva verificada asociada a solicitud |
| FA-04 | P0 | FA-03 | Correo de confirmación |
| FA-05 | P0 | FC-00 | Canal preferido WhatsApp/correo |
| FA-06 | P0 | FA-03, FA-05 | Bienvenida humana y tarea |
| FA-07 | P0 | FA-03 | Confirmación expresa del cliente |
| FA-08 | P0 | FA-04, FA-07 | Recordatorios 24h/3h |
| FA-09 | P0 | FA-03, FA-08 | Cancelación y reprogramación |
| FA-10 | P0 | FA-03 | Resultado de sesión y próximos pasos |
| FA-11 | P1 | FA-07–10 | Métricas por asesor |

## FC-00 — Fundamentos
**Historia técnica:** Como desarrollador, necesito una base modular segura y testeable.
- Inspeccionar repositorio y documentar estado actual.
- Proponer estructura mínima TypeScript, API REST/OpenAPI, entidades y estados.
- Diseñar `CalendarProvider` y `NotificationProvider` con mocks.
- Diseñar control de acceso por asesor, consentimientos, zonas horarias, idempotencia.
- Preparar pruebas y entorno local. Sin APIs externas ni despliegue.
**Aceptación:** proyecto ejecuta localmente; contratos y pruebas base pasan; decisiones documentadas.

## FA-01 — Disponibilidad del asesor
**Como asesor**, configuro un proveedor y enlace de reservas.
- Configuración editable solo por asesor autorizado.
- No exponer eventos privados ni credenciales.
- Validar URL/proveedor y fallback.
**Aceptación:** el enlace correcto se muestra al asesor y usuarios autorizados; permisos probados.

## FA-02 — Horarios disponibles
**Como cliente**, veo disponibilidad publicada desde celular.
- Página/iframe o redirección compatible con proveedor; estados de carga/error.
- No mostrar eventos ocupados.
**Aceptación:** experiencia móvil y fallback verificados.

## FA-03 — Reserva vinculada a prospecto
**Fase B2 (implementada, no desplegar aislada):** exigencia de conexión operativa para reservas y emisión de códigos, umbral de antigüedad configurable y claves HMAC versionadas con migración y control de retiro. Requiere B1 (persistencia) y B6 (sincronización periódica) antes de usarse con asesores reales.
**B1.1c (C1 y C2) hecho:** `pg` 8.23.1 y `@types/pg` fijadas, `src/db/` (config, guardia, ejecutor, comando) y `migrations/0001_init.sql`; nada aplicado. **C3 a C6 pendientes de autorización** (pruebas contra `financore_test`, simulación/aplicación en `financore_dev`). **B1.1a hecho** (scripts PowerShell de PostgreSQL portable local, sin ejecutar). **B1.1b** (descarga, requiere URL y SHA-256 aprobados), **B1.1c** (migraciones, ejecutor y `pg`) y **B1.1d** (pruebas de esquema) pendientes.

**B1.2 implementado (sin confirmar):** adaptadores PostgreSQL de asesores, consentimientos y solicitudes, pool y migración `0002` (`created_at`). Pendiente: aplicar `0002` a `financore_dev` (requiere autorización), B1.3 (conexiones con generación, tokens y citas) y B1.4. Alta de asesores: capacidad futura de `PLATFORM_ADMIN`.

**B1.3 implementado (sin confirmar):** adaptadores PostgreSQL de conexiones (fencing con generación), tokens y citas; contrato completo contra memoria y PostgreSQL. Pendiente: B1.5 (`transaction(fn)`, concurrencia real) y aplicar `0002` a `financore_dev` con autorización.

**B1.4 implementado (sin confirmar):** `PERSISTENCE=postgres` explícito (solo `financore_dev`), verificación de arranque (identidad, migraciones, llavero) antes de `listen`, 503/500 sanitizados con `Retry-After`, cierre ordenado (10 s) y `db:verify` de solo lectura. No hay `db:backfill` (`key_id` ya es `NOT NULL`). Pendiente: aplicar `0002` a `financore_dev` (requiere autorización) antes de arrancar contra esa base.
**B1.0 hecho** (contrato compartido de repositorios contra memoria). **B1.1 a B1.5 pendientes:** adaptadores PostgreSQL, transacciones compartidas, fencing con generación, secuencia de idempotencia y `backfill` explícito; ver `docs/ARCHITECTURE.md` §8.2.
**Estado:** Fase A implementada con mocks (motor de sincronización, bookingToken, citas LINKED/UNMATCHED, GET /v1/advisor/appointments). **Pendiente (Fase B), ver api/README.md: conexión ACTIVE obligatoria, rotación de claves HMAC, persistencia transaccional, formato real de Google, OAuth y control de cuotas; además:** adaptador real de Google, OAuth de solo lectura, bóveda de credenciales, planificador y verificación del formato real del campo «Código de reserva».

**Como cliente registrado**, reservo sesión con asesor asignado.
- Asociar solicitud/folio con confirmación verificable del proveedor.
- Deduplicar eventos y clics; mostrar hora y zona.
- Bloquear reservas duplicadas activas por solicitud según regla acordada.
**Aceptación:** solo confirmación externa válida crea `BOOKED`; test de evento duplicado y de enlace abierto sin reserva.
**Bloqueo:** validar capacidad real de integración del proveedor antes de implementar.

## FA-04 — Correo de confirmación
**Como cliente**, recibo detalles de cita confirmada.
- Plantilla con fecha, zona, asesor, enlace de sesión y gestión.
- Sin respuestas financieras; registrar estado y reintentar de forma idempotente.
**Aceptación:** error de correo no cancela cita; no se envía dos veces ante evento repetido.

## FA-05 — Canal de bienvenida
**Como cliente**, elijo WhatsApp o correo para bienvenida humana.
- Guardar preferencia y autorización; permitir cambio.
**Aceptación:** Advisor muestra canal vigente; no asumir consentimiento de marketing.

## FA-06 — Bienvenida humana
**Como asesor**, veo tarea y plantilla editable tras reservar.
- Abrir WhatsApp o preparar correo; registro manual de contacto.
- La reserva persiste aunque la tarea esté pendiente.
**Aceptación:** no marcar como enviado por solo abrir WhatsApp; estado auditable.

## FA-07 — Confirmación de asistencia
**Como cliente**, confirmo explícitamente que asistiré.
- Enlace seguro de confirmación; opción de registrar confirmación manual del asesor.
- No confirmar no cancela.
**Aceptación:** token inválido/expirado rechazado; evento duplicado idempotente.

## FA-08 — Recordatorios
**Como cliente**, recibo recordatorios por correo.
- Propuesta inicial: 24h y 3h antes, configurable.
- Jobs idempotentes por `appointmentId` + versión + tipo.
- Cancelar jobs de citas canceladas o reemplazadas.
**Aceptación:** pruebas de UTC/zona, reprogramación y fallo de envío.

## FA-09 — Cancelación y reprogramación
**Como cliente**, modifico mi cita sin coordinación manual.
- Cambio confirmado por proveedor; conservar historial y avisar al asesor.
- Invalidar recordatorios antiguos y crear nuevos.
**Aceptación:** ninguna cita cancelada genera recordatorios; no hay duplicados ni horarios obsoletos.

## FA-10 — Resultado de sesión
**Como asesor**, marco `COMPLETED` o `NO_SHOW` y registro próximos pasos.
- Notas y auditoría por asesor; sin recomendaciones automáticas de productos.
**Aceptación:** no puede cerrar cita de otro asesor; estados coherentes.

## FA-11 — Métricas
**Como asesor**, veo reservas, confirmaciones, realizadas, ausencias, cancelaciones y reprogramaciones por periodo.
- Filtrado por asesor y fechas; no contar canceladas como no-show.
**Aceptación:** tests con fixtures y aislamiento multi-tenant.

## Historias transversales de producto a planificar separadamente
Cuestionario inicial (9 opciones aprobadas), resultado híbrido y semáforo sin porcentaje (reglas finales pendientes), precalificación de 4 preguntas, muestra pública, registro y Aprende, consentimiento, folio/asignación de asesor, chatbot guiado y enlace WhatsApp. **No están implementadas por este backlog de citas**; documentarlas y priorizarlas antes del piloto integral. No introducir preguntas extra.

## Definition of Done
- Código probado y documentado; lint/typecheck/test sin fallos.
- Criterios de aceptación reproducibles; pruebas negativas de autorización.
- Sin secretos ni datos financieros en logs, enlaces o correos.
- **Criterio transversal (docs/ARCHITECTURE.md §8.1), aplicable a toda tarea:** sin datos personales, financieros, credenciales ni respuestas de cuestionarios en URLs, logs ni mensajes de error; ids opacos; un id nunca sustituye a la autorización; pruebas de autorización, aislamiento, filtración, logs y errores; contrato OpenAPI sin query ni cookies para datos. `api/test/security-policy.test.ts` debe seguir pasando.
- **Bloqueo de piloto público:** `index.html` envía el diagnóstico en la URL (`/signup?data=`) y debe corregirse en la historia del cuestionario inicial antes de exponerlo.
- Cambios pequeños y revisados; documentación actualizada.
- Integraciones externas comprobadas en sandbox antes de producción.
