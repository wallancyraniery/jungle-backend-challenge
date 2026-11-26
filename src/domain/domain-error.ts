type DomainErrorCode =
  | 'WALLET_NOT_FOUND' | 'TERMINAL_STATE' | 'INVALID_KIND' | 'INVALID_REFERENCE' | 'IDEMPOTENCY_CONFLICT' | 'MESSAGE_ID_CONFLICT'
  | 'INVALID_MESSAGE_STATE' | 'AMOUNT_OUT_OF_RANGE' | 'INVALID_EVENT_STATE'
  | 'INVALID_AMOUNT' | 'INVALID_CURRENCY' | 'CURRENCY_MISMATCH'
  | 'INVALID_IDENTIFIER' | 'INVALID_TIMESTAMP' | 'INVALID_VERSION'
  | 'NEGATIVE_BALANCE' | 'INSUFFICIENT_BALANCE' | 'NON_POSITIVE_MOVEMENT'
  | 'INVALID_DIRECTION' | 'UNBALANCED_ENTRY' | 'INVALID_OPENING_REFERENCE';

export class DomainError extends Error {
  constructor(readonly code: DomainErrorCode, message: string) {
    super(message);
    this.name = 'DomainError';
  }
}

export function requireIdentifier(value: string): void {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new DomainError('INVALID_IDENTIFIER', 'Identificador vazio ou inválido.');
  }
}

export function timestampOf(date: Date): number {
  if (!(date instanceof Date) || !Number.isFinite(date.getTime())) {
    throw new DomainError('INVALID_TIMESTAMP', 'Data inválida.');
  }
  return date.getTime();
}
