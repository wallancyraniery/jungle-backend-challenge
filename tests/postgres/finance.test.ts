import { afterAll, beforeAll, expect, test } from 'bun:test';
import { connectDatabase } from '../../src/persistence/database';
import { FinancialStore } from '../../src/persistence/financial-store';
import { InboxRow, LedgerRow, OutboxRow, WagerRow, WalletRow } from '../../src/persistence/entities';
import { hydrateInbox, hydrateLedger, hydrateOutbox, hydrateWager, hydrateWallet } from '../../src/persistence/mapping';
import { FailureCode, WagerTransactionKind as Kind, WagerTransactionStatus as Status } from '../../src/domain';
import { betInput, brl, context } from './fixtures';

let orm: Awaited<ReturnType<typeof connectDatabase>>;
let store: FinancialStore;
const sql = (query: string, params: unknown[] = []) => orm.em.getConnection().execute(query, params);
beforeAll(async () => {
  orm = await connectDatabase();
  // O ensaio de down/up só é permitido em um banco de teste vazio.
  const tables = await sql("select tablename from pg_tables where schemaname = 'public'");
  if (tables.length) throw new Error('A suíte de migrations exige um banco descartável vazio.');
  const version = (await sql('show server_version'))[0]?.server_version;
  expect(version).toMatch(/^17[.]/);
  console.log('PostgreSQL', version);
  await orm.migrator.up({ to: 'Migration202611250001' });
  await sql("insert into wallet values ('legacy','legacy','BRL',0.00,1,now(),now())");
  await sql(`insert into wager_transaction (id,wallet_id,player_id,provider_id,external_transaction_id,idempotency_key,
    payload_hash,round_id,game_id,kind,amount,currency,reference_external_transaction_id,status,created_at)
    values ('legacy-r','legacy','legacy','p','r','k',repeat('a',64),'round','game','REFUND',1.00,'BRL','bet','PENDING_REFERENCE',now())`);
  await orm.migrator.up();
  expect(await sql("select transaction_id from reference_retry")).toEqual([{transaction_id:'legacy-r'}]);
  await orm.migrator.down();
  expect(await sql("select status from wager_transaction where id='legacy-r'")).toEqual([{status:'PENDING_REFERENCE'}]);
  await orm.migrator.up();
  expect(await orm.migrator.getPendingMigrations()).toHaveLength(0);
  await orm.migrator.down({ to: 0 });
  expect(await sql("select to_regclass('wallet') as wallet, to_regtype('financial_amount') as amount")).toEqual([{ wallet: null, amount: null }]);
  expect(await orm.migrator.getPendingMigrations()).toHaveLength(2);
  await orm.migrator.up();
  await orm.migrator.up();
  expect(await orm.migrator.getExecutedMigrations()).toHaveLength(2);
  store = new FinancialStore(orm);
});
afterAll(async () => { if (orm) await orm.close(true); });

async function open(id: string, amount = '100.00') {
  return store.openWallet({ id, playerId: id, initialBalance: brl(amount), at: context.at,
    ...(amount === '0.00' ? {} : { opening: { entryId: `${id}-entry`, transactionId: `${id}-opening` } }) }, context.correlationId);
}
async function reconcile(id: string, expected: string) {
  const rows = await sql(`select w.balance::text as stored, coalesce(sum(case e.direction when 'CREDIT' then e.amount else -e.amount end), 0.00)::text as rebuilt
    from wallet w left join wallet_ledger_entry e on e.wallet_id = w.id where w.id = ? group by w.id`, [id]);
  expect(rows).toEqual([{ stored: expected, rebuilt: expected }]);
}
async function sqlFailure(query: string, params: unknown[], code: string) {
  let observed: unknown;
  try { await sql(query, params); } catch (error) { observed = (error as { code?: string }).code; }
  expect(observed).toBe(code);
}

