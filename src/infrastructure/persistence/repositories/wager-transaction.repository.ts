import type { EntityManager } from "@mikro-orm/postgresql";
import {
  PendingReferenceCandidate,
  WagerTransactionRepositoryPort,
} from "../../../application/ports/ports";
import {
  FailureCode,
  Money,
  WagerTransaction,
  WagerTransactionKind,
  WagerTransactionStatus,
} from "../../../domain";
import {
  WagerTransactionEntitySchema,
  WagerTransactionRecord,
} from "../schemas/persistence.schemas";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function normalizeUuidOrNull(value: string): string | null {
  const trimmed = value.trim().toLowerCase();
  return UUID_REGEX.test(trimmed) ? trimmed : null;
}

export class PgWagerTransactionRepository implements WagerTransactionRepositoryPort {
  public constructor(private readonly em: EntityManager) {}

  public async findById(transactionId: string): Promise<WagerTransaction | null> {
    const normalized = normalizeUuidOrNull(transactionId);
    if (!normalized) {
      return null;
    }
    const row = await this.em.findOne(
      WagerTransactionEntitySchema,
      { id: normalized },
      { refresh: true },
    );
    return row ? this.toDomain(row) : null;
  }

  public async findByProviderAndExternalId(
    providerId: string,
    externalTransactionId: string,
  ): Promise<WagerTransaction | null> {
    const row = await this.em.findOne(
      WagerTransactionEntitySchema,
      { providerId, externalTransactionId },
      { refresh: true },
    );
    return row ? this.toDomain(row) : null;
  }

  public async findByProviderAndIdempotencyKey(
    providerId: string,
    idempotencyKey: string,
  ): Promise<WagerTransaction | null> {
    const row = await this.em.findOne(
      WagerTransactionEntitySchema,
      { providerId, idempotencyKey },
      { refresh: true },
    );
    return row ? this.toDomain(row) : null;
  }

  public async findPendingDependents(
    providerId: string,
    referenceExternalTransactionId: string,
  ): Promise<WagerTransaction[]> {
    const rows = await this.em.find(
      WagerTransactionEntitySchema,
      {
        providerId,
        referenceExternalTransactionId,
        status: WagerTransactionStatus.PendingReference,
      },
      {
        orderBy: { createdAt: "ASC" },
        refresh: true,
      },
    );
    return rows.map((r) => this.toDomain(r));
  }

  public async hasProcessedReversalFor(referenceTransactionId: string): Promise<boolean> {
    const rows = await this.em.execute<Array<{ exists: boolean }>>(
      `SELECT EXISTS (
         SELECT 1
           FROM wager_transactions
          WHERE reference_transaction_id = ?
            AND status = 'PROCESSED'
            AND kind IN ('REFUND', 'ROLLBACK')
       ) AS exists`,
      [referenceTransactionId.toLowerCase()],
    );
    return Boolean(rows[0]?.exists);
  }

  public async nudgePendingDependents(
    providerId: string,
    referenceExternalTransactionId: string,
    now: Date,
  ): Promise<number> {
    const rows = await this.em.execute<Array<{ id: string }>>(
      `UPDATE wager_transactions
          SET next_attempt_at = ?
        WHERE provider_id = ?
          AND reference_external_transaction_id = ?
          AND status = 'PENDING_REFERENCE'
       RETURNING id`,
      [now, providerId, referenceExternalTransactionId],
    );
    return rows.length;
  }

  public async claimDuePendingReferences(params: {
    batchSize: number;
    now: Date;
    leaseSeconds: number;
  }): Promise<PendingReferenceCandidate[]> {
    const leaseUntil = new Date(params.now.getTime() + params.leaseSeconds * 1_000);
    const rows = await this.em.execute<
      Array<{
        id: string;
        provider_id: string;
        external_transaction_id: string;
        idempotency_key: string;
        payload_hash: string;
        wallet_id: string;
        player_id: string;
        round_id: string;
        game_id: string;
        kind: string;
        status: string;
        amount: string;
        currency: string;
        reference_external_transaction_id: string | null;
        reference_transaction_id: string | null;
        failure_code: string | null;
        observed_balance: string | null;
        observed_currency: string | null;
        retry_attempts: number;
        created_at: Date | string;
        processed_at: Date | string | null;
      }>
    >(
      `WITH due AS (
         SELECT id
           FROM wager_transactions
          WHERE status = 'PENDING_REFERENCE'
            AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
            AND (lease_until IS NULL OR lease_until <= ?)
          ORDER BY next_attempt_at ASC NULLS FIRST, created_at ASC
          LIMIT ?
          FOR UPDATE SKIP LOCKED
       )
       UPDATE wager_transactions target
          SET lease_until = ?
         FROM due
        WHERE target.id = due.id
       RETURNING target.id, target.provider_id, target.external_transaction_id,
                 target.idempotency_key, target.payload_hash, target.wallet_id,
                 target.player_id, target.round_id, target.game_id, target.kind,
                 target.status, target.amount, target.currency,
                 target.reference_external_transaction_id, target.reference_transaction_id,
                 target.failure_code, target.observed_balance, target.observed_currency,
                 target.retry_attempts, target.created_at, target.processed_at`,
      [params.now, params.now, params.batchSize, leaseUntil],
    );

    return rows.map((r) => ({
      retryAttempts: r.retry_attempts,
      transaction: WagerTransaction.rehydrate({
        id: r.id,
        providerId: r.provider_id,
        externalTransactionId: r.external_transaction_id,
        idempotencyKey: r.idempotency_key,
        payloadHash: r.payload_hash,
        walletId: r.wallet_id,
        playerId: r.player_id,
        roundId: r.round_id,
        gameId: r.game_id,
        kind: r.kind as WagerTransactionKind,
        money: Money.rehydrate({ amount: String(r.amount), currency: r.currency }),
        referenceExternalTransactionId: r.reference_external_transaction_id ?? undefined,
        createdAt: new Date(r.created_at),
        status: r.status as WagerTransactionStatus,
        referenceTransactionId: r.reference_transaction_id ?? undefined,
        failureCode: (r.failure_code as FailureCode | null | undefined) ?? undefined,
        observedBalance:
          r.observed_balance && r.observed_currency
            ? Money.rehydrate({
                amount: String(r.observed_balance),
                currency: r.observed_currency,
              })
            : undefined,
        processedAt: r.processed_at ? new Date(r.processed_at) : undefined,
      }),
    }));
  }

