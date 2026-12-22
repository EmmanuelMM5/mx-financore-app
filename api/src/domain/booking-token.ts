import { createHmac, randomBytes } from 'node:crypto';
import type { Repositories } from '../repositories.js';
import { requireUser, type AuthContext } from '../shared/auth.js';
import type { Clock } from '../shared/clock.js';
import { bookingUnavailable, featureDisabled, notFound } from '../shared/errors.js';
import { newId } from '../shared/ids.js';
import { OPEN_REQUEST_STATUSES, type BookingToken } from './types.js';

// Alfabeto Crockford base32 (sin I, L, O, U). 26 símbolos x 5 bits = 130 bits >= 128 bits.
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const CODE_LENGTH = 26;
// 128 bits en 26 símbolos: el primer símbolo solo lleva los 3 bits altos (0 a 7).
const CODE_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

/** Tolerancia entre el reloj de FinanCore y el de Google al comparar emisión y creación. */
export const CLOCK_SKEW_MS = 5 * 60 * 1000;

export interface BookingTokenSettings {
  /** null = emisión desactivada (sin valor por omisión). */
  hmacKey: string | null;
  ttlMs: number;
}

/** 128 bits de un generador criptográfico, codificados en 26 símbolos. */
export function generateBookingCode(): string {
  const bytes = randomBytes(16);
  let value = BigInt(`0x${bytes.toString('hex')}`);
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i++) {
    code = ALPHABET[Number(value & 31n)] + code;
    value >>= 5n;
  }
  return code;
}

/** Forma que se muestra al usuario: grupos de cuatro separados por guiones. */
export function formatBookingCode(code: string): string {
  return code.match(/.{1,4}/g)?.join('-') ?? code;
}

/**
 * Normaliza lo que teclea una persona: sin espacios ni guiones, mayúsculas y las confusiones
 * habituales (O/0, I/L/1). Devuelve `null` si no tiene la forma exacta de un código.
 */
export function normalizeBookingCode(raw: string): string | null {
  const cleaned = raw
    .replace(/[\s-]/g, '')
    .toUpperCase()
    .replace(/[IL]/g, '1')
    .replace(/O/g, '0');
  return CODE_PATTERN.test(cleaned) ? cleaned : null;
}

/** Lo único que se guarda del código. Con clave del servidor: una filtración no permite recalcularlo. */
export function hashBookingCode(normalizedCode: string, hmacKey: string): string {
  return createHmac('sha256', hmacKey).update(normalizedCode).digest('hex');
}

/**
 * Emite un código de reserva para una solicitud propia. Todas las causas que impiden la
 * emisión responden lo mismo (409), sin revelar cuál fue. Reemitir revoca el código anterior.
 * El valor solo se devuelve aquí, una vez.
 */
export async function issueBookingToken(
  repos: Repositories,
  clock: Clock,
  settings: BookingTokenSettings,
  auth: AuthContext,
  requestId: string,
): Promise<{ bookingToken: string; expiresAt: string }> {
  const user = requireUser(auth);
  if (settings.hmacKey === null) throw featureDisabled();

  const request = await repos.requests.get(requestId);
  if (!request || request.userId !== user.userId) throw notFound();

  const now = clock.now();
  const [advisor, connection, consent] = await Promise.all([
    repos.advisors.get(request.advisorId),
    repos.connections.get(request.advisorId),
    repos.consents.findActiveShare(user.userId, request.advisorId, now),
  ]);
  const bookable =
    OPEN_REQUEST_STATUSES.includes(request.status) &&
    advisor?.status === 'ACTIVE' &&
    advisor.bookingConfig?.enabled === true &&
    connection?.status === 'ACTIVE' &&
    consent !== undefined;
  if (!bookable) throw bookingUnavailable();

  const code = generateBookingCode();
  const token: BookingToken = {
    id: newId(),
    requestId: request.id,
    userId: user.userId,
    advisorId: request.advisorId,
    hash: hashBookingCode(code, settings.hmacKey),
    status: 'ACTIVE',
    revokedReason: null,
    issuedAt: now,
    expiresAt: new Date(now.getTime() + settings.ttlMs),
    linkedAt: null,
  };
  await repos.bookingTokens.issue(token, now);
  return { bookingToken: formatBookingCode(code), expiresAt: token.expiresAt.toISOString() };
}
