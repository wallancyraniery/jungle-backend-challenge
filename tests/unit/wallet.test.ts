import { expect, test } from 'bun:test';
import { Money } from '../../src/domain/money';
import { Wallet } from '../../src/domain/wallet';
import { LedgerDirection, type WalletLedgerEntry } from '../../src/domain/wallet-ledger-entry';

const brl = (amount: string) => Money.from({ amount, currency: 'BRL' });
const identity = { id: 'wallet-1', playerId: 'player-1' };
const opening = { entryId: 'entry-opening', transactionId: 'tx-opening' };
const epoch = new Date(0);
const movement = { entryId: 'entry-1', transactionId: 'tx-1', at: new Date(1000) };
const openFunded = (amount: string) => Wallet.open({ ...identity, initialBalance: brl(amount), at: epoch, opening });

test('abertura em zero inicia a versão 1 sem lançamento', () => {
  const { wallet, entry } = Wallet.open({ ...identity, initialBalance: Money.zero('USD'), at: epoch });
  expect(entry).toBeNull();
  expect(wallet.version).toBe(1);
  expect(wallet.balance.toString()).toBe('0.00 USD');
  expect(wallet.createdAt).toEqual(wallet.updatedAt);
});

test('abertura positiva exige lançamento da origem e preserva versão 1', () => {
  const { wallet, entry } = openFunded('100.00');
  expect(wallet.version).toBe(1);
  expect(entry?.transactionId).toBe(opening.transactionId);
  expect(entry?.walletId).toBe(wallet.id);
  expect(entry?.direction).toBe(LedgerDirection.Credit);
  expect(entry?.balanceBefore.isZero()).toBe(true);
  expect(entry?.money.equals(wallet.balance)).toBe(true);
  expect(entry?.balanceAfter.equals(wallet.balance)).toBe(true);
  expect(() => Wallet.open({ ...identity, at: epoch, initialBalance: brl('1.00') }))
    .toThrow(expect.objectContaining({ code: 'INVALID_OPENING_REFERENCE' }));
  expect(() => openFunded('0.00')).toThrow(expect.objectContaining({ code: 'INVALID_OPENING_REFERENCE' }));
  expect(() => Wallet.open({ ...identity, at: epoch, initialBalance: brl('0.01').negate() }))
    .toThrow(expect.objectContaining({ code: 'NEGATIVE_BALANCE' }));
});

test('dois débitos sequenciais de 80 sobre 100 preservam os 20 após a recusa', () => {
  const { wallet: original } = openFunded('100.00');
  const request = { ...movement, money: brl('80.00') };
  const { wallet, entry } = original.debit(request);
  expect(entry.direction).toBe(LedgerDirection.Debit);
  expect(entry.id).toBe(movement.entryId);
  expect(entry.transactionId).toBe(movement.transactionId);
  expect(entry.createdAt).toEqual(movement.at);
  expect(entry.balanceBefore.toString()).toBe('100.00 BRL');
  expect(entry.balanceAfter.toString()).toBe('20.00 BRL');
  expect(() => wallet.debit({ ...request, entryId: 'entry-2', transactionId: 'tx-2' }))
    .toThrow(expect.objectContaining({ code: 'INSUFFICIENT_BALANCE' }));
  expect(wallet.balance.toString()).toBe('20.00 BRL');
  expect(wallet.version).toBe(2);
  expect(wallet.updatedAt).toEqual(movement.at);
  expect(wallet.createdAt).toEqual(epoch);
  expect(original.balance.toString()).toBe('100.00 BRL');
  const drained = wallet.debit({ ...movement, entryId: 'entry-3', transactionId: 'tx-3', money: wallet.balance });
  expect(drained.wallet.balance.isZero()).toBe(true);
  expect(drained.wallet.version).toBe(3);
});

test('falhas de validação impedem crédito e débito e preservam o estado anterior', () => {
  const { wallet } = openFunded('1.00');
  for (const operation of ['credit', 'debit'] as const) {
    for (const money of [brl('0.00'), brl('0.01').negate()]) {
      expect(() => wallet[operation]({ ...movement, money })).toThrow(expect.objectContaining({ code: 'NON_POSITIVE_MOVEMENT' }));
    }
    expect(() => wallet[operation]({ ...movement, money: Money.from({ amount: '0.01', currency: 'USD' }) }))
      .toThrow(expect.objectContaining({ code: 'CURRENCY_MISMATCH' }));
    expect(() => wallet[operation]({ ...movement, money: brl('0.01'), transactionId: '' }))
      .toThrow(expect.objectContaining({ code: 'INVALID_IDENTIFIER' }));
  }
  expect(wallet.balance.toString()).toBe('1.00 BRL');
  expect(wallet.version).toBe(1);
  expect(wallet.updatedAt).toEqual(epoch);
});