  public async schedulePendingReferenceRetry(params: {
    transactionId: string;
    retryAttempts: number;
    nextAttemptAt: Date;
  }): Promise<void> {
    await this.em.execute(
      `UPDATE wager_transactions
          SET retry_attempts = ?,
              next_attempt_at = ?,
              lease_until = NULL
        WHERE id = ? AND status = 'PENDING_REFERENCE'`,
      [params.retryAttempts, params.nextAttemptAt, params.transactionId.toLowerCase()],
    );
  }

  public async insert(tx: WagerTransaction): Promise<void> {
    const observed = tx.observedBalance?.toJSON();
    await this.em.execute(
      `INSERT INTO wager_transactions (
         id,
         provider_id,
         external_transaction_id,
         idempotency_key,
         payload_hash,
         wallet_id,
         player_id,
         round_id,
         game_id,
         kind,
         status,
         amount,
         currency,
         reference_external_transaction_id,
         reference_transaction_id,
         failure_code,
         observed_balance,
         observed_currency,
         retry_attempts,
         next_attempt_at,
         created_at,
         processed_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        tx.id.toLowerCase(),
        tx.providerId,
        tx.externalTransactionId,
        tx.idempotencyKey,
        tx.payloadHash,
        tx.walletId.toLowerCase(),
        tx.playerId,
        tx.roundId,
        tx.gameId,
        tx.kind,
        tx.status,
        tx.money.formatAmount(),
        tx.money.currency,
        tx.referenceExternalTransactionId ?? null,
        tx.referenceTransactionId ? tx.referenceTransactionId.toLowerCase() : null,
        tx.failureCode ?? null,
        observed ? observed.amount : null,
        observed ? observed.currency : null,
        0,
        tx.status === WagerTransactionStatus.PendingReference ? tx.createdAt : null,
        tx.createdAt,
        tx.processedAt ?? null,
      ],
    );
  }

  public async save(tx: WagerTransaction): Promise<void> {
    const observed = tx.observedBalance?.toJSON();
    await this.em.execute(
      `UPDATE wager_transactions
          SET status = ?,
              reference_transaction_id = ?,
              failure_code = ?,
              observed_balance = ?,
              observed_currency = ?,
              processed_at = ?,
              next_attempt_at = CASE WHEN ? = 'PENDING_REFERENCE' THEN next_attempt_at ELSE NULL END,
              lease_until = NULL
        WHERE id = ?`,
      [
        tx.status,
        tx.referenceTransactionId ? tx.referenceTransactionId.toLowerCase() : null,
        tx.failureCode ?? null,
        observed ? observed.amount : null,
        observed ? observed.currency : null,
        tx.processedAt ?? null,
        tx.status,
        tx.id.toLowerCase(),
      ],
    );
  }

  private toDomain(row: WagerTransactionRecord): WagerTransaction {
    return WagerTransaction.rehydrate({
      id: row.id,
      providerId: row.providerId,
      externalTransactionId: row.externalTransactionId,
      idempotencyKey: row.idempotencyKey,
      payloadHash: row.payloadHash,
      walletId: row.walletId,
      playerId: row.playerId,
      roundId: row.roundId,
      gameId: row.gameId,
      kind: row.kind as WagerTransactionKind,
      money: Money.rehydrate({
        amount: String(row.amountValue),
        currency: row.currency,
      }),
      referenceExternalTransactionId: row.referenceExternalTransactionId ?? undefined,
      createdAt: new Date(row.createdAt),
      status: row.status as WagerTransactionStatus,
      referenceTransactionId: row.referenceTransactionId ?? undefined,
      failureCode: (row.failureCode as FailureCode | null | undefined) ?? undefined,
      observedBalance:
        row.observedBalanceValue && row.observedCurrency
          ? Money.rehydrate({
              amount: String(row.observedBalanceValue),
              currency: row.observedCurrency,
            })
          : undefined,
      processedAt: row.processedAt ? new Date(row.processedAt) : undefined,
    });
  }
}
