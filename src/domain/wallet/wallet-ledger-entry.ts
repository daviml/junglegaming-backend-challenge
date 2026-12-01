import { DomainInvariantError, LedgerImbalanceError } from "../shared/domain-error";
import { Money } from "../shared/money";

export enum LedgerDirection {
  Debit = "DEBIT",
  Credit = "CREDIT",
}

export interface CreateLedgerEntryProps {
  id: string;
  walletId: string;
  transactionId: string;
  direction: LedgerDirection;
  money: Money;
  balanceBefore: Money;
  balanceAfter: Money;
  walletVersion?: number;
  createdAt?: Date;
}

export interface LedgerEntryState {
  id: string;
  walletId: string;
  transactionId: string;
  direction: LedgerDirection;
  money: Money;
  balanceBefore: Money;
  balanceAfter: Money;
  walletVersion?: number;
  seq?: bigint;
  createdAt: Date;
}

/**
 * Lançamento contábil imutável (append-only) da carteira (§6.4).
 * Sem campos mutáveis nem métodos de transição.
 */
export class WalletLedgerEntry {
  private constructor(
    public readonly id: string,
    public readonly walletId: string,
    public readonly transactionId: string,
    public readonly direction: LedgerDirection,
    public readonly money: Money,
    public readonly balanceBefore: Money,
    public readonly balanceAfter: Money,
    public readonly createdAt: Date,
    public readonly walletVersion?: number,
    public readonly seq?: bigint,
  ) {}

  public static create(props: CreateLedgerEntryProps): WalletLedgerEntry {
    if (!props.money.isPositive()) {
      throw new DomainInvariantError(
        "INVALID_LEDGER_AMOUNT",
        "Ledger entry amount must be strictly greater than zero",
      );
    }

    if (props.balanceBefore.isNegative() || props.balanceAfter.isNegative()) {
      throw new DomainInvariantError(
        "NEGATIVE_LEDGER_BALANCE",
        "Ledger balances (before/after) cannot be negative",
      );
    }

    const entry = new WalletLedgerEntry(
      props.id,
      props.walletId,
      props.transactionId,
      props.direction,
      props.money,
      props.balanceBefore,
      props.balanceAfter,
      props.createdAt ?? new Date(),
      props.walletVersion,
    );

    if (!entry.isBalanced()) {
      throw new LedgerImbalanceError(
        `Unbalanced ledger entry for tx ${props.transactionId}: ${props.balanceBefore.toString()} (${props.direction} ${props.money.toString()}) != ${props.balanceAfter.toString()}`,
      );
    }

    return entry;
  }

  public static rehydrate(state: LedgerEntryState): WalletLedgerEntry {
    return new WalletLedgerEntry(
      state.id,
      state.walletId,
      state.transactionId,
      state.direction,
      state.money,
      state.balanceBefore,
      state.balanceAfter,
      state.createdAt,
      state.walletVersion,
      state.seq,
    );
  }

  public isBalanced(): boolean {
    const expectedAfter =
      this.direction === LedgerDirection.Credit
        ? this.balanceBefore.add(this.money)
        : this.balanceBefore.subtract(this.money);

    return expectedAfter.equals(this.balanceAfter);
  }
}
