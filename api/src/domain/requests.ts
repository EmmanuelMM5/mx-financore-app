import { conflict, forbidden, invalidRequest, notFound } from '../shared/errors.js';
import type { Clock } from '../shared/clock.js';
import { newFolio, newId } from '../shared/ids.js';
import type { InMemoryStore } from '../store.js';
import { hasActiveConsent } from './access.js';
import type { ConsultationRequest } from './types.js';

export interface CreateRequestInput {
  userId: string;
  advisorId: string;
  consentId: string;
  source: string;
  idempotencyKey: string;
}

/**
 * Crea una solicitud de asesoría. Exige consentimiento vigente del mismo usuario hacia el
 * asesor, es idempotente por (usuario, clave) y evita duplicados activos por usuario+asesor.
 */
export function createConsultationRequest(
  store: InMemoryStore,
  clock: Clock,
  input: CreateRequestInput,
): { request: ConsultationRequest; created: boolean } {
  if (!input.idempotencyKey) throw invalidRequest('Falta Idempotency-Key.');

  const idemKey = `${input.userId}:${input.idempotencyKey}`;
  const existingId = store.idempotency.get(idemKey);
  const existing = existingId ? store.requests.get(existingId) : undefined;
  if (existing) return { request: existing, created: false };

  const advisor = store.advisors.get(input.advisorId);
  if (!advisor || advisor.status !== 'ACTIVE') throw notFound('Asesor no disponible.');

  const consent = store.consents.get(input.consentId) ?? null;
  if (consent?.userId !== input.userId || !hasActiveConsent(consent, input.advisorId, clock.now())) {
    throw forbidden('Se requiere consentimiento vigente para compartir datos con este asesor.');
  }

  for (const other of store.requests.values()) {
    if (
      other.userId === input.userId &&
      other.advisorId === input.advisorId &&
      other.status !== 'CLOSED'
    ) {
      throw conflict('Ya existe una solicitud activa con este asesor.');
    }
  }

  const request: ConsultationRequest = {
    id: newId(),
    opaqueFolio: newFolio(),
    userId: input.userId,
    advisorId: input.advisorId,
    source: input.source,
    status: 'REQUESTED',
    consentId: input.consentId,
  };
  store.requests.set(request.id, request);
  store.idempotency.set(idemKey, request.id);
  return { request, created: true };
}
