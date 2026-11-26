import { DomainError, requireIdentifier, timestampOf } from './domain-error';
import { Money } from './money';
import { LedgerDirection, WalletLedgerEntry } from './wallet-ledger-entry';

interface EntryReference {
  readonly entryId: string;
  readonly transactionId: string;
}

interface Movement extends EntryReference {
  readonly at: Date;
  readonly money: Money;
}

interface OpenWalletProps {
  readonly id: string;
  readonly playerId: string;
  readonly initialBalance: Money;
  readonly at: Date;
  readonly opening?: EntryReference;
}

export interface WalletState {
  readonly id: string;
  readonly playerId: string;
  readonly balance: Money;
  readonly version: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export class Wallet {
  readonly id: string;
  readonly playerId: string;
  readonly balance: Money;
  readonly version: number;
  readonly #createdAt: number;
  readonly #updatedAt: number;

  private constructor(state: WalletState) {
    requireIdentifier(state.id);
    requireIdentifier(state.playerId);
    if (state.balance.isNegative()) {
      throw new DomainError('NEGATIVE_BALANCE', 'Saldo de carteira negativo.');
    }
    if (!Number.isSafeInteger(state.version) || state.version < 1) {
      throw new DomainError('INVALID_VERSION', 'Versão da carteira fora do intervalo suportado.');
    }
    this.id = state.id;
    this.playerId = state.playerId;
    this.balance = state.balance;
    this.version = state.version;
    this.#createdAt = timestampOf(state.createdAt);
    this.#updatedAt = timestampOf(state.updatedAt);
    Object.freeze(this);
  }

  static open(props: OpenWalletProps): { wallet: Wallet; entry: WalletLedgerEntry | null } {
    const wallet = new Wallet({
      id: props.id, playerId: props.playerId, balance: props.initialBalance,
      version: 1, createdAt: props.at, updatedAt: props.at,
    });
    if (wallet.balance.isZero() && !props.opening) return { wallet, entry: null };
    if (!props.opening || wallet.balance.isZero()) {
      throw new DomainError('INVALID_OPENING_REFERENCE', 'A abertura requer referência somente com saldo positivo.');
    }
    const entry = WalletLedgerEntry.create({
      id: props.opening.entryId, transactionId: props.opening.transactionId,
      walletId: wallet.id, direction: LedgerDirection.Credit, money: wallet.balance,
      balanceBefore: Money.zero(wallet.currency), balanceAfter: wallet.balance, createdAt: props.at,
    });
    return { wallet, entry };
  }

  static rehydrate(state: WalletState): Wallet {
    return new Wallet(state);
  }

  get currency(): string { return this.balance.currency; }
  get createdAt(): Date { return new Date(this.#createdAt); }
  get updatedAt(): Date { return new Date(this.#updatedAt); }

  credit(movement: Movement) { return this.applyMovement(LedgerDirection.Credit, movement); }
  debit(movement: Movement) { return this.applyMovement(LedgerDirection.Debit, movement); }

  private applyMovement(direction: LedgerDirection, movement: Movement) {
    this.balance.assertSameCurrency(movement.money);
    if (!movement.money.isPositive()) {
      throw new DomainError('NON_POSITIVE_MOVEMENT', 'O valor movimentado deve ser positivo.');
    }
    const balanceAfter = direction === LedgerDirection.Debit
      ? this.balance.subtract(movement.money)
      : this.balance.add(movement.money);
    if (balanceAfter.isNegative()) {
      throw new DomainError('INSUFFICIENT_BALANCE', 'Saldo insuficiente para efetuar o débito.');
    }
    const entry = WalletLedgerEntry.create({
      id: movement.entryId, walletId: this.id, transactionId: movement.transactionId, direction,
      money: movement.money, balanceBefore: this.balance, balanceAfter, createdAt: movement.at,
    });
    const wallet = new Wallet({
      id: this.id, playerId: this.playerId, balance: balanceAfter, version: this.version + 1,
      createdAt: this.createdAt, updatedAt: movement.at,
    });
    return { wallet, entry };
  }
}
