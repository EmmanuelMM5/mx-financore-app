/**
 * Contrato de calendario (docs/ARCHITECTURE.md §6). Una reserva solo existe si el proveedor
 * la confirma de forma verificable: abrir un enlace nunca crea `BOOKED`.
 */
export interface VerifiedBooking {
  provider: string;
  providerBookingId: string;
  advisorId: string;
  /** Folio opaco con el que se asoció la reserva a la solicitud; null si el proveedor no lo transporta. */
  folio: string | null;
  startAtUTC: Date;
  endAtUTC: Date;
  timezone: string;
}

export interface CalendarAdvisorRef {
  advisorId: string;
  bookingPageUrl: string | null;
}

export interface CalendarProvider {
  readonly name: string;
  getBookingPage(advisor: CalendarAdvisorRef): string | null;
  /** Devuelve la reserva solo si la autenticidad del evento queda comprobada; si no, null. */
  verifyBooking(rawEvent: unknown): Promise<VerifiedBooking | null>;
  getBooking(providerBookingId: string): Promise<VerifiedBooking | null>;
  /** Verifica firma/autenticidad de un webhook entrante. */
  verifyWebhook(headers: Record<string, string | undefined>, rawBody: string): boolean;
}