test('reidratação preserva versão e datas, sem gerar abertura, e aceita a próxima transição', () => {
  const date = new Date(20);
  const wallet = Wallet.rehydrate({ ...identity, balance: brl('6.50'), version: 45, createdAt: date, updatedAt: date });
  date.setTime(0);
  wallet.createdAt.setTime(0);
  wallet.updatedAt.setTime(0);
  expect(wallet.createdAt.getTime()).toBe(20);
  expect(wallet.updatedAt.getTime()).toBe(20);
  expect(Reflect.set(wallet, 'version', 1)).toBe(false);
  const credited = wallet.credit({ ...movement, money: brl('0.50') });
  expect(credited.wallet.version).toBe(46);
  expect(credited.entry.balanceBefore.toString()).toBe('6.50 BRL');
  expect(credited.wallet.balance.toString()).toBe('7.00 BRL');
});

test('recusa metadados inválidos e impede perda de precisão na versão', () => {
  const snapshot = { ...identity, balance: brl('0.02'), version: 10, createdAt: epoch, updatedAt: epoch };
  for (const version of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    expect(() => Wallet.rehydrate({ ...snapshot, version })).toThrow(expect.objectContaining({ code: 'INVALID_VERSION' }));
  }
  expect(() => Wallet.rehydrate({ ...snapshot, playerId: '' })).toThrow(expect.objectContaining({ code: 'INVALID_IDENTIFIER' }));
  expect(() => Wallet.rehydrate({ ...snapshot, updatedAt: new Date(Number.NaN) })).toThrow(expect.objectContaining({ code: 'INVALID_TIMESTAMP' }));
  const wallet = Wallet.rehydrate({ ...snapshot, version: Number.MAX_SAFE_INTEGER });
  expect(() => wallet.credit({ ...movement, money: brl('1.00') })).toThrow(expect.objectContaining({ code: 'INVALID_VERSION' }));
});

test('reconcilia cada prefixo de todas as sequências de quatro movimentos do cenário', () => {
  const initial = openFunded('0.03');
  if (!initial.entry) throw new Error('Crédito inicial ausente.');
  const deltas = [-4n, -2n, -1n, 1n, 2n, 4n];
  // Oráculo independente: lê apenas direção e magnitude serializada de cada lançamento.
  function reconcile(entries: WalletLedgerEntry[]): bigint {
    return entries.reduce((total, entry) => {
      const cents = BigInt(entry.money.toJSON().amount.replace('.', ''));
      return entry.direction === LedgerDirection.Credit ? total + cents : total - cents;
    }, 0n);
  }
  function visit(wallet: Wallet, ledger: WalletLedgerEntry[], cents: bigint, depth: number): void {
    expect(reconcile(ledger)).toBe(cents);
    expect(BigInt(wallet.balance.toJSON().amount.replace('.', ''))).toBe(cents);
    expect(wallet.version).toBe(ledger.length);
    if (depth === 4) return;
    for (const delta of deltas) {
      const absolute = delta < 0n ? -delta : delta;
      const request = {
        entryId: `entry-${depth}`, transactionId: `tx-${depth}`, at: new Date(depth + 1),
        money: brl(`0.0${absolute.toString()}`),
      };
      if (cents + delta < 0n) {
        expect(() => wallet.debit(request)).toThrow(expect.objectContaining({ code: 'INSUFFICIENT_BALANCE' }));
        visit(wallet, ledger, cents, depth + 1);
      } else {
        const next = delta < 0n ? wallet.debit(request) : wallet.credit(request);
        expect(next.entry.balanceBefore.equals(wallet.balance)).toBe(true);
        expect(next.entry.balanceAfter.equals(next.wallet.balance)).toBe(true);
        visit(next.wallet, [...ledger, next.entry], cents + delta, depth + 1);
      }
    }
  }
  visit(initial.wallet, [initial.entry], 3n, 0);
});
