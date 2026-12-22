import type { CalendarProvider } from '../providers/calendar.js';
import type { Repositories } from '../repositories.js';
import type { AuthContext } from '../shared/auth.js';
import type { Clock } from '../shared/clock.js';
import { forbidden, invalidRequest, notFound } from '../shared/errors.js';
import { isValidIanaZone } from '../shared/time.js';
import { assertOwnAdvisor } from './access.js';
import {
  BOOKING_PROVIDERS,
  type Advisor,
  type BookingConfig,
  type BookingProvider,
  type CalendarConnection,
} from './types.js';

/**
 * Hostnames exactos permitidos por proveedor. Son candidatos: los formatos oficiales de enlace
 * de Google Calendar aún no se han verificado contra una cuenta real (ver README, pendientes).
 */
export const ALLOWED_BOOKING_HOSTS: Readonly<Record<BookingProvider, readonly string[]>> = {
  GOOGLE_CALENDAR: ['calendar.google.com', 'calendar.app.google'],
};

export const MAX_BOOKING_URL_LENGTH = 2048;

const EDITABLE_FIELDS = ['provider', 'pageUrl', 'timezone', 'enabled'] as const;

/** Campos que el cliente puede enviar; el resto (updatedAt/By) los fija el servidor. */
export type BookingConfigInput = Pick<BookingConfig, 'provider' | 'pageUrl' | 'timezone' | 'enabled'>;

const isProvider = (value: unknown): value is BookingProvider =>
  typeof value === 'string' && (BOOKING_PROVIDERS as readonly string[]).includes(value);

/** Valida el enlace y devuelve su forma normalizada. Nunca hace peticiones de red. */
function parsePageUrl(raw: unknown, provider: BookingProvider): string {
  if (typeof raw !== 'string' || raw.length === 0) throw invalidRequest('pageUrl es obligatorio.');
  if (raw.length > MAX_BOOKING_URL_LENGTH) {
    throw invalidRequest(`pageUrl excede ${MAX_BOOKING_URL_LENGTH} caracteres.`);
  }
  if (/\s/.test(raw)) throw invalidRequest('pageUrl no puede contener espacios.');
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw invalidRequest('pageUrl no es una URL válida.');
  }
  if (url.protocol !== 'https:') throw invalidRequest('pageUrl debe usar HTTPS.');
  if (url.username !== '' || url.password !== '') throw invalidRequest('pageUrl no puede incluir credenciales.');
  if (url.port !== '') throw invalidRequest('pageUrl no puede especificar un puerto.');
  if (!ALLOWED_BOOKING_HOSTS[provider].includes(url.hostname)) {
    throw invalidRequest(`El host de pageUrl no está permitido para ${provider}.`);
  }
  return url.href;
}

/**
 * Validación estricta del cuerpo del PUT: exactamente los cuatro campos editables. Cualquier
 * otra propiedad se rechaza (no se aceptan tokens ni secretos), sin devolver su contenido.
 */
export function parseBookingConfigInput(body: unknown): BookingConfigInput {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw invalidRequest('Se esperaba un objeto JSON.');
  }
  const record = body as Record<string, unknown>;
  if (Object.keys(record).some((key) => !(EDITABLE_FIELDS as readonly string[]).includes(key))) {
    throw invalidRequest(`Propiedades no permitidas. Solo se aceptan: ${EDITABLE_FIELDS.join(', ')}.`);
  }
  const missing = EDITABLE_FIELDS.filter((key) => record[key] === undefined);
  if (missing.length > 0) throw invalidRequest(`Faltan campos obligatorios: ${missing.join(', ')}.`);

  const { provider, pageUrl, timezone, enabled } = record;
  if (!isProvider(provider)) {
    throw invalidRequest(`provider debe ser uno de: ${BOOKING_PROVIDERS.join(', ')}.`);
  }
  if (typeof timezone !== 'string' || !isValidIanaZone(timezone)) {
    throw invalidRequest('timezone debe ser una zona IANA válida (p. ej. America/Mexico_City).');
  }
  if (typeof enabled !== 'boolean') throw invalidRequest('enabled debe ser booleano.');
  return { provider, pageUrl: parsePageUrl(pageUrl, provider), timezone, enabled };
}

/**
 * Propietario o PLATFORM_ADMIN. Se decide antes de consultar al asesor para no revelar si un id
 * ajeno existe: cualquier otro rol (incluido `admin` genérico) o asesor recibe 403.
 */
export async function loadAdvisorForBookingConfig(
  repos: Repositories,
  auth: AuthContext,
  advisorId: string,
): Promise<Advisor> {
  const isPlatformAdmin = auth.role === 'platform_admin';
  if (!isPlatformAdmin && (auth.role !== 'advisor' || auth.advisorId !== advisorId)) throw forbidden();
  const advisor = await repos.advisors.get(advisorId);
  if (!advisor) throw notFound();
  if (!isPlatformAdmin) assertOwnAdvisor(auth, advisor);
  return advisor;
}

