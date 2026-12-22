import type { Repositories } from '../repositories.js';
import type { Clock } from '../shared/clock.js';
import { conflict, forbidden, invalidRequest, notFound } from '../shared/errors.js';
import { IDEMPOTENCY_KEY_PATTERN, newFolio, newId } from '../shared/ids.js';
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
 * La repetición y el duplicado se resuelven de forma atómica en el repositorio, porque dos
 * peticiones simultáneas pasarían ambas una comprobación previa.
 */
export async function createConsultationRequest(
  repos: Repositories,
  clock: Clock,
  input: CreateRequestInput,
): Promise<{ request: ConsultationRequest; created: boolean }> {
  if (!IDEMPOTENCY_KEY_PATTERN.test(input.idempotencyKey)) {
    throw invalidRequest('Idempotency-Key inválida: 1 a 128 caracteres entre letras, números y . _ : -');
  }

  const replay = await repos.requests.findByIdempotencyKey(input.userId, input.idempotencyKey);
  if (replay) return { request: replay, created: false };

  const advisor = await repos.advisors.get(input.advisorId);
  if (!advisor || advisor.status !== 'ACTIVE') throw notFound('Asesor no disponible.');

  const consent = (await repos.consents.get(input.consentId)) ?? null;
  if (consent?.userId !== input.userId || !hasActiveConsent(consent, input.advisorId, clock.now())) {
    throw forbidden('Se requiere consentimiento vigente para compartir datos con este asesor.');
  }

  const result = await repos.requests.create(
    {
      id: newId(),
      opaqueFolio: newFolio(),
      userId: input.userId,
      advisorId: input.advisorId,
      source: input.source,
      status: 'REQUESTED',
      consentId: input.consentId,
      createdAt: clock.now(),
    },
    input.idempotencyKey,
  );
  if (result.kind === 'active-duplicate') throw conflict('Ya existe una solicitud activa con este asesor.');
  return { request: result.request, created: result.kind === 'created' };
}
