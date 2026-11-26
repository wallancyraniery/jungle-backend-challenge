import { expect, test } from 'bun:test';
import { item, fields, envelope, money, openWallet, request, startFleet, submit, until, wager } from '../../scripts/fleet';
import { LocalQueues, queues } from '../../src/messaging/local-queues';
import { connectDatabase } from '../../src/persistence/database';

test('três serviços completos disputam saldo, revertem, retomam e reconciliam após reinício', async () => {
  const orm = await connectDatabase();
  const broker = new LocalQueues();
  const sql = (query: string, args: unknown[] = []) => orm.em.getConnection().execute(query, args);
  let fleet = await startFleet(3);
  const base = (index: number) => item(fleet.instances, index % 3).url;
  const pids = () => fleet.instances.map(i => i.pid);
  const original = pids();
  expect(new Set(original).size).toBe(3);
  const expected = new Map<string, string>();
  const reconcile = async (id: string, amount: string) => {
    const result = await (await request(base(2), `/wallets/${id}/reconciliation`, {})).json();
    expect(result).toMatchObject({ consistent: true, calculatedBalance: money(amount), storedBalance: money(amount) });
    expected.set(id, amount);
  };
  const metrics = async () => Promise.all(fleet.instances.map(async i => (await fetch(`${i.url}/metrics`)).text()));
  try {
    const a = await openWallet(base(0));
    const b = await openWallet(base(1));
    const bet = wager(a, '25.00');
    const results = await Promise.all(Array.from({ length: 50 }, async (_, i) => fields(await submit(base(i), bet))));
    expect(results.filter(r => r.idempotentReplay === false)).toHaveLength(1);
    expect(results.filter(r => r.idempotentReplay === true)).toHaveLength(49);
    expect(new Set(results.map(r => r.transactionId)).size).toBe(1);
    await reconcile(a.walletId, '75.00');
    const racing = await Promise.all([submit(base(1), wager(b, '80.00')), submit(base(2), wager(b, '80.00'))]);
    expect(racing.map(r => r.status).sort()).toEqual([200, 422]);
    await reconcile(b.walletId, '20.00');

    await orm.em.fork().transactional(async holder => {
      await holder.execute('select id from wallet where id=? for update', [a.walletId]);
      const blocked = submit(base(0), wager(a));
      expect((await submit(base(1), wager(b))).status).toBe(200);
      expect((await blocked).status).toBe(503);
    });
    expect((await metrics())[0]).toContain('jungle_lock_conflict_total 1\n');
    await reconcile(b.walletId, '19.00');

    const reversal = (kind: string, reference = bet.externalTransactionId) =>
      ({ ...wager(a, '25.00'), kind, referenceExternalTransactionId: reference });
    const refunds = [reversal('REFUND'), reversal('REFUND')];
    const operations = [...refunds, reversal('ROLLBACK')];
    const settled = await Promise.all(operations.map(async (op, i) => fields(await submit(base(i), op))));
    expect(settled.filter(r => r.status === 'PROCESSED')).toHaveLength(2);
    expect(settled.find(r => r.status === 'REJECTED')?.failureCode).toBe('ALREADY_REVERSED');
    await reconcile(a.walletId, '125.00');
    const refund = item(refunds, settled.findIndex(r => r.kind === 'REFUND' && r.status === 'PROCESSED'));
    expect((await submit(base(2), reversal('ROLLBACK', refund.externalTransactionId))).status).toBe(200);
    await reconcile(a.walletId, '100.00');

    const identity = crypto.randomUUID();
    const conflict = await Promise.all([submit(base(1), wager(a), identity), submit(base(2), wager(b), identity)]);
    expect(conflict.map(r => r.status).sort()).toEqual([200, 409]);
    const finalA = item(conflict, 0).status === 200 ? '99.00' : '100.00';
    const finalB = item(conflict, 1).status === 200 ? '18.00' : '19.00';
    await reconcile(a.walletId, finalA);
    await reconcile(b.walletId, finalB);
    const max = `${'9'.repeat(30)}.99`;
    const limit = await openWallet(base(0), max);
    expect((await fields(await submit(base(0), { ...wager(limit, '0.01'), kind: 'WIN' }))).failureCode).toBe('AMOUNT_OUT_OF_RANGE');
    await reconcile(limit.walletId, max);

    const pendingWallet = await openWallet(base(2));
    const later = wager(pendingWallet);
    const early = { ...wager(pendingWallet), kind: 'REFUND', referenceExternalTransactionId: later.externalTransactionId };
    await broker.send(queues.commands, envelope(early), early.walletId, early.externalTransactionId);
    const txPath = `/providers/synthetic/wagering/transactions/${early.externalTransactionId}`;
    await until(async () => (await fields(await request(base(0), txPath))).status === 'PENDING_REFERENCE');
    await reconcile(pendingWallet.walletId, '100.00');

    await fleet.stop();
    fleet = await startFleet(3);
    expect(pids().every(pid => !original.includes(pid))).toBe(true);
    console.log(JSON.stringify({ originalPids: original, restartedPids: pids() }));
    expect((await submit(base(1), later)).status).toBe(200);
    await until(async () => (await fields(await request(base(0), txPath))).status === 'PROCESSED');
    const replay = await fields(await submit(base(0), bet));
    expect(replay).toMatchObject({ transactionId: item(results, 0).transactionId, balance: money('75.00'), idempotentReplay: true });
    // Mantém escrita e leitura concorrentes no mesmo agregado durante o ensaio.
    const writes = Array.from({ length: 18 }, (_, i) => submit(base(i), wager(pendingWallet)));
    const reads = Array.from({ length: 12 }, (_, i) => request(base(i), `/wallets/${pendingWallet.walletId}/reconciliation`, {}));
    const [responses, snapshots] = await Promise.all([Promise.all(writes), Promise.all(reads)]);
    expect(responses.every(r => r.status === 200)).toBe(true);
    for (const r of snapshots) expect((await fields(r)).consistent).toBe(true);
    expected.set(pendingWallet.walletId, '82.00');
    for (const [id, amount] of expected) await reconcile(id, amount);
    await until(async () => !(await sql('select 1 from outbox_message where published_at is null limit 1')).length);
    expect(await sql('select * from reference_retry')).toHaveLength(0);
    expect(await sql('select * from inbox_message where processed_at is not null')).toHaveLength(1);
    expect(await sql('select * from wallet_ledger_entry where transaction_id=?', [replay.transactionId])).toHaveLength(1);
    const scrapes = await metrics();
    expect(scrapes.every(s => s.includes('jungle_outbox_pending 0\n'))).toBe(true);
  } finally {
    await fleet.stop();
    broker.close();
    await orm.close(true);
  }
});
