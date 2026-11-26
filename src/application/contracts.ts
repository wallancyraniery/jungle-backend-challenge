import { Money, WagerTransactionKind, type WagerInput } from '../domain';

export class RequestError extends Error {
  constructor(
    readonly code = 'INVALID_PAYLOAD',
    readonly status = 400,
  ) {
    super(code);
  }
}

export function fields(value: unknown, allowed: string[]): Record<string, unknown> {
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !allowed.includes(key))
  )
    throw new RequestError();
  return value as Record<string, unknown>;
}

export function identifier(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !value ||
    value !== value.trim() ||
    value.length > 200 ||
    Array.from(value).some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)
  )
    throw new RequestError('INVALID_IDENTIFIER');
  return value;
}

export function readMoney(value: unknown) {
  const dto = fields(value, ['amount', 'currency']);
  if (typeof dto.amount !== 'string' || typeof dto.currency !== 'string') throw new RequestError();
  return Money.from({ amount: dto.amount, currency: dto.currency });
}

export function readWager(value: unknown, key: unknown): WagerInput {
  if (key === undefined) throw new RequestError('MISSING_IDEMPOTENCY_KEY');
  const data = fields(value, [
    'providerId',
    'externalTransactionId',
    'walletId',
    'playerId',
    'gameId',
    'roundId',
    'kind',
    'money',
    'referenceExternalTransactionId',
  ]);
  const kind = data.kind as WagerTransactionKind;
  if (!Object.values(WagerTransactionKind).includes(kind) || kind === WagerTransactionKind.Opening)
    throw new RequestError('INVALID_KIND');
  return {
    walletId: identifier(data.walletId),
    providerId: identifier(data.providerId),
    playerId: identifier(data.playerId),
    externalTransactionId: identifier(data.externalTransactionId),
    gameId: identifier(data.gameId),
    roundId: identifier(data.roundId),
    idempotencyKey: identifier(key),
    kind,
    money: readMoney(data.money),
    referenceExternalTransactionId:
      data.referenceExternalTransactionId == null ? null : identifier(data.referenceExternalTransactionId),
  };
}

export function readCommand(body: string) {
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    throw new RequestError();
  }
  const msg = fields(raw, ['type', 'messageId', 'correlationId', 'occurredAt', 'data']);
  if (
    msg.type !== 'WagerTransactionRequested' ||
    typeof msg.occurredAt !== 'string' ||
    !/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(msg.occurredAt) ||
    !Number.isFinite(Date.parse(msg.occurredAt))
  )
    throw new RequestError();
  const messageId = identifier(msg.messageId);
  const correlationId = msg.correlationId === undefined ? messageId : identifier(msg.correlationId);
  if (!msg.data || typeof msg.data !== 'object' || Array.isArray(msg.data)) throw new RequestError();
  const { idempotencyKey, ...data } = msg.data as Record<string, unknown>;
  return { messageId, correlationId, input: readWager(data, idempotencyKey) };
}

export function ledgerPage(walletId: string, cursor: unknown, size: unknown) {
  if (size !== undefined && (typeof size !== 'string' || !/^[1-9]\d{0,2}$/.test(size) || Number(size) > 100))
    throw new RequestError('INVALID_LIMIT');
  const limit = size === undefined ? 50 : Number(size);
  if (cursor === undefined) return { limit, before: null };
  if (typeof cursor !== 'string' || cursor.length > 2048 || !/^[\w-]+$/.test(cursor))
    throw new RequestError('INVALID_CURSOR');
  try {
    const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString());
    if (
      !Array.isArray(decoded) ||
      decoded.length !== 3 ||
      decoded[0] !== 1 ||
      decoded[1] !== walletId ||
      !Number.isSafeInteger(decoded[2]) ||
      decoded[2] < 1
    )
      throw new Error();
    return { limit, before: decoded[2] as number };
  } catch {
    throw new RequestError('INVALID_CURSOR');
  }
}
