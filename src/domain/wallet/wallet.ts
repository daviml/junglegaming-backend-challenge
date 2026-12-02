import { CurrencyMismatchError, DomainInvariantError } from "../shared/domain-error";
import { FailureCode } from "../shared/failure-code";
import { Money } from "../shared/money";
import { LedgerDirection, WalletLedgerEntry } from "./wallet-ledger-entry";

export interface OpenWalletProps {
  id: string;
  playerId: string;
  initialBalance: Money;
  createdAt?: Date;
}

export interface WalletState {
  id: string;
  playerId: string;
  currency: string;
  balance: Money;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface WalletMovementCommand {
  entryId: string;
  transactionId: string;
  amount: Money;
  occurredAt?: Date;
}

/**
 * Aggregate Root de carteira financeira (§6.2).
 * Garante saldo nunca negativo, consistência de moeda, incremento de versão estritamente
 * quando o saldo muda e geração acoplada do lançamento correspondente no ledger.
 */
export class Wallet {
  private constructor(
    public readonly id: string,
    public readonly playerId: string,
    public readonly currency: string,
    private _balance: Money,
    private _version: number,
    public readonly createdAt: Date,
    private _updatedAt: Date,
  ) {}

  public static open(props: OpenWalletProps): Wallet {
    if (!props.id.trim() || !props.playerId.trim()) {
      throw new DomainInvariantError("INVALID_WALLET_IDENTITY", "Wallet id and playerId are required");
    }

    if (props.initialBalance.isNegative()) {
      throw new DomainInvariantError(
        FailureCode.InsufficientFunds,
        "Initial wallet balance cannot be negative",
      );
    }

    if (props.initialBalance.exceedsPersistablePrecision()) {
      throw new DomainInvariantError(
        "WALLET_BALANCE_OVERFLOW",
        "Initial wallet balance exceeds maximum supported precision NUMERIC(20,2)",
      );
    }

    const now = props.createdAt ?? new Date();
    return new Wallet(
      props.id,
      props.playerId,
      props.initialBalance.currency,
      props.initialBalance,
      1,
      now,
      now,
    );
  }

  /** Reconstrução a partir da persistência — não revalida transições (§6.0). */
  public static rehydrate(state: WalletState): Wallet {
    return new Wallet(
      state.id,
      state.playerId,
      state.currency,
      state.balance,
      state.version,
      state.createdAt,
      state.updatedAt,
    );
  }

  public get balance(): Money {
    return this._balance;
  }

  public get version(): number {
    return this._version;
  }

  public get updatedAt(): Date {
    return this._updatedAt;
  }

  public canCover(amount: Money): boolean {
    this.assertSameCurrency(amount);
    return !this._balance.isLessThan(amount);
  }

  public debit(cmd: WalletMovementCommand, failureCode: FailureCode = FailureCode.InsufficientFunds): WalletLedgerEntry {
    this.assertSameCurrency(cmd.amount);
    if (!cmd.amount.isPositive()) {
      throw new DomainInvariantError("INVALID_MOVEMENT_AMOUNT", "Debit amount must be positive");
    }

    if (this._balance.isLessThan(cmd.amount)) {
      throw new DomainInvariantError(
        failureCode,
        `Insufficient wallet balance (${this._balance.toString()}) for debit (${cmd.amount.toString()})`,
      );
    }

    const balanceBefore = this._balance;
    const balanceAfter = balanceBefore.subtract(cmd.amount);
    const nextVersion = this._version + 1;
    const at = cmd.occurredAt ?? new Date();

    const entry = WalletLedgerEntry.create({
      id: cmd.entryId,
      walletId: this.id,
      transactionId: cmd.transactionId,
      direction: LedgerDirection.Debit,
      money: cmd.amount,
      balanceBefore,
      balanceAfter,
      walletVersion: nextVersion,
      createdAt: at,
    });

    this._balance = balanceAfter;
    this._version = nextVersion;
    this._updatedAt = this.monotonicTimestamp(at);

    return entry;
  }

  public credit(cmd: WalletMovementCommand): WalletLedgerEntry {
    this.assertSameCurrency(cmd.amount);
    if (!cmd.amount.isPositive()) {
      throw new DomainInvariantError("INVALID_MOVEMENT_AMOUNT", "Credit amount must be positive");
    }

    const balanceBefore = this._balance;
    const balanceAfter = balanceBefore.add(cmd.amount);
    if (balanceAfter.exceedsPersistablePrecision()) {
      throw new DomainInvariantError(
        "WALLET_BALANCE_OVERFLOW",
        "Resulting wallet balance exceeds maximum supported precision NUMERIC(20,2)",
      );
    }
    const nextVersion = this._version + 1;
    const at = cmd.occurredAt ?? new Date();

    const entry = WalletLedgerEntry.create({
      id: cmd.entryId,
      walletId: this.id,
      transactionId: cmd.transactionId,
      direction: LedgerDirection.Credit,
      money: cmd.amount,
      balanceBefore,
      balanceAfter,
      walletVersion: nextVersion,
      createdAt: at,
    });

    this._balance = balanceAfter;
    this._version = nextVersion;
    this._updatedAt = this.monotonicTimestamp(at);

    return entry;
  }

  private monotonicTimestamp(candidate: Date): Date {
    return candidate.getTime() >= this._updatedAt.getTime()
      ? candidate
      : new Date(this._updatedAt.getTime());
  }

  private assertSameCurrency(money: Money): void {
    if (this.currency !== money.currency) {
      throw new CurrencyMismatchError(this.currency, money.currency);
    }
  }
}
