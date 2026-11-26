import { describe, expect, test } from 'bun:test';
import { Money, type MoneyProps } from '../../src/domain/money';

const brl = (amount: string) => Money.from({ amount, currency: 'BRL' });

describe('Money', () => {
  test('preserva centavos além da precisão inteira binária e atravessa a unidade', () => {
    const principal = brl('900719925474099300000.99');
    const cent = brl('0.01');
    const sum = principal.add(cent);
    expect(sum.toString()).toBe('900719925474099300001.00 BRL');
    expect(sum.subtract(cent).equals(principal)).toBe(true);
    expect(principal.toJSON().amount).toBe('900719925474099300000.99');
    expect(brl('0.10').add(brl('0.20')).equals(brl('0.30'))).toBe(true);
  });

  test('serializa em escala fixa e preserva o sinal de resultados internos', () => {
    const cent = brl('000.01');
    const negative = Money.zero('BRL').subtract(cent);
    expect(cent.isPositive()).toBe(true);
    expect(negative.isNegative()).toBe(true);
    expect(negative.isLessThan(cent)).toBe(true);
    expect(negative.negate().equals(cent)).toBe(true);
    expect(negative.add(cent).isZero()).toBe(true);
    expect(negative.toJSON()).toEqual({ amount: '-0.01', currency: 'BRL' });
    expect(Money.zero('BRL').negate().toJSON().amount).toBe('0.00');
    expect(JSON.parse(JSON.stringify(cent))).toEqual({ amount: '0.01', currency: 'BRL' });
    expect(Money.from(cent.toJSON()).equals(cent)).toBe(true);
  });

  test.each([
    '', ' ', 'NaN', 'Infinity', '1e2', '1e2.00', '10', '10.0', '2.001', '0.005',
    '.25', '1.', '-0.00', '-0.01', '+1.00', '1,00', ' 1.00', '1.00\n', '0x10.00',
  ])('rejeita o valor externo %j', (amount) => {
    expect(() => brl(amount)).toThrow(expect.objectContaining({ code: 'INVALID_AMOUNT' }));
  });

  test('rejeita coerção implícita de tipos na fronteira JSON', () => {
    for (const amount of [0, 1, null, true, {}, ['1.00']]) {
      expect(() => brl(amount as string)).toThrow(expect.objectContaining({ code: 'INVALID_AMOUNT' }));
    }
  });

  test('rejeita objetos de entrada ausentes ou incompletos com erro de domínio', () => {
    for (const props of [null, undefined, {}, { currency: 'BRL' }]) {
      expect(() => Money.from(props as MoneyProps)).toThrow(expect.objectContaining({ code: 'INVALID_AMOUNT' }));
    }
    expect(() => Money.from({ amount: '1.00' } as MoneyProps)).toThrow(expect.objectContaining({ code: 'INVALID_CURRENCY' }));
  });

  test.each(['brl', 'ABC', 'R$', ' BRL', ''])('rejeita a moeda %j', (currency) => {
    expect(() => Money.zero(currency)).toThrow(expect.objectContaining({ code: 'INVALID_CURRENCY' }));
  });

  test('exige a mesma moeda em toda operação binária, inclusive comparação', () => {
    const usd = Money.from({ amount: '1.00', currency: 'USD' });
    expect(usd.add(usd).toJSON()).toEqual({ amount: '2.00', currency: 'USD' });
    for (const operation of ['equals', 'isLessThan', 'add', 'subtract'] as const) {
      expect(() => brl('1.00')[operation](usd)).toThrow(expect.objectContaining({ code: 'CURRENCY_MISMATCH' }));
    }
  });

  test('protege a instância e devolve um DTO independente', () => {
    const money = brl('1.00');
    expect(Object.isFrozen(money)).toBe(true);
    expect(Reflect.set(money, 'currency', 'USD')).toBe(false);
    Reflect.set(money.toJSON(), 'amount', '0.00');
    expect(money.toString()).toBe('1.00 BRL');
  });
});
