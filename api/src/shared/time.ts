/** Valida un identificador de zona horaria IANA (p. ej. `America/Mexico_City`). */
export function isValidIanaZone(zone: string): boolean {
  if (!zone.includes('/') && zone !== 'UTC') return false; // rechaza abreviaturas como "CST"
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** Formatea un instante UTC en la hora local de una zona IANA, para mostrar o probar. */
export function formatInZone(instant: Date, zone: string): string {
  const parts = new Intl.DateTimeFormat('sv-SE', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(instant);
  return parts; // "2027-03-13 09:00"
}

/** Convierte una cadena ISO 8601 con zona explícita (Z u offset) a Date; lanza si no es válida. */
export function parseInstant(iso: string): Date {
  if (!/(Z|[+-]\d{2}:\d{2})$/.test(iso)) {
    throw new Error('El instante debe incluir zona explícita (Z u offset).');
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) throw new Error('Instante inválido.');
  return date;
}
