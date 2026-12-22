import type { Advisor, Appointment, Consent, ConsultationRequest } from './domain/types.js';

/**
 * Almacén en memoria para FC-00. La base de datos (Firestore vs PostgreSQL) sigue abierta,
 * así que los servicios dependen de esta forma y no de un motor concreto.
 */
export class InMemoryStore {
  readonly advisors = new Map<string, Advisor>();
  readonly consents = new Map<string, Consent>();
  readonly requests = new Map<string, ConsultationRequest>();
  readonly appointments = new Map<string, Appointment>();
  /** Solicitudes ya creadas por clave de idempotencia (`userId:key`). */
  readonly idempotency = new Map<string, string>();
}
