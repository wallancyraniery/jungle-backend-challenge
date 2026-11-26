import { randomUUID, createHash } from 'node:crypto';
import type { MikroORM } from '@mikro-orm/postgresql';
import type { FinanceApplication } from '../application/finance';
import { readCommand, RequestError } from '../application/contracts';
import { type Telemetry, workerFailureCode } from '../application/telemetry';
import { DomainError, type EventEnvelope } from '../domain';
import { type LocalQueues, maxReceives, queues } from './local-queues';

export class CommandConsumer {
  constructor(
    private readonly broker: LocalQueues,
    private readonly app: Pick<FinanceApplication, 'submit'>,
    private readonly telemetry: Telemetry,
    private readonly visibility = 20,
  ) {}

  async once() {
    const message = await this.broker.receive(queues.commands, this.visibility);
    if (!message) return false;
    const receipt = message.ReceiptHandle;
    if (!receipt || !message.MessageId) throw new Error('Entrega SQS incompleta.');
    const body = message.Body ?? '';
    const count = Number(message.Attributes?.ApproximateReceiveCount ?? 1);
    const trace: { messageId: string; correlationId?: string; providerId?: string; walletId?: string } = {
      messageId: message.MessageId,
    };
    try {
      const command = readCommand(body);
      Object.assign(trace, {
        messageId: command.messageId,
        correlationId: command.correlationId,
        providerId: command.input.providerId,
        walletId: command.input.walletId,
      });
      const result = await this.app.submit(command.input, {
        correlationId: command.correlationId,
        inbox: { consumerName: 'wager-processor', messageId: command.messageId },
      });
      Object.assign(trace, { transactionId: result.transactionId });
    } catch (error) {
      const permanent =
        error instanceof RequestError || (error instanceof DomainError && error.code !== 'WALLET_NOT_FOUND');
      if (permanent || count >= maxReceives) {
        await this.broker.send(queues.dead, body, message.Attributes?.MessageGroupId ?? 'invalid', message.MessageId);
        this.telemetry.count('dlq_sent', { ...trace, failureCode: permanent ? error.code : 'RETRY_EXHAUSTED' });
        await this.broker.ack(queues.commands, receipt);
      } else {
        await this.broker.visibility(queues.commands, receipt, Math.min(16, 2 ** Math.max(0, count - 1)));
        this.telemetry.count('command_retry', {
          ...trace, failureCode: error instanceof DomainError ? error.code : workerFailureCode(error),
        });
      }
      return true;
    }
    // Se DeleteMessage falhar, permitir redelivery do resultado já confirmado.
    try {
      await this.broker.ack(queues.commands, receipt);
    } catch (error) {
      this.telemetry.count('command_ack_uncertain', { ...trace, failureCode: workerFailureCode(error) });
      throw error;
    }
    this.telemetry.count('command_ack', trace);
    return true;
  }
}

export type EventSender = (event: EventEnvelope) => Promise<void>;
export function eventSender(broker: LocalQueues): EventSender {
  return (event) =>
    broker.send(
      queues.events,
      JSON.stringify(event),
      createHash('sha256').update(event.aggregateId).digest('hex'),
      event.eventId,
    );
}

export class OutboxPublisher {
  constructor(
    private readonly orm: MikroORM,
    private readonly send: EventSender,
    private readonly telemetry: Telemetry,
  ) {}

  async once() {
    const token = randomUUID();
    const connection = this.orm.em.getConnection();
    const [job] = await connection.execute<
      { id: string; payload: EventEnvelope; attempts: number; occurred_at: Date }[]
    >(
      `
      with candidate as (select id from outbox_message
        where published_at is null and coalesce(next_attempt_at,occurred_at)<=clock_timestamp()
          and (lease_until is null or lease_until<=clock_timestamp())
        order by coalesce(next_attempt_at,occurred_at),id limit 1 for update skip locked)
      update outbox_message o set lease_token=?,lease_until=clock_timestamp()+interval '10 seconds',attempts=attempts+1
      from candidate c where o.id=c.id returning o.id,o.payload,o.attempts,o.occurred_at`,
      [token],
    );
    if (!job) return false;
    const data = job.payload.data;
    const trace = { eventId: job.id, correlationId: job.payload.correlationId,
      ...(typeof data.transactionId === 'string' && { transactionId: data.transactionId }),
      ...(typeof data.walletId === 'string' && { walletId: data.walletId }),
    };
    try {
      await this.send(job.payload);
    } catch (error) {
      const backoff = Math.min(60, 2 ** Math.min(job.attempts - 1, 6));
      const released = await connection.execute<{ id: string }[]>(
        `update outbox_message set lease_token=null,lease_until=null,
        next_attempt_at=clock_timestamp()+ ? * interval '1 second' where id=? and lease_token=? and lease_until>clock_timestamp() returning id`,
        [backoff, job.id, token],
      );
      this.telemetry.count(released.length ? 'outbox_retry' : 'outbox_lease_lost', { ...trace, failureCode: 'BROKER_SEND_ERROR' });
      throw error;
    }
    const confirmed = await connection.execute<{ id: string }[]>(
      `update outbox_message set published_at=clock_timestamp(),
      next_attempt_at=null, lease_token=null, lease_until=null where id=? and lease_token=? and lease_until>clock_timestamp() returning id`,
      [job.id, token],
    );
    if (confirmed.length)
      this.telemetry.count('outbox_lag_ms', trace, Math.max(0, Date.now() - new Date(job.occurred_at).getTime()));
    else this.telemetry.count('outbox_lease_lost', trace);
    return true;
  }
}
