import {
  FailureCode,
  OutboxMessage,
  WagerTransactionRejected,
  WagerTransactionStatus,
} from "../../domain";
import {
  ClockPort,
  IdGeneratorPort,
  ObservabilityPort,
  UnitOfWorkPort,
} from "../ports/ports";
import { applyWagerRulesUnderWalletLock } from "./process-wager-transaction.use-case";

export interface ResolvePendingReferencesOptions {
  batchSize: number;
  leaseSeconds: number;
  maxAttempts: number;
  ttlSeconds: number;
}

export interface ResolvePendingReferencesResult {
  claimed: number;
  resolvedProcessed: number;
  resolvedRejected: number;
  rescheduled: number;
  failed: number;
}

const BASE_RETRY_DELAY_MS = 2_000;
const MAX_RETRY_DELAY_MS = 300_000;

/**
 * Reprocessa transações `PENDING_REFERENCE` (operações entregues fora de ordem antes
 * da transação referenciada, §7.1) com backoff exponencial + jitter e expiração determinística.
 */
export class ResolvePendingReferencesUseCase {
  public constructor(
    private readonly unitOfWork: UnitOfWorkPort,
    private readonly idGenerator: IdGeneratorPort,
    private readonly clock: ClockPort,
    private readonly observability: ObservabilityPort,
  ) {}

