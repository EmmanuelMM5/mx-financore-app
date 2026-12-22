export interface Config {
  authMode: 'dev';
  port: number;
  host: string;
  /** null = integración de calendario desactivada: no debe registrarse ninguna ruta de webhook. */
  calendarWebhookSecret: string | null;
}

export const MIN_WEBHOOK_SECRET_LENGTH = 32;

/**
 * Lee el secreto de un webhook. Ausente => null (integración desactivada, sin valor por omisión).
 * Presente pero vacío o corto => error al arrancar. El mensaje nunca incluye el valor.
 * Reutilizable por cualquier integración futura.
 */
export function parseWebhookSecret(env: NodeJS.ProcessEnv, name: string): string | null {
  const value = env[name];
  if (value === undefined) return null;
  if (value.trim().length < MIN_WEBHOOK_SECRET_LENGTH) {
    throw new Error(`${name} debe tener al menos ${MIN_WEBHOOK_SECRET_LENGTH} caracteres (o quitarse para desactivar la integración).`);
  }
  return value;
}

/**
 * Falla de forma segura: sin `AUTH_MODE` explícito el servidor no arranca, para que el
 * verificador de desarrollo nunca quede activo por omisión. Firebase se añadirá como otro modo.
 */
export function loadConfig(env: NodeJS.ProcessEnv): Config {
  if (env.AUTH_MODE !== 'dev') {
    throw new Error(
      `AUTH_MODE inválido o ausente (${env.AUTH_MODE ?? 'sin definir'}). ` +
        "Modo soportado: 'dev' (solo desarrollo local).",
    );
  }
  const port = Number(env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`PORT inválido: ${env.PORT}`);
  }
  return {
    authMode: 'dev',
    port,
    host: env.HOST ?? '127.0.0.1',
    calendarWebhookSecret: parseWebhookSecret(env, 'CALENDAR_WEBHOOK_SECRET'),
  };
}
