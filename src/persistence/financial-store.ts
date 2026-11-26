import { randomUUID } from 'node:crypto';
import { IsolationLevel, LockMode, UniqueConstraintViolationException } from '@mikro-orm/core';
import type { EntityManager, MikroORM } from '@mikro-orm/postgresql';
import {
  DomainError, InboxMessage, isReversal, OutboxMessage, WagerTransaction, WagerTransactionPendingReference,
  WagerTransactionProcessed, WagerTransactionRejected, WagerTransactionStatus as Status, Wallet, WalletBalanceChanged,
  type EventContext, type WagerInput, type WalletLedgerEntry,
} from '../domain';
import { InboxRow, LedgerRow, OutboxRow, WagerRow, WalletRow } from './entities';
import { hydrateWager, hydrateWallet, inboxRow, ledgerRow, outboxRow, wagerRow, walletRow } from './mapping';

export interface ProcessingContext {
  at: Date;
  correlationId: string;
  inbox?: { consumerName: string; messageId: string };
}
export class FinancialStore {
  constructor(private readonly orm: MikroORM) {}

  private transaction<T>(work: (em: EntityManager) => Promise<T>) {
    return this.orm.em.fork().transactional(async em => {
      await em.execute("set local lock_timeout = '2s'");
      await em.execute("set local statement_timeout = '5s'");
      return work(em);
    }, { isolationLevel: IsolationLevel.READ_COMMITTED });
  }

  async openWallet(props: Parameters<typeof Wallet.open>[0], correlationId: string) {
    const result = Wallet.open(props);
    await this.transaction(async em => {
      await em.insert(WalletRow, walletRow(result.wallet));
      if (result.entry) {
        const tx = WagerTransaction.opening(result.wallet, result.entry);
        await em.insert(WagerRow, wagerRow(tx));
        await this.saveEffects(em, tx, result.wallet, result.entry, { at: props.at, correlationId });
      }
    });
    return result.wallet;
  }

  async submit(input: WagerInput, ctx: ProcessingContext) {
    const candidate = WagerTransaction.create(randomUUID(), input, ctx.at);
    try {
      return await this.transaction(async em => {
        const row = await em.findOne(WalletRow, { id: input.walletId }, { lockMode: LockMode.PESSIMISTIC_WRITE });
        const existing = await em.find(WagerRow, { $or: [
          { idempotencyKey: input.idempotencyKey }, { providerId: input.providerId, externalTransactionId: input.externalTransactionId },
        ] });
        if (row && ctx.inbox) await this.receive(em, candidate, ctx.inbox, ctx.at);
        for (const record of existing) hydrateWager(record).assertReplay(candidate);
        if (!row) throw new DomainError('WALLET_NOT_FOUND', 'Carteira inexistente.');
        if (existing[0]) return { transaction: hydrateWager(existing[0]), replay: true };
        const result = await this.decide(em, candidate, row, ctx);
        return { transaction: result, replay: false };
      });
    } catch (error) {
      // Carteiras diferentes podem disputar uma identidade global, mesmo com locks independentes.
      if (error instanceof UniqueConstraintViolationException && 'constraint' in error &&
          (error.constraint === 'wager_transaction_idempotency_key_key' ||
           error.constraint === 'wager_transaction_provider_id_external_transaction_id_key')) {
        throw new DomainError('IDEMPOTENCY_CONFLICT', 'Chave ou identidade externa já utilizada.');
      }
      throw error;
    }
  }

  async resumePending(id: string, ctx: Omit<ProcessingContext, 'inbox'>) {
    return this.transaction(async em => {
      const identity = await em.findOneOrFail(WagerRow, { id }, { fields: ['walletId'] });
      const wallet = await em.findOneOrFail(WalletRow, { id: identity.walletId }, { lockMode: LockMode.PESSIMISTIC_WRITE });
      const row = await em.findOneOrFail(WagerRow, { id }, { refresh: true });
      const tx = hydrateWager(row);
      if (tx.state.status !== Status.PendingReference) return tx;
      return this.decide(em, tx, wallet, ctx);
    });
  }

