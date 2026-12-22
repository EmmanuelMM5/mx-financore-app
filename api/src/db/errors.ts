/** Errores de la capa de base de datos. Los mensajes son constantes: nunca llevan SQL, valores ni credenciales. */
export class MigrationError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'MigrationError';
  }
}

/** Lo mínimo que el ejecutor y la guardia necesitan de una conexión (`pg.Client` lo cumple). */
export interface Queryable {
  query(text: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

/**
 * Reduce cualquier error de `pg` a su SQLSTATE o código de sistema. El `message` original puede
 * contener nombres de objetos, valores o fragmentos de SQL, así que NUNCA se reutiliza.
 */
export function sanitizeDbError(error: unknown, context: string): MigrationError {
  if (error instanceof MigrationError) return error;
  const code = typeof error === 'object' && error !== null && 'code' in error ? (error as { code: unknown }).code : undefined;
  if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) {
    return new MigrationError('DB_ERROR', `${context}: error de base de datos (SQLSTATE ${code}).`);
  }
  if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{2,30}$/.test(code)) {
    return new MigrationError('DB_CONNECTION', `${context}: error de conexión (${code}).`);
  }
  return new MigrationError('DB_UNKNOWN', `${context}: error inesperado.`);
}
