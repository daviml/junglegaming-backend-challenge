import { describe, expect, it } from "bun:test";
import {
  Money,
  WagerTransaction,
  WagerTransactionKind,
  WagerTransactionStatus,
  Wallet,
} from "../../src/domain";
import type {
  ObservabilityPort,
  TransactionalContext,
  UnitOfWorkPort,
} from "../../src/application/ports/ports";
import { ResolvePendingReferencesUseCase } from "../../src/application/use-cases/resolve-pending-references.use-case";

function candidate(id: string, walletId: string) {
  return {
    transaction: { id, walletId, providerId: "provider-a" },
    retryAttempts: 0,
  };
}

describe("ResolvePendingReferencesUseCase — per-candidate failure isolation", () => {
  it("keeps processing the batch when one candidate throws (e.g. lock_timeout) and reports it as failed", async () => {
    const now = new Date("2026-12-02T12:00:00.000Z");
    const scheduled: string[] = [];
    const errors: Array<Record<string, unknown> | undefined> = [];
    const retries: string[] = [];

    const ctxFor = (walletId: string) =>
      ({
        wallets: {
          findByIdForUpdate: async () => {
            if (walletId === "wallet-locked") {
              throw Object.assign(new Error("canceling statement due to lock timeout"), {
                code: "55P03",
              });
            }
            return { id: walletId };
          },
        },
        transactions: {
          findById: async (id: string) => ({
            id,
            walletId,
            providerId: "provider-a",
            status: WagerTransactionStatus.PendingReference,
            referenceExternalTransactionId: undefined,
            createdAt: now,
          }),
          schedulePendingReferenceRetry: async (params: { transactionId: string }) => {
            scheduled.push(params.transactionId);
          },
        },
      }) as unknown as TransactionalContext;

    let call = 0;
    const walletsInOrder = ["wallet-locked", "wallet-ok"];
    const unitOfWork = {
      runInTransaction: async <T>(work: (ctx: TransactionalContext) => Promise<T>): Promise<T> => {
        call += 1;
        if (call === 1) {
          return [candidate("tx-locked", "wallet-locked"), candidate("tx-ok", "wallet-ok")] as T;
        }
        return work(ctxFor(walletsInOrder[call - 2]!));
      },
    } as unknown as UnitOfWorkPort;

    const observability = {
      recordTransaction: () => {},
      recordRetry: (p: { reason: string }) => retries.push(p.reason),
      info: () => {},
      warn: () => {},
      error: (_msg: string, bindings?: Record<string, unknown>) => errors.push(bindings),
    } as unknown as ObservabilityPort;

    const useCase = new ResolvePendingReferencesUseCase(
      unitOfWork,
      { newId: () => "id" },
      { now: () => now },
      observability,
    );

    const result = await useCase.executeBatch({
      batchSize: 10,
      leaseSeconds: 15,
      maxAttempts: 10,
      ttlSeconds: 3_600,
    });

    expect(result).toEqual({
      claimed: 2,
      resolvedProcessed: 0,
      resolvedRejected: 0,
      rescheduled: 1,
      failed: 1,
    });
    expect(scheduled).toEqual(["tx-ok"]);
    expect(retries).toContain("candidate_processing_error");
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      correlationId: "pending-ref:tx-locked",
      transactionId: "tx-locked",
      walletId: "wallet-locked",
      providerId: "provider-a",
    });
  });
});

describe("ResolvePendingReferencesUseCase — worker logs carry correlationId", () => {
  it("logs rescheduled and TTL-expired candidates with correlationId, transactionId, walletId and providerId", async () => {
    const now = new Date("2026-12-02T12:00:00.000Z");
    const infos: Array<{ msg: string; bindings: Record<string, unknown> }> = [];

    const pendingTx = (id: string, createdAt: Date) => {
      const tx = WagerTransaction.create({
        id,
        providerId: "provider-a",
        externalTransactionId: `win:${id}`,
        idempotencyKey: `win:${id}`,
        payloadHash: "sha256:win",
        walletId: `wallet-${id}`,
        playerId: "player-1",
        roundId: "round-1",
        gameId: "game-1",
        kind: WagerTransactionKind.Win,
        money: Money.from({ amount: "10.00", currency: "BRL" }),
        referenceExternalTransactionId: `bet:${id}`,
        createdAt,
      });
      tx.markPendingReference();
      return tx;
    };

    const txs = new Map([
      ["tx-young", pendingTx("tx-young", now)],
      ["tx-expired", pendingTx("tx-expired", new Date(now.getTime() - 7_200_000))],
    ]);

    const ctx = {
      wallets: {
        findByIdForUpdate: async (walletId: string) =>
          Wallet.open({
            id: walletId,
            playerId: "player-1",
            initialBalance: Money.from({ amount: "50.00", currency: "BRL" }),
          }),
      },
      transactions: {
        findById: async (id: string) => txs.get(id),
        findByProviderAndExternalId: async () => null,
        schedulePendingReferenceRetry: async () => {},
        save: async () => {},
      },
      outbox: { insertMany: async () => {} },
    } as unknown as TransactionalContext;

    let call = 0;
    const unitOfWork = {
      runInTransaction: async <T>(work: (c: TransactionalContext) => Promise<T>): Promise<T> => {
        call += 1;
        if (call === 1) {
          return [...txs.values()].map((tx) => ({ transaction: tx, retryAttempts: 0 })) as T;
        }
        return work(ctx);
      },
    } as unknown as UnitOfWorkPort;

    const observability = {
      recordTransaction: () => {},
      recordRetry: () => {},
      info: (msg: string, bindings: Record<string, unknown>) => infos.push({ msg, bindings }),
      warn: () => {},
      error: () => {},
    } as unknown as ObservabilityPort;

    const useCase = new ResolvePendingReferencesUseCase(
      unitOfWork,
      { newId: () => "evt-1" },
      { now: () => now },
      observability,
    );

    const result = await useCase.executeBatch({
      batchSize: 10,
      leaseSeconds: 15,
      maxAttempts: 10,
      ttlSeconds: 3_600,
    });

    expect(result).toMatchObject({ claimed: 2, rescheduled: 1, resolvedRejected: 1, failed: 0 });
    expect(infos.map((i) => i.msg)).toEqual([
      "Pending reference transaction rescheduled",
      "Pending reference transaction resolved",
    ]);
    for (const [index, id] of ["tx-young", "tx-expired"].entries()) {
      expect(infos[index]!.bindings).toMatchObject({
        correlationId: `pending-ref:${id}`,
        transactionId: id,
        walletId: `wallet-${id}`,
        providerId: "provider-a",
        channel: "worker",
      });
    }
    expect(infos[1]!.bindings).toMatchObject({ status: "REJECTED", failureCode: "REFERENCE_NOT_FOUND" });
  });
});