test('mapeia as cinco entidades, inclusive o último centavo da faixa, e reconcilia após novo EntityManager', async () => {
  const id = 'range';
  const max = `${'9'.repeat(30)}.99`;
  await open(id, max);
  const input = { ...betInput(id, 'cent'), money: brl('0.01') };
  const delivery = { ...context, inbox: { consumerName: 'worker', messageId: 'test-message' } };
  const first = await store.submit(input, delivery);
  const second = await store.submit(input, delivery);
  expect(second.replay).toBe(true);
  expect(second.transaction.state).toEqual(first.transaction.state);
  const em = orm.em.fork();
  const wallet = hydrateWallet(await em.findOneOrFail(WalletRow, { id }));
  expect(wallet.version).toBe(2);
  expect(wallet.balance.toJSON().amount).toBe(`${'9'.repeat(30)}.98`);
  const tx = hydrateWager(await em.findOneOrFail(WagerRow, { idempotencyKey: 'cent' }));
  expect(tx.state.resultBalance?.equals(wallet.balance)).toBe(true);
  const ledger = hydrateLedger(await em.findOneOrFail(LedgerRow, { transactionId: tx.state.id }));
  expect(ledger.balanceBefore.toJSON().amount).toBe(max);
  expect(ledger.isBalanced()).toBe(true);
  const inbox = hydrateInbox(await em.findOneOrFail(InboxRow, delivery.inbox));
  expect(inbox.state.processedAt).toBe(context.at.toISOString());
  expect(inbox.state.payloadHash).toBe(tx.state.payloadHash);
  const events = await em.find(OutboxRow, { aggregateId: wallet.id, eventType: 'WalletBalanceChanged' });
  expect(events).toHaveLength(2);
  expect(events.some(row => hydrateOutbox(row).state.payload.data.walletVersion === 2)).toBe(true);
  await reconcile(id, `${'9'.repeat(30)}.98`);
});

test('PostgreSQL rejeita duplicatas, saldos inválidos, precisão excedente, órfãos e mutação do ledger', async () => {
  const id = 'constraints';
  await open(id);
  await sqlFailure("insert into wallet select 'other',player_id,currency,balance,version,created_at,updated_at from wallet where id=?", [id], '23505');
  for (const balance of ['-0.01', '1.001', '1e30', 'NaN', 'Infinity']) {
    await sqlFailure('update wallet set balance=? where id=?', [balance, id], '23514');
  }
  await sqlFailure('update wallet set version=version+1 where id=?', [id], '23514');
  await sqlFailure('update wallet set balance=balance-1,version=version+1 where id=?', [id], '23514');
  await sqlFailure("update wallet_ledger_entry set direction='DEBIT' where wallet_id=?", [id], '23514');
  await sqlFailure('delete from wallet_ledger_entry where wallet_id=?', [id], '23514');
  await sqlFailure('truncate wallet_ledger_entry', [], '23514');
  await sqlFailure(`insert into wallet_ledger_entry select 'other-entry',wallet_id,transaction_id,wallet_version+1,direction,amount,currency,balance_before,balance_after,created_at
    from wallet_ledger_entry where wallet_id=?`, [id], '23505');
  await sqlFailure(`insert into wallet_ledger_entry select 'orphan',wallet_id,'missing',2,direction,amount,currency,balance_before,balance_after,created_at
    from wallet_ledger_entry where wallet_id=?`, [id], '23503');
  const base = betInput(id, 'unique');
  await store.submit(base, { ...context, inbox: { consumerName: 'worker', messageId: 'unique' } });
  await sqlFailure("insert into inbox_message select * from inbox_message where message_id='unique'", [], '23505');
  const fields = 'wallet_id,player_id,provider_id,payload_hash,round_id,game_id,kind,amount,currency,created_at,status';
  for (const [external, key] of [['unique', 'different'], ['different', 'unique']]) {
    await sqlFailure(`insert into wager_transaction (id,external_transaction_id,idempotency_key,${fields})
      select 'other-tx',?,?,wallet_id,player_id,provider_id,payload_hash,round_id,game_id,kind,amount,currency,created_at,'PENDING'
      from wager_transaction where idempotency_key='unique'`, [external, key], '23505');
  }
  await sqlFailure("update wager_transaction set status='PENDING' where idempotency_key='unique'", [], '23514');
  await reconcile(id, '20.00');
});

