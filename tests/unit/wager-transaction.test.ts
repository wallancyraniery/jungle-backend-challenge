import { expect, test } from 'bun:test';
import {
  FailureCode, LedgerDirection, Money, Wallet, WagerTransaction, WagerTransactionKind as Kind,
  WagerTransactionStatus as Status, type WagerInput,
} from '../../src/domain';

const at = new Date(0);
const brl = (amount: string) => Money.from({ amount, currency: 'BRL' });
const opening = Wallet.open({ id: 'w', playerId: 'p', at, initialBalance: brl('100.00'), opening: { entryId: 'e0', transactionId: 't0' } });
const wallet = opening.wallet;
const input: WagerInput = { kind: Kind.Bet, playerId: 'p', walletId: 'w', providerId: 'provider',
  gameId: 'game', roundId: 'round', money: brl('20.00'), externalTransactionId: 'bet', idempotencyKey: 'bet-key', referenceExternalTransactionId: null };
function wager(kind: Kind, externalTransactionId: string, target: string | null, other: Partial<WagerInput> = {}) {
  return WagerTransaction.create(externalTransactionId, { ...input, kind, externalTransactionId, idempotencyKey: externalTransactionId,
    referenceExternalTransactionId: target, ...other }, at);
}
const bet = wager(Kind.Bet, 'bet', null).settle(wallet, at, 'eb', null, false);

test('abertura interna, valores, identidade e referências obrigatórias', () => {
  if (!opening.entry) throw new Error('Abertura ausente');
  expect(WagerTransaction.opening(wallet, opening.entry).state.status).toBe(Status.Processed);
  for (const kind of [Kind.Opening, Kind.Refund, Kind.Rollback]) {
    expect(() => wager(kind, 'x', null)).toThrow();
  }
  for (const kind of [Kind.Bet, Kind.Win, Kind.Refund, Kind.Rollback]) {
    expect(() => wager(kind, 'x', isDependent(kind) ? 'bet' : null, { money: brl('0.00') })).toThrow();
  }
  expect(() => wager(Kind.Bet, 'x', 'bet')).toThrow();
  expect(() => wager(Kind.Win, 'x', 'x')).toThrow();
  for (const change of [{ playerId: '' }, { providerId: '@opening' }, { idempotencyKey: '@opening:1' }]) {
    expect(() => wager(Kind.Win, 'x', null, change)).toThrow();
  }
  expect(() => wager(Kind.Loss, 'x', null, { money: brl('0.01').negate() })).toThrow();
});
function isDependent(kind: Kind) { return kind === Kind.Refund || kind === Kind.Rollback; }

test('WIN pode referenciar BET; LOSS com magnitude informativa conserva saldo, versão e ledger', () => {
  for (const ref of [null, bet.transaction]) {
    const win = wager(Kind.Win, 'win', ref?.state.input.externalTransactionId ?? null).settle(bet.wallet, at, 'ew', ref, false);
    expect(win.wallet.balance.toString()).toBe('100.00 BRL');
    expect(win.entry?.direction).toBe(LedgerDirection.Credit);
    for (const money of [brl('0.00'), brl('9.99')]) {
      const loss = wager(Kind.Loss, 'loss', null, { money }).settle(win.wallet, at, 'unused', null, false);
      expect(loss.entry).toBeNull();
      expect(loss.wallet).toBe(win.wallet);
      expect(loss.transaction.state.status).toBe(Status.Processed);
    }
  }
});

test('reversão por tipo, magnitude integral e inversão de REFUND e WIN', () => {
  const refund = wager(Kind.Refund, 'refund', 'bet').settle(bet.wallet, at, 'er', bet.transaction, false);
  const rollback = wager(Kind.Rollback, 'rollback', 'bet').settle(refund.wallet, at, 'erb', bet.transaction, false);
  expect(rollback.wallet.balance.toString()).toBe('120.00 BRL');
  const undone = wager(Kind.Rollback, 'undo', 'refund').settle(rollback.wallet, at, 'eu', refund.transaction, false);
  expect(undone.wallet.balance.toString()).toBe('100.00 BRL');
  for (const kind of [Kind.Rollback, Kind.Refund]) {
    const rejected = wager(kind, 'dup', 'bet').settle(rollback.wallet, at, 'unused', bet.transaction, true);
    expect(rejected.transaction.state.failureCode).toBe(FailureCode.AlreadyReversed);
    expect(rejected.entry).toBeNull();
    expect(rejected.wallet).toBe(rollback.wallet);
  }
  const win = wager(Kind.Win, 'win', null).settle(wallet, at, 'ew', null, false);
  expect(wager(Kind.Rollback, 'r', 'win').settle(win.wallet, at, 'e', win.transaction, false).entry?.direction).toBe(LedgerDirection.Debit);
  expect(wager(Kind.Refund, 'r', 'win').settle(win.wallet, at, 'e', win.transaction, false).transaction.state.failureCode).toBe(FailureCode.InvalidReference);
});

