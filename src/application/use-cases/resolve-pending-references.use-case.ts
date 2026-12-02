import {
  FailureCode,
  OutboxMessage,
  WagerTransactionFailed,
  WagerTransactionRejected,
  WagerTransactionStatus,
} from "../../domain";
import { TransientDatabaseError } from "../errors/application.errors";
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

/** Backoff exponencial com teto e jitter limitado a 10% do atraso. */
function nextRetryAt(now: Date, attempt: number): Date {
  const rawDelay = Math.min(MAX_RETRY_DELAY_MS, BASE_RETRY_DELAY_MS * Math.pow(2, attempt - 1));
  const jitter = Math.floor(rawDelay * 0.1 * Math.random());
  return new Date(now.getTime() + rawDelay + jitter);
}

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

    // 1. Faz claim de um lote de PENDING_REFERENCE vencidas com segurança entre N instâncias (`SKIP LOCKED` + lease)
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

    // 2. Processa cada candidato em sua própria transação SQL com lock da carteira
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

            // Tentativas ou TTL esgotados -> REJECTED(REFERENCE_NOT_FOUND) terminal + evento na Outbox (§7.1)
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

            const nextAttemptAt = nextRetryAt(now, nextAttempts);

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

          // A referência já é terminal: aplica as regras de negócio sob o lock da carteira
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
        failed += 1;

        if (err instanceof TransientDatabaseError) {
          // Falha transitória (ex.: `lock_timeout` numa carteira disputada): o candidato fica
          // sob o lease atual e volta a ser elegível quando ele expirar, sem contar tentativa
          // e sem abortar o restante do lote.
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
          continue;
        }

        // Falha não transitória (ex.: `WALLET_BALANCE_OVERFLOW` ao aplicar as regras): repetir
        // sem limite prenderia o candidato para sempre. Conta a tentativa com o mesmo backoff
        // e, ao esgotar tentativas ou TTL, encerra em `FAILED(PERMANENT_INFRASTRUCTURE_FAILURE)`.
        await this.recordNonTransientFailure({
          candidateRetryAttempts: candidate.retryAttempts,
          transactionId: txId,
          walletId: candidate.transaction.walletId,
          providerId: candidate.transaction.providerId,
          correlationId,
          now,
          options,
          startedAt,
          error: err,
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

  /**
   * Registra, em transação própria, uma falha não transitória de um candidato: reagenda com
   * backoff enquanto houver tentativas e TTL, ou encerra a transação em `FAILED` com evento
   * na Outbox. Não toca saldo nem ledger. Se esta própria escrita falhar, o candidato
   * continua sob o lease atual e volta a ser elegível quando ele expirar.
   */
  private async recordNonTransientFailure(params: {
    candidateRetryAttempts: number;
    transactionId: string;
    walletId: string;
    providerId: string;
    correlationId: string;
    now: Date;
    options: ResolvePendingReferencesOptions;
    startedAt: number;
    error: unknown;
  }): Promise<void> {
    const { transactionId, correlationId, now, options } = params;
    const errorMessage = params.error instanceof Error ? params.error.message : String(params.error);
    const baseBindings = {
      correlationId,
      transactionId,
      walletId: params.walletId,
      providerId: params.providerId,
      channel: "worker",
    };

    try {
      await this.unitOfWork.runInTransaction(async (ctx) => {
        // Mesmo lock de carteira dos demais escritores: mantém a ordem dos eventos na Outbox.
        await ctx.wallets.findByIdForUpdate(params.walletId);
        const freshTx = await ctx.transactions.findById(transactionId);
        if (!freshTx || freshTx.status !== WagerTransactionStatus.PendingReference) {
          return;
        }

        const nextAttempts = params.candidateRetryAttempts + 1;
        const ageSeconds = (now.getTime() - freshTx.createdAt.getTime()) / 1_000;

        if (nextAttempts >= options.maxAttempts || ageSeconds >= options.ttlSeconds) {
          freshTx.fail(FailureCode.PermanentInfrastructureFailure, now);
          await ctx.transactions.save(freshTx);

          const failedEvent = WagerTransactionFailed.from(freshTx, {
            eventId: this.idGenerator.newId(),
            correlationId,
            occurredAt: now,
          });
          await ctx.outbox.insertMany([OutboxMessage.enqueue(failedEvent)]);
          await ctx.transactions.nudgePendingDependents(
            freshTx.providerId,
            freshTx.externalTransactionId,
            now,
          );

          this.observability.recordTransaction({
            kind: freshTx.kind,
            status: freshTx.status,
            channel: "worker",
            durationSeconds: (performance.now() - params.startedAt) / 1_000,
          });
          this.observability.error("Pending reference transaction failed permanently", {
            ...baseBindings,
            externalTransactionId: freshTx.externalTransactionId,
            kind: freshTx.kind,
            status: freshTx.status,
            failureCode: FailureCode.PermanentInfrastructureFailure,
            retryAttempts: nextAttempts,
            error: errorMessage,
          });
          return;
        }

        const nextAttemptAt = nextRetryAt(now, nextAttempts);
        await ctx.transactions.schedulePendingReferenceRetry({
          transactionId: freshTx.id,
          retryAttempts: nextAttempts,
          nextAttemptAt,
        });
        this.observability.recordRetry({
          component: "pending_reference_worker",
          reason: "candidate_non_transient_error",
        });
        this.observability.error("Failed to resolve pending reference candidate", {
          ...baseBindings,
          retryAttempts: nextAttempts,
          nextAttemptAt: nextAttemptAt.toISOString(),
          error: errorMessage,
        });
      });
    } catch (recordErr: unknown) {
      this.observability.error("Failed to record pending reference candidate failure", {
        ...baseBindings,
        error: errorMessage,
        recordError: recordErr instanceof Error ? recordErr.message : String(recordErr),
      });
    }
  }
}
