import { describe, expect, it } from 'vitest';
import {
  formatBookingCode,
  generateBookingCode,
  hashBookingCode,
  normalizeBookingCode,
} from '../src/domain/booking-token.js';
import { loadConfig, parseBookingTokenTtlHours } from '../src/config.js';
import { bearer } from './helpers.js';
import { HMAC_KEY, syncWorld, TOKEN_PATH, TTL_MS } from './sync-helpers.js';

describe('código de reserva: formato y entropía', () => {
  it('26 símbolos Crockford (128 bits), todos distintos entre emisiones y normalizables', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 2000; i++) {
      const code = generateBookingCode();
      expect(code).toMatch(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
      expect(normalizeBookingCode(formatBookingCode(code))).toBe(code);
      seen.add(code);
    }
    expect(seen.size).toBe(2000);
  });

  it('normaliza confusiones y separadores, y rechaza lo que no es un código', () => {
    const code = generateBookingCode();
    const typed = formatBookingCode(code).toLowerCase().replace(/0/g, 'o').replace(/1/g, 'l');
    expect(normalizeBookingCode(typed)).toBe(code);
    for (const bad of ['', 'abc', code.slice(1), `${code}A`, 'Z'.repeat(26), '😀'.repeat(13)]) {
      expect(normalizeBookingCode(bad)).toBeNull();
    }
  });

  it('el HMAC depende de la clave y no es el código', () => {
    const code = generateBookingCode();
    expect(hashBookingCode(code, HMAC_KEY)).not.toBe(code);
    expect(hashBookingCode(code, HMAC_KEY)).not.toBe(hashBookingCode(code, `${HMAC_KEY}x`));
  });
});

describe('configuración de la caducidad', () => {
  it('72 h por omisión y valores fuera de rango impiden arrancar', () => {
    expect(parseBookingTokenTtlHours({})).toBe(72);
    expect(parseBookingTokenTtlHours({ BOOKING_TOKEN_TTL_HOURS: '1' })).toBe(1);
    expect(parseBookingTokenTtlHours({ BOOKING_TOKEN_TTL_HOURS: '720' })).toBe(720);
    for (const bad of ['0', '721', '-3', '1.5', 'abc', '', '12h']) {
      expect(() => parseBookingTokenTtlHours({ BOOKING_TOKEN_TTL_HOURS: bad })).toThrow();
    }
  });

  it('la clave HMAC no tiene valor por omisión y una corta impide arrancar sin repetirla', () => {
    expect(loadConfig({ AUTH_MODE: 'dev' }).bookingTokenHmacKey).toBeNull();
    let message = '';
    try {
      loadConfig({ AUTH_MODE: 'dev', BOOKING_TOKEN_HMAC_KEY: 'clave-corta' });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).not.toBe('');
    expect(message).not.toContain('clave-corta');
  });
});

