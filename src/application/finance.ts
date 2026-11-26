import { randomUUID } from 'node:crypto';
import { UniqueConstraintViolationException } from '@mikro-orm/core';
import type { MikroORM } from '@mikro-orm/postgresql';
import type { WagerInput, WagerTransaction, Wallet } from '../domain';
import { FinancialStore } from '../persistence/financial-store';
import { WalletRow, LedgerRow, WagerRow } from '../persistence/entities';
import { hydrateWager, hydrateWallet } from '../persistence/mapping';
import { fields, identifier, ledgerPage, readMoney, RequestError } from './contracts';
import { isLockConflict, type Telemetry } from './telemetry';

export interface CommandContext {
  correlationId: string;
  inbox?: { consumerName: string; messageId: string };
}
function walletView(wallet: Wallet) {
  return { id: wallet.id, playerId: wallet.playerId, balance: wallet.balance.toJSON(), version: wallet.version };
}
function wagerView(tx: WagerTransaction) {
  const { id, input, status, resultBalance, failureCode, referenceTransactionId, processedAt } = tx.state;
  return {
    transactionId: id,
    providerId: input.providerId,
    externalTransactionId: input.externalTransactionId,
    walletId: input.walletId,
    playerId: input.playerId,
    roundId: input.roundId,
    gameId: input.gameId,
    kind: input.kind,
    money: input.money.toJSON(),
    referenceExternalTransactionId: input.referenceExternalTransactionId,
    status,
    failureCode,
    balance: resultBalance?.toJSON() ?? null,
    referenceTransactionId,
    processedAt,
  };
}
export class FinanceApplication {
  readonly store: FinancialStore;
  constructor(
    readonly orm: MikroORM,
    readonly telemetry: Telemetry,
  ) {
    this.store = new FinancialStore(orm);
  }

  async open(body: unknown, correlationId: string) {
    const input = fields(body, ['playerId', 'initialBalance']);
    const initialBalance = readMoney(input.initialBalance);
    try {
      return walletView(
        await this.store.openWallet(
          {
            id: randomUUID(),
            playerId: identifier(input.playerId),
            at: new Date(),
            initialBalance,
            ...(initialBalance.isPositive() ? { opening: { entryId: randomUUID(), transactionId: randomUUID() } } : {}),
          },
          correlationId,
        ),
      );
    } catch (error) {
      if (error instanceof UniqueConstraintViolationException) throw new RequestError('WALLET_CONFLICT', 409);
      throw error;
    }
  }

  async submit(input: WagerInput, ctx: CommandContext) {
    const start = performance.now();
    const trace = {
      correlationId: ctx.correlationId,
      providerId: input.providerId,
      walletId: input.walletId,
      ...(ctx.inbox && { messageId: ctx.inbox.messageId }),
    };
    try {
      const result = await this.store.submit(input, { ...ctx, at: new Date() });
      const view = wagerView(result.transaction);
      this.telemetry.count(result.replay ? 'idempotent_replay' : `transaction_${view.status}`, {
        ...trace,
        transactionId: view.transactionId,
      });
      return { ...view, idempotentReplay: result.replay };
    } catch (error) {
      if (isLockConflict(error)) this.telemetry.count('lock_conflict', trace);
      throw error;
    } finally {
      this.telemetry.count('processing_ms', trace, performance.now() - start);
    }
  }

  async wallet(id: string) {
    const row = await this.orm.em.fork().findOne(WalletRow, { id });
    if (!row) throw new RequestError('WALLET_NOT_FOUND', 404);
    return walletView(hydrateWallet(row));
  }

  async transaction(identity: { id: string } | { providerId: string; externalTransactionId: string }) {
    const row = await this.orm.em.fork().findOne(WagerRow, identity);
    if (!row) throw new RequestError('TRANSACTION_NOT_FOUND', 404);
    return wagerView(hydrateWager(row));
  }

  async ledger(id: string, cursor: unknown, size: unknown) {
    const { limit, before } = ledgerPage(id, cursor, size);
    await this.wallet(id);
    const rows = await this.orm.em
      .fork()
      .find(
        LedgerRow,
        { walletId: id, ...(before && { walletVersion: { $lt: before } }) },
        { orderBy: { walletVersion: 'desc' }, limit: limit + 1 },
      );
    const items = rows.slice(0, limit).map((row) => ({
      id: row.id,
      transactionId: row.transactionId,
      walletVersion: row.walletVersion,
      direction: row.direction,
      money: { amount: row.amount, currency: row.currency },
      balanceBefore: { amount: row.balanceBefore, currency: row.currency },
      balanceAfter: { amount: row.balanceAfter, currency: row.currency },
      createdAt: row.createdAt.toISOString(),
    }));
    const nextCursor =
      rows.length > limit
        ? Buffer.from(JSON.stringify([1, id, items.at(-1)?.walletVersion])).toString('base64url')
        : null;
    return { items, nextCursor };
  }

  async reconcile(id: string, correlationId: string) {
    const [row] = await this.orm.em
      .getConnection()
      .execute<{ stored: string; calculated: string; difference: string; currency: string; entries: string }[]>(
        `
      select balance::text stored, net::text calculated, (balance-net)::text difference, currency, entries
      from wallet cross join lateral (
        select count(*)::text entries, coalesce(sum(case direction when 'CREDIT' then amount else -amount end),0.00) net
        from wallet_ledger_entry where wallet_id=wallet.id
      ) ledger where wallet.id=?`,
        [id],
      );
    if (!row) throw new RequestError('WALLET_NOT_FOUND', 404);
    const money = (amount: string) => ({ amount, currency: row.currency });
    const consistent = row.difference === '0.00';
    if (!consistent) this.telemetry.count('reconciliation_divergence', { walletId: id, correlationId });
    return {
      walletId: id,
      storedBalance: money(row.stored),
      calculatedBalance: money(row.calculated),
      difference: money(row.difference),
      consistent,
      checkedEntries: Number(row.entries),
    };
  }
}
