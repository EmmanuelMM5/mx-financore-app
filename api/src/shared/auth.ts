import type { FastifyRequest } from 'fastify';
import { forbidden, unauthorized } from './errors.js';

/**
 * `admin` es un rol genérico SIN permisos especiales (reservado para administradores futuros
 * de despachos, que tendrán alcance limitado por organización). `platform_admin` es soporte de
 * FinanCore: solo gestiona la configuración de agenda, nunca datos financieros.
 */
export type Role = 'user' | 'advisor' | 'admin' | 'platform_admin';

export interface AuthContext {
  userId: string;
  role: Role;
  /** Presente solo cuando role === 'advisor'. */
  advisorId?: string;
  tenantId: string;
}

/** Punto de integración con Firebase Authentication (pendiente). */
export interface TokenVerifier {
  verify(token: string): Promise<AuthContext | null>;
}

/** Verificador SOLO para desarrollo y pruebas: tokens fijos. Nunca debe usarse en producción. */
export class DevTokenVerifier implements TokenVerifier {
  constructor(private readonly tokens: Readonly<Record<string, AuthContext>>) {}

  async verify(token: string): Promise<AuthContext | null> {
    return Object.hasOwn(this.tokens, token) ? (this.tokens[token] ?? null) : null;
  }
}

export async function authenticate(
  verifier: TokenVerifier,
  request: FastifyRequest,
): Promise<AuthContext> {
  const header = request.headers.authorization;
  const match = header ? /^Bearer (.+)$/.exec(header) : null;
  if (!match?.[1]) throw unauthorized();
  const auth = await verifier.verify(match[1]);
  if (!auth) throw unauthorized();
  return auth;
}

/** Solo el rol `user` actúa sobre sus propios datos personales (consentimientos, solicitudes). */
export function requireUser(auth: AuthContext): AuthContext {
  if (auth.role !== 'user') throw forbidden();
  return auth;
}

/** Contexto de asesor con identidad completa; cualquier otro rol (incluido admin) queda fuera. */
export function requireAdvisor(auth: AuthContext): AuthContext & { advisorId: string } {
  if (auth.role !== 'advisor' || !auth.advisorId) throw forbidden();
  return { ...auth, advisorId: auth.advisorId };
}
