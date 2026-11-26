import { expect, test } from 'bun:test';
import { Money } from '../../src/domain/money';
import { LedgerDirection, WalletLedgerEntry, type LedgerEntryState } from '../../src/domain/wallet-ledger-entry';

const brl = (amount: string) => Money.from({ amount, currency: 'BRL' });
const state: LedgerEntryState = {
  id: 'entry-1', walletId: 'wallet-1', transactionId: 'transaction-1',
  direction: LedgerDirection.Debit, money: brl('0.01'),
  balanceBefore: brl('1.00'), balanceAfter: brl('0.99'), createdAt: new Date(0),
};

test('valida aritmética nas duas direções e conserva as referências de auditoria', () => {
  const debit = WalletLedgerEntry.create(state);
  const credit = WalletLedgerEntry.create({
    ...state, direction: LedgerDirection.Credit, balanceBefore: state.balanceAfter, balanceAfter: state.balanceBefore,
  });
  for (const entry of [debit, credit]) {
    expect(entry.isBalanced()).toBe(true);
    expect([entry.id, entry.walletId, entry.transactionId]).toEqual(['entry-1', 'wallet-1', 'transaction-1']);
  }
});

test('recusa divergência de um centavo, moeda diferente e direção inválida', () => {
  expect(() => WalletLedgerEntry.create({ ...state, balanceAfter: brl('0.98') }))
    .toThrow(expect.objectContaining({ code: 'UNBALANCED_ENTRY' }));
  for (const field of ['money', 'balanceBefore', 'balanceAfter']) {
    expect(() => WalletLedgerEntry.create({ ...state, [field]: Money.from({ amount: '0.01', currency: 'USD' }) }))
      .toThrow(expect.objectContaining({ code: 'CURRENCY_MISMATCH' }));
  }
  expect(() => WalletLedgerEntry.create({ ...state, direction: 'UNKNOWN' as LedgerDirection }))
    .toThrow(expect.objectContaining({ code: 'INVALID_DIRECTION' }));
});

test('exige magnitude positiva, saldos não negativos e metadados de auditoria', () => {
  for (const money of [brl('0.00'), brl('0.01').negate()]) {
    expect(() => WalletLedgerEntry.create({ ...state, money })).toThrow(expect.objectContaining({ code: 'NON_POSITIVE_MOVEMENT' }));
  }
  for (const field of ['balanceAfter', 'balanceBefore']) {
    expect(() => WalletLedgerEntry.create({ ...state, [field]: brl('0.01').negate() }))
      .toThrow(expect.objectContaining({ code: 'NEGATIVE_BALANCE' }));
  }
  for (const field of ['id', 'walletId', 'transactionId']) {
    expect(() => WalletLedgerEntry.create({ ...state, [field]: ' ' })).toThrow(expect.objectContaining({ code: 'INVALID_IDENTIFIER' }));
  }
  expect(() => WalletLedgerEntry.create({ ...state, createdAt: new Date(Number.NaN) })).toThrow(expect.objectContaining({ code: 'INVALID_TIMESTAMP' }));
});

test('reidrata os dados persistidos e isola mutações externas de valor e data', () => {
  const date = new Date(123);
  const entry = WalletLedgerEntry.rehydrate({ ...state, createdAt: date });
  date.setTime(456);
  entry.createdAt.setTime(789);
  expect(entry.createdAt.getTime()).toBe(123);
  expect(entry.isBalanced()).toBe(true);
  expect(Object.isFrozen(entry)).toBe(true);
  expect(Reflect.set(entry, 'balanceAfter', brl('0.00'))).toBe(false);
  expect(Reflect.set(entry.money, 'currency', 'USD')).toBe(false);
  expect(entry.balanceAfter.toString()).toBe('0.99 BRL');
});
