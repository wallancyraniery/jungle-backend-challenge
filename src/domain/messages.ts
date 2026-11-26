import { DomainError, requireIdentifier, timestampOf } from './domain-error';
import type { EventEnvelope, IntegrationEvent } from './integration-event';

export interface InboxState {
  consumerName: string;
  messageId: string;
  payloadHash: string;
  receivedAt: string;
  processedAt: string | null;
}
export class InboxMessage {
  readonly state: Readonly<InboxState>;
  private constructor(state: InboxState) {
    this.state = Object.freeze({ ...state });
    Object.freeze(this);
  }
  static receive(consumerName: string, messageId: string, payloadHash: string, at: Date) {
    for (const value of [consumerName, messageId, payloadHash]) requireIdentifier(value);
    timestampOf(at);
    return new InboxMessage({ consumerName, messageId, payloadHash, receivedAt: at.toISOString(), processedAt: null });
  }
  static rehydrate(state: InboxState) { return new InboxMessage(state); }
  markProcessed(at: Date) {
    if (this.state.processedAt !== null) throw new DomainError('INVALID_MESSAGE_STATE', 'Mensagem já processada.');
    timestampOf(at);
    return new InboxMessage({ ...this.state, processedAt: at.toISOString() });
  }
}

export interface OutboxState {
  payload: EventEnvelope;
  attempts: number;
  nextAttemptAt: string | null;
  publishedAt: string | null;
}
export class OutboxMessage {
  readonly #state: OutboxState;
  private constructor(state: OutboxState) {
    this.#state = structuredClone(state);
    Object.freeze(this);
  }
  static enqueue(event: Pick<IntegrationEvent, 'toJSON'>) {
    return new OutboxMessage({ payload: event.toJSON(), attempts: 0, nextAttemptAt: null, publishedAt: null });
  }
  static rehydrate(state: OutboxState) { return new OutboxMessage(state); }
  get state(): OutboxState { return structuredClone(this.#state); }
  isDue(at: Date): boolean {
    return this.#state.publishedAt === null && (this.#state.nextAttemptAt === null ||
      Date.parse(this.#state.nextAttemptAt) <= timestampOf(at));
  }
  private assertPending(): void {
    if (this.#state.publishedAt !== null) throw new DomainError('INVALID_MESSAGE_STATE', 'Evento já publicado.');
  }
  markPublished(at: Date) {
    this.assertPending();
    timestampOf(at);
    return new OutboxMessage({ ...this.#state, publishedAt: at.toISOString(), nextAttemptAt: null });
  }
  scheduleRetry(at: Date) {
    this.assertPending();
    const delayMs = Math.min(60, 2 ** Math.min(this.#state.attempts, 6)) * 1000;
    return new OutboxMessage({ ...this.#state, attempts: this.#state.attempts + 1,
      nextAttemptAt: new Date(timestampOf(at) + delayMs).toISOString() });
  }
}
