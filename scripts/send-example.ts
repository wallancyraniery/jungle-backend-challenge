import { LocalQueues, queues } from '../src/messaging/local-queues';

const [walletId] = process.argv.slice(2);
if (!walletId) throw new Error('Informe o ID da carteira demo criada pelo exemplo HTTP.');
const broker = new LocalQueues();
try {
  const messageId = crypto.randomUUID();
  const body = { type: 'WagerTransactionRequested', messageId, correlationId: 'demo-1', occurredAt: new Date().toISOString(),
    data: { walletId, playerId: 'demo', providerId: 'provider-demo', gameId: 'game', roundId: 'round',
      externalTransactionId: 'bet-1', idempotencyKey: 'provider-demo:bet-1', kind: 'BET', money: { amount: '25.00', currency: 'BRL' } } };
  await broker.send(queues.commands, JSON.stringify(body), walletId, messageId);
  console.log(JSON.stringify({ messageId, correlationId: body.correlationId }));
} finally { broker.close(); }
