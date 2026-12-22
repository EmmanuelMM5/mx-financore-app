import type { AuthContext } from '../shared/auth.js';
import { forbidden, notFound } from '../shared/errors.js';
import type { Advisor, Consent, ConsultationRequest } from './types.js';

/** Un asesor solo opera sobre recursos de su propio advisorId y tenant. */
export function assertOwnAdvisor(auth: AuthContext, advisor: Advisor): void {
  if (auth.role !== 'advisor' || auth.advisorId !== advisor.id || auth.tenantId !== advisor.tenantId) {
    throw forbidden();
  }
}

/**
 * Una solicitud solo es visible para su asesor. Para cualquier otro asesor responde 404
 * (no 403) para no revelar que el folio existe.
 */
export function assertCanReadRequest(auth: AuthContext, request: ConsultationRequest): void {
  if (auth.role !== 'advisor' || auth.advisorId !== request.advisorId) throw notFound();
}

/** Los datos del cuestionario solo se comparten con consentimiento vigente hacia ese asesor. */
export function hasActiveConsent(consent: Consent | null, advisorId: string, now: Date): boolean {
  return (
    consent !== null &&
    consent.purpose === 'SHARE_WITH_ADVISOR' &&
    consent.advisorId === advisorId &&
    consent.grantedAt <= now &&
    (consent.revokedAt === null || consent.revokedAt > now)
  );
}