test('valida escopo completo e estado da referência e não permite reversão parcial', () => {
  for (const patch of [{ providerId: 'other' }, { walletId: 'other' }, { playerId: 'other' }, { roundId: 'other' },
    { externalTransactionId: 'other' }, { money: brl('19.99') }, { money: Money.from({ amount: '20.00', currency: 'USD' }) }]) {
    const reference = WagerTransaction.rehydrate({ ...bet.transaction.state, input: { ...bet.transaction.state.input, ...patch } });
    const result = wager(Kind.Refund, 'r', 'bet').settle(wallet, at, 'e', reference, false);
    expect(result.transaction.state.failureCode).toBe(FailureCode.InvalidReference);
  }
  const failed = wager(Kind.Bet, 'bet', null).fail(at);
  expect(wager(Kind.Refund, 'r', 'bet').settle(wallet, at, 'e', failed, false).transaction.state.failureCode).toBe(FailureCode.InvalidReference);
  expect(wager(Kind.Bet, 'x', null, { playerId: 'other' }).settle(wallet, at, 'e', null, false).transaction.state.failureCode).toBe(FailureCode.WalletMismatch);
  expect(wager(Kind.Win, 'x', null, { money: Money.from({ amount: '0.01', currency: 'USD' }) }).settle(wallet, at, 'e', null, false).transaction.state.failureCode).toBe(FailureCode.CurrencyMismatch);
});

test('saldo insuficiente distingue BET e reversão de crédito', () => {
  const win = wager(Kind.Win, 'win', null).settle(wallet, at, 'e', null, false);
  const empty = win.wallet.debit({ at, money: win.wallet.balance, entryId: 'debit', transactionId: 'drain' }).wallet;
  const rejected = wager(Kind.Rollback, 'r', 'win').settle(empty, at, 'e', win.transaction, false);
  expect(rejected.transaction.state.failureCode).toBe(FailureCode.ReversalInsufficientBalance);
  expect(rejected.wallet).toBe(empty);
  expect(wager(Kind.Bet, 'b', null).settle(empty, at, 'e', null, false).transaction.state.failureCode).toBe(FailureCode.InsufficientBalance);
});

test('referência pendente pode expirar ou ser resolvida; estados terminais impedem novas decisões', () => {
  const pending = wager(Kind.Refund, 'r', 'bet').settle(wallet, at, 'e', null, false);
  expect(pending.transaction.state.status).toBe(Status.PendingReference);
  expect(pending.entry).toBeNull();
  const waiting = pending.transaction.settle(wallet, at, 'e', wager(Kind.Bet, 'bet', null), false);
  expect(waiting.transaction.state.status).toBe(Status.PendingReference);
  const resolved = waiting.transaction.settle(bet.wallet, at, 'e', bet.transaction, false);
  expect(resolved.transaction.state.referenceTransactionId).toBe('bet');
  const expired = waiting.transaction.expireReference(wallet, at);
  expect(expired.state.failureCode).toBe(FailureCode.ReferenceNotFound);
  for (const terminal of [resolved.transaction, expired, waiting.transaction.fail(at)]) {
    const restored = WagerTransaction.rehydrate(terminal.state);
    expect(restored.state).toEqual(terminal.state);
    for (const action of [() => restored.settle(wallet, at, 'e', null, false), () => restored.fail(at), () => restored.expireReference(wallet, at)]) {
      expect(action).toThrow(expect.objectContaining({ code: 'TERMINAL_STATE' }));
    }
  }
});

test('hash canônico exclui transporte; replay preserva resultado e divergir conflita', () => {
  const original = WagerTransaction.create('1', input, at);
  const reordered = { ...Object.fromEntries(Object.entries(input).reverse()), ...{ money: brl('020.00') } } as WagerInput;
  original.assertReplay(WagerTransaction.create('2', reordered, new Date(500)));
  const otherKey = WagerTransaction.create('2', { ...input, idempotencyKey: 'outro' }, at);
  expect(original.state.payloadHash).toBe(otherKey.state.payloadHash);
  for (const change of [{ money: brl('0.01') }, { roundId: 'other' }, { idempotencyKey: 'other' }]) {
    expect(() => original.assertReplay(WagerTransaction.create('2', { ...input, ...change }, at))).toThrow(expect.objectContaining({ code: 'IDEMPOTENCY_CONFLICT' }));
  }
  expect(bet.transaction.state.resultBalance?.toString()).toBe('80.00 BRL');
});

test('limite simétrico de 30 casas inteiras, inclusive na soma', () => {
  const max = brl(`${'9'.repeat(30)}.99`);
  expect(max.negate().negate().equals(max)).toBe(true);
  expect(() => brl(`1${'0'.repeat(30)}.00`)).toThrow();
  expect(() => max.add(brl('0.01'))).toThrow();
  const result = wager(Kind.Win, 'win', null, { money: max }).settle(wallet, at, 'e', null, false);
  expect(result.transaction.state.failureCode).toBe(FailureCode.AmountOutOfRange);
});
