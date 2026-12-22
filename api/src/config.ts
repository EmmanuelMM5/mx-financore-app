import { LEGACY_KEY_ID, type HmacKeyring } from './domain/booking-token.js';
import type { ConnectionLimits } from './domain/booking-config.js';

/**
 * Persistencia de la API. `memory` es el valor por omisión (desarrollo y pruebas sin base).
 * `postgres` es siempre explícito y apunta SOLO a financore_dev desde main.ts: el destino de
 * pruebas (financore_test) lo usan únicamente las pruebas, con esquemas temporales.
 */
export type PersistenceConfig = { kind: 'memory' } | { kind: 'postgres' };

export interface Config {
  authMode: 'dev';
  persistence: PersistenceConfig;
  port: number;
  host: string;
  /** null = integración de calendario desactivada: no debe registrarse ninguna ruta de webhook. */
  calendarWebhookSecret: string | null;
  /** null = emisión de bookingToken desactivada (sin valor por omisión). */
  bookingTokenKeyring: HmacKeyring | null;
  bookingTokenTtlHours: number;
  connectionLimits: ConnectionLimits;
}

export const MIN_WEBHOOK_SECRET_LENGTH = 32;
export const DEFAULT_BOOKING_TOKEN_TTL_HOURS = 72;
export const MAX_BOOKING_TOKEN_TTL_HOURS = 720;

/** Entero acotado. El error nombra la variable y el rango, nunca el valor recibido. */
function parseBoundedInt(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!/^\d{1,6}$/.test(raw) || n < min || n > max) throw new Error(`${name} debe ser un entero entre ${min} y ${max}.`);
  return n;
}

export function parseConnectionLimits(env: NodeJS.ProcessEnv): ConnectionLimits {
  return {
    maxStalenessMs: parseBoundedInt(env, 'CALENDAR_MAX_STALENESS_MINUTES', 1440, 15, 10080) * 60_000,
    firstSyncGraceMs: parseBoundedInt(env, 'CALENDAR_FIRST_SYNC_GRACE_MINUTES', 60, 5, 1440) * 60_000,
  };
}

const KEY_ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
const MAX_KEYS = 8;

/**
 * Llavero HMAC de los códigos de reserva.
 * - BOOKING_TOKEN_HMAC_KEY (compatibilidad): una sola clave, versión k1.
 * - BOOKING_TOKEN_HMAC_KEYS (JSON {id: clave}) + BOOKING_TOKEN_HMAC_ACTIVE_KEY_ID: rotación.
 * Los errores nunca reproducen valores de las claves ni del JSON.
 */
export function parseBookingTokenKeyring(env: NodeJS.ProcessEnv): HmacKeyring | null {
  const multi = env.BOOKING_TOKEN_HMAC_KEYS;
  if (multi === undefined) {
    if (env.BOOKING_TOKEN_HMAC_ACTIVE_KEY_ID !== undefined) {
      throw new Error('BOOKING_TOKEN_HMAC_ACTIVE_KEY_ID requiere BOOKING_TOKEN_HMAC_KEYS.');
    }
    const legacy = parseOptionalSecret(env, 'BOOKING_TOKEN_HMAC_KEY');
    return legacy === null ? null : { activeId: LEGACY_KEY_ID, keys: new Map([[LEGACY_KEY_ID, legacy]]) };
  }
  if (env.BOOKING_TOKEN_HMAC_KEY !== undefined) {
    throw new Error('Usa BOOKING_TOKEN_HMAC_KEY o BOOKING_TOKEN_HMAC_KEYS, no ambas.');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(multi);
  } catch {
    throw new Error('BOOKING_TOKEN_HMAC_KEYS debe ser un objeto JSON {id: clave}.');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('BOOKING_TOKEN_HMAC_KEYS debe ser un objeto JSON {id: clave}.');
  }
  const entries = Object.entries(parsed);
  if (entries.length < 1 || entries.length > MAX_KEYS) {
    throw new Error(`BOOKING_TOKEN_HMAC_KEYS debe contener entre 1 y ${MAX_KEYS} claves.`);
  }
  const keys = new Map<string, string>();
  for (const [id, value] of entries) {
    if (!KEY_ID_PATTERN.test(id)) throw new Error('Un identificador de clave en BOOKING_TOKEN_HMAC_KEYS no es válido.');
    if (typeof value !== 'string' || value.trim().length < MIN_WEBHOOK_SECRET_LENGTH) {
      throw new Error(`La clave '${id}' debe tener al menos ${MIN_WEBHOOK_SECRET_LENGTH} caracteres.`);
    }
    keys.set(id, value);
  }
  const activeId = env.BOOKING_TOKEN_HMAC_ACTIVE_KEY_ID;
  if (activeId === undefined || !keys.has(activeId)) {
    throw new Error('BOOKING_TOKEN_HMAC_ACTIVE_KEY_ID debe nombrar una clave de BOOKING_TOKEN_HMAC_KEYS.');
  }
  return { activeId, keys };
}

