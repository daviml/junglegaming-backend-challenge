import { describe, expect, it } from "bun:test";
import { WagerTransactionStatus } from "../../src/domain";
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
