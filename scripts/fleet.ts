import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';

export function item<T>(items: readonly T[], index: number): T {
  const value = items[index];
  if (value === undefined) throw new Error(`Índice fora da amostra: ${index}`);
  return value;
}

export async function until(probe: () => Promise<boolean>, timeout = 20000, interval = 50) {
  const deadline = performance.now() + timeout;
  do {
    if (await probe()) return;
    await Bun.sleep(interval);
  } while (performance.now() < deadline);
  throw new Error('Condição não observada no prazo.');
}

async function startInstance() {
  const child = spawn(process.execPath, ['--smol', 'dist/main.js', 'all'], {
    env: { ...process.env, PORT: '0' }, stdio: ['ignore', 'pipe', 'inherit'],
  });
  const exited = once(child, 'exit');
  let url = '';
  const lines = createInterface({ input: child.stdout });
  lines.on('line', line => {
    if (line.startsWith('{')) {
      const log = JSON.parse(line);
      if (log.event === 'http_listening') url = log.url;
    }
  });
  async function stop() {
    child.kill('SIGTERM');
    const watchdog = setTimeout(() => child.kill('SIGKILL'), 15000);
    try {
      const [code, signal] = await exited;
      if (code !== 0) throw new Error(`Instância encerrou com ${code ?? signal}`);
    } finally { clearTimeout(watchdog); }
  }
  try {
    await until(async () => {
      if (child.exitCode !== null || child.signalCode) throw new Error('A instância terminou durante a inicialização.');
      return Boolean(url) && (await fetch(`${url}/health/ready`)).ok;
    });
    if (!child.pid) throw new Error('PID indisponível.');
    return { pid: child.pid, url, stop };
  } catch (error) {
    await stop().catch(() => {});
    throw error;
  }
}
export async function startFleet(count: number) {
  if (!process.env.JUNGLE_TEST_BROKER) throw new Error('Use o ambiente isolado do harness.');
  const instances: Awaited<ReturnType<typeof startInstance>>[] = [];
  const stop = () => Promise.all(instances.map(instance => instance.stop()));
  try {
    for (let i = 0; i < count; i++) instances.push(await startInstance());
    return { instances, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

export const money = (amount: string) => ({ amount, currency: 'BRL' });
export async function request(url: string, path: string, body?: unknown, key?: string) {
  return fetch(url + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', ...(key && { 'idempotency-key': key }) },
    ...(body !== undefined && { body: JSON.stringify(body) }), signal: AbortSignal.timeout(12000),
  });
}
export async function fields(response: Response) {
  const body = await response.json();
  if (typeof body !== 'object' || !body || Array.isArray(body)) throw new Error('Resposta JSON inválida.');
  return body as Record<string, unknown>;
}
export async function openWallet(url: string, initial = '100.00') {
  const playerId = randomUUID();
  const response = await request(url, '/wallets', { playerId, initialBalance: money(initial) });
  if (response.status !== 201) throw new Error(`Abertura HTTP ${response.status}`);
  return { walletId: String((await fields(response)).id), playerId };
}
export function wager(wallet: Awaited<ReturnType<typeof openWallet>>, amount = '1.00') {
  return { ...wallet, roundId: 'round', gameId: 'game', kind: 'BET', providerId: 'synthetic',
    externalTransactionId: randomUUID() as string, money: money(amount) };
}
export function submit(url: string, data: ReturnType<typeof wager>, key = data.externalTransactionId) {
  return request(url, '/wagering/transactions', data, key);
}
export function envelope(data: ReturnType<typeof wager>, key = data.externalTransactionId) {
  return JSON.stringify({ type: 'WagerTransactionRequested', messageId: randomUUID(), correlationId: key,
    occurredAt: new Date().toISOString(), data: { ...data, idempotencyKey: key } });
}
