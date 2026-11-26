import { RequestError } from '../../src/application/contracts';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { LedgerDirection } from '../../src/domain';
import { FinanceApplication } from '../../src/application/finance';
import { Telemetry } from '../../src/application/telemetry';
import { startHttp } from '../../src/http/server';
import { LocalQueues, queues } from '../../src/messaging/local-queues';
import { CommandConsumer, eventSender, OutboxPublisher } from '../../src/messaging/workers';
import { connectDatabase } from '../../src/persistence/database';

let orm: Awaited<ReturnType<typeof connectDatabase>>;
let app: FinanceApplication;
let server: INestApplication;
let broker: LocalQueues;
let base: string;
let consumer: CommandConsumer;
let publisher: OutboxPublisher;
const telemetry = new Telemetry();
const sql = (query: string, args: unknown[] = []) => orm.em.getConnection().execute(query, args);
const money = (amount: string) => ({ amount, currency: 'BRL' });
beforeAll(async () => {
  if (!process.env.JUNGLE_TEST_BROKER) throw new Error('Use bun run test:system para criar um ambiente exclusivo.');
  orm = await connectDatabase();
  if ((await sql('select id from wallet limit 1')).length) throw new Error('Banco de teste deve estar vazio.');
  broker = new LocalQueues();
  app = new FinanceApplication(orm, telemetry);
  server = await startHttp(app, broker, 0);
  base = await server.getUrl();
  consumer = new CommandConsumer(broker, app, telemetry, 3);
  publisher = new OutboxPublisher(orm, eventSender(broker), telemetry);
});
afterAll(async () => {
  await server?.close();
  broker?.close();
  await orm?.close(true);
});

