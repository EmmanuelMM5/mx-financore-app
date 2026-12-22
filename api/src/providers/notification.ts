export type NotificationTemplate =
  | 'APPOINTMENT_CONFIRMATION'
  | 'APPOINTMENT_REMINDER'
  | 'APPOINTMENT_CANCELLED';

export interface SendResult {
  status: 'SENT' | 'FAILED';
  providerMessageId: string | null;
  /** true si la misma idempotencyKey ya se había enviado y no se reenvió. */
  deduplicated: boolean;
}

/**
 * Contrato de notificaciones. El contexto NUNCA debe incluir respuestas financieras
 * (docs/ARCHITECTURE.md §8). Un fallo devuelve `FAILED`; no lanza ni cancela citas.
 */
export interface NotificationProvider {
  readonly channel: 'EMAIL';
  send(
    template: NotificationTemplate,
    recipient: string,
    context: Readonly<Record<string, string>>,
    idempotencyKey: string,
  ): Promise<SendResult>;
}
