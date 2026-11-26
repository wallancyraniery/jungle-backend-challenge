import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { connectDatabase } from '../src/persistence/database';
import { LocalQueues, queues } from '../src/messaging/local-queues';
import { envelope, item, fields, money, openWallet, request, startFleet, submit, until, wager } from './fleet';

function integer(name: string, fallback: number, max: number) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < 1 || value > max) throw new Error(`${name}: use um inteiro de 1 a ${max}.`);
  return value;
}
const requests = integer('LOAD_REQUESTS', 36, 2000);
const concurrency = integer('LOAD_CONCURRENCY', 6, 24);
const walletCount = integer('LOAD_WALLETS', 4, 24);
const orm = await connectDatabase();
const broker = new LocalQueues();
const sql = (query: string, args: unknown[] = []) => orm.em.getConnection().execute(query, args);
const drain = () => until(async () => !(await sql('select 1 from outbox_message where published_at is null limit 1')).length, 60000);
const ticks = process.platform === 'linux' ? Number(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8' })) : 0;
function resources(pids: number[]) {
  if (!ticks) return { cpuMs: 0, rssMiB: 0 };
  let cpuMs = 0;
  let rssMiB = 0;
  for (const pid of pids) {
    const stat = item(readFileSync(`/proc/${pid}/stat`, 'utf8').split(') '), 1).split(' ');
    cpuMs += (Number(stat[11]) + Number(stat[12])) * 1000 / ticks;
    const rss = /^VmRSS:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, 'utf8'));
    rssMiB += Number(rss?.[1]) / 1024;
  }
  return { cpuMs, rssMiB };
}
async function locks(urls: string[]) {
  const samples = await Promise.all(urls.map(async url => {
    const text = await (await fetch(`${url}/metrics`)).text();
    const value = /^jungle_lock_conflict_total (\d+)$/m.exec(text);
    if (!value) throw new Error('Amostra de lock ausente.');
    return Number(value[1]);
  }));
  return samples.reduce((a, b) => a + b, 0);
}
async function run(fleet: Awaited<ReturnType<typeof startFleet>>, scenario: 'hot' | 'many' | 'duplicate' | 'sqs') {
  const urls = fleet.instances.map(i => i.url);
  const pids = fleet.instances.map(i => i.pid);
  const wallets: Awaited<ReturnType<typeof openWallet>>[] = [];
  for (let i = 0; i < (scenario === 'many' || scenario === 'sqs' ? walletCount : 1); i++)
    wallets.push(await openWallet(item(urls, i % urls.length), '5000.00'));
  const duplicate = wager(item(wallets, 0));
  const expectedDebits = wallets.map(() => 0);
  const tasks = Array.from({ length: requests }, (_, i) => {
    const index = i % wallets.length;
    const reject = scenario !== 'duplicate' && i % 8 === 7;
    if (!reject && (scenario !== 'duplicate' || i === 0)) expectedDebits[index] = item(expectedDebits, index) + 1;
    return { data: scenario === 'duplicate' ? duplicate : wager(item(wallets, index), reject ? '999999.00' : '1.00'), reject };
  });
  await drain();
  const locksBefore = await locks(urls);
  const before = resources(pids);
  let peakRss = before.rssMiB;
  let next = 0;
  let applied = 0;
  let rejected = 0;
  let replay = 0;
  let errors = 0;
  const latencies: number[] = [];
  const start = performance.now();
  const sample = setInterval(() => { peakRss = Math.max(peakRss, resources(pids).rssMiB); }, 100);
  try {
    await Promise.all(Array.from({ length: Math.min(concurrency, requests) }, async () => {
      while (next < requests) {
        const i = next++;
        const { data, reject } = item(tasks, i);
        const url = item(urls, i % urls.length);
        const begin = performance.now();
        try {
          let body: Record<string, unknown>;
          if (scenario === 'sqs') {
            await broker.send(queues.commands, envelope(data), data.walletId, data.externalTransactionId);
            let observed: Record<string, unknown> = {};
            await until(async () => {
              const response = await request(url, `/providers/synthetic/wagering/transactions/${data.externalTransactionId}`);
              if (response.status === 404) return false;
              if (!response.ok) throw new Error(`Consulta HTTP ${response.status}`);
              observed = await fields(response);
              return observed.status === 'REJECTED' || observed.status === 'PROCESSED';
            }, 30000, 25);
            body = observed;
          } else {
            const response = await submit(url, data);
            assert.equal(response.status, reject ? 422 : 200);
            body = await fields(response);
          }
          assert.equal(body.status, reject ? 'REJECTED' : 'PROCESSED');
          if (reject) { assert.equal(body.failureCode, 'INSUFFICIENT_BALANCE'); rejected++; }
          else if (body.idempotentReplay) replay++;
          else applied++;
        } catch { errors++; }
        latencies.push(performance.now() - begin);
      }
    }));
  } finally { clearInterval(sample); }
  const elapsed = performance.now() - start;
  const after = resources(pids);
  const lockConflicts = await locks(urls) - locksBefore;
  await drain();
  const ids = wallets.map(w => w.walletId);
  const [lag] = await sql(`select count(*)::int events, max(extract(epoch from (o.published_at-o.occurred_at))*1000)::float8 ms
    from outbox_message o join wager_transaction t on t.id=o.payload->'data'->>'transactionId'
    where t.kind <> 'OPENING' and t.wallet_id in (${ids.map(() => '?').join(',')})`, ids);
  let consistent = true;
  for (const [i, id] of ids.entries()) {
    const actual = await fields(await request(item(urls, 0), `/wallets/${id}/reconciliation`, {}));
    const expected = money(`${(5000n - BigInt(item(expectedDebits, i))).toString()}.00`);
    consistent &&= actual.consistent === true && actual.checkedEntries === item(expectedDebits, i) + 1 &&
      (actual.storedBalance as { amount: string }).amount === expected.amount;
  }
  latencies.sort((a, b) => a - b);
  const rounded = (n: number) => Number(n.toFixed(2));
  const percentile = (p: number) => rounded(item(latencies, Math.ceil(p * requests) - 1));
  console.log(`LOAD_RESULT ${JSON.stringify({ scenario, instances: urls.length, wallets: wallets.length, concurrency,
    requests, durationMs: rounded(elapsed), throughput: rounded(requests * 1000 / elapsed),
    p50: percentile(0.50), p95: percentile(0.95), p99: percentile(0.99), applied, rejected, replay,
    errors, errorRate: errors / requests, lockConflicts, events: lag?.events, maxOutboxLagMs: lag?.ms,
    cpuMs: ticks ? after.cpuMs - before.cpuMs : null, maxSampledRssMiB: ticks ? rounded(Math.max(peakRss, after.rssMiB)) : null, consistent })}`);
  assert.equal(errors, 0);
  assert.equal(consistent, true);
  assert.equal(lag?.events, applied * 2 + rejected);
  assert.equal(replay, scenario === 'duplicate' ? requests - 1 : 0);
}
try {
  for (const count of [1, 3]) {
    const fleet = await startFleet(count);
    try {
      for (const instance of fleet.instances) {
        const wallet = await openWallet(instance.url);
        assert.equal((await submit(instance.url, wager(wallet))).status, 200);
        const check = await fields(await request(instance.url, `/wallets/${wallet.walletId}/reconciliation`, {}));
        assert.equal(check.consistent, true);
      }
      for (const scenario of ['hot', 'many', 'duplicate', 'sqs'] as const) await run(fleet, scenario);
    } finally { await fleet.stop(); }
  }
} finally {
  broker.close();
  await orm.close(true);
}
