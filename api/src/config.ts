export interface Config {
  authMode: 'dev';
  port: number;
  host: string;
  /** null = integración de calendario desactivada: no debe registrarse ninguna ruta de webhook. */
  calendarWebhookSecret: string | null;
  /** null = emisión de bookingToken desactivada (sin valor por omisión). */
  bookingTokenHmacKey: string | null;
  bookingTokenTtlHours: number;
}

export const MIN_WEBHOOK_SECRET_LENGTH = 32;
export const DEFAULT_BOOKING_TOKEN_TTL_HOURS = 72;
export const MAX_BOOKING_TOKEN_TTL_HOURS = 720;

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
    port,
    host: env.HOST ?? '127.0.0.1',
    calendarWebhookSecret: parseOptionalSecret(env, 'CALENDAR_WEBHOOK_SECRET'),
    bookingTokenHmacKey: parseOptionalSecret(env, 'BOOKING_TOKEN_HMAC_KEY'),
    bookingTokenTtlHours: parseBookingTokenTtlHours(env),
  };
}
