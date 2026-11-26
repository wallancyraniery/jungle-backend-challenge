import { expect, test } from 'bun:test';
import { InboxMessage, Money, OutboxMessage, Wallet, WalletBalanceChanged, WagerTransaction,
  WagerTransactionProcessed, WagerTransactionPendingReference, WagerTransactionRejected, WagerTransactionKind } from '../../src/domain';

const at = new Date(0);
const ctx = { occurredAt: at, eventId: 'event', causationId: 'message', correlationId: 'correlation' };
const money = Money.from({ amount: '10.00', currency: 'BRL' });
const { wallet, entry } = Wallet.open({ id: 'w', playerId: 'p', at, initialBalance: money, opening: { entryId: 'entry', transactionId: 'opening' } });
if (!entry) throw new Error('Sem lançamento de abertura');
const event = WalletBalanceChanged.from(wallet, entry, ctx);

test('serializa envelopes estáveis e isolados da alteração de snapshots', () => {
  expect(JSON.parse(JSON.stringify(event))).toEqual({ aggregateId: 'w', eventId: 'event', correlationId: 'correlation',
    causationId: 'message', occurredAt: at.toISOString(), version: 1, eventType: 'WalletBalanceChanged', data: {
      walletId: 'w', transactionId: 'opening', direction: 'CREDIT', money: money.toJSON(), balanceBefore: { amount: '0.00', currency: 'BRL' },
      balanceAfter: money.toJSON(), walletVersion: 1 } });
  const request = WagerTransaction.create('refund', { walletId: 'w', playerId: 'p', providerId: 'test', roundId: 'r', gameId: 'g',
    kind: WagerTransactionKind.Refund, money, idempotencyKey: 'k', externalTransactionId: 'refund', referenceExternalTransactionId: 'bet' }, at);
  const pending = request.settle(wallet, at, 'e', null, false).transaction;
  expect(WagerTransactionPendingReference.from(pending, ctx).toJSON().eventType).toBe('WagerTransactionPendingReference');
  expect(WagerTransactionRejected.from(pending.expireReference(wallet, at), ctx).toJSON().data.failureCode).toBe('REFERENCE_NOT_FOUND');
  expect(() => WagerTransactionProcessed.from(pending, ctx)).toThrow();
  const processed = WagerTransaction.create('l', { ...request.state.input, kind: WagerTransactionKind.Loss, referenceExternalTransactionId: null }, at)
    .settle(wallet, at, 'e', null, false).transaction;
  expect(WagerTransactionProcessed.from(processed, ctx).toJSON().data.kind).toBe('LOSS');
});

test('inbox reidrata marca original; outbox respeita backoff, teto e publicação terminal', () => {
  const inbox = InboxMessage.receive('consumer', 'message', 'hash', at);
  const processed = InboxMessage.rehydrate(inbox.markProcessed(at).state);
  expect(processed.state.processedAt).toBe(at.toISOString());
  expect(inbox.state.processedAt).toBeNull();
  expect(() => processed.markProcessed(at)).toThrow();
  let item = OutboxMessage.enqueue(event);
  expect(item.isDue(at)).toBe(true);
  for (const seconds of [1, 2, 4, 8, 16, 32, 60, 60]) {
    item = OutboxMessage.rehydrate(item.scheduleRetry(at).state);
    expect(item.isDue(new Date(seconds * 1000 - 1))).toBe(false);
    expect(item.isDue(new Date(seconds * 1000))).toBe(true);
  }
  const published = item.markPublished(at);
  published.state.payload.data.direction = 'DEBIT';
  expect(published.state.payload.data.direction).toBe('CREDIT');
  expect(published.state.attempts).toBe(8);
  expect(published.isDue(at)).toBe(false);
  expect(() => published.scheduleRetry(at)).toThrow();
  expect(() => published.markPublished(at)).toThrow();
});