const sameContent = (a: BookingConfig, b: BookingConfigInput): boolean =>
  a.provider === b.provider && a.pageUrl === b.pageUrl && a.timezone === b.timezone && a.enabled === b.enabled;

/**
 * Reemplazo completo e idempotente. Repetir el mismo contenido no cambia nada, ni siquiera
 * `updatedAt`/`updatedBy`, que siempre reflejan el último cambio efectivo.
 */
export async function replaceBookingConfig(
  repos: Repositories,
  clock: Clock,
  auth: AuthContext,
  advisorId: string,
  body: unknown,
): Promise<BookingConfig> {
  const advisor = await loadAdvisorForBookingConfig(repos, auth, advisorId);
  const input = parseBookingConfigInput(body);
  if (advisor.bookingConfig && sameContent(advisor.bookingConfig, input)) return advisor.bookingConfig;

  const updated = await repos.advisors.updateBookingConfig(advisorId, {
    ...input,
    updatedAt: clock.now(),
    updatedBy: auth.userId,
  });
  if (!updated?.bookingConfig) throw notFound();
  return updated.bookingConfig;
}

export interface ConnectionLimits {
  /** Antigüedad máxima de la última sincronización exitosa para seguir ofreciendo reservas. */
  maxStalenessMs: number;
  /** Plazo para que llegue la primera sincronización; vencido solo cambia el seguimiento operativo. */
  firstSyncGraceMs: number;
}

export const DEFAULT_CONNECTION_LIMITS: ConnectionLimits = {
  maxStalenessMs: 1440 * 60_000,
  firstSyncGraceMs: 60 * 60_000,
};

/**
 * Estado interno de la conexión para decidir si se ofrecen reservas automatizadas. Nunca se
 * expone al cliente ni se registra con identificadores: solo `OK` permite reservar.
 */
export type BookingConnectionState =
  | 'OK'
  | 'MISSING'
  | 'NEEDS_REAUTH'
  | 'DISABLED'
  | 'AWAITING_FIRST_SYNC' // activa, aún sin primera sincronización exitosa; dentro del plazo de seguimiento
  | 'FIRST_SYNC_OVERDUE' // igual, pero el plazo venció: requiere atención operativa
  | 'STALE'; // la última sincronización exitosa es demasiado antigua

/** Única fuente de verdad: la usan la vista de clientes y la emisión de códigos de reserva. */
export function bookingConnectionState(
  connection: CalendarConnection | undefined,
  now: Date,
  limits: ConnectionLimits,
): BookingConnectionState {
  if (!connection) return 'MISSING';
  if (connection.status === 'NEEDS_REAUTH') return 'NEEDS_REAUTH';
  if (connection.status !== 'ACTIVE') return 'DISABLED';
  if (connection.lastSuccessAt === null) {
    return now.getTime() - connection.connectedAt.getTime() > limits.firstSyncGraceMs ? 'FIRST_SYNC_OVERDUE' : 'AWAITING_FIRST_SYNC';
  }
  return now.getTime() - connection.lastSuccessAt.getTime() > limits.maxStalenessMs ? 'STALE' : 'OK';
}

export const isBookingConnectionOperational = (
  connection: CalendarConnection | undefined,
  now: Date,
  limits: ConnectionLimits,
): boolean => bookingConnectionState(connection, now, limits) === 'OK';

/** Vista completa para propietario o PLATFORM_ADMIN. */
export function toBookingConfigResponse(config: BookingConfig) {
  return {
    provider: config.provider,
    pageUrl: config.pageUrl,
    timezone: config.timezone,
    enabled: config.enabled,
    updatedAt: config.updatedAt.toISOString(),
    updatedBy: config.updatedBy,
  };
}

/**
 * Vista para clientes: lista cerrada de campos. `available` solo indica que la configuración
 * está habilitada y el asesor activo; no significa que existan horarios libres.
 */
export function toClientBookingView(
  advisor: Advisor,
  calendar: CalendarProvider,
  connection: CalendarConnection | undefined,
  now: Date,
  limits: ConnectionLimits,
) {
  const config = advisor.bookingConfig;
  // Sin una conexión operativa no se ofrece la ruta automatizada. La respuesta es la misma para
  // cualquier causa: el cliente no sabe si falta la conexión, requiere reautorización o está atrasada.
  if (advisor.status !== 'ACTIVE' || !config?.enabled || !isBookingConnectionOperational(connection, now, limits)) {
    return { advisorId: advisor.id, available: false, provider: null, bookingPageUrl: null, timezone: null };
  }
  return {
    advisorId: advisor.id,
    available: true,
    provider: config.provider,
    bookingPageUrl: calendar.getBookingPage({ advisorId: advisor.id, bookingPageUrl: config.pageUrl }),
    timezone: config.timezone,
  };
}
