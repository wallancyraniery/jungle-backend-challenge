import type { WagerTransactionStatus } from '../domain';

interface Trace {
  correlationId?: string;
  messageId?: string;
  transactionId?: string;
  walletId?: string;
  providerId?: string;
  eventId?: string;
  failureCode?: string;
}

const counts = ['idempotent_replay', 'lock_conflict', 'command_retry', 'dlq_sent', 'command_ack',
  'command_ack_uncertain', 'outbox_retry', 'outbox_lease_lost', 'reconciliation_divergence', 'consumer_unavailable',
  'publisher_unavailable', 'reference_unavailable'] as const;
type Metric = typeof counts[number] | `transaction_${WagerTransactionStatus}` | `reference_${WagerTransactionStatus}`
  | 'processing_ms' | 'outbox_lag_ms';
const statuses = ['PENDING', 'PENDING_REFERENCE', 'PROCESSED', 'REJECTED', 'FAILED'] as const;
const bounds = [0.005, 0.025, 0.1, 0.5, 1, 2, 5, 10, 60];
class Histogram {
  readonly buckets = bounds.map(() => 0);
  sum = 0;
  count = 0;
  observe(seconds: number) {
    this.count++;
    this.sum += seconds;
    bounds.forEach((limit, i) => {
      if (seconds <= limit) this.buckets[i] = (this.buckets[i] ?? 0) + 1;
    });
  }
  lines(name: string) {
    return [`# TYPE ${name} histogram`, ...bounds.map((limit, i) => `${name}_bucket{le="${limit}"} ${this.buckets[i]}`),
      `${name}_bucket{le="+Inf"} ${this.count}`, `${name}_count ${this.count}`, `${name}_sum ${this.sum}`];
  }
}

export class Telemetry {
  readonly counters = new Map<Metric, number>();
  private readonly processing = new Histogram();
  private readonly publication = new Histogram();
  private droppedLogs = 0;

  constructor(private readonly write: (line: string) => void = (line) => console.log(line)) {}

  count(name: Metric, trace: Trace = {}, value = 1) {
    if (name === 'processing_ms') this.processing.observe(value / 1000);
    else if (name === 'outbox_lag_ms') this.publication.observe(value / 1000);
    else this.counters.set(name, (this.counters.get(name) ?? 0) + value);
    try {
      this.write(JSON.stringify({ time: new Date().toISOString(), metric: name, value, ...trace }));
    } catch {
      this.droppedLogs++;
    }
  }

  prometheus() {
    const lines = counts.flatMap((metric) => [
      `# TYPE jungle_${metric}_total counter`, `jungle_${metric}_total ${this.counters.get(metric) ?? 0}`,
    ]);
    lines.push('# TYPE jungle_transactions_total counter');
    let retries = 0;
    for (const status of statuses) {
      const resumed = this.counters.get(`reference_${status}`) ?? 0;
      retries += resumed;
      const transitions = (this.counters.get(`transaction_${status}`) ?? 0) + (status === 'PENDING_REFERENCE' ? 0 : resumed);
      lines.push(`jungle_transactions_total{status="${status}"} ${transitions}`);
    }
    lines.push('# TYPE jungle_reference_retry_total counter', `jungle_reference_retry_total ${retries}`,
      '# TYPE jungle_log_write_error_total counter', `jungle_log_write_error_total ${this.droppedLogs}`,
      ...this.processing.lines('jungle_processing_seconds'), ...this.publication.lines('jungle_outbox_publish_seconds'));
    return `${lines.join('\n')}\n`;
  }
}
export function isLockConflict(error: unknown) {
  return typeof error === 'object' && error !== null && 'code' in error &&
    ['40P01', '55P03', '40001'].includes(String(error.code));
}

export function workerFailureCode(error: unknown) {
  if (isLockConflict(error)) return 'DATABASE_LOCK_CONFLICT';
  if (!(error instanceof Error)) return 'WORKER_ERROR';
  const code = 'code' in error ? error.code : undefined;
  if (code === '57014' || error.name === 'KnexTimeoutError') return 'DATABASE_TIMEOUT';
  if (typeof code === 'string' && /^(08|53|57)[0-9A-Z]{2}$/.test(code)) return 'DATABASE_UNAVAILABLE';
  if (error.name === 'TimeoutError' || code === 'ETIMEDOUT') return 'DEPENDENCY_TIMEOUT';
  if (code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'EPIPE') return 'DEPENDENCY_CONNECTION_ERROR';
  return 'WORKER_ERROR';
}
