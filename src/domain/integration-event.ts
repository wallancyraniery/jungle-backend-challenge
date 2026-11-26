import { DomainError, requireIdentifier, timestampOf } from './domain-error';
import { type WagerTransaction, WagerTransactionStatus } from './wager-transaction';
import type { Wallet } from './wallet';
import type { WalletLedgerEntry } from './wallet-ledger-entry';

export interface EventContext {
  eventId: string;
  correlationId: string;
  causationId?: string;
  occurredAt: Date;
}
export interface EventEnvelope {
  eventId: string;
  aggregateId: string;
  correlationId: string;
  causationId?: string;
  occurredAt: string;
  eventType: string;
  version: number;
  data: Record<string, unknown>;
}
export abstract class IntegrationEvent {
  abstract readonly eventType: string;
  readonly version = 1;
  readonly #body: Omit<EventEnvelope, 'version' | 'eventType'>;

  protected constructor(aggregateId: string, context: EventContext, data: Record<string, unknown>) {
    for (const id of [aggregateId, context.eventId, context.correlationId]) requireIdentifier(id);
    if (context.causationId !== undefined) requireIdentifier(context.causationId);
    timestampOf(context.occurredAt);
    this.#body = {
      ...context, aggregateId, occurredAt: context.occurredAt.toISOString(), data: structuredClone(data),
    };
  }
  toJSON(): EventEnvelope {
    return { ...structuredClone(this.#body), eventType: this.eventType, version: this.version };
  }
}

function resultData(transaction: WagerTransaction, status: WagerTransactionStatus) {
  const state = transaction.state;
  if (state.status !== status) throw new DomainError('INVALID_EVENT_STATE', 'Resultado incompatível com o evento.');
  return { transactionId: state.id, walletId: state.input.walletId, kind: state.input.kind,
    status, money: state.input.money.toJSON(), balance: state.resultBalance?.toJSON() ?? null,
    failureCode: state.failureCode, referenceExternalTransactionId: state.input.referenceExternalTransactionId };
}
export class WagerTransactionProcessed extends IntegrationEvent {
  readonly eventType = 'WagerTransactionProcessed';
  static from(transaction: WagerTransaction, ctx: EventContext) {
    return Object.freeze(new WagerTransactionProcessed(transaction.state.id, ctx, resultData(transaction, WagerTransactionStatus.Processed)));
  }
}
export class WagerTransactionRejected extends IntegrationEvent {
  readonly eventType = 'WagerTransactionRejected';
  static from(transaction: WagerTransaction, ctx: EventContext) {
    return Object.freeze(new WagerTransactionRejected(transaction.state.id, ctx, resultData(transaction, WagerTransactionStatus.Rejected)));
  }
}
export class WagerTransactionPendingReference extends IntegrationEvent {
  readonly eventType = 'WagerTransactionPendingReference';
  static from(transaction: WagerTransaction, ctx: EventContext) {
    return Object.freeze(new WagerTransactionPendingReference(transaction.state.id, ctx, resultData(transaction, WagerTransactionStatus.PendingReference)));
  }
}
export class WalletBalanceChanged extends IntegrationEvent {
  readonly eventType = 'WalletBalanceChanged';
  static from(wallet: Wallet, entry: WalletLedgerEntry, ctx: EventContext) {
    if (entry.walletId !== wallet.id || !entry.balanceAfter.equals(wallet.balance)) {
      throw new DomainError('INVALID_EVENT_STATE', 'Carteira e lançamento divergentes.');
    }
    return Object.freeze(new WalletBalanceChanged(wallet.id, ctx, { walletId: wallet.id, transactionId: entry.transactionId,
      direction: entry.direction, money: entry.money.toJSON(), balanceBefore: entry.balanceBefore.toJSON(),
      balanceAfter: entry.balanceAfter.toJSON(), walletVersion: wallet.version }));
  }
}
