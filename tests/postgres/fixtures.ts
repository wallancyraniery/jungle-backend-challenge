import { Money, WagerTransactionKind, type WagerInput } from '../../src/domain';
export const brl = (amount: string) => Money.from({ amount, currency: 'BRL' });
export const context = { at: new Date('2026-01-01T00:00:00Z'), correlationId: 'synthetic-correlation' };
export function betInput(walletId: string, externalId: string): WagerInput {
  return { kind: WagerTransactionKind.Bet, walletId, playerId: walletId, gameId: 'game', roundId: 'round', providerId: 'provider',
    money: brl('80.00'), externalTransactionId: externalId, idempotencyKey: externalId, referenceExternalTransactionId: null };
}
