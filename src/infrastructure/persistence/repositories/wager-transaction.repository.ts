import type { EntityManager } from "@mikro-orm/postgresql";
import { WagerTransactionRepositoryPort } from "../../../application/ports/ports";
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