/** Caducidad configurable: entero entre 1 y 720 horas. Un valor inválido impide arrancar. */
export function parseBookingTokenTtlHours(env: NodeJS.ProcessEnv): number {
  const raw = env.BOOKING_TOKEN_TTL_HOURS;
  if (raw === undefined) return DEFAULT_BOOKING_TOKEN_TTL_HOURS;
  const hours = Number(raw);
  if (!/^\d{1,4}$/.test(raw) || hours < 1 || hours > MAX_BOOKING_TOKEN_TTL_HOURS) {
    throw new Error('BOOKING_TOKEN_TTL_HOURS debe ser un entero entre 1 y 720.');
  }
  return hours;
}

/**
 * Lee el secreto de un webhook. Ausente => null (integración desactivada, sin valor por omisión).
 * Presente pero vacío o corto => error al arrancar. El mensaje nunca incluye el valor.
 * Reutilizable por cualquier integración futura.
 */
export function parseOptionalSecret(env: NodeJS.ProcessEnv, name: string): string | null {
  const value = env[name];
  if (value === undefined) return null;
  if (value.trim().length < MIN_WEBHOOK_SECRET_LENGTH) {
    throw new Error(`${name} debe tener al menos ${MIN_WEBHOOK_SECRET_LENGTH} caracteres (o quitarse para desactivar la integración).`);
  }
  return value;
}

/** Alias histórico para integraciones con webhook. */
export const parseWebhookSecret = parseOptionalSecret;

/**
 * PERSISTENCE=memory|postgres (ausente = memory). Con postgres, PGPORT es obligatorio y
 * PERSISTENCE_TARGET, si se define, solo puede ser `dev`. Los errores nombran la variable, nunca el valor.
 */
export function parsePersistence(env: NodeJS.ProcessEnv): PersistenceConfig {
  const kind = env.PERSISTENCE ?? 'memory';
  if (kind === 'memory') return { kind };
  if (kind !== 'postgres') throw new Error("PERSISTENCE debe ser 'memory' o 'postgres'.");
  if (env.PERSISTENCE_TARGET !== undefined && env.PERSISTENCE_TARGET !== 'dev') {
    throw new Error("PERSISTENCE_TARGET solo puede ser 'dev': el destino de pruebas no se usa desde main.ts.");
  }
  const port = env.PGPORT;
  if (port === undefined || !/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
    throw new Error('PGPORT es obligatorio con PERSISTENCE=postgres y debe ser un puerto válido.');
  }
  return { kind };
}

/**
 * Falla de forma segura: sin `AUTH_MODE` explícito el servidor no arranca, para que el
 * verificador de desarrollo nunca quede activo por omisión. Firebase se añadirá como otro modo.
 */
export function loadConfig(env: NodeJS.ProcessEnv): Config {
  if (env.AUTH_MODE !== 'dev') {
    throw new Error("AUTH_MODE inválido o ausente. Modo soportado: 'dev' (solo desarrollo local).");
  }
  const port = Number(env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('PORT inválido.');
  }
  return {
    authMode: 'dev',
    persistence: parsePersistence(env),
    port,
    host: env.HOST ?? '127.0.0.1',
    calendarWebhookSecret: parseOptionalSecret(env, 'CALENDAR_WEBHOOK_SECRET'),
    bookingTokenKeyring: parseBookingTokenKeyring(env),
    bookingTokenTtlHours: parseBookingTokenTtlHours(env),
    connectionLimits: parseConnectionLimits(env),
  };
}
