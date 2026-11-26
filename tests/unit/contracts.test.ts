import { expect, test } from 'bun:test';
import { fields, identifier, ledgerPage, readCommand, readWager } from '../../src/application/contracts';

const data = {
  providerId: 'p',
  externalTransactionId: 'x',
  walletId: 'w',
  playerId: 'player',
  gameId: 'g',
  roundId: 'r',
  kind: 'WIN',
  money: { amount: '10.00', currency: 'BRL' },
};
const envelope = {
  type: 'WagerTransactionRequested',
  messageId: 'message',
  occurredAt: '2026-10-01T00:00:00Z',
  data: { ...data, idempotencyKey: 'key' },
};
test('fila e HTTP normalizam a mesma entrada financeira e isolam metadados de transporte', () => {
  const command = readCommand(JSON.stringify(envelope));
  expect(command.input).toEqual(readWager(data, 'key'));
  expect(command.correlationId).toBe('message');
  expect(() => readWager(envelope.data, 'another')).toThrow();
  expect(() => readWager(data, undefined)).toThrow();
  expect(() => readWager({ ...data, kind: 'OPENING' }, 'k')).toThrow();
  expect(() => readWager({ ...data, money: { amount: 10, currency: 'BRL' } }, 'k')).toThrow();
});
test('rejeita envelope desconhecido, timestamp sem fuso, chave extra e identificadores inválidos', () => {
  for (const changes of [
    { type: 'other' },
    { messageId: null },
    { data: [] },
    { data: null },
    { occurredAt: '2026-01-01' },
    { extra: true },
  ]) {
    expect(() => readCommand(JSON.stringify({ ...envelope, ...changes }))).toThrow();
  }
  for (const value of [null, [], {}, ' ', 'x\ny', 'x'.repeat(201)]) expect(() => identifier(value)).toThrow();
  expect(() => fields(null, [])).toThrow();
});
test('cursor vincula carteira e versão, limite máximo é 100', () => {
  const cursor = Buffer.from(JSON.stringify([1, 'w', 2])).toString('base64url');
  expect(ledgerPage('w', cursor, '100')).toEqual({ before: 2, limit: 100 });
  expect(() => ledgerPage('other', cursor, '1')).toThrow();
  for (const invalid of ['0', '101', '-1', '0.5', '1e1']) expect(() => ledgerPage('w', undefined, invalid)).toThrow();
});