async function http<T extends object = Record<string, unknown>>(path: string, payload?: unknown, key?: string) {
  const response = await fetch(base + path, {
    method: payload === undefined ? 'GET' : 'POST',
    headers: {
      'content-type': 'application/json',
      'x-correlation-id': 'system-test',
      ...(key && { 'idempotency-key': key }),
    },
    ...(payload !== undefined && { body: JSON.stringify(payload) }),
  });
  expect(response.headers.get('x-correlation-id')).toBe('system-test');
  return { status: response.status, body: (await response.json()) as T };
}
async function open(playerId: string) {
  const result = await http('/wallets', { playerId, initialBalance: money('100.00') });
  expect(result.status).toBe(201);
  return String(result.body.id);
}
function bet(walletId: string, playerId: string, externalId: string) {
  return {
    walletId,
    playerId,
    externalTransactionId: externalId,
    providerId: 'test-provider',
    roundId: 'round',
    gameId: 'game',
    kind: 'BET',
    money: money('25.00'),
  };
}
function command(data: ReturnType<typeof bet>, messageId: string) {
  return JSON.stringify({
    messageId,
    correlationId: 'system-test',
    occurredAt: new Date().toISOString(),
    type: 'WagerTransactionRequested',
    data: { ...data, idempotencyKey: data.externalTransactionId },
  });
}
async function send(body: string) {
  await broker.send(queues.commands, body, 'test-group', randomUUID());
}
async function reconcile(id: string, amount: string) {
  const result = await http(`/wallets/${id}/reconciliation`, {});
  expect(result.body).toMatchObject({
    consistent: true,
    storedBalance: money(amount),
    calculatedBalance: money(amount),
    difference: money('0.00'),
  });
}
async function eventually(probe: () => Promise<boolean>, timeout = 18000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await probe()) return;
    await Bun.sleep(100);
  }
  throw new Error('Condição não atingida no prazo.');
}
async function killAtBoundary(role: string) {
  const child = Bun.spawn([process.execPath, '--smol', 'tests/system/boundary-worker.ts', role], {
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const watchdog = setTimeout(() => child.kill('SIGKILL'), 20000);
  try {
    let output = '';
    const reader = child.stdout.getReader();
    while (true) {
      const { value, done } = await reader.read();
      if (done) throw new Error(`Barreira ausente: ${await new Response(child.stderr).text()}`);
      output += new TextDecoder().decode(value);
      const match = /^BOUNDARY ([^\n]+)\n/m.exec(output);
      if (match?.[1]) {
        child.kill('SIGKILL');
        await child.exited;
        expect(child.signalCode).toBe('SIGKILL');
        return match[1];
      }
    }
  } finally {
    clearTimeout(watchdog);
    if (child.exitCode === null) child.kill();
  }
}

test('nove rotas, contratos, paginação e replay histórico entre HTTP e SQS', async () => {
  expect((await http('/health/ready')).status).toBe(200);
  expect((await http('/health/live')).status).toBe(200);
  const id = await open('channels');
  expect((await http('/wallets', { playerId: 'channels', initialBalance: money('0.00') })).status).toBe(409);
  expect((await http('/wallets/missing')).status).toBe(404);
  const data = bet(id, 'channels', 'bet-channel');
  expect((await http('/wagering/transactions', data)).status).toBe(400);
  expect(
    (await http('/wagering/transactions', { ...data, money: { amount: 25, currency: 'BRL' } }, 'bad')).status,
  ).toBe(400);
  const placed = await http('/wagering/transactions', data, data.externalTransactionId);
  expect(placed.status).toBe(200);
  expect(placed.body.balance).toEqual(money('75.00'));
  const pendingPage = await http<Awaited<ReturnType<FinanceApplication['ledger']>>>(`/wallets/${id}/ledger?limit=1`);
  expect(pendingPage.body.items[0]?.direction).toBe(LedgerDirection.Debit);
  await send(command(data, 'channel-message'));
  expect(await consumer.once()).toBe(true);
  const win = { ...data, externalTransactionId: 'win-channel', kind: 'WIN' };
  await send(command(win, 'win-message'));
  expect(await consumer.once()).toBe(true);
  expect((await http('/wagering/transactions', win, win.externalTransactionId)).body.idempotentReplay).toBe(true);
  const replay = await http('/wagering/transactions', data, data.externalTransactionId);
  expect(replay.body).toMatchObject({
    idempotentReplay: true,
    balance: money('75.00'),
    transactionId: placed.body.transactionId,
  });
  const continued = await http<Awaited<ReturnType<FinanceApplication['ledger']>>>(
    `/wallets/${id}/ledger?cursor=${pendingPage.body.nextCursor}&limit=1`,
  );
  expect(continued.body.items[0]?.walletVersion).toBe(1);
  expect(continued.body.nextCursor).toBeNull();
  expect((await http(`/wallets/${id}/ledger?cursor=invalid`)).status).toBe(400);
  expect((await http(`/wagering/transactions/${placed.body.transactionId}`)).body.balance).toEqual(money('75.00'));
  expect((await http('/providers/test-provider/wagering/transactions/bet-channel')).body.transactionId).toBe(
    placed.body.transactionId,
  );
  expect(
    (await http('/wagering/transactions', { ...data, money: money('5.00') }, data.externalTransactionId)).status,
  ).toBe(409);
  const rejected = await http(
    '/wagering/transactions',
    { ...data, externalTransactionId: 'large', money: money('900.00') },
    'large',
  );
  expect(rejected.status).toBe(422);
  expect((await http(`/wallets/${id}`)).body.balance).toEqual(money('100.00'));
  await reconcile(id, '100.00');
  // Uma divergência induzida apenas no banco descartável é sinalizada e permanece observável.
  await sql('alter table wallet disable trigger wallet_movement');
  try {
    await sql('update wallet set balance=101.00 where id=?', [id]);
    expect((await http(`/wallets/${id}/reconciliation`, {})).body).toMatchObject({
      consistent: false,
      difference: money('1.00'),
    });
    expect((await http(`/wallets/${id}`)).body.balance).toEqual(money('101.00'));
    expect(telemetry.counters.get('reconciliation_divergence')).toBe(1);
  } finally {
    await sql('update wallet set balance=100.00 where id=?', [id]);
    await sql('alter table wallet enable trigger wallet_movement');
  }
});

test('inbox divergente e envelope inválido chegam à DLQ; falha transitória volta à fila', async () => {
  const id = await open('delivery');
  const first = bet(id, 'delivery', 'delivery-first');
  await send(command(first, 'shared'));
  await consumer.once();
  await send(command({ ...first, externalTransactionId: 'delivery-second' }, 'shared'));
  await consumer.once();
  const scrape = await (await fetch(`${base}/metrics`)).text();
  expect(scrape).toContain('jungle_dlq_sent_total 1\n');
  expect(scrape).toContain('jungle_dlq_visible 1\n');
  const dead = await broker.receive(queues.dead, 5);
  expect(JSON.parse(dead?.Body ?? '{}').messageId).toBe('shared');
  await broker.ack(queues.dead, String(dead?.ReceiptHandle));
  await send('invalid-json');
  await consumer.once();
  const malformed = await broker.receive(queues.dead, 5);
  expect(malformed?.Body).toBe('invalid-json');
  await broker.ack(queues.dead, String(malformed?.ReceiptHandle));
  const transientBody = command({ ...first, walletId: 'missing', externalTransactionId: 'retry' }, 'retry');
  await send(transientBody);
  await eventually(async () => {
    await consumer.once();
    const item = await broker.receive(queues.dead, 5, 0);
    if (!item) return false;
    expect(item.Body).toBe(transientBody);
    await broker.ack(queues.dead, String(item.ReceiptHandle));
    return true;
  }, 25000);
  expect(telemetry.counters.get('command_retry')).toBeGreaterThanOrEqual(1);
  await reconcile(id, '75.00');
});

test('SIGKILL depois do commit e antes do ACK preserva um débito após redelivery', async () => {
  const id = await open('crash');
  const data = bet(id, 'crash', 'crash-ack');
  await send(command(data, 'before-ack'));
  const transactionId = await killAtBoundary('consumer');
  expect((await http(`/wagering/transactions/${transactionId}`)).body.status).toBe('PROCESSED');
  expect(
    (await sql('select published_at from outbox_message where aggregate_id=?', [transactionId]))[0]?.published_at,
  ).toBeNull();
  const before = telemetry.counters.get('idempotent_replay') ?? 0;
  await eventually(() => consumer.once());
  expect(telemetry.counters.get('idempotent_replay')).toBe(before + 1);
  expect(await sql('select id from wallet_ledger_entry where transaction_id=?', [transactionId])).toHaveLength(1);
  await reconcile(id, '75.00');
});

test('referência fora de ordem, retomada entre processos e esgotamento auditável', async () => {
  const id = await open('pending');
  const data = bet(id, 'pending', 'later-bet');
  const refund = {
    ...data,
    kind: 'REFUND',
    externalTransactionId: 'earlier-refund',
    referenceExternalTransactionId: 'later-bet',
  };
  const pending = await http('/wagering/transactions', refund, 'earlier-refund');
  expect(pending.status).toBe(202);
  const txid = String(pending.body.transactionId);
  const due = () => sql('update reference_retry set due_at=clock_timestamp() where transaction_id=?', [txid]);
  await due();
  expect(await killAtBoundary('reference')).toBe(txid);
  expect(
    (await sql('select attempts,due_at>now() waiting from reference_retry where transaction_id=?', [txid]))[0],
  ).toEqual({ attempts: 1, waiting: true });
  await http('/wagering/transactions', data, data.externalTransactionId);
  await due();
  const jobs = await Promise.all([app.store.retryDueReference(), app.store.retryDueReference()]);
  expect(jobs.filter(Boolean)).toHaveLength(1);
  const replay = await http('/wagering/transactions', refund, 'earlier-refund');
  expect(replay.body).toMatchObject({ status: 'PROCESSED', balance: money('100.00'), idempotentReplay: true });
  const expired = await http(
    '/wagering/transactions',
    { ...refund, externalTransactionId: 'expire', referenceExternalTransactionId: 'absent' },
    'expire',
  );
  for (let index = 0; index < 8; index++) {
    await sql('update reference_retry set due_at=now() where transaction_id=?', [expired.body.transactionId]);
    await app.store.retryDueReference();
  }
  expect((await http(`/wagering/transactions/${expired.body.transactionId}`)).body.failureCode).toBe(
    'REFERENCE_NOT_FOUND',
  );
  expect(
    await sql("select id from outbox_message where aggregate_id=? and event_type='WagerTransactionRejected'", [
      expired.body.transactionId,
    ]),
  ).toHaveLength(1);
  await reconcile(id, '100.00');
});

test('publishers concorrentes, retomada de lease após SIGKILL e identificação estável na republicação', async () => {
  const [abandoned, second] = await Promise.all([killAtBoundary('publisher'), killAtBoundary('publisher')]);
  expect(abandoned).not.toBe(second);
  const [lease] = await sql('select published_at, lease_token, attempts from outbox_message where id=?', [abandoned]);
  expect(lease?.published_at).toBeNull();
  expect(lease?.lease_token).toBeTruthy();
  const sends = new Map<string, number>();
  const sendEvent = eventSender(broker);
  const deliver: typeof sendEvent = async (event) => {
    sends.set(event.eventId, (sends.get(event.eventId) ?? 0) + 1);
    await sendEvent(event);
  };
  const a = new OutboxPublisher(orm, deliver, telemetry);
  const b = new OutboxPublisher(orm, deliver, telemetry);
  const drain = async (worker: OutboxPublisher) => {
    while (await worker.once()) {}
  };
  await Promise.all([drain(a), drain(b)]);
  expect(sends.size).toBeGreaterThan(1);
  expect(Math.max(...sends.values())).toBe(1);
  await eventually(async () => {
    await a.once();
    return !(await sql('select id from outbox_message where published_at is null')).length;
  });
  expect((await sql('select attempts from outbox_message where id=?', [abandoned]))[0]?.attempts).toBe(2);
  expect((await sql('select attempts from outbox_message where id=?', [second]))[0]?.attempts).toBe(2);
  expect(await sql('select id from outbox_message where published_at is null')).toHaveLength(0);
  const emitted = await sql('select id from outbox_message');
  const observed = new Set<string>();
  let replayBody = '';
  await eventually(async () => {
    const item = await broker.receive(queues.events, 5, 0);
    if (item?.ReceiptHandle && item.Body) {
      const event = JSON.parse(item.Body);
      if (event.eventId === abandoned) replayBody = item.Body;
      observed.add(event.eventId);
      await broker.ack(queues.events, item.ReceiptHandle);
    }
    return observed.size === emitted.length;
  }, 25000);
  expect([...observed].sort()).toEqual(emitted.map((row) => row.id).sort());
  expect(JSON.parse(replayBody).eventId).toBe(abandoned);
  // Simula um segundo transporte fora da janela de deduplicação FIFO com o mesmo evento lógico.
  await sql('create table test_event_receipt (event_id text primary key)');
  await sql('insert into test_event_receipt values (?)', [abandoned]);
  await broker.send(queues.events, replayBody, 'replay', randomUUID());
  const again = await broker.receive(queues.events, 5);
  const duplicate = JSON.parse(again?.Body ?? '{}');
  expect(duplicate.eventId).toBe(abandoned);
  expect(
    await sql('insert into test_event_receipt values (?) on conflict do nothing returning event_id', [
      duplicate.eventId,
    ]),
  ).toHaveLength(0);
  await broker.ack(queues.events, String(again?.ReceiptHandle));
});

test('indisponibilidade real do broker preserva outbox, liveness e backoff até a recuperação', async () => {
  const id = await open('broker-down');
  const container = process.env.JUNGLE_TEST_BROKER ?? '';
  if (!/^[0-9a-f]{12,64}$/.test(container)) throw new Error('Container de ensaio ausente.');
  const project = Bun.spawnSync([
    'docker',
    'inspect',
    '-f',
    '{{index .Config.Labels "com.docker.compose.project"}}',
    container,
  ]);
  if (!/^jungle-system-[0-9a-f]{16}$/.test(project.stdout.toString().trim()))
    throw new Error('Container fora do ensaio.');
  const docker = (action: string) => {
    const result = Bun.spawnSync(['docker', action, container]);
    if (result.exitCode) throw new Error(`Docker: ${action} falhou`);
  };
  docker('pause');
  try {
    expect((await http('/health/live')).status).toBe(200);
    expect((await http('/health/ready')).status).toBe(503);
    const scrape = await (await fetch(`${base}/metrics`)).text();
    expect(scrape).toContain('jungle_dlq_scrape_up 0\n');
    expect(scrape).toMatch(/jungle_outbox_pending [1-9]/);
    expect(scrape).toContain('jungle_outbox_scrape_up 1\n');
    await expect(publisher.once()).rejects.toThrow();
    expect(
      await sql(
        'select id from outbox_message where published_at is null and next_attempt_at is not null and lease_token is null',
      ),
    ).toHaveLength(1);
  } finally {
    docker('unpause');
  }
  await eventually(async () => {
    await publisher.once();
    return !(await sql('select id from outbox_message where published_at is null')).length;
  });
  expect((await http('/health/ready')).status).toBe(200);
  await reconcile(id, '100.00');
});

test('FIFO, deduplicação, visibilidade e redrive nativo no emulador', async () => {
  const attrs = await broker.attributes(queues.commands);
  expect(attrs.FifoQueue).toBe('true');
  expect(Number(JSON.parse(attrs.RedrivePolicy ?? '{}').maxReceiveCount)).toBe(4);
  const first = randomUUID();
  await broker.send(queues.commands, 'head', 'fifo-probe', first);
  await broker.send(queues.commands, 'head', 'fifo-probe', first);
  await broker.send(queues.commands, 'tail', 'fifo-probe', randomUUID());
  const head = await broker.receive(queues.commands, 10, 0);
  expect(head?.Body).toBe('head');
  expect(await broker.receive(queues.commands, 10, 0)).toBeUndefined();
  await broker.ack(queues.commands, String(head?.ReceiptHandle));
  const tail = await broker.receive(queues.commands, 10, 0);
  expect(tail?.Body).toBe('tail');
  await broker.visibility(queues.commands, String(tail?.ReceiptHandle), 0);
  await eventually(async () => {
    const retry = await broker.receive(queues.commands, 1, 0);
    if (retry?.ReceiptHandle) await broker.visibility(queues.commands, retry.ReceiptHandle, 0);
    const dead = await broker.receive(queues.dead, 5, 0);
    if (!dead) return false;
    expect(dead.Body).toBe('tail');
    await broker.ack(queues.dead, String(dead.ReceiptHandle));
    return true;
  });
});

test('SIGTERM durante uma aposta bloqueada termina o commit e o ACK antes de fechar o processo', async () => {
  const id = await open('drain');
  const msg = command(bet(id, 'drain', 'drain-bet'), 'drain-message');
  const worker = Bun.spawn([process.execPath, '--smol', 'src/main.ts', 'consumer'], { stdout: 'pipe', stderr: 'pipe' });
  const watchdog = setTimeout(() => worker.kill('SIGKILL'), 20000);
  try {
    await orm.em.fork().transactional(async (em) => {
      await em.execute('select id from wallet where id=? for update', [id]);
      await send(msg);
      await eventually(
        async () =>
          Boolean(
            (
              await sql(
                "select pid from pg_stat_activity where wait_event_type='Lock' and query ilike '%wallet%for update%'",
              )
            )[0],
          ),
        12000,
      );
      worker.kill('SIGTERM');
    });
    expect(await worker.exited).toBe(0);
    expect(await new Response(worker.stdout).text()).toContain('"metric":"command_ack"');
    await reconcile(id, '75.00');
  } finally {
    clearTimeout(watchdog);
    if (worker.exitCode === null) worker.kill();
  }
});

test('extensão de identidade protege finanças e mantém health público', async () => {
  const guarded = await startHttp(app, broker, 0, {
    async authorize() {
      throw new RequestError('IDENTITY_REQUIRED', 401);
    },
  });
  try {
    const url = await guarded.getUrl();
    expect((await fetch(`${url}/wallets/x`)).status).toBe(401);
    expect((await fetch(`${url}/health/live`)).status).toBe(200);
    expect((await fetch(`${url}/health/ready`)).status).toBe(200);
  } finally {
    await guarded.close();
  }
});

test('bundle inicia API e workers juntos e processa os dois canais usando as portas locais', async () => {
  const service = Bun.spawn([process.execPath, '--smol', 'dist/main.js', 'all'], {
    env: { ...process.env, PORT: '0' },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const watchdog = setTimeout(() => service.kill('SIGKILL'), 25000);
  try {
    const reader = service.stdout.getReader();
    let output = '';
    let address = '';
    while (!address) {
      const { done, value } = await reader.read();
      if (done) throw new Error('Serviço não iniciou.');
      output += new TextDecoder().decode(value);
      address = /"url":"(http:\/\/127\.0\.0\.1:\d+)"/.exec(output)?.[1] ?? '';
    }
    reader.releaseLock();
    const opened = await fetch(`${address}/wallets`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ playerId: 'bundle', initialBalance: money('100.00') }),
    });
    expect(opened.status).toBe(201);
    const { id } = (await opened.json()) as { id: string };
    await send(command(bet(id, 'bundle', 'bundle-command'), 'bundle-message'));
    await eventually(async () => {
      const rows =
        await sql(`select o.published_at from outbox_message o join wager_transaction t on t.id=o.aggregate_id
        where t.external_transaction_id='bundle-command'`);
      return Boolean(rows[0]?.published_at);
    });
    await reconcile(id, '75.00');
    service.kill('SIGTERM');
    expect(await service.exited).toBe(0);
  } finally {
    clearTimeout(watchdog);
    if (service.exitCode === null) service.kill();
  }
});

test('lease vencido impede confirmação e reagendamento pelo antigo publisher', async () => {
  const id = await open('lease-fence');
  const sendEvent = eventSender(broker);
  for (const fail of [false, true]) {
    let expired = '';
    const stale = new OutboxPublisher(orm, async event => {
      expired = event.eventId;
      await sendEvent(event);
      await sql("update outbox_message set lease_until=now()-interval '1 second' where id=?", [expired]);
      if (fail) throw new Error('Erro após envio');
    }, telemetry);
    if (fail) await expect(stale.once()).rejects.toThrow('Erro após envio');
    else expect(await stale.once()).toBe(true);
    expect(expired).toBeTruthy();
    expect((await sql('select published_at, next_attempt_at, lease_token is not null reserved from outbox_message where id=?',
      [expired]))[0]).toEqual({ published_at: null, next_attempt_at: null, reserved: true });
    await eventually(async () => {
      await publisher.once();
      return Boolean((await sql('select published_at from outbox_message where id=?', [expired]))[0]?.published_at);
    });
  }
  expect((await (await fetch(`${base}/metrics`)).text())).toContain('jungle_outbox_lease_lost_total 2\n');
  await reconcile(id, '100.00');
});

test('falha no destino dos logs preserva resposta HTTP, ACK e conclusão da inbox preexistente', async () => {
  const broken = new Telemetry(() => { throw new Error('Coletor indisponível'); });
  const service = new FinanceApplication(orm, broken);
  const httpServer = await startHttp(service, broker, 0);
  try {
    const url = await httpServer.getUrl();
    const id = await open('log-failure');
    const data = bet(id, 'log-failure', 'instrumented');
    const response = await fetch(`${url}/wagering/transactions`, { method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': 'instrumented' }, body: JSON.stringify(data) });
    expect(response.status).toBe(200);
    await sql(`insert into inbox_message(consumer_name,message_id,payload_hash,received_at)
      select 'wager-processor','partial-inbox',payload_hash,now() from wager_transaction where external_transaction_id=?`,
      [data.externalTransactionId]);
    await send(command(data, 'partial-inbox'));
    await new CommandConsumer(broker, service, broken).once();
    expect((await sql("select processed_at from inbox_message where message_id='partial-inbox'"))[0]?.processed_at).toBeTruthy();
    const result = await fetch(`${url}/metrics`);
    expect(result.headers.get('content-type')).toContain('text/plain');
    const metrics = await result.text();
    for (const sample of ['transactions_total{status="PROCESSED"} 1', 'processing_seconds_count 2',
      'processing_seconds_bucket{le="+Inf"} 2', 'idempotent_replay_total 1', 'command_ack_total 1',
      'log_write_error_total 5', 'outbox_scrape_up 1', 'dlq_scrape_up 1'])
      expect(metrics).toContain(`jungle_${sample}\n`);
    expect(metrics).not.toContain(id);
    await reconcile(id, '75.00');
  } finally { await httpServer.close(); }
});

test('erro de ACK após commit preserva a transação e registra apenas diagnóstico sanitizado', async () => {
  class AckFailure extends LocalQueues {
    override async ack(): Promise<void> {
      throw Object.assign(new Error('detalhe interno do transporte'), { code: 'ECONNRESET' });
    }
  }
  const id = await open('ack-uncertain');
  const data = bet(id, 'ack-uncertain', 'ack-uncertain');
  const lines: string[] = [];
  const diagnostics = new Telemetry((line) => lines.push(line));
  const interrupted = new AckFailure();
  try {
    await send(command(data, 'ack-uncertain'));
    await expect(new CommandConsumer(interrupted, app, diagnostics, 1).once()).rejects.toThrow();
    const audit = lines.map((line) => JSON.parse(line));
    expect(audit).toEqual([expect.objectContaining({
      metric: 'command_ack_uncertain', failureCode: 'DEPENDENCY_CONNECTION_ERROR', messageId: 'ack-uncertain',
      walletId: id, providerId: data.providerId, correlationId: 'system-test', transactionId: expect.any(String),
    })]);
    expect(lines.join()).not.toContain('detalhe interno');
    expect((await http('/providers/test-provider/wagering/transactions/ack-uncertain')).body.status).toBe('PROCESSED');
    const before = telemetry.counters.get('idempotent_replay') ?? 0;
    await eventually(() => consumer.once());
    expect(telemetry.counters.get('idempotent_replay')).toBe(before + 1);
    await reconcile(id, '75.00');
  } finally {
    interrupted.close();
  }
});
