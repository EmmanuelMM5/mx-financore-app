import { randomBytes, randomUUID } from 'node:crypto';

/**
 * Forma aceptada para un identificador opaco en una ruta (UUID, folio u otro id generado por el
 * servidor). Acota longitud y alfabeto: ningún dato personal cabe en un id válido de esta forma
 * salvo que el cliente lo ponga a propósito, y en ese caso se rechaza o no se repite.
 */
export const MAX_ID_LENGTH = 64;
export const OPAQUE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** `Idempotency-Key` elegido por el cliente: corto y sin caracteres libres. */
export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

/** Identificador opaco de entidad (UUID v4, no secuencial). */
export const newId = (): string => randomUUID();

// Alfabeto de 32 símbolos sin caracteres ambiguos (0/O, 1/I/L). Como 32 divide a 256,
// `byte & 31` es uniforme: 16 símbolos = 80 bits de entropía.
const FOLIO_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** Folio opaco para enlaces y mensajes. No contiene datos del usuario ni es predecible. */
export function newFolio(): string {
  const bytes = randomBytes(16);
  let folio = '';
  for (const byte of bytes) folio += FOLIO_ALPHABET[byte & 31];
  return folio;
}
