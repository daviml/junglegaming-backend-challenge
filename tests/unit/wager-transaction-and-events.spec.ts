import { describe, expect, it } from "bun:test";
import {
  computePayloadHash,
  DomainInvariantError,
  FailureCode,
  InboxMessage,
  InvalidTransactionStateError,
  LedgerDirection,
  Money,
  OutboxMessage,
  WagerTransaction,
  WagerTransactionKind,
  WagerTransactionProcessed,
  WagerTransactionRejected,
  WagerTransactionStatus,
} from "../../src/domain";

describe("WagerTransaction, Canonical Hash & Messaging Entities (§6.3, §6.5, §7, §11)", () => {
  it("computes deterministic canonical SHA-256 payloadHash regardless of key order", () => {
    const hashA = computePayloadHash({
      providerId: "provider-a",
      externalTransactionId: "tx-1",
      money: { currency: "BRL", amount: "25.00" },
      optionalField: undefined,
    });

    const hashB = computePayloadHash({
      money: { amount: "25.00", currency: "BRL" },
      externalTransactionId: "tx-1",
      providerId: "provider-a",
    });

    const hashConflict = computePayloadHash({
      providerId: "provider-a",
      externalTransactionId: "tx-1",
      money: { amount: "30.00", currency: "BRL" },
    });

    expect(hashA).toBe(hashB);
    expect(hashA).not.toBe(hashConflict);
  });

  it("blocks external OPENING and requires referenceExternalTransactionId for REFUND/ROLLBACK", () => {
    expect(() =>
      WagerTransaction.create({
        id: "tx-open-ext",
        providerId: "provider-a",
        externalTransactionId: "ext-open",
        idempotencyKey: "provider-a:ext-open",
        payloadHash: "sha256:123",
        walletId: "w-1",
        playerId: "p-1",
        roundId: "r-1",
        gameId: "g-1",
        kind: WagerTransactionKind.Opening,
        money: Money.from({ amount: "100.00", currency: "BRL" }),
      }),
    ).toThrow(DomainInvariantError);

    expect(() =>
      WagerTransaction.create({
        id: "tx-refund-noref",
        providerId: "provider-a",
        externalTransactionId: "ext-ref",
        idempotencyKey: "provider-a:ext-ref",
        payloadHash: "sha256:456",
        walletId: "w-1",
        playerId: "p-1",
        roundId: "r-1",
        gameId: "g-1",
        kind: WagerTransactionKind.Refund,
        money: Money.from({ amount: "25.00", currency: "BRL" }),
      }),
    ).toThrow(DomainInvariantError);
  });

  it("enforces terminal status immutability, LOSS semantics and ROLLBACK direction inversion", () => {
    const bet = WagerTransaction.create({
      id: "tx-bet",
      providerId: "provider-a",
      externalTransactionId: "ext-bet-1",
      idempotencyKey: "provider-a:ext-bet-1",
      payloadHash: "sha256:bet",
      walletId: "w-1",
      playerId: "p-1",
      roundId: "r-1",
      gameId: "fortune-chimp",
      kind: WagerTransactionKind.Bet,
      money: Money.from({ amount: "25.00", currency: "BRL" }),
    });

    expect(bet.status).toBe(WagerTransactionStatus.Pending);
    expect(bet.affectsBalance()).toBe(true);
    expect(bet.ledgerDirectionFor()).toBe(LedgerDirection.Debit);

    const snapshotBalance = Money.from({ amount: "975.00", currency: "BRL" });
    bet.markProcessed(undefined, snapshotBalance);

    expect(bet.isTerminal()).toBe(true);
    expect(bet.observedBalance?.toJSON()).toEqual({ amount: "975.00", currency: "BRL" });

    // Terminal state cannot transition again
    expect(() => bet.reject(FailureCode.InsufficientFunds)).toThrow(
      InvalidTransactionStateError,
    );

    // ROLLBACK of BET -> CREDIT; ROLLBACK of WIN -> DEBIT
    const rollbackBet = WagerTransaction.create({
      id: "tx-rb-bet",
      providerId: "provider-a",
      externalTransactionId: "ext-rb-1",
      idempotencyKey: "provider-a:ext-rb-1",
      payloadHash: "sha256:rb1",
      walletId: "w-1",
      playerId: "p-1",
      roundId: "r-1",
      gameId: "fortune-chimp",
      kind: WagerTransactionKind.Rollback,
      money: Money.from({ amount: "25.00", currency: "BRL" }),
      referenceExternalTransactionId: "ext-bet-1",
    });

    expect(rollbackBet.ledgerDirectionFor(bet)).toBe(LedgerDirection.Credit);

    // LOSS does not affect balance and has no ledger direction
    const loss = WagerTransaction.create({
      id: "tx-loss",
      providerId: "provider-a",
      externalTransactionId: "ext-loss-1",
      idempotencyKey: "provider-a:ext-loss-1",
      payloadHash: "sha256:loss1",
      walletId: "w-1",
      playerId: "p-1",
      roundId: "r-1",
      gameId: "fortune-chimp",
      kind: WagerTransactionKind.Loss,
      money: Money.zero("BRL"),
    });

    expect(loss.affectsBalance()).toBe(false);
    expect(() => loss.ledgerDirectionFor()).toThrow(DomainInvariantError);
  });

  it("handles Inbox deduplication and Outbox exponential backoff with typed IntegrationEvent", () => {
    const tx = WagerTransaction.create({
      id: "tx-1",
      providerId: "provider-a",
      externalTransactionId: "ext-1",
      idempotencyKey: "provider-a:ext-1",
      payloadHash: "sha256:1",
      walletId: "w-1",
      playerId: "p-1",
      roundId: "r-1",
      gameId: "g-1",
      kind: WagerTransactionKind.Bet,
      money: Money.from({ amount: "10.00", currency: "BRL" }),
    });
    tx.markProcessed(undefined, Money.from({ amount: "90.00", currency: "BRL" }));

    const now = new Date("2026-12-01T12:00:00.000Z");
    const event = WagerTransactionProcessed.from(
      tx,
      { amount: "90.00", currency: "BRL" },
      {
        eventId: "evt-1",
        correlationId: "corr-1",
        occurredAt: now,
      },
    );

    const outbox = OutboxMessage.enqueue(event);
    expect(outbox.isPending()).toBe(true);
    expect(outbox.isDue(now)).toBe(true);
    expect(outbox.eventType).toBe("WagerTransactionProcessed");

    outbox.scheduleRetry(now);
    expect(outbox.attempts).toBe(1);
    expect(outbox.isDue(now)).toBe(false);
    expect(outbox.isDue(new Date(now.getTime() + 1_000))).toBe(true);

    outbox.markPublished(new Date(now.getTime() + 1_500));
    expect(outbox.isPending()).toBe(false);

    const inbox = InboxMessage.receive({
      consumerName: "wagering-sqs-consumer",
      messageId: "msg-1",
      payloadHash: "sha256:1",
      receivedAt: now,
    });
    expect(inbox.isProcessed()).toBe(false);
    inbox.markProcessed(now);
    expect(inbox.isProcessed()).toBe(true);
  });

  it("forbids referenceExternalTransactionId on BET transactions", () => {
    let caught: unknown;
    try {
      WagerTransaction.create({
        id: "tx-bet-ref",
        providerId: "provider-a",
        externalTransactionId: "ext-bet-ref",
        idempotencyKey: "provider-a:ext-bet-ref",
        payloadHash: "sha256:789",
        walletId: "w-1",
        playerId: "p-1",
        roundId: "r-1",
        gameId: "g-1",
        kind: WagerTransactionKind.Bet,
        money: Money.from({ amount: "10.00", currency: "BRL" }),
        referenceExternalTransactionId: "ext-some-other",
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(DomainInvariantError);
    expect((caught as DomainInvariantError).code).toBe("UNEXPECTED_REFERENCE_TRANSACTION");
  });

  it("transitions to terminal FAILED state via fail() and blocks subsequent mutations", () => {
    const tx = WagerTransaction.create({
      id: "tx-fail-1",
      providerId: "provider-a",
      externalTransactionId: "ext-fail-1",
      idempotencyKey: "provider-a:ext-fail-1",
      payloadHash: "sha256:fail-1",
      walletId: "w-1",
      playerId: "p-1",
      roundId: "r-1",
      gameId: "g-1",
      kind: WagerTransactionKind.Bet,
      money: Money.from({ amount: "15.00", currency: "BRL" }),
    });

    const failedAt = new Date("2026-12-02T12:00:00.000Z");
    tx.fail(FailureCode.PermanentInfrastructureFailure, failedAt);

    expect(tx.status).toBe(WagerTransactionStatus.Failed);
    expect(tx.failureCode).toBe(FailureCode.PermanentInfrastructureFailure);
    expect(tx.processedAt).toEqual(failedAt);
    expect(tx.isTerminal()).toBe(true);

    const rejectedEvent = WagerTransactionRejected.from(tx, {
      eventId: "evt-fail-1",
      correlationId: "corr-fail-1",
      occurredAt: failedAt,
    });
    expect(rejectedEvent.eventType).toBe("WagerTransactionRejected");
    expect(rejectedEvent.data.transactionId).toBe("tx-fail-1");
    expect(rejectedEvent.data.failureCode).toBe(FailureCode.PermanentInfrastructureFailure);

    expect(() =>
      tx.markProcessed(undefined, Money.from({ amount: "100.00", currency: "BRL" })),
    ).toThrow(InvalidTransactionStateError);
    expect(() => tx.reject(FailureCode.InsufficientFunds)).toThrow(InvalidTransactionStateError);
    expect(() => tx.markPendingReference()).toThrow(InvalidTransactionStateError);
    expect(() => tx.fail(FailureCode.PermanentInfrastructureFailure)).toThrow(
      InvalidTransactionStateError,
    );
  });
});