test('desfaz inbox, saldo, versão, transação, ledger e eventos em falha de escrita da outbox', async () => {
  const id = 'atomic';
  await open(id);
  // Falha de infraestrutura controlada e restrita aos eventos deste cenário.
  await sql(`create function test_fail_event() returns trigger language plpgsql as $$
    begin if new.aggregate_id = 'atomic' then raise exception 'synthetic write failure'; end if; return new; end $$`);
  await sql('create trigger test_fail_event before insert on outbox_message for each row execute function test_fail_event()');
  const delivery = { ...context, correlationId: 'atomic-only', inbox: { consumerName: 'worker', messageId: id } };
  try {
    await expect(store.submit(betInput(id, id), delivery)).rejects.toThrow('synthetic write failure');
  } finally {
    await sql('drop trigger test_fail_event on outbox_message');
    await sql('drop function test_fail_event()');
  }
  const em = orm.em.fork();
  expect((await em.findOneOrFail(WalletRow, { id })).version).toBe(1);
  expect(await em.count(WagerRow, { walletId: id })).toBe(1);
  expect(await em.count(LedgerRow, { walletId: id })).toBe(1);
  expect(await em.count(InboxRow, delivery.inbox)).toBe(0);
  expect(await em.count(OutboxRow, { payload: { correlationId: 'atomic-only' } })).toBe(0);
  expect(await em.count(OutboxRow, { aggregateId: { $in: [id, `${id}-opening`] } })).toBe(2);
  await reconcile(id, '100.00');
  await store.submit(betInput(id, id), delivery);
  await reconcile(id, '20.00');
});

test('resolve referência fora de ordem, protege reversão por tipo e preserva resposta histórica', async () => {
  const id = 'reverse';
  await open(id);
  const base = betInput(id, 'reversed-bet');
  const refund = { ...betInput(id, 'refund'), kind: Kind.Refund, referenceExternalTransactionId: base.externalTransactionId };
  const pending = await store.submit(refund, context);
  expect(pending.transaction.state.status).toBe(Status.PendingReference);
  await store.submit(base, context);
  const processed = await store.resumePending(pending.transaction.state.id, context);
  expect(processed.state.resultBalance?.toJSON().amount).toBe('100.00');
  expect((await store.resumePending(processed.state.id, context)).state).toEqual(processed.state);
  const rollback = { ...refund, kind: Kind.Rollback, idempotencyKey: 'rollback', externalTransactionId: 'rollback' };
  await store.submit(rollback, context);
  const duplicate = { ...refund, idempotencyKey: 'refund2', externalTransactionId: 'refund2' };
  expect((await store.submit(duplicate, context)).transaction.state.failureCode).toBe(FailureCode.AlreadyReversed);
  await sqlFailure(`insert into wager_transaction select (jsonb_populate_record(null::wager_transaction,
    to_jsonb(t) || '{"id":"duplicate-refund","external_transaction_id":"extra","idempotency_key":"extra"}')).*
    from wager_transaction t where t.id=?`, [processed.state.id], '23505');
  await sqlFailure(`insert into wager_transaction select (jsonb_populate_record(null::wager_transaction,
    to_jsonb(t) || '{"id":"invalid-refund","round_id":"different","external_transaction_id":"extra","idempotency_key":"extra"}')).*
    from wager_transaction t where t.id=?`, [processed.state.id], '23514');
  expect((await store.submit(base, context)).transaction.state.resultBalance?.toJSON().amount).toBe('20.00');
  await expect(store.submit({ ...base, money: brl('0.01') }, context)).rejects.toThrow(expect.objectContaining({ code: 'IDEMPOTENCY_CONFLICT' }));
  await reconcile(id, '180.00');
});

test('lock de linha permite progresso em outra carteira enquanto bloqueia a mesma', async () => {
  const id = 'locked';
  await open(id);
  await open('independent');
  await orm.em.fork().transactional(async holder => {
    await holder.execute('select id from wallet where id=? for update', [id]);
    await expect(orm.em.fork().transactional(async contender => {
      await contender.execute("set local lock_timeout = '200ms'");
      await contender.execute('select id from wallet where id=? for update', [id]);
    })).rejects.toThrow('lock timeout');
    expect((await store.submit(betInput('independent', 'outside-lock'), context)).transaction.state.status).toBe(Status.Processed);
  });
  await reconcile(id, '100.00');
  await reconcile('independent', '20.00');
});

