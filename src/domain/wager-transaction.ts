import { createHash } from 'node:crypto';
import { DomainError, requireIdentifier, timestampOf } from './domain-error';
import type { Money } from './money';
import type { Wallet } from './wallet';
import { LedgerDirection, type WalletLedgerEntry } from './wallet-ledger-entry';

export enum WagerTransactionKind {
  Opening = 'OPENING', Bet = 'BET', Win = 'WIN', Loss = 'LOSS', Refund = 'REFUND', Rollback = 'ROLLBACK',
}
export enum WagerTransactionStatus {
  Pending = 'PENDING', PendingReference = 'PENDING_REFERENCE', Processed = 'PROCESSED',
  Rejected = 'REJECTED', Failed = 'FAILED',
}
export enum FailureCode {
  InsufficientBalance = 'INSUFFICIENT_BALANCE', ReversalInsufficientBalance = 'REVERSAL_INSUFFICIENT_BALANCE',
  WalletMismatch = 'WALLET_MISMATCH', CurrencyMismatch = 'CURRENCY_MISMATCH',
  InvalidReference = 'INVALID_REFERENCE', AlreadyReversed = 'ALREADY_REVERSED',
  ReferenceNotFound = 'REFERENCE_NOT_FOUND', AmountOutOfRange = 'AMOUNT_OUT_OF_RANGE',
  InfrastructureFailure = 'INFRASTRUCTURE_FAILURE',
}
export interface WagerInput {
  readonly providerId: string;
  readonly playerId: string;
  readonly walletId: string;
  readonly roundId: string;
  readonly gameId: string;
  readonly externalTransactionId: string;
  readonly idempotencyKey: string;
  readonly referenceExternalTransactionId: string | null;
  readonly kind: WagerTransactionKind;
  readonly money: Money;
}
export interface WagerState {
  readonly input: WagerInput;
  readonly id: string;
  readonly payloadHash: string;
  readonly createdAt: string;
  readonly status: WagerTransactionStatus;
  readonly referenceTransactionId: string | null;
  readonly failureCode: FailureCode | null;
  readonly processedAt: string | null;
  readonly resultBalance: Money | null;
}
const Kind = WagerTransactionKind;
const Status = WagerTransactionStatus;
export function isReversal(kind: WagerTransactionKind): boolean {
  return kind === Kind.Refund || kind === Kind.Rollback;
}

function payloadHash(input: WagerInput): string {
  // Projeção em ordem lexicográfica. Os dois campos de Money também têm ordem fixa.
  const fields = {
    externalTransactionId: input.externalTransactionId, gameId: input.gameId, kind: input.kind,
    money: input.money.toJSON(), playerId: input.playerId, providerId: input.providerId,
    referenceExternalTransactionId: input.referenceExternalTransactionId, roundId: input.roundId, walletId: input.walletId,
  };
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}

export class WagerTransaction {
  readonly state: WagerState;
  private constructor(state: WagerState) {
    this.state = Object.freeze({ ...state, input: Object.freeze({ ...state.input }) });
    Object.freeze(this);
  }

  static create(id: string, input: WagerInput, at: Date): WagerTransaction {
    if (input.kind === Kind.Opening || !Object.values(Kind).includes(input.kind)) {
      throw new DomainError('INVALID_KIND', 'Operação externa inválida.');
    }
    requireIdentifier(input.idempotencyKey);
    if (input.providerId === '@opening' || input.idempotencyKey.startsWith('@opening:')) {
      throw new DomainError('INVALID_IDENTIFIER', 'Identidade reservada à abertura.');
    }
    if (input.money.isNegative() || (input.kind !== Kind.Loss && input.money.isZero())) {
      throw new DomainError('INVALID_AMOUNT', 'Movimentos financeiros exigem magnitude positiva.');
    }
    const reference = input.referenceExternalTransactionId;
    if (reference != null) requireIdentifier(reference);
    if ((isReversal(input.kind) && reference == null) ||
        (reference != null && (input.kind === Kind.Bet || reference === input.externalTransactionId))) {
      throw new DomainError('INVALID_REFERENCE', 'Referência incompatível com a operação.');
    }
    return WagerTransaction.pending(id, { ...input, referenceExternalTransactionId: reference ?? null }, at);
  }

  private static pending(id: string, input: WagerInput, at: Date): WagerTransaction {
    for (const value of [id, input.walletId, input.playerId, input.providerId, input.roundId,
      input.gameId, input.externalTransactionId, input.idempotencyKey]) requireIdentifier(value);
    timestampOf(at);
    return new WagerTransaction({
      id, input, payloadHash: payloadHash(input), createdAt: at.toISOString(), status: Status.Pending,
      referenceTransactionId: null, failureCode: null, processedAt: null, resultBalance: null,
    });
  }

