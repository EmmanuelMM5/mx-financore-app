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

## 9. Estrategia de implementación
FC-00: estructura, dominio, OpenAPI, mocks y tests. Luego FA-01/02; resolver factibilidad de FA-03 antes de notificaciones. Después FA-04–07, FA-08–10, y FA-11. PR pequeños, revisión de diffs, pruebas y aprobación antes de despliegue.

## 10. Decisiones técnicas abiertas
Proveedor de calendario del asesor piloto; mecanismo de eventos verificables; Firestore vs PostgreSQL; mecanismo de correo y límites; cómo sincronizar reserva externa con usuario/folio; políticas de retención y borrado; alcance de integración de Google Calendar/Workspace según licencias.
