import { describe, expect, it } from 'vitest';
import { MockCalendarProvider, MockNotificationProvider } from '../src/providers/mocks.js';
import { loadConfig, parseWebhookSecret } from '../src/config.js';
import { newFolio } from '../src/shared/ids.js';
import { formatInZone, isValidIanaZone, parseInstant } from '../src/shared/time.js';
import { TEST_WEBHOOK_SECRET } from './helpers.js';

describe('MockCalendarProvider', () => {
  const calendar = new MockCalendarProvider(TEST_WEBHOOK_SECRET);

  it('con el secreto desactivado (null) rechaza todo webhook y no puede firmar', () => {
    const off = new MockCalendarProvider(null);
    const body = '{}';
    expect(off.verifyWebhook({ 'x-signature': calendar.sign(body) }, body)).toBe(false);
    expect(() => off.sign(body)).toThrow();
  });

  it('rechaza construirse con un secreto corto o vacío', () => {
    expect(() => new MockCalendarProvider('corto')).toThrow();
    expect(() => new MockCalendarProvider('')).toThrow();
    expect(() => new MockCalendarProvider(' '.repeat(40))).toThrow();
  });

  it('acepta una firma válida y rechaza ausente o alterada', () => {
    const body = JSON.stringify({ providerBookingId: 'b1' });
    expect(calendar.verifyWebhook({ 'x-signature': calendar.sign(body) }, body)).toBe(true);
    expect(calendar.verifyWebhook({}, body)).toBe(false);
    expect(calendar.verifyWebhook({ 'x-signature': calendar.sign(body) }, body + ' ')).toBe(false);
    expect(calendar.verifyWebhook({ 'x-signature': 'abc' }, body)).toBe(false);
  });

  it('un enlace abierto sin reserva del proveedor no produce reserva verificada', async () => {
    expect(await calendar.verifyBooking({ providerBookingId: 'inexistente' })).toBeNull();
    expect(await calendar.verifyBooking(null)).toBeNull();
    expect(await calendar.verifyBooking({})).toBeNull();
  });
});

describe('MockNotificationProvider', () => {
  const ctx = { advisorName: 'Asesor' };

  it('no reenvía con la misma idempotencyKey', async () => {
    const mail = new MockNotificationProvider();
    const a = await mail.send('APPOINTMENT_CONFIRMATION', 'x@example.com', ctx, 'k1');
    const b = await mail.send('APPOINTMENT_CONFIRMATION', 'x@example.com', ctx, 'k1');
    expect(a.deduplicated).toBe(false);
    expect(b.deduplicated).toBe(true);
    expect(mail.sent).toHaveLength(1);
  });

  it('un fallo devuelve FAILED sin lanzar y permite reintentar con la misma clave', async () => {
    const mail = new MockNotificationProvider();
    mail.failNext = true;
    expect((await mail.send('APPOINTMENT_REMINDER', 'x@example.com', ctx, 'k1')).status).toBe('FAILED');
    expect((await mail.send('APPOINTMENT_REMINDER', 'x@example.com', ctx, 'k1')).status).toBe('SENT');
    expect(mail.sent).toHaveLength(1);
  });
});

describe('zonas horarias', () => {
  it('valida zonas IANA y rechaza abreviaturas o basura', () => {
    expect(isValidIanaZone('America/Mexico_City')).toBe(true);
    expect(isValidIanaZone('UTC')).toBe(true);
    expect(isValidIanaZone('CST')).toBe(false);
    expect(isValidIanaZone('No/Existe')).toBe(false);
  });

  it('exige zona explícita al parsear instantes', () => {
    expect(() => parseInstant('2027-03-13T15:00:00')).toThrow();
    expect(parseInstant('2027-03-13T15:00:00Z').toISOString()).toBe('2027-03-13T15:00:00.000Z');
    expect(parseInstant('2027-03-13T09:00:00-06:00').toISOString()).toBe('2027-03-13T15:00:00.000Z');
  });

  it('la misma hora UTC se muestra distinta tras el cambio de horario de EE. UU., no en México', () => {
    // México (Ciudad de México) no tiene horario de verano desde 2022: siempre UTC-6.
    expect(formatInZone(new Date('2027-03-13T15:00:00Z'), 'America/Mexico_City')).toBe('2027-03-13 09:00');
    expect(formatInZone(new Date('2027-07-13T15:00:00Z'), 'America/Mexico_City')).toBe('2027-07-13 09:00');
    // Una zona con DST sí cambia de offset entre marzo y julio.
    expect(formatInZone(new Date('2027-01-13T15:00:00Z'), 'America/New_York')).toBe('2027-01-13 10:00');
    expect(formatInZone(new Date('2027-07-13T15:00:00Z'), 'America/New_York')).toBe('2027-07-13 11:00');
  });
});

describe('folios y configuración', () => {
  it('los folios son únicos y sin caracteres ambiguos', () => {
    const folios = new Set(Array.from({ length: 500 }, newFolio));
    expect(folios.size).toBe(500);
    for (const f of folios) expect(f).toMatch(/^[0-9A-HJKMNP-TV-Z]{16}$/);
  });

  it('el servidor no arranca sin AUTH_MODE explícito', () => {
    expect(() => loadConfig({})).toThrow(/AUTH_MODE/);
    expect(() => loadConfig({ AUTH_MODE: 'none' })).toThrow(/AUTH_MODE/);
    expect(loadConfig({ AUTH_MODE: 'dev' }).port).toBe(3000);
  });

  describe('secreto de webhook', () => {
    it('ausente => null (integración desactivada), sin valor por omisión', () => {
      expect(parseWebhookSecret({}, 'X')).toBeNull();
      expect(loadConfig({ AUTH_MODE: 'dev' }).calendarWebhookSecret).toBeNull();
    });

    it('presente pero corto, vacío o solo espacios => error que no revela el valor', () => {
      for (const bad of ['corto', '', ' '.repeat(40)]) {
        expect(() => parseWebhookSecret({ X: bad }, 'X')).toThrow(/X debe tener al menos 32/);
      }
      let message = '';
      try {
        parseWebhookSecret({ X: 'valor-secreto-corto' }, 'X');
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).not.toBe('');
      expect(message).not.toContain('valor-secreto-corto');
    });

    it('presente y suficientemente largo => se acepta', () => {
      expect(parseWebhookSecret({ X: TEST_WEBHOOK_SECRET }, 'X')).toBe(TEST_WEBHOOK_SECRET);
      expect(
        loadConfig({ AUTH_MODE: 'dev', CALENDAR_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET }).calendarWebhookSecret,
      ).toBe(TEST_WEBHOOK_SECRET);
    });

    it('un secreto inválido impide arrancar', () => {
      expect(() => loadConfig({ AUTH_MODE: 'dev', CALENDAR_WEBHOOK_SECRET: 'corto' })).toThrow(/CALENDAR_WEBHOOK_SECRET/);
    });
  });
});
