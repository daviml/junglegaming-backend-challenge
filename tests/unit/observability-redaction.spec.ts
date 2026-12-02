import { Writable } from "node:stream";
import { describe, expect, it } from "bun:test";
import pino from "pino";
import {
  DomainInvariantError,
  LedgerDirection,
  LedgerImbalanceError,
  Money,
  Wallet,
  WalletLedgerEntry,
} from "../../src/domain";
import { CorrelationContext } from "../../src/infrastructure/observability/correlation.context";
import { StructuredLogger } from "../../src/infrastructure/observability/structured-logger.service";

describe("Observability Security — Structured JSON Log Redaction & Correlation (§12)", () => {
  it("redacts sensitive headers, tokens and monetary payloads while preserving correlation metadata", () => {
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk, _encoding, callback) {
        lines.push(chunk.toString("utf8"));
        callback();
      },
    });

    const logger = pino(
      {
        level: "info",
        redact: {
          paths: [
            "authorization",
            "headers.authorization",
            "password",
            "secret",
            "token",
            "money",
            "balance",
            "initialBalance",
          ],
          censor: "[REDACTED]",
        },
        mixin() {
          const ctx = CorrelationContext.get();
          return ctx ? { correlationId: ctx.correlationId, providerId: ctx.providerId } : {};
        },
      },
      sink,
    );

    CorrelationContext.run(
      { correlationId: "corr-sec-99", providerId: "provider-a", channel: "http" },
      () => {
        logger.info(
          {
            headers: { authorization: "Bearer super-secret-jwt" },
            token: "raw-secret-token",
            money: { amount: "9999.00", currency: "BRL" },
            balance: { amount: "50000.00", currency: "BRL" },
            transactionId: "tx-123",
          },
          "Processed wagering request",
        );
      },
    );

    expect(lines.length).toBe(1);
    const raw = lines[0]!;
    expect(raw).not.toContain("super-secret-jwt");
    expect(raw).not.toContain("raw-secret-token");
    expect(raw).not.toContain("9999.00");
    expect(raw).not.toContain("50000.00");

    const parsed = JSON.parse(raw) as Record<string, unknown>;
    expect(parsed.correlationId).toBe("corr-sec-99");
    expect(parsed.providerId).toBe("provider-a");
    expect(parsed.transactionId).toBe("tx-123");
    expect(parsed.money).toBe("[REDACTED]");
    expect(parsed.balance).toBe("[REDACTED]");
  });

  it("redacts reconciliation balances, ledger balances and cookies via the real StructuredLogger", () => {
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk, _encoding, callback) {
        lines.push(chunk.toString("utf8"));
        callback();
      },
    });

    const logger = StructuredLogger.withDestination(sink, "info");

    CorrelationContext.run(
      {
        correlationId: "corr-redact-real-1",
        providerId: "provider-a",
        walletId: "wallet-sec-1",
        channel: "http",
      },
      () => {
        logger.info("Reconciliation & request audit", {
          cookie: "session=secret-cookie-1",
          headers: {
            authorization: "Bearer secret-jwt-2",
            cookie: "sid=secret-cookie-2",
          },
          req: {
            headers: {
              authorization: "Bearer secret-jwt-3",
              cookie: "sid=secret-cookie-3",
            },
          },
          observedBalance: { amount: "111.11", currency: "BRL" },
          balanceBefore: { amount: "222.22", currency: "BRL" },
          balanceAfter: { amount: "333.33", currency: "BRL" },
          storedBalance: "444.44",
          calculatedBalance: "555.55",
          difference: "-111.11",
          transactionId: "tx-audit-1",
        });
      },
    );

    expect(lines.length).toBe(1);
    const raw = lines[0]!;
    for (const secret of [
      "secret-cookie-1",
      "secret-cookie-2",
      "secret-cookie-3",
      "secret-jwt-2",
      "secret-jwt-3",
      "111.11",
      "222.22",
      "333.33",
      "444.44",
      "555.55",
    ]) {
      expect(raw).not.toContain(secret);
    }

    const parsed = JSON.parse(raw) as Record<string, unknown>;
    expect(parsed.correlationId).toBe("corr-redact-real-1");
    expect(parsed.walletId).toBe("wallet-sec-1");
    expect(parsed.transactionId).toBe("tx-audit-1");
    expect(parsed.cookie).toBe("[REDACTED]");
    expect(parsed.observedBalance).toBe("[REDACTED]");
    expect(parsed.balanceBefore).toBe("[REDACTED]");
    expect(parsed.balanceAfter).toBe("[REDACTED]");
    expect(parsed.storedBalance).toBe("[REDACTED]");
    expect(parsed.calculatedBalance).toBe("[REDACTED]");
    expect(parsed.difference).toBe("[REDACTED]");
  });

  it("omits monetary values from Wallet.debit insufficient funds error messages", () => {
    const wallet = Wallet.open({
      id: "wallet-err-1",
      playerId: "player-err-1",
      initialBalance: Money.from({ amount: "123.45", currency: "BRL" }),
    });

    let caught: unknown;
    try {
      wallet.debit({
        entryId: "entry-err-1",
        transactionId: "tx-err-1",
        amount: Money.from({ amount: "987.65", currency: "BRL" }),
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(DomainInvariantError);
    const message = (caught as DomainInvariantError).message;
    expect(message).not.toContain("123.45");
    expect(message).not.toContain("987.65");
    expect(message).not.toContain("BRL");
  });

  it("omits monetary values from WalletLedgerEntry.create imbalance error messages", () => {
    let caught: unknown;
    try {
      WalletLedgerEntry.create({
        id: "entry-imbalance-1",
        walletId: "wallet-err-2",
        transactionId: "tx-imbalance-1",
        direction: LedgerDirection.Debit,
        money: Money.from({ amount: "50.00", currency: "BRL" }),
        balanceBefore: Money.from({ amount: "200.00", currency: "BRL" }),
        balanceAfter: Money.from({ amount: "175.00", currency: "BRL" }),
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(LedgerImbalanceError);
    const message = (caught as LedgerImbalanceError).message;
    expect(message).toContain("tx-imbalance-1");
    expect(message).toContain("DEBIT");
    expect(message).not.toContain("50.00");
    expect(message).not.toContain("200.00");
    expect(message).not.toContain("175.00");
    expect(message).not.toContain("BRL");
  });
});
