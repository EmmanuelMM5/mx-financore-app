import type { Repositories } from '../repositories.js';
import { requireUser, type AuthContext } from '../shared/auth.js';
import type { Clock } from '../shared/clock.js';
import { invalidRequest, notFound, outdatedConsentVersion } from '../shared/errors.js';
import { newId } from '../shared/ids.js';
import { CONSENT_SCOPES, type Consent, type ConsentScope, type ConsultationRequest } from './types.js';

/**
 * Versión vigente del texto de consentimiento por finalidad. El texto legal aún requiere
 * revisión jurídica (docs/PRODUCT.md §8); aquí solo se controla qué versión acepta el usuario.
 */
export const CURRENT_CONSENT_VERSION = { SHARE_WITH_ADVISOR: '1' } as const;

/** Entrada ya validada. Una finalidad nueva añade su variante aquí y su caso en `parseConsentInput`. */
export type ConsentInput = {
  type: 'SHARE_WITH_ADVISOR';
  version: string;
  advisorId: string;
  scope: ConsentScope[];
};

const isScope = (value: unknown): value is ConsentScope =>
  typeof value === 'string' && (CONSENT_SCOPES as readonly string[]).includes(value);

/** Validación condicional por `type`. Un tipo no soportado es un 400, nunca un valor por omisión. */
export function parseConsentInput(body: unknown): ConsentInput {
  if (typeof body !== 'object' || body === null) throw invalidRequest('Se esperaba un objeto JSON.');
  const { type, version, advisorId, scope } = body as Record<string, unknown>;

  switch (type) {
    case 'SHARE_WITH_ADVISOR': {
      if (typeof version !== 'string' || version === '') throw invalidRequest('Falta version.');
      if (typeof advisorId !== 'string' || advisorId === '') throw invalidRequest('Falta advisorId.');
      if (!Array.isArray(scope) || scope.length === 0 || !scope.every(isScope)) {
        throw invalidRequest(`scope debe ser una lista no vacía de: ${CONSENT_SCOPES.join(', ')}.`);
      }
      if (new Set(scope).size !== scope.length) throw invalidRequest('scope contiene valores repetidos.');
      return { type, version, advisorId, scope };
    }
    default:
      throw invalidRequest('type no soportado. Valores aceptados: SHARE_WITH_ADVISOR.');
  }
}

/**
 * Otorga un consentimiento para el usuario autenticado. El usuario nunca viene en el cuerpo:
 * siempre se toma del token, así nadie otorga en nombre de otro.
 */
export async function grantConsent(
  repos: Repositories,
  clock: Clock,
  auth: AuthContext,
  body: unknown,
): Promise<{ consent: Consent; created: boolean }> {
  const user = requireUser(auth);
  const input = parseConsentInput(body);

  if (input.version !== CURRENT_CONSENT_VERSION[input.type]) {
    throw outdatedConsentVersion(CURRENT_CONSENT_VERSION[input.type]);
  }
  const advisor = await repos.advisors.get(input.advisorId);
  if (!advisor || advisor.status !== 'ACTIVE') throw notFound('Asesor no disponible.');

  const now = clock.now();
  const { consent, outcome } = await repos.consents.grantShare(
    {
      id: newId(),
      type: input.type,
      userId: user.userId,
      advisorId: input.advisorId,
      scope: input.scope,
      version: input.version,
      grantedAt: now,
      revokedAt: null,
      revocationReason: null,
      supersededBy: null,
    },
    now,
  );
  return { consent, created: outcome === 'created' };
}

/**
 * Revoca un consentimiento propio. Uno ajeno o inexistente responde 404 para no revelar su
 * existencia. Repetir la revocación es idempotente.
 */
export async function revokeConsent(
  repos: Repositories,
  clock: Clock,
  auth: AuthContext,
  id: string,
): Promise<Consent> {
  const user = requireUser(auth);
  const revoked = await repos.consents.revoke(id, user.userId, clock.now());
  if (!revoked) throw notFound();
  // Sin consentimiento vigente hacia ese asesor, los códigos de reserva emitidos dejan de servir.
  // Si todavía queda uno vigente (se revocó uno ya reemplazado), los códigos siguen siendo válidos.
  const stillActive = await repos.consents.findActiveShare(user.userId, revoked.advisorId, clock.now());
  if (!stillActive) await repos.bookingTokens.revokeByUserAndAdvisor(user.userId, revoked.advisorId, 'CONSENT_REVOKED');
  return revoked;
}

/**
 * Estado del consentimiento que respalda a un prospecto. Se calcula con el consentimiento
 * vigente del usuario hacia ese asesor (no con el `consentId` original), así que si el usuario
 * consiente de nuevo vuelve a ACTIVE. Los datos compartidos del prospecto (cuestionario,
 * contacto) solo pueden devolverse cuando es ACTIVE.
 */
export async function consentStatusFor(
  repos: Repositories,
  request: ConsultationRequest,
  now: Date,
): Promise<'ACTIVE' | 'REVOKED'> {
  const active = await repos.consents.findActiveShare(request.userId, request.advisorId, now);
  return active ? 'ACTIVE' : 'REVOKED';
}

export function toConsentResponse(c: Consent) {
  return {
    id: c.id,
    type: c.type,
    version: c.version,
    advisorId: c.advisorId,
    scope: c.scope,
    grantedAt: c.grantedAt.toISOString(),
    revokedAt: c.revokedAt?.toISOString() ?? null,
    revocationReason: c.revocationReason,
    supersededBy: c.supersededBy,
  };
}
