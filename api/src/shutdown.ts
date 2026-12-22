/**
 * Cierre ordenado (FA-03 B1.4): primero se deja de aceptar peticiones y se espera a las que están en
 * vuelo (`app.close()`), después se cierra el pool (`pool.end()`). Si todo no termina dentro del límite,
 * el proceso sale con código 1: las transacciones abiertas se revierten solas en PostgreSQL al caer la
 * conexión (cada `PgExecutor.run` es BEGIN..COMMIT), así que no queda ningún cambio parcial. Una segunda
 * señal fuerza la salida inmediata.
 */
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;

export interface ShutdownDeps {
  closeApp(): Promise<unknown>;
  closeRuntime(): Promise<unknown>;
  exit(code: number): void;
  log(message: string): void;
  timeoutMs?: number;
}

export function createShutdown(deps: ShutdownDeps): (signal: string) => Promise<void> {
  let started = false;
  return async (signal: string) => {
    if (started) {
      deps.log(`Segunda señal (${signal}): salida inmediata.`);
      deps.exit(1);
      return;
    }
    started = true;
    deps.log(`Cerrando por ${signal}...`);
    const timer = setTimeout(() => {
      deps.log('Tiempo de cierre agotado: salida forzada.');
      deps.exit(1);
    }, deps.timeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS);
    timer.unref();
    let failed = false;
    try {
      await deps.closeApp();
    } catch {
      failed = true; // sin mensaje: podría contener datos
    }
    try {
      await deps.closeRuntime();
    } catch {
      failed = true;
    }
    clearTimeout(timer);
    deps.log(failed ? 'Cierre con errores.' : 'Cierre completo.');
    deps.exit(failed ? 1 : 0);
  };
}

interface SignalSource {
  platform: string;
  on(signal: string, listener: () => void): unknown;
}

/** SIGTERM y SIGINT siempre; SIGBREAK (Ctrl+Break) solo en Windows. Devuelve las señales registradas. */
export function registerShutdownSignals(proc: SignalSource, handler: (signal: string) => Promise<void>): string[] {
  const signals = proc.platform === 'win32' ? ['SIGTERM', 'SIGINT', 'SIGBREAK'] : ['SIGTERM', 'SIGINT'];
  for (const signal of signals) proc.on(signal, () => void handler(signal));
  return signals;
}
