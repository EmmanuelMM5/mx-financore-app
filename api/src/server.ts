import type { Config } from './config.js';
import { buildApp } from './app.js';
import { MockCalendarProvider } from './providers/mocks.js';
import { createRuntime } from './runtime.js';
import { DevTokenVerifier } from './shared/auth.js';
import { systemClock } from './shared/clock.js';
import { createShutdown, registerShutdownSignals } from './shutdown.js';

export interface ServerEnv {
  proc?: { platform: string; on(signal: string, listener: () => void): unknown };
  exit?: (code: number) => void;
  log?: (message: string) => void;
  warn?: (message: string) => void;
}

/**
 * Arranque completo (FA-03 B1.4). Orden fijo: `createRuntime` (persistencia + TODAS las verificaciones)
 * → `buildApp` → señales → `listen`. Si la verificación falla, `listen` no se invoca (`createRuntime` ya
 * cierra el pool que abrió); si `listen` falla, se cierra el runtime.
 */
export async function startServer(config: Config, env: ServerEnv = {}): Promise<void> {
  const log = env.log ?? ((m: string) => console.log(m));
  const runtime = await createRuntime(config);
  for (const warning of runtime.warnings) (env.warn ?? ((m: string) => console.warn(m)))(warning);

  // Sin datos sembrados ni tokens fijos: solo /health y rechazo de toda operación autenticada hasta
  // que exista un verificador real (Firebase). El secreto del webhook no tiene valor por omisión.
  const app = buildApp({
    repos: runtime.repos,
    clock: systemClock,
    verifier: new DevTokenVerifier({}),
    calendar: new MockCalendarProvider(config.calendarWebhookSecret),
    logStream: process.stdout,
    bookingTokens: { keyring: config.bookingTokenKeyring, ttlMs: config.bookingTokenTtlHours * 3_600_000 },
    connectionLimits: config.connectionLimits,
  });

  const shutdown = createShutdown({
    closeApp: () => app.close(),
    closeRuntime: () => runtime.close(),
    exit: env.exit ?? ((code) => process.exit(code)),
    log,
  });
  registerShutdownSignals(env.proc ?? process, shutdown);

  try {
    await app.listen({ port: config.port, host: config.host });
  } catch (error) {
    await runtime.close().catch(() => undefined);
    throw error;
  }
  log(`API escuchando en http://${config.host}:${config.port}`);
}
