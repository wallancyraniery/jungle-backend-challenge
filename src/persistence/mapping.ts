import { InboxMessage, Money, OutboxMessage, WagerTransaction, Wallet, WalletLedgerEntry } from '../domain';
import type { InboxRow, LedgerRow, OutboxRow, WagerRow, WalletRow } from './entities';

const dateOrNull = (value: string | null) => value === null ? null : new Date(value);
const money = (amount: string, currency: string) => Money.from({ amount, currency });
export function walletRow(wallet: Wallet): WalletRow {
  return { id: wallet.id, playerId: wallet.playerId, currency: wallet.currency, balance: wallet.balance.toJSON().amount,
    version: wallet.version, createdAt: wallet.createdAt, updatedAt: wallet.updatedAt };
}
export function hydrateWallet(row: WalletRow) { return Wallet.rehydrate({ ...row, balance: money(row.balance, row.currency) }); }

export function wagerRow(transaction: WagerTransaction): WagerRow {
  const { input, ...state } = transaction.state;
  const { money: magnitude, ...identities } = input;
  return { ...identities, ...state, ...magnitude.toJSON(), createdAt: new Date(state.createdAt),
    processedAt: dateOrNull(state.processedAt), resultBalance: state.resultBalance?.toJSON().amount ?? null,
    resultCurrency: state.resultBalance?.currency ?? null };
}
export function hydrateWager(row: WagerRow) {
  const { id, status, failureCode, payloadHash, processedAt, createdAt, referenceTransactionId, resultBalance,
    resultCurrency, amount, currency, ...input } = row;
  return WagerTransaction.rehydrate({ id, status, failureCode, payloadHash, referenceTransactionId,
    createdAt: createdAt.toISOString(), processedAt: processedAt?.toISOString() ?? null,
    resultBalance: resultBalance !== null && resultCurrency !== null ? money(resultBalance, resultCurrency) : null,
    input: { ...input, money: money(amount, currency) } });
}
export function ledgerRow(entry: WalletLedgerEntry, walletVersion: number): LedgerRow {
  return { id: entry.id, walletId: entry.walletId, transactionId: entry.transactionId, direction: entry.direction, walletVersion,
    ...entry.money.toJSON(), balanceBefore: entry.balanceBefore.toJSON().amount, balanceAfter: entry.balanceAfter.toJSON().amount,
    createdAt: entry.createdAt };
}
export function hydrateLedger(row: LedgerRow) {
  return WalletLedgerEntry.rehydrate({ ...row, money: money(row.amount, row.currency),
    balanceBefore: money(row.balanceBefore, row.currency), balanceAfter: money(row.balanceAfter, row.currency) });
}
export function inboxRow(message: InboxMessage): InboxRow {
  const state = message.state;
  return { ...state, receivedAt: new Date(state.receivedAt), processedAt: dateOrNull(state.processedAt) };
}
export function hydrateInbox(row: InboxRow) {
  return InboxMessage.rehydrate({ ...row, receivedAt: row.receivedAt.toISOString(), processedAt: row.processedAt?.toISOString() ?? null });
}
export function outboxRow(message: OutboxMessage): OutboxRow {
  const { payload, publishedAt, nextAttemptAt, attempts } = message.state;
  return { id: payload.eventId, aggregateId: payload.aggregateId, eventType: payload.eventType, payload, attempts,
    occurredAt: new Date(payload.occurredAt), publishedAt: dateOrNull(publishedAt), nextAttemptAt: dateOrNull(nextAttemptAt) };
}
export function hydrateOutbox(row: OutboxRow) {
  return OutboxMessage.rehydrate({ payload: row.payload, attempts: row.attempts,
    nextAttemptAt: row.nextAttemptAt?.toISOString() ?? null, publishedAt: row.publishedAt?.toISOString() ?? null });
}
