import { setTimeout as delay } from 'node:timers/promises';
import { FinanceApplication } from './application/finance';
import { Telemetry, workerFailureCode } from './application/telemetry';
import { startHttp } from './http/server';
import { LocalQueues } from './messaging/local-queues';
import { CommandConsumer, eventSender, OutboxPublisher } from './messaging/workers';
import { connectDatabase } from './persistence/database';

async function runLoop(name: 'consumer' | 'publisher' | 'reference', work: () => Promise<boolean>, telemetry: Telemetry, signal: AbortSignal) {
  while (!signal.aborted) {
    let busy = false;
    try {
      busy = await work();
    } catch (error) {
      telemetry.count(`${name}_unavailable`, { failureCode: workerFailureCode(error) });
    }
    if (!busy && !signal.aborted) await delay(500, undefined, { signal }).catch(() => {});
  }
}

async function main() {
  const mode = process.argv[2] ?? 'all';
  if (!['all', 'queues', 'http', 'consumer', 'publisher', 'references'].includes(mode))
    throw new Error('Modo inválido.');
  const broker = new LocalQueues();
  if (mode === 'queues') {
    try {
      for (let attempt = 1; ; attempt++) {
        try {
          await broker.provision();
          break;
        } catch (error) {
          if (attempt >= 4) throw error;
          await delay(500 * attempt);
        }
      }
    } finally {
      broker.close();
    }
    return;
  }
  const orm = await connectDatabase();
  const telemetry = new Telemetry();
  const app = new FinanceApplication(orm, telemetry);
  const abort = new AbortController();
  const stop = () => abort.abort();
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  let http: Awaited<ReturnType<typeof startHttp>> | undefined;
  try {
    const selected = (role: string) => mode === 'all' || mode === role;
    if (selected('http')) {
      http = await startHttp(app, broker, Number(process.env.PORT ?? 3000));
      console.log(JSON.stringify({ event: 'http_listening', url: await http.getUrl() }));
    }
    const workers: Promise<void>[] = [];
    if (selected('consumer')) {
      const consumer = new CommandConsumer(broker, app, telemetry);
      workers.push(runLoop('consumer', () => consumer.once(), telemetry, abort.signal));
    }
    if (selected('publisher')) {
      const publisher = new OutboxPublisher(orm, eventSender(broker), telemetry);
      workers.push(runLoop('publisher', () => publisher.once(), telemetry, abort.signal));
    }
    if (selected('references'))
      workers.push(
        runLoop(
          'reference',
          async () => {
            const job = await app.store.retryDueReference();
            if (job)
              telemetry.count(`reference_${job.transaction.state.status}`, {
                transactionId: job.transaction.state.id,
                correlationId: job.correlationId,
                walletId: job.transaction.state.input.walletId,
                providerId: job.transaction.state.input.providerId,
              });
            return job !== null;
          },
          telemetry,
          abort.signal,
        ),
      );
    if (!abort.signal.aborted)
      await new Promise<void>((resolve) => abort.signal.addEventListener('abort', () => resolve(), { once: true }));
    await http?.close();
    await Promise.all(workers);
  } finally {
    stop();
    broker.close();
    await orm.close(true);
    process.removeListener('SIGTERM', stop);
    process.removeListener('SIGINT', stop);
  }
}
if (import.meta.main)
  await main().catch((error: unknown) => {
    console.error(
      JSON.stringify({
        code: 'SERVICE_START_OR_SHUTDOWN_FAILED',
        cause: error instanceof Error ? error.name : 'UnknownError',
      }),
    );
    process.exitCode = 1;
  });