  static opening(wallet: Wallet, entry: WalletLedgerEntry): WagerTransaction {
    if (wallet.version !== 1 || entry.walletId !== wallet.id || entry.direction !== LedgerDirection.Credit ||
      !entry.balanceBefore.isZero() || !entry.money.equals(wallet.balance) || !entry.balanceAfter.equals(wallet.balance)) {
      throw new DomainError('INVALID_OPENING_REFERENCE', 'Lançamento incompatível com a abertura.');
    }
    const transaction = WagerTransaction.pending(entry.transactionId, {
      kind: Kind.Opening, money: wallet.balance, walletId: wallet.id, playerId: wallet.playerId,
      providerId: '@opening', roundId: wallet.id, gameId: '@opening', externalTransactionId: wallet.id,
      idempotencyKey: `@opening:${wallet.id}`, referenceExternalTransactionId: null,
    }, entry.createdAt);
    return transaction.transition(Status.Processed, wallet.balance, entry.createdAt, null, null);
  }

  static rehydrate(state: WagerState): WagerTransaction { return new WagerTransaction(state); }

  isTerminal(): boolean {
    return this.state.status !== Status.Pending && this.state.status !== Status.PendingReference;
  }

  assertReplay(candidate: WagerTransaction): void {
    if (candidate.state.input.idempotencyKey !== this.state.input.idempotencyKey ||
        candidate.state.payloadHash !== this.state.payloadHash) {
      throw new DomainError('IDEMPOTENCY_CONFLICT', 'A identidade já pertence a outra solicitação.');
    }
  }

  private assertActive(): void {
    if (this.isTerminal()) throw new DomainError('TERMINAL_STATE', 'Transação já encerrada.');
  }

  private transition(status: WagerTransactionStatus, balance: Money | null, at: Date,
    code: FailureCode | null, reference: string | null): WagerTransaction {
    this.assertActive();
    timestampOf(at);
    return new WagerTransaction({ ...this.state, status, resultBalance: balance, failureCode: code,
      referenceTransactionId: reference, processedAt: status === Status.PendingReference ? null : at.toISOString() });
  }

  expireReference(wallet: Wallet, at: Date): WagerTransaction {
    this.assertActive();
    if (this.state.status !== Status.PendingReference) throw new DomainError('INVALID_REFERENCE', 'Não há referência pendente.');
    return this.transition(Status.Rejected, wallet.balance, at, FailureCode.ReferenceNotFound, null);
  }

  fail(at: Date): WagerTransaction {
    return this.transition(Status.Failed, null, at, FailureCode.InfrastructureFailure, null);
  }

  settle(wallet: Wallet, at: Date, entryId: string, reference: WagerTransaction | null, alreadyReversed: boolean):
    { transaction: WagerTransaction; wallet: Wallet; entry: WalletLedgerEntry | null } {
    this.assertActive();
    const input = this.state.input;
    const reject = (code: FailureCode) => ({
      transaction: this.transition(Status.Rejected, wallet.balance, at, code, null), wallet, entry: null,
    });
    if (input.walletId !== wallet.id || input.playerId !== wallet.playerId) return reject(FailureCode.WalletMismatch);
    if (input.money.currency !== wallet.currency) return reject(FailureCode.CurrencyMismatch);
    if (input.referenceExternalTransactionId !== null) {
      if (reference && !this.acceptsReference(reference)) return reject(FailureCode.InvalidReference);
      if (!reference || !reference.isTerminal()) {
        return { transaction: this.transition(Status.PendingReference, null, at, null, null), wallet, entry: null };
      }
      if (reference.state.status !== Status.Processed) return reject(FailureCode.InvalidReference);
    } else if (reference) {
      return reject(FailureCode.InvalidReference);
    }
    if (isReversal(input.kind) && alreadyReversed) return reject(FailureCode.AlreadyReversed);
    const debit = input.kind === Kind.Bet || (input.kind === Kind.Rollback && reference?.state.input.kind !== Kind.Bet);
    if (debit && wallet.balance.isLessThan(input.money)) {
      return reject(isReversal(input.kind) ? FailureCode.ReversalInsufficientBalance : FailureCode.InsufficientBalance);
    }
    const movement = { at, entryId, transactionId: this.state.id, money: input.money };
    try {
      const next = input.kind === Kind.Loss ? { wallet, entry: null } :
        debit ? wallet.debit(movement) : wallet.credit(movement);
      return { ...next, transaction: this.transition(Status.Processed, next.wallet.balance, at, null, reference?.state.id ?? null) };
    } catch (error) {
      if (error instanceof DomainError && error.code === 'AMOUNT_OUT_OF_RANGE') return reject(FailureCode.AmountOutOfRange);
      throw error;
    }
  }

  private acceptsReference(reference: WagerTransaction): boolean {
    const input = this.state.input;
    const target = reference.state.input;
    return target.providerId === input.providerId && target.externalTransactionId === input.referenceExternalTransactionId &&
      target.playerId === input.playerId && target.walletId === input.walletId && target.roundId === input.roundId &&
      target.money.currency === input.money.currency &&
      (target.kind === Kind.Bet || (input.kind === Kind.Rollback && (target.kind === Kind.Win || target.kind === Kind.Refund))) &&
      (!isReversal(input.kind) || input.money.equals(target.money));
  }
}
