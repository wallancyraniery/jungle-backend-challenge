// A barreira só existe no processo de teste, depois de uma operação real ter retornado.
import { FinanceApplication } from '../../src/application/finance';
import { Telemetry } from '../../src/application/telemetry';
import { LocalQueues } from '../../src/messaging/local-queues';
import { CommandConsumer, eventSender, OutboxPublisher } from '../../src/messaging/workers';
import { connectDatabase } from '../../src/persistence/database';

async function stopAtBoundary(value: string): Promise<never> {
  console.log(`BOUNDARY ${value}`);
  setInterval(() => {}, 10000);
  return new Promise<never>(() => {});
}
const broker = new LocalQueues();
const orm = await connectDatabase();
const telemetry = new Telemetry();
try {
  const mode = process.argv[2];
  if (mode === 'consumer') {
    const app = new FinanceApplication(orm, telemetry);
    await new CommandConsumer(
      broker,
      {
        async submit(input, ctx) {
          const committed = await app.submit(input, ctx);
          return stopAtBoundary(committed.transactionId);
        },
      },
      telemetry,
      3,
    ).once();
  } else if (mode === 'publisher') {
    const send = eventSender(broker);
    await new OutboxPublisher(
      orm,
      async (event) => {
        await send(event);
        await stopAtBoundary(event.eventId);
      },
      telemetry,
    ).once();
  } else if (mode === 'reference') {
    const app = new FinanceApplication(orm, telemetry);
    const result = await app.store.retryDueReference();
    if (!result) throw new Error('Nenhuma referência devida.');
    await stopAtBoundary(result.transaction.state.id);
  } else throw new Error('Worker de teste desconhecido.');
} finally {
  broker.close();
  await orm.close(true);
}
