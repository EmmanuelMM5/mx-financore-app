import { randomBytes, randomUUID } from 'node:crypto';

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