  public async executeBatch(
    options: ResolvePendingReferencesOptions,
  ): Promise<ResolvePendingReferencesResult> {
    const now = this.clock.now();

    // 1. Claim a batch of due PENDING_REFERENCE rows safely across N instances (`SKIP LOCKED` + lease)
    const candidates = await this.unitOfWork.runInTransaction((ctx) =>
      ctx.transactions.claimDuePendingReferences({
        batchSize: options.batchSize,
        now,
        leaseSeconds: options.leaseSeconds,
      }),
    );

    let resolvedProcessed = 0;
    let resolvedRejected = 0;
    let rescheduled = 0;
    let failed = 0;

    // 2. Process each candidate in its own wallet-locked SQL transaction
    for (const candidate of candidates) {
      const startedAt = performance.now();
      const txId = candidate.transaction.id;
      // Worker não tem request de origem: o correlationId é derivado da transação, estável
      // entre tentativas, e propagado nos eventos, logs e métricas deste candidato (§12).
      const correlationId = `pending-ref:${txId}`;

      try {
        await this.unitOfWork.runInTransaction(async (ctx) => {
          const wallet = await ctx.wallets.findByIdForUpdate(candidate.transaction.walletId);
          const freshTx = await ctx.transactions.findById(txId);

          if (
            !wallet ||
            !freshTx ||
            freshTx.status !== WagerTransactionStatus.PendingReference
          ) {
            return;
          }

          const refTx = freshTx.referenceExternalTransactionId
            ? await ctx.transactions.findByProviderAndExternalId(
                freshTx.providerId,
                freshTx.referenceExternalTransactionId,
              )
            : null;

          if (!refTx || !refTx.isTerminal()) {
            const nextAttempts = candidate.retryAttempts + 1;
            const ageSeconds = (now.getTime() - freshTx.createdAt.getTime()) / 1_000;

            // Exhausted attempts or TTL -> terminal REJECTED(REFERENCE_NOT_FOUND) + Outbox event (§7.1)
            if (nextAttempts >= options.maxAttempts || ageSeconds >= options.ttlSeconds) {
              freshTx.reject(FailureCode.ReferenceNotFound, wallet.balance, now);
              await ctx.transactions.save(freshTx);

              const rejectedEvent = WagerTransactionRejected.from(freshTx, {
                eventId: this.idGenerator.newId(),
                correlationId,
                occurredAt: now,
              });
              await ctx.outbox.insertMany([OutboxMessage.enqueue(rejectedEvent)]);
              resolvedRejected += 1;

              this.observability.recordTransaction({
                kind: freshTx.kind,
                status: freshTx.status,
                channel: "worker",
                durationSeconds: (performance.now() - startedAt) / 1_000,
              });
              this.observability.info("Pending reference transaction resolved", {
                correlationId,
                transactionId: freshTx.id,
                externalTransactionId: freshTx.externalTransactionId,
                providerId: freshTx.providerId,
                walletId: freshTx.walletId,
                kind: freshTx.kind,
                status: freshTx.status,
                ...(freshTx.failureCode ? { failureCode: freshTx.failureCode } : {}),
                channel: "worker",
              });
              return;
            }

            // Schedule exponential backoff with 10% deterministic/bounded jitter
            const rawDelay = Math.min(
              MAX_RETRY_DELAY_MS,
              BASE_RETRY_DELAY_MS * Math.pow(2, nextAttempts - 1),
            );
            const jitter = Math.floor(rawDelay * 0.1 * Math.random());
            const nextAttemptAt = new Date(now.getTime() + rawDelay + jitter);

            await ctx.transactions.schedulePendingReferenceRetry({
              transactionId: freshTx.id,
              retryAttempts: nextAttempts,
              nextAttemptAt,
            });
            this.observability.recordRetry({
              component: "pending_reference_worker",
              reason: "reference_not_yet_available",
            });
            this.observability.info("Pending reference transaction rescheduled", {
              correlationId,
              transactionId: freshTx.id,
              externalTransactionId: freshTx.externalTransactionId,
              providerId: freshTx.providerId,
              walletId: freshTx.walletId,
              kind: freshTx.kind,
              retryAttempts: nextAttempts,
              nextAttemptAt: nextAttemptAt.toISOString(),
              channel: "worker",
            });
            rescheduled += 1;
            return;
          }

          // Reference is now terminal! Apply exact business rules under the wallet lock
          const { ledgerEntry, events } = await applyWagerRulesUnderWalletLock({
            tx: freshTx,
            wallet,
            ctx,
            idGenerator: this.idGenerator,
            now,
            correlationId,
            allowPendingReference: false,
          });

          await ctx.transactions.save(freshTx);

          if (ledgerEntry) {
            await ctx.wallets.save(wallet);
            await ctx.ledger.insert(ledgerEntry);
          }

          if (events.length > 0) {
            await ctx.outbox.insertMany(events.map((ev) => OutboxMessage.enqueue(ev)));
          }

          if (freshTx.isTerminal()) {
            await ctx.transactions.nudgePendingDependents(
              freshTx.providerId,
              freshTx.externalTransactionId,
              now,
            );
          }

          const finalStatus = freshTx.status as WagerTransactionStatus;
          if (finalStatus === WagerTransactionStatus.Processed) {
            resolvedProcessed += 1;
          } else {
            resolvedRejected += 1;
          }

          this.observability.recordTransaction({
            kind: freshTx.kind,
            status: finalStatus,
            channel: "worker",
            durationSeconds: (performance.now() - startedAt) / 1_000,
          });
          this.observability.info("Pending reference transaction resolved", {
            correlationId,
            transactionId: freshTx.id,
            externalTransactionId: freshTx.externalTransactionId,
            providerId: freshTx.providerId,
            walletId: freshTx.walletId,
            kind: freshTx.kind,
            status: finalStatus,
            ...(freshTx.failureCode ? { failureCode: freshTx.failureCode } : {}),
            channel: "worker",
          });
        });
      } catch (err: unknown) {
        // Isola a falha: o candidato fica sob o lease atual e volta a ser elegível quando ele
        // expirar, sem abortar o restante do lote (ex.: `lock_timeout` numa carteira disputada).
        failed += 1;
        this.observability.recordRetry({
          component: "pending_reference_worker",
          reason: "candidate_processing_error",
        });
        this.observability.error("Failed to resolve pending reference candidate", {
          correlationId,
          transactionId: txId,
          walletId: candidate.transaction.walletId,
          providerId: candidate.transaction.providerId,
          error: err instanceof Error ? err.message : String(err),
          channel: "worker",
        });
      }
    }

    return {
      claimed: candidates.length,
      resolvedProcessed,
      resolvedRejected,
      rescheduled,
      failed,
    };
  }
}