test('três processos disputam 100 com duas identidades de débito de 80 e uma repetição', async () => {
  const id = 'parallel';
  await open(id);
  const children = ['race-a', 'race-b', 'race-a'].map(external => Bun.spawn(
    [process.execPath, '--smol', 'tests/postgres/worker.ts', id, external], { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' }));
  try {
    await Promise.all(children.map(async child => {
      const reader = child.stdout.getReader();
      const ready = await reader.read();
      reader.releaseLock();
      expect(new TextDecoder().decode(ready.value).trim()).toBe('ready');
    }));
    for (const child of children) child.stdin.end();
    for (const child of children) {
      if (await child.exited !== 0) throw new Error(await new Response(child.stderr).text());
    }
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill();
  }
  const em = orm.em.fork();
  expect(await em.count(WagerRow, { walletId: id, kind: Kind.Bet, status: Status.Processed })).toBe(1);
  expect(await em.count(WagerRow, { walletId: id, kind: Kind.Bet, status: Status.Rejected, failureCode: FailureCode.InsufficientBalance })).toBe(1);
  expect(await em.count(LedgerRow, { walletId: id })).toBe(2);
  expect((await em.findOneOrFail(WalletRow, { id })).version).toBe(2);
  await reconcile(id, '20.00');
}, 60000);

test('50 entregas paralelas preservam um resultado inclusive após reabrir a conexão', async () => {
  const id = 'redelivery';
  await open(id);
  const input = betInput(id, 'repeat-50');
  const delivery = { ...context, inbox: { consumerName: 'worker', messageId: 'repeat-50' } };
  const results = await Promise.all(Array.from({ length: 50 }, () => store.submit(input, delivery)));
  expect(results.filter(result => !result.replay)).toHaveLength(1);
  expect(new Set(results.map(result => result.transaction.state.id)).size).toBe(1);
  const next = await connectDatabase();
  try {
    const restarted = new FinancialStore(next);
    const conflict = { ...input, externalTransactionId: 'other-message', idempotencyKey: 'other-message', money: brl('0.01') };
    await expect(restarted.submit(conflict, delivery)).rejects.toThrow(expect.objectContaining({ code: 'MESSAGE_ID_CONFLICT' }));
    await expect(restarted.submit({ ...input, walletId: 'missing' }, context)).rejects.toThrow(expect.objectContaining({ code: 'IDEMPOTENCY_CONFLICT' }));
    await expect(restarted.submit(betInput('missing', 'new-id'), context)).rejects.toThrow(expect.objectContaining({ code: 'WALLET_NOT_FOUND' }));
    expect((await restarted.submit(input, delivery)).replay).toBe(true);
    const em = next.em.fork();
    expect(await em.count(InboxRow, delivery.inbox)).toBe(1);
    expect(await em.count(WagerRow, { walletId: id, kind: Kind.Bet })).toBe(1);
    expect(await em.count(LedgerRow, { walletId: id })).toBe(2);
    expect(await em.count(OutboxRow, { aggregateId: id, eventType: 'WalletBalanceChanged' })).toBe(2);
  } finally { await next.close(); }
  await reconcile(id, '20.00');
});

test('abertura zerada, LOSS e recusa de lançamentos fabricados no commit', async () => {
  const id = 'zero-opening';
  await open(id, '0.00');
  const loss = { ...betInput(id, 'loss-db'), kind: Kind.Loss, money: brl('0.00') };
  const result = await store.submit(loss, context);
  const em = orm.em.fork();
  expect(result.transaction.state.status).toBe(Status.Processed);
  await sqlFailure('delete from wager_transaction where id=?', [result.transaction.state.id], '23514');
  expect((await store.submit(loss, context)).replay).toBe(true);
  expect((await em.findOneOrFail(WalletRow, { id })).version).toBe(1);
  expect(await em.count(LedgerRow, { walletId: id })).toBe(0);
  expect(await em.count(OutboxRow, { aggregateId: id })).toBe(0);
  expect(await em.count(OutboxRow, { aggregateId: result.transaction.state.id, eventType: 'WagerTransactionProcessed' })).toBe(1);
  await sqlFailure(`insert into wallet_ledger_entry values ('fake',?,?,1,'CREDIT',1.00,'BRL',0.00,1.00,now())`, [id, result.transaction.state.id], '23514');
  await sqlFailure(`insert into wager_transaction select (jsonb_populate_record(null::wager_transaction,
    to_jsonb(t) || '{"id":"fake-win","kind":"WIN","amount":"1.00","external_transaction_id":"extra","idempotency_key":"extra"}')).*
    from wager_transaction t where t.id=?`, [result.transaction.state.id], '23514');
  await reconcile(id, '0.00');
});