  async retryDueReference() {
    return this.transaction(async em => {
      // O lock continua começando pela carteira, inclusive entre workers.
      const [candidate] = await em.execute<{ transaction_id: string }[]>(`
        select j.transaction_id from reference_retry j join wallet w on w.id=j.wallet_id
        where j.due_at <= clock_timestamp() order by j.due_at,j.transaction_id
        limit 1 for update of w skip locked`);
      if (!candidate) return null;
      // A seleção anterior pode ter visto um snapshot de antes da liberação do lock.
      const [job] = await em.execute<{ transaction_id: string; wallet_id: string; correlation_id: string; attempts: number }[]>(
        'select * from reference_retry where transaction_id=? and due_at<=clock_timestamp()', [candidate.transaction_id]);
      if (!job) return null;
      const row = await em.findOneOrFail(WagerRow, { id: job.transaction_id });
      if (row.status !== Status.PendingReference) {
        await em.execute('delete from reference_retry where transaction_id=?', [row.id]);
        return null;
      }
      const wallet = await em.findOneOrFail(WalletRow, { id: job.wallet_id });
      const ctx = { correlationId: job.correlation_id, at: new Date() };
      const attempt = job.attempts + 1;
      const tx = await this.decide(em, hydrateWager(row), wallet, ctx, attempt >= 8);
      if (tx.state.status === Status.PendingReference) {
        const delay = Math.min(60, 2 ** attempt);
        await em.execute("update reference_retry set attempts=?, due_at=clock_timestamp()+ ? * interval '1 second' where transaction_id=?",
          [attempt, delay, row.id]);
      }
      return { transaction: tx, attempt, correlationId: ctx.correlationId };
    });
  }

  private async receive(em: EntityManager, tx: WagerTransaction, identity: NonNullable<ProcessingContext['inbox']>, at: Date) {
    const message = InboxMessage.receive(identity.consumerName, identity.messageId, tx.state.payloadHash, at).markProcessed(at);
    // DO NOTHING espera o vencedor de uma corrida sem sobrescrever o hash vencedor.
    await em.createQueryBuilder(InboxRow).insert(inboxRow(message)).onConflict(['consumerName', 'messageId']).ignore().execute();
    const stored = await em.findOneOrFail(InboxRow, identity);
    if (stored.payloadHash !== tx.state.payloadHash) throw new DomainError('MESSAGE_ID_CONFLICT', 'Mensagem com conteúdo divergente.');
    if (!stored.processedAt) await em.nativeUpdate(InboxRow, identity, { processedAt: at });
  }

  private async decide(em: EntityManager, tx: WagerTransaction, row: WalletRow, ctx: ProcessingContext, expireIfMissing = false) {
    const input = tx.state.input;
    const reference = input.referenceExternalTransactionId === null ? null :
      await em.findOne(WagerRow, { providerId: input.providerId, externalTransactionId: input.referenceExternalTransactionId });
    const reversed = reference !== null && isReversal(input.kind) &&
      await em.count(WagerRow, { kind: input.kind, referenceTransactionId: reference.id, status: Status.Processed }) > 0;
    const next = tx.settle(hydrateWallet(row), ctx.at, randomUUID(), reference ? hydrateWager(reference) : null, reversed);
    if (tx.state.status === Status.PendingReference) {
      if (next.transaction.state.status === Status.PendingReference) {
        if (!expireIfMissing) return tx;
        next.transaction = tx.expireReference(next.wallet, ctx.at);
      }
      await em.execute('delete from reference_retry where transaction_id=?', [tx.state.id]);
      await em.nativeUpdate(WagerRow, { id: tx.state.id }, wagerRow(next.transaction));
    } else {
      await em.insert(WagerRow, wagerRow(next.transaction));
      if (next.transaction.state.status === Status.PendingReference) {
        await em.execute('insert into reference_retry (transaction_id,wallet_id,correlation_id) values (?,?,?)',
          [tx.state.id, row.id, ctx.correlationId]);
      }
    }
    if (next.entry) {
      await em.nativeUpdate(WalletRow, { id: row.id }, { balance: next.wallet.balance.toJSON().amount,
        version: next.wallet.version, updatedAt: next.wallet.updatedAt });
    }
    await this.saveEffects(em, next.transaction, next.wallet, next.entry, ctx);
    return next.transaction;
  }

  private async saveEffects(em: EntityManager, tx: WagerTransaction, wallet: Wallet, entry: WalletLedgerEntry | null, ctx: ProcessingContext) {
    const context = (): EventContext => ({ eventId: randomUUID(), correlationId: ctx.correlationId,
      causationId: ctx.inbox?.messageId ?? tx.state.id, occurredAt: ctx.at });
    const event = tx.state.status === Status.Processed ? WagerTransactionProcessed.from(tx, context()) :
      tx.state.status === Status.Rejected ? WagerTransactionRejected.from(tx, context()) : WagerTransactionPendingReference.from(tx, context());
    await em.insert(OutboxRow, outboxRow(OutboxMessage.enqueue(event)));
    if (entry) {
      await em.insert(LedgerRow, ledgerRow(entry, wallet.version));
      await em.insert(OutboxRow, outboxRow(OutboxMessage.enqueue(WalletBalanceChanged.from(wallet, entry, context()))));
    }
  }
}
