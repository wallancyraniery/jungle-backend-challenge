// Metadados do ORM ficam nesta fronteira. As FKs e proteções entre linhas vivem na migration.
import { BigIntType, EntitySchema } from '@mikro-orm/core';
import type { EventEnvelope, FailureCode, LedgerDirection, WagerTransactionKind, WagerTransactionStatus } from '../domain';

export class WalletRow {
  declare id: string;
  declare playerId: string;
  declare currency: string;
  declare balance: string;
  declare version: number;
  declare createdAt: Date;
  declare updatedAt: Date;
}
export class WagerRow {
  declare id: string;
  declare walletId: string;
  declare playerId: string;
  declare providerId: string;
  declare roundId: string;
  declare gameId: string;
  declare externalTransactionId: string;
  declare idempotencyKey: string;
  declare referenceExternalTransactionId: string | null;
  declare referenceTransactionId: string | null;
  declare payloadHash: string;
  declare kind: WagerTransactionKind;
  declare amount: string;
  declare currency: string;
  declare status: WagerTransactionStatus;
  declare failureCode: FailureCode | null;
  declare resultBalance: string | null;
  declare resultCurrency: string | null;
  declare createdAt: Date;
  declare processedAt: Date | null;
}
export class LedgerRow {
  declare id: string;
  declare walletId: string;
  declare transactionId: string;
  declare walletVersion: number;
  declare direction: LedgerDirection;
  declare amount: string;
  declare currency: string;
  declare balanceBefore: string;
  declare balanceAfter: string;
  declare createdAt: Date;
}
export class InboxRow {
  declare consumerName: string;
  declare messageId: string;
  declare payloadHash: string;
  declare receivedAt: Date;
  declare processedAt: Date | null;
}
export class OutboxRow {
  declare id: string;
  declare aggregateId: string;
  declare eventType: string;
  declare payload: EventEnvelope;
  declare occurredAt: Date;
  declare attempts: number;
  declare nextAttemptAt: Date | null;
  declare publishedAt: Date | null;
}

const text = { type: 'text' };
const primary = { ...text, primary: true };
const optionalText = { ...text, nullable: true };
const amount = { type: 'string', columnType: 'financial_amount' };
const version = { type: new BigIntType('number') }; // Contador limitado por CHECK.
const date = { type: Date, columnType: 'timestamptz' };
const optionalDate = { ...date, nullable: true };
export const schemas = [
  new EntitySchema({ class: WalletRow, tableName: 'wallet', properties: {
    id: primary, playerId: text, currency: text, balance: amount, version, createdAt: date, updatedAt: date,
  } }),
  new EntitySchema({ class: WagerRow, tableName: 'wager_transaction', properties: {
    id: primary, walletId: text, playerId: text, providerId: text, roundId: text, gameId: text,
    externalTransactionId: text, idempotencyKey: text, referenceExternalTransactionId: optionalText,
    referenceTransactionId: optionalText, payloadHash: text, kind: text, amount, currency: text,
    status: text, failureCode: optionalText, resultBalance: { ...amount, nullable: true }, resultCurrency: optionalText,
    createdAt: date, processedAt: optionalDate,
  } }),
  new EntitySchema({ class: LedgerRow, tableName: 'wallet_ledger_entry', properties: {
    id: primary, walletId: text, transactionId: text, walletVersion: version, direction: text, amount,
    currency: text, balanceBefore: amount, balanceAfter: amount, createdAt: date,
  } }),
  new EntitySchema({ class: InboxRow, tableName: 'inbox_message', properties: {
    consumerName: primary, messageId: primary, payloadHash: text, receivedAt: date, processedAt: optionalDate,
  } }),
  new EntitySchema({ class: OutboxRow, tableName: 'outbox_message', properties: {
    id: primary, aggregateId: text, eventType: text, payload: { type: 'json' }, occurredAt: date,
    attempts: { type: 'integer' }, nextAttemptAt: optionalDate, publishedAt: optionalDate,
  } }),
];
