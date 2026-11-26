import {
  ChangeMessageVisibilityCommand,
  CreateQueueCommand,
  DeleteMessageCommand,
  GetQueueAttributesCommand,
  GetQueueUrlCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  SQSClient,
  type Message,
} from '@aws-sdk/client-sqs';

export const queues = {
  commands: 'wager-transactions.fifo',
  dead: 'wager-transactions-dlq.fifo',
  events: 'wager-events.fifo',
} as const;
type QueueName = (typeof queues)[keyof typeof queues];
export const maxReceives = 4;

export class LocalQueues {
  private readonly client: SQSClient;
  private readonly origin: string;
  private readonly urls = new Map<QueueName, string>();

  constructor(port = Number(process.env.SQSPORT)) {
    if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error('Defina SQSPORT para o emulador local.');
    this.origin = `http://127.0.0.1:${port}`;
    this.client = new SQSClient({
      region: 'us-east-1',
      endpoint: this.origin,
      useQueueUrlAsEndpoint: false,
      credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
      maxAttempts: 1,
      requestHandler: { connectionTimeout: 1500, requestTimeout: 4000, throwOnRequestTimeout: true },
    });
  }
  async provision() {
    const create = async (name: QueueName, attributes: Record<string, string> = {}) => {
      await this.client.send(
        new CreateQueueCommand({
          QueueName: name,
          Attributes: { FifoQueue: 'true', ContentBasedDeduplication: 'false', VisibilityTimeout: '20', ...attributes },
        }),
      );
    };
    await create(queues.dead);
    const dead = await this.attributes(queues.dead);
    if (!dead.QueueArn) throw new Error('DLQ sem ARN.');
    await create(queues.commands, {
      RedrivePolicy: JSON.stringify({ deadLetterTargetArn: dead.QueueArn, maxReceiveCount: String(maxReceives) }),
    });
    await create(queues.events);
  }
  private async url(name: QueueName) {
    const cached = this.urls.get(name);
    if (cached) return cached;
    const result = await this.client.send(new GetQueueUrlCommand({ QueueName: name }));
    if (!result.QueueUrl) throw new Error('Fila ausente.');
    const url = this.origin + new URL(result.QueueUrl).pathname;
    this.urls.set(name, url);
    return url;
  }
  async attributes(name: QueueName) {
    const result = await this.client.send(
      new GetQueueAttributesCommand({ QueueUrl: await this.url(name), AttributeNames: ['All'] }),
    );
    return result.Attributes ?? {};
  }
  async ready() {
    await Promise.all(Object.values(queues).map((name) => this.attributes(name)));
  }
  async send(name: QueueName, body: string, groupId: string, deduplicationId: string) {
    await this.client.send(
      new SendMessageCommand({
        QueueUrl: await this.url(name),
        MessageBody: body,
        MessageGroupId: groupId,
        MessageDeduplicationId: deduplicationId,
      }),
    );
  }
  async receive(name: QueueName, visibility: number, wait = 1): Promise<Message | undefined> {
    const result = await this.client.send(
      new ReceiveMessageCommand({
        QueueUrl: await this.url(name),
        MaxNumberOfMessages: 1,
        VisibilityTimeout: visibility,
        WaitTimeSeconds: wait,
        MessageSystemAttributeNames: ['ApproximateReceiveCount', 'MessageGroupId'],
      }),
    );
    return result.Messages?.[0];
  }
  async ack(name: QueueName, receipt: string) {
    await this.client.send(new DeleteMessageCommand({ QueueUrl: await this.url(name), ReceiptHandle: receipt }));
  }
  async visibility(name: QueueName, receipt: string, seconds: number) {
    await this.client.send(
      new ChangeMessageVisibilityCommand({
        QueueUrl: await this.url(name),
        ReceiptHandle: receipt,
        VisibilityTimeout: seconds,
      }),
    );
  }
  close() {
    this.client.destroy();
  }
}