describe('POST /v1/consultation-requests/{id}/booking-token', () => {
  it('401 sin token y 403 para asesor, admin genérico y platform_admin', async () => {
    const w = syncWorld();
    const req = await w.request('user-a', 'adv-1', 'k1');
    expect((await w.app.inject({ method: 'POST', url: TOKEN_PATH(req.id) })).statusCode).toBe(401);
    for (const t of ['tok-adv1', 'tok-adv2', 'tok-admin', 'tok-padmin']) {
      expect((await w.issue(t, req.id)).res.statusCode).toBe(403);
    }
  });

  it('404 idéntico para una solicitud ajena y una inexistente', async () => {
    const w = syncWorld();
    const req = await w.request('user-a', 'adv-1', 'k1');
    const foreign = await w.issue('tok-b', req.id);
    const missing = await w.issue('tok-b', 'no-existe');
    expect(foreign.res.statusCode).toBe(404);
    expect(foreign.res.body).toBe(missing.res.body);
  });

  it('201 para el dueño: valor único, no-store, sin folio ni datos del usuario', async () => {
    const w = syncWorld();
    const req = await w.request('user-a', 'adv-1', 'k1');
    const { res, code } = await w.issue('tok-a', req.id);
    expect(res.statusCode).toBe(201);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(Object.keys(res.json()).sort()).toEqual(['bookingToken', 'expiresAt']);
    expect(normalizeBookingCode(code as string)).not.toBeNull();
    expect(res.body).not.toContain(req.opaqueFolio);
    expect(res.body).not.toContain('user-a');
    expect(new Date(res.json().expiresAt).getTime()).toBe(w.now.getTime() + TTL_MS);
  });

  it('solo se guarda el HMAC: nunca el código en claro', async () => {
    const w = syncWorld();
    const req = await w.request('user-a', 'adv-1', 'k1');
    const { code } = await w.issue('tok-a', req.id);
    const stored = JSON.stringify(w.repos.bookingTokens.all());
    expect(stored).not.toContain(code as string);
    expect(stored).not.toContain(normalizeBookingCode(code as string) as string);
    expect(stored).toContain(hashBookingCode(normalizeBookingCode(code as string) as string, HMAC_KEY));
  });

  it('409 uniforme sin consentimiento, con conexión rota, reservas apagadas o solicitud cerrada', async () => {
    const bodies: string[] = [];
    const cases: [string, (w: ReturnType<typeof syncWorld>) => Promise<void> | void][] = [
      ['consentimiento revocado', (w) => void w.repos.consents.revoke('consent-user-a-adv-1', 'user-a', w.now)],
      ['NEEDS_REAUTH', (w) => void w.repos.connections.seed({ ...w.repos.connections.snapshot('adv-1'), status: 'NEEDS_REAUTH' })],
      ['DISABLED', (w) => void w.repos.connections.seed({ ...w.repos.connections.snapshot('adv-1'), status: 'DISABLED' })],
      ['sin conexión', (w) => void w.repos.connections.remove('adv-1')],
      ['reservas deshabilitadas', async (w) => void (await w.repos.advisors.updateBookingConfig('adv-1', { ...(await w.repos.advisors.get('adv-1'))!.bookingConfig!, enabled: false }))],
      ['solicitud cerrada', async (w) => void (await w.repos.requests.transition('req-k1', ['REQUESTED'], 'CLOSED'))],
    ];
    for (const [label, mutate] of cases) {
      const w = syncWorld();
      const req = await w.request('user-a', 'adv-1', 'k1');
      await mutate(w);
      const { res } = await w.issue('tok-a', req.id);
      expect(res.statusCode, label).toBe(409);
      bodies.push(res.body);
    }
    expect(new Set(bodies).size).toBe(1); // misma respuesta: no se revela la causa
  });

  it('503 si no hay clave HMAC configurada', async () => {
    const w = syncWorld({ hmacKey: null });
    const req = await w.request('user-a', 'adv-1', 'k1');
    expect((await w.issue('tok-a', req.id)).res.statusCode).toBe(503);
  });

  it('reemisión: el anterior queda REVOKED(REISSUED) y solo el nuevo vincula', async () => {
    const w = syncWorld();
    const req = await w.request('user-a', 'adv-1', 'k1');
    const first = (await w.issue('tok-a', req.id)).code as string;
    const second = (await w.issue('tok-a', req.id)).code as string;
    expect(first).not.toBe(second);
    const states = w.repos.bookingTokens.all().map((t) => [t.status, t.revokedReason]);
    expect(states).toContainEqual(['REVOKED', 'REISSUED']);
    expect(states).toContainEqual(['ACTIVE', null]);
  });

  it('id de ruta malformado: 400 sin eco', async () => {
    const w = syncWorld();
    const res = await w.app.inject({
      method: 'POST',
      url: '/v1/consultation-requests/juan.perez@correo.com/booking-token',
      headers: bearer('tok-a'),
    });
    expect(res.statusCode).toBe(400);
    expect(res.body).not.toContain('juan.perez');
  });
});
