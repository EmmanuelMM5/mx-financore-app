export interface Config {
  authMode: 'dev';
  port: number;
  host: string;
}

/**
 * Falla de forma segura: sin `AUTH_MODE` explícito el servidor no arranca, para que el
 * verificador de desarrollo nunca quede activo por omisión. Firebase se añadirá como otro modo.
 */
export function loadConfig(env: NodeJS.ProcessEnv): Config {
  if (env.AUTH_MODE !== 'dev') {
    throw new Error(
      `AUTH_MODE inválido o ausente (${env.AUTH_MODE ?? 'sin definir'}). ` +
        "Modo soportado en FC-00: 'dev' (solo desarrollo local).",
    );
  }
  const port = Number(env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`PORT inválido: ${env.PORT}`);
  }
  return { authMode: 'dev', port, host: env.HOST ?? '127.0.0.1' };
}
