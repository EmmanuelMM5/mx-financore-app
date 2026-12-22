import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MigrationError } from '../src/db/errors.js';
import { startupMessage } from '../src/runtime.js';
import { createShutdown, DEFAULT_SHUTDOWN_TIMEOUT_MS, registerShutdownSignals } from '../src/shutdown.js';

const SENTINEL = 'S3NT1NEL-NO-DEBE-APARECER';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function harness(opts: { closeApp?: () => Promise<unknown>; closeRuntime?: () => Promise<unknown> } = {}) {
  const events: string[] = [];
  const exits: number[] = [];
  const logs: string[] = [];
  const shutdown = createShutdown({
    closeApp: opts.closeApp ?? (async () => void events.push('app.close')),
    closeRuntime: opts.closeRuntime ?? (async () => void events.push('pool.end')),
    exit: (code) => void exits.push(code),
    log: (m) => void logs.push(m),
  });
  return { shutdown, events, exits, logs };
}

describe('cierre ordenado (D7)', () => {
  it('el límite inicial es de 10 segundos', () => {
    expect(DEFAULT_SHUTDOWN_TIMEOUT_MS).toBe(10_000);
  });

  it('app.close ANTES de pool.end, y salida 0', async () => {
    const h = harness();
    await h.shutdown('SIGTERM');
    expect(h.events).toEqual(['app.close', 'pool.end']);
    expect(h.exits).toEqual([0]);
  });

  it('pool.end no empieza hasta que app.close termina (las peticiones en vuelo acaban primero)', async () => {
    let release!: () => void;
    const h = harness({ closeApp: () => new Promise<void>((r) => (release = r)) });
    const done = h.shutdown('SIGINT');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.events).toEqual([]); // el pool sigue abierto
    release();
    await done;
    expect(h.events).toEqual(['pool.end']);
    expect(h.exits).toEqual([0]);
  });

  it('si app.close falla, igualmente se cierra el pool y se sale con 1, sin registrar el mensaje', async () => {
    const h = harness({
      closeApp: async () => {
        throw new Error(SENTINEL);
      },
    });
    await h.shutdown('SIGTERM');
    expect(h.events).toEqual(['pool.end']);
    expect(h.exits).toEqual([1]);
    expect(h.logs.join('\n')).not.toContain(SENTINEL);
  });

  it('si pool.end falla, sale con 1', async () => {
    const h = harness({
      closeRuntime: async () => {
        throw new Error(SENTINEL);
      },
    });
    await h.shutdown('SIGTERM');
    expect(h.exits).toEqual([1]);
    expect(h.logs.join('\n')).not.toContain(SENTINEL);
  });

  it('pasado el límite sale con 1 aunque el cierre no termine (las transacciones abiertas se revierten solas)', async () => {
    const h = harness({ closeApp: () => new Promise<void>(() => undefined) });
    void h.shutdown('SIGTERM');
    await vi.advanceTimersByTimeAsync(9_999);
    expect(h.exits).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.exits).toEqual([1]);
    expect(h.events).toEqual([]); // pool.end nunca se adelantó a app.close
  });

  it('una segunda señal fuerza la salida inmediata, y una tercera no repite el cierre', async () => {
    const h = harness({ closeApp: () => new Promise<void>(() => undefined) });
    void h.shutdown('SIGINT');
    await h.shutdown('SIGINT');
    expect(h.exits).toEqual([1]);
    expect(h.events).toEqual([]);
  });

  it('un cierre que termina a tiempo cancela el temporizador (no hay salida tardía con 1)', async () => {
    const h = harness();
    await h.shutdown('SIGTERM');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.exits).toEqual([0]);
  });
});

describe('registro de señales', () => {
  const source = (platform: string) => {
    const registered = new Map<string, () => void>();
    return { registered, proc: { platform, on: (s: string, fn: () => void) => void registered.set(s, fn) } };
  };

  it('SIGTERM y SIGINT siempre; SIGBREAK solo en Windows', () => {
    const win = source('win32');
    expect(registerShutdownSignals(win.proc, async () => undefined)).toEqual(['SIGTERM', 'SIGINT', 'SIGBREAK']);
    const linux = source('linux');
    expect(registerShutdownSignals(linux.proc, async () => undefined)).toEqual(['SIGTERM', 'SIGINT']);
    expect([...linux.registered.keys()]).not.toContain('SIGBREAK');
  });

  it('cada señal llama al manejador con su nombre', () => {
    const calls: string[] = [];
    const s = source('win32');
    registerShutdownSignals(s.proc, async (signal) => void calls.push(signal));
    s.registered.get('SIGBREAK')?.();
    s.registered.get('SIGTERM')?.();
    expect(calls).toEqual(['SIGBREAK', 'SIGTERM']);
  });
});

describe('startupMessage (salida de errores de arranque)', () => {
  it('MigrationError: su mensaje constante', () => {
    expect(startupMessage(new MigrationError('X', 'Mensaje constante.'))).toBe('Mensaje constante.');
  });

  it('un error con código de sistema se reduce al código, sin el mensaje', () => {
    const error = Object.assign(new Error(`listen EADDRINUSE ${SENTINEL}`), { code: 'EADDRINUSE' });
    const message = startupMessage(error);
    expect(message).toBe('Error de arranque (EADDRINUSE).');
    expect(message).not.toContain(SENTINEL);
  });

  it('un error de configuración (Error simple) conserva su mensaje constante; cualquier otra clase, solo su nombre', () => {
    expect(startupMessage(new Error('PGPORT es obligatorio.'))).toBe('PGPORT es obligatorio.');
    const message = startupMessage(new TypeError(SENTINEL));
    expect(message).toBe('Error de arranque (TypeError).');
    expect(startupMessage(SENTINEL)).not.toContain(SENTINEL);
  });
});
