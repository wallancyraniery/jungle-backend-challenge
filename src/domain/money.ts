import { DomainError } from './domain-error';

export interface MoneyProps {
  readonly amount: string;
  readonly currency: string;
}

const magnitudeLimit = 10n ** 32n;
const currencyCodes = new Set<string>(Intl.supportedValuesOf('currency'));

export class Money {
  readonly #minorUnits: bigint;
  private constructor(minorUnits: bigint, readonly currency: string) {
    if (minorUnits <= -magnitudeLimit || minorUnits >= magnitudeLimit) {
      throw new DomainError('AMOUNT_OUT_OF_RANGE', 'Valor excede 30 dígitos inteiros.');
    }
    this.#minorUnits = minorUnits;
    Object.freeze(this);
  }

  static from(props: MoneyProps): Money {
    const amount = props?.amount;
    if (typeof amount !== 'string' || !/^[0-9]+\.[0-9]{2}$/.test(amount)) {
      throw new DomainError('INVALID_AMOUNT', 'Informe um decimal não negativo com duas casas.');
    }
    if (!currencyCodes.has(props.currency)) {
      throw new DomainError('INVALID_CURRENCY', 'Código de moeda inválido.');
    }
    const digits = amount.replace('.', '').replace(/^0+/, '');
    if (digits.length > 32) throw new DomainError('AMOUNT_OUT_OF_RANGE', 'Valor excede 30 dígitos inteiros.');
    return new Money(BigInt(digits || '0'), props.currency);
  }

  static zero(currency: string): Money {
    return Money.from({ amount: '0.00', currency });
  }

  assertSameCurrency(other: Money): void {
    if (this.currency !== other.currency) {
      throw new DomainError('CURRENCY_MISMATCH', 'As moedas devem coincidir.');
    }
  }

  add(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(this.#minorUnits + other.#minorUnits, this.currency);
  }

  subtract(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(this.#minorUnits - other.#minorUnits, this.currency);
  }

  negate(): Money { return new Money(-this.#minorUnits, this.currency); }
  isZero(): boolean { return this.#minorUnits === 0n; }
  isPositive(): boolean { return this.#minorUnits > 0n; }
  isNegative(): boolean { return this.#minorUnits < 0n; }

  isLessThan(other: Money): boolean {
    this.assertSameCurrency(other);
    return this.#minorUnits < other.#minorUnits;
  }

  equals(other: Money): boolean {
    this.assertSameCurrency(other);
    return this.#minorUnits === other.#minorUnits;
  }

  toJSON(): MoneyProps {
    const magnitude = this.isNegative() ? -this.#minorUnits : this.#minorUnits;
    const fraction = (magnitude % 100n).toString().padStart(2, '0');
    const amount = `${(this.isNegative() ? '-' : '') + (magnitude / 100n).toString()}.${fraction}`;
    return { amount, currency: this.currency };
  }

  toString(): string {
    return `${this.toJSON().amount} ${this.currency}`;
  }
}
