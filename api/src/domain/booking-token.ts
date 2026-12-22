import { createHmac, randomBytes } from 'node:crypto';
import type { Repositories } from '../repositories.js';
import { requireUser, type AuthContext } from '../shared/auth.js';
import type { Clock } from '../shared/clock.js';
import { bookingUnavailable, featureDisabled, notFound } from '../shared/errors.js';
import { newId } from '../shared/ids.js';
import { isBookingConnectionOperational, type ConnectionLimits } from './booking-config.js';
import { OPEN_REQUEST_STATUSES, type BookingToken } from './types.js';

// Alfabeto Crockford base32 (sin I, L, O, U). 26 símbolos x 5 bits = 130 bits >= 128 bits.
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const CODE_LENGTH = 26;
// 128 bits en 26 símbolos: el primer símbolo solo lleva los 3 bits altos (0 a 7).
const CODE_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

/** Tolerancia entre el reloj de FinanCore y el de Google al comparar emisión y creación. */
export const CLOCK_SKEW_MS = 5 * 60 * 1000;

/** Clave de los tokens anteriores al versionado. */
export const LEGACY_KEY_ID = 'k1';

/** Claves HMAC aceptadas. Se emite con `activeId`; se valida con cualquiera del llavero. */
export interface HmacKeyring {
  activeId: string;
  keys: ReadonlyMap<string, string>;
}

export interface BookingTokenSettings {
  /** null = emisión desactivada (sin valor por omisión). */
  keyring: HmacKeyring | null;
  ttlMs: number;
}

export const tokenKeyId = (token: { keyId?: string }): string => token.keyId ?? LEGACY_KEY_ID;

/**
 * Busca el token de un código dentro de un asesor probando cada clave del llavero. Solo vale si
 * el token fue emitido con la clave que produjo el hash. Un token cuya clave se retiró no se encuentra.
 */
export async function findTokenByCode(
  repos: Repositories,
  keyring: HmacKeyring,
  advisorId: string,
  code: string,
): Promise<BookingToken | undefined> {
  for (const [keyId, key] of keyring.keys) {
    const token = await repos.bookingTokens.findByHash(advisorId, hashBookingCode(code, key));
    if (token && tokenKeyId(token) === keyId) return token;
  }
  return undefined;
}

/**
 * Impide arrancar si hay tokens utilizables emitidos con una clave que ya no está en el llavero:
 * quedarían sin poder validarse. El mensaje solo nombra versiones de clave, nunca valores ni hashes.
 */
export async function assertKeyringRetainsUsableTokens(repos: Repositories, keyring: HmacKeyring, now: Date): Promise<void> {
  const usable = await repos.bookingTokens.countUsableByKeyId(now);
  const orphaned = Object.keys(usable).filter((id) => !keyring.keys.has(id));
  if (orphaned.length > 0) {
    throw new Error(
      `Hay códigos de reserva vigentes emitidos con claves retiradas del llavero (${orphaned.sort().join(', ')}). ` +
        'Conserva esas claves hasta que caduquen o se revoquen.',
    );
  }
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
  limits: ConnectionLimits,
  auth: AuthContext,
  requestId: string,
): Promise<{ bookingToken: string; expiresAt: string }> {
  const user = requireUser(auth);
  const keyring = settings.keyring;
  if (keyring === null) throw featureDisabled();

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
    isBookingConnectionOperational(connection, now, limits) &&
    consent !== undefined;
  if (!bookable) throw bookingUnavailable();

  const code = generateBookingCode();
  const token: BookingToken = {
    id: newId(),
    requestId: request.id,
    userId: user.userId,
    advisorId: request.advisorId,
    hash: hashBookingCode(code, keyring.keys.get(keyring.activeId) as string),
    keyId: keyring.activeId,
    status: 'ACTIVE',
    revokedReason: null,
    issuedAt: now,
    expiresAt: new Date(now.getTime() + settings.ttlMs),
    linkedAt: null,
  };
  await repos.bookingTokens.issue(token, now);
  return { bookingToken: formatBookingCode(code), expiresAt: token.expiresAt.toISOString() };
}
