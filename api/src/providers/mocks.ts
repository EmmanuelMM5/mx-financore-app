import { createHmac, timingSafeEqual } from 'node:crypto';
import type { CalendarAdvisorRef, CalendarProvider, VerifiedBooking } from './calendar.js';
import type { NotificationProvider, NotificationTemplate, SendResult } from './notification.js';

/** Calendario simulado: acepta eventos firmados con HMAC-SHA256 y expone reservas sembradas. */
export class MockCalendarProvider implements CalendarProvider {
  readonly name = 'mock';
  private readonly bookings = new Map<string, VerifiedBooking>();

  constructor(private readonly webhookSecret: string) {}

  seed(booking: VerifiedBooking): void {
    this.bookings.set(booking.providerBookingId, booking);
  }

  sign(rawBody: string): string {
    return createHmac('sha256', this.webhookSecret).update(rawBody).digest('hex');
  }

  getBookingPage(advisor: CalendarAdvisorRef): string | null {
    return advisor.bookingPageUrl;
  }

  verifyWebhook(headers: Record<string, string | undefined>, rawBody: string): boolean {
    const given = headers['x-signature'];
    if (!given) return false;
    const expected = Buffer.from(this.sign(rawBody));
    const actual = Buffer.from(given);
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  }

  async verifyBooking(rawEvent: unknown): Promise<VerifiedBooking | null> {
    if (typeof rawEvent !== 'object' || rawEvent === null) return null;
    const id = (rawEvent as { providerBookingId?: unknown }).providerBookingId;
    return typeof id === 'string' ? this.getBooking(id) : null;
  }

  async getBooking(providerBookingId: string): Promise<VerifiedBooking | null> {
    return this.bookings.get(providerBookingId) ?? null;
  }
}

export interface SentNotification {
  template: NotificationTemplate;
  recipient: string;
  context: Readonly<Record<string, string>>;
  idempotencyKey: string;
  providerMessageId: string;
}

/** Correo simulado: deduplica por idempotencyKey y permite forzar fallos. */
export class MockNotificationProvider implements NotificationProvider {
  readonly channel = 'EMAIL' as const;
  readonly sent: SentNotification[] = [];
  failNext = false;
  private readonly byKey = new Map<string, SendResult>();

  async send(
    template: NotificationTemplate,
    recipient: string,
    context: Readonly<Record<string, string>>,
    idempotencyKey: string,
  ): Promise<SendResult> {
    const previous = this.byKey.get(idempotencyKey);
    if (previous?.status === 'SENT') return { ...previous, deduplicated: true };

    if (this.failNext) {
      this.failNext = false;
      return { status: 'FAILED', providerMessageId: null, deduplicated: false };
    }

    const result: SendResult = {
      status: 'SENT',
      providerMessageId: `mock-${this.sent.length + 1}`,
      deduplicated: false,
    };
    this.byKey.set(idempotencyKey, result);
    this.sent.push({
      template,
      recipient,
      context,
      idempotencyKey,
      providerMessageId: result.providerMessageId as string,
    });
    return result;
  }
}
