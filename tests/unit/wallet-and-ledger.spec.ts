import { describe, expect, it } from "bun:test";
import {
  CurrencyMismatchError,
  DomainInvariantError,
  FailureCode,
  LedgerDirection,
  LedgerImbalanceError,
  Money,
  Wallet,
  WalletLedgerEntry,
} from "../../src/domain";

describe("Wallet Aggregate & WalletLedgerEntry (§6.2 & §6.4)", () => {
  it("opens wallet at version 1 and maintains balance/ledger parity across debits and credits", () => {
    const wallet = Wallet.open({
      id: "wallet-1",
      playerId: "player-1",
      initialBalance: Money.from({ amount: "100.00", currency: "BRL" }),
    });

    expect(wallet.version).toBe(1);
    expect(wallet.balance.toJSON()).toEqual({ amount: "100.00", currency: "BRL" });

    const debitEntry = wallet.debit({
      entryId: "entry-1",
      transactionId: "tx-bet-1",
      amount: Money.from({ amount: "80.00", currency: "BRL" }),
    });

    expect(wallet.version).toBe(2);
    expect(wallet.balance.toJSON()).toEqual({ amount: "20.00", currency: "BRL" });
    expect(debitEntry.direction).toBe(LedgerDirection.Debit);
    expect(debitEntry.isBalanced()).toBe(true);
    expect(debitEntry.balanceBefore.formatAmount()).toBe("100.00");
    expect(debitEntry.balanceAfter.formatAmount()).toBe("20.00");

    const creditEntry = wallet.credit({
      entryId: "entry-2",
      transactionId: "tx-win-1",
      amount: Money.from({ amount: "55.50", currency: "BRL" }),
    });

    expect(wallet.version).toBe(3);
    expect(wallet.balance.formatAmount()).toBe("75.50");
    expect(creditEntry.direction).toBe(LedgerDirection.Credit);
    expect(creditEntry.isBalanced()).toBe(true);
  });

  it("prevents negative balance with distinct FailureCode for BET vs REVERSAL (§7.9)", () => {
    const wallet = Wallet.open({
      id: "wallet-2",
      playerId: "player-2",
      initialBalance: Money.from({ amount: "20.00", currency: "BRL" }),
    });

    expect(wallet.canCover(Money.from({ amount: "80.00", currency: "BRL" }))).toBe(false);

    try {
      wallet.debit({
        entryId: "entry-fail-bet",
        transactionId: "tx-bet-2",
        amount: Money.from({ amount: "80.00", currency: "BRL" }),
      });
      throw new Error("Expected debit to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(DomainInvariantError);
      expect((err as DomainInvariantError).code).toBe(FailureCode.InsufficientFunds);
    }

    try {
      wallet.debit(
        {
          entryId: "entry-fail-rev",
          transactionId: "tx-rollback-win",
          amount: Money.from({ amount: "80.00", currency: "BRL" }),
        },
        FailureCode.ReversalInsufficientFunds,
      );
      throw new Error("Expected reversal debit to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(DomainInvariantError);
      expect((err as DomainInvariantError).code).toBe(FailureCode.ReversalInsufficientFunds);
    }

    // Version and balance remain untouched on rejected movement
    expect(wallet.version).toBe(1);
    expect(wallet.balance.formatAmount()).toBe("20.00");
  });

  it("rejects currency mismatch on wallet movements and unbalanced ledger entries", () => {
    const wallet = Wallet.open({
      id: "wallet-3",
      playerId: "player-3",
      initialBalance: Money.from({ amount: "100.00", currency: "BRL" }),
    });

    expect(() =>
      wallet.credit({
        entryId: "entry-usd",
        transactionId: "tx-usd",
        amount: Money.from({ amount: "10.00", currency: "USD" }),
      }),
    ).toThrow(CurrencyMismatchError);

    expect(() =>
      WalletLedgerEntry.create({
        id: "bad-entry",
        walletId: "wallet-3",
        transactionId: "tx-bad",
        direction: LedgerDirection.Debit,
        money: Money.from({ amount: "10.00", currency: "BRL" }),
        balanceBefore: Money.from({ amount: "100.00", currency: "BRL" }),
        balanceAfter: Money.from({ amount: "95.00", currency: "BRL" }),
      }),
    ).toThrow(LedgerImbalanceError);
  });

  it("rejects credit that overflows NUMERIC(20,2) ceiling with WALLET_BALANCE_OVERFLOW", () => {
    const wallet = Wallet.open({
      id: "wallet-overflow",
      playerId: "player-overflow",
      initialBalance: Money.from({ amount: "999999999999999990.00", currency: "BRL" }),
    });

    let caught: unknown;
    try {
      wallet.credit({
        entryId: "entry-overflow",
        transactionId: "tx-win-overflow",
        amount: Money.from({ amount: "20.00", currency: "BRL" }),
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(DomainInvariantError);
    expect((caught as DomainInvariantError).code).toBe("WALLET_BALANCE_OVERFLOW");
    expect(wallet.version).toBe(1);
    expect(wallet.balance.formatAmount()).toBe("999999999999999990.00");
  });

  it("accepts credit that lands exactly on the NUMERIC(20,2) ceiling", () => {
    const wallet = Wallet.open({
      id: "wallet-ceiling",
      playerId: "player-ceiling",
      initialBalance: Money.from({ amount: "999999999999999990.00", currency: "BRL" }),
    });

    wallet.credit({
      entryId: "entry-ceiling",
      transactionId: "tx-win-ceiling",
      amount: Money.from({ amount: "9.99", currency: "BRL" }),
    });

    expect(wallet.balance.formatAmount()).toBe("999999999999999999.99");
  });
});
