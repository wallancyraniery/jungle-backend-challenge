import { DomainError, requireIdentifier, timestampOf } from './domain-error';
import type { Money } from './money';

export enum LedgerDirection {
  Debit = 'DEBIT',
  Credit = 'CREDIT',
}

export interface LedgerEntryState {
  readonly id: string;
  readonly walletId: string;
  readonly transactionId: string;
  readonly direction: LedgerDirection;
  readonly money: Money;
  readonly balanceBefore: Money;
  readonly balanceAfter: Money;
  readonly createdAt: Date;
}

export class WalletLedgerEntry {
  readonly id: string;
  readonly walletId: string;
  readonly transactionId: string;
  readonly direction: LedgerDirection;
  readonly money: Money;
  readonly balanceBefore: Money;
  readonly balanceAfter: Money;
  readonly #createdAt: number;

  private constructor(state: LedgerEntryState) {
    requireIdentifier(state.id);
    requireIdentifier(state.walletId);
    requireIdentifier(state.transactionId);
    this.id = state.id;
    this.walletId = state.walletId;
    this.transactionId = state.transactionId;
    this.direction = state.direction;
    this.money = state.money;
    this.balanceBefore = state.balanceBefore;
    this.balanceAfter = state.balanceAfter;
    this.#createdAt = timestampOf(state.createdAt);
    Object.freeze(this);
  }

  static create(state: LedgerEntryState): WalletLedgerEntry {
    if (state.direction !== LedgerDirection.Debit && state.direction !== LedgerDirection.Credit) {
      throw new DomainError('INVALID_DIRECTION', 'Direção do lançamento inválida.');
    }
    if (!state.money.isPositive()) {
      throw new DomainError('NON_POSITIVE_MOVEMENT', 'O valor movimentado deve ser positivo.');
    }
    if (state.balanceBefore.isNegative() || state.balanceAfter.isNegative()) {
      throw new DomainError('NEGATIVE_BALANCE', 'Um lançamento exige saldos não negativos.');
    }
    const entry = new WalletLedgerEntry(state);
    if (!entry.isBalanced()) {
      throw new DomainError('UNBALANCED_ENTRY', 'O lançamento não explica a variação de saldo.');
    }
    return entry;
  }

  static rehydrate(state: LedgerEntryState): WalletLedgerEntry {
    return new WalletLedgerEntry(state);
  }

  get createdAt(): Date { return new Date(this.#createdAt); }

  isBalanced(): boolean {
    const expected = this.direction === LedgerDirection.Debit
      ? this.balanceBefore.subtract(this.money)
      : this.balanceBefore.add(this.money);
    return expected.equals(this.balanceAfter);
  }
}
