import type { EntityManager } from "@mikro-orm/postgresql";
import { OutboxRepositoryPort } from "../../../application/ports/ports";
import { OutboxMessage } from "../../../domain";

interface RawOutboxRow {
  id: string;
  seq: string;
  aggregate_id: string;
  event_type: string;
  payload: Record<string, unknown> | string;
  occurred_at: Date | string;
  attempts: number;
  next_attempt_at: Date | string | null;
  lease_until: Date | string | null;
  published_at: Date | string | null;
}

export const DEFAULT_OUTBOX_MAX_ATTEMPTS = 15;

export class PgOutboxRepository implements OutboxRepositoryPort {
  public constructor(private readonly em: EntityManager) {}

  public async insertMany(messages: OutboxMessage[]): Promise<void> {
    if (messages.length === 0) {
      return;
    }

    for (const msg of messages) {
      await this.em.execute(
        `INSERT INTO outbox_messages (
           id,
           aggregate_id,
           event_type,
           payload,
           occurred_at,
           attempts,
           next_attempt_at,
           published_at
         ) VALUES (?, ?, ?, ?::jsonb, ?, ?, ?, ?)`,
        [
          msg.id.toLowerCase(),
          msg.aggregateId.toLowerCase(),
          msg.eventType,
          JSON.stringify(msg.payload),
          msg.occurredAt,
          msg.attempts,
          msg.nextAttemptAt ?? msg.occurredAt,
          msg.publishedAt ?? null,
        ],
      );
    }
  }

  /**
   * Faz claim concorrente em lote ordenado por `seq` (`FOR UPDATE SKIP LOCKED` + lease),
   * preservando ordem FIFO estrita por carteira (`aggregate_id`) mesmo com múltiplos
   * publishers simultâneos (§11).
   *
   * Executado em duas instruções dentro da MESMA transação (`READ COMMITTED`):
   * 1. Seleciona as carteiras elegíveis (sem lease ativo, sem backoff pendente e sem
   *    mensagem em quarentena por `attempts >= maxAttempts`) e adquire
   *    `pg_try_advisory_xact_lock(hashtext('outbox_lane:' || aggregate_id))` em cada uma.
   *    Advisory locks transacionais são visíveis imediatamente entre transações
   *    concorrentes (antes do `COMMIT`) — um segundo publisher recebe `false` e pula a
   *    carteira inteira, em vez de o `SKIP LOCKED` pular apenas as linhas travadas e
   *    reivindicar `seq` posteriores da mesma carteira.
   * 2. Faz o claim das linhas apenas das carteiras travadas, com um snapshot NOVO tirado
   *    depois da aquisição do lock: se outro publisher fez claim da carteira e comitou
   *    entre a leitura da etapa 1 e a aquisição do lock, seu `lease_until` já está
   *    visível aqui e a carteira é descartada (`locked_wallets`).
   * Os locks são liberados automaticamente no `COMMIT`, quando o `lease_until` gravado
   * já está visível para os demais publishers.
   */
  public async claimDueBatch(params: {
    batchSize: number;
    now: Date;
    leaseSeconds: number;
    maxAttempts?: number;
  }): Promise<OutboxMessage[]> {
    const maxAttempts = params.maxAttempts ?? DEFAULT_OUTBOX_MAX_ATTEMPTS;
    const leaseUntil = new Date(params.now.getTime() + params.leaseSeconds * 1_000);

    const lockedLanes = await this.em.execute<Array<{ aggregate_id: string }>>(
      `WITH locked_wallets AS (
         SELECT DISTINCT aggregate_id
           FROM outbox_messages
          WHERE published_at IS NULL
            AND lease_until IS NOT NULL
            AND lease_until > ?
       ),
       blocked_wallets AS (
         SELECT DISTINCT aggregate_id
           FROM outbox_messages
          WHERE published_at IS NULL
            AND (
              (next_attempt_at IS NOT NULL AND next_attempt_at > ?)
              OR attempts >= ?
            )
       )
       SELECT sub.aggregate_id
         FROM (
           SELECT o.aggregate_id, MIN(o.seq) AS min_seq
             FROM outbox_messages o
            WHERE o.published_at IS NULL
              AND o.attempts < ?
              AND (o.next_attempt_at IS NULL OR o.next_attempt_at <= ?)
              AND (o.lease_until IS NULL OR o.lease_until <= ?)
              AND NOT EXISTS (
                SELECT 1 FROM locked_wallets lw WHERE lw.aggregate_id = o.aggregate_id
              )
              AND NOT EXISTS (
                SELECT 1 FROM blocked_wallets bw WHERE bw.aggregate_id = o.aggregate_id
              )
            GROUP BY o.aggregate_id
            ORDER BY min_seq ASC
            LIMIT ?
         ) sub
        WHERE pg_try_advisory_xact_lock(hashtext('outbox_lane:' || sub.aggregate_id::text))
        ORDER BY sub.min_seq ASC`,
      [
        params.now, // locked_wallets: lease_until > ?
        params.now, // blocked_wallets: next_attempt_at > ?
        maxAttempts, // blocked_wallets: attempts >= ?
        maxAttempts, // eligible: o.attempts < ?
        params.now, // eligible: o.next_attempt_at <= ?
        params.now, // eligible: o.lease_until <= ?
        params.batchSize, // eligible: LIMIT ?
      ],
    );

    if (lockedLanes.length === 0) {
      return [];
    }

    const laneIds = lockedLanes.map((r) => r.aggregate_id);
    const lanePlaceholders = laneIds.map(() => "?").join(", ");

    const rows = await this.em.execute<RawOutboxRow[]>(
      `WITH locked_wallets AS (
         SELECT DISTINCT aggregate_id
           FROM outbox_messages
          WHERE published_at IS NULL
            AND lease_until IS NOT NULL
            AND lease_until > ?
       ),
       blocked_wallets AS (
         SELECT DISTINCT aggregate_id
           FROM outbox_messages
          WHERE published_at IS NULL
            AND (
              (next_attempt_at IS NOT NULL AND next_attempt_at > ?)
              OR attempts >= ?
            )
       ),
       claimable AS (
         SELECT o.id, o.seq
           FROM outbox_messages o
          WHERE o.aggregate_id IN (${lanePlaceholders})
            AND o.published_at IS NULL
            AND o.attempts < ?
            AND (o.next_attempt_at IS NULL OR o.next_attempt_at <= ?)
            AND (o.lease_until IS NULL OR o.lease_until <= ?)
            AND NOT EXISTS (
              SELECT 1 FROM locked_wallets lw WHERE lw.aggregate_id = o.aggregate_id
            )
            AND NOT EXISTS (
              SELECT 1 FROM blocked_wallets bw WHERE bw.aggregate_id = o.aggregate_id
            )
          ORDER BY o.seq ASC
          LIMIT ?
          FOR UPDATE OF o SKIP LOCKED
       ),
       claimed_rows AS (
         UPDATE outbox_messages target
            SET lease_until = ?
           FROM claimable
          WHERE target.id = claimable.id
         RETURNING target.id, target.seq, target.aggregate_id, target.event_type,
                   target.payload, target.occurred_at, target.attempts,
                   target.next_attempt_at, target.lease_until, target.published_at
       )
       SELECT * FROM claimed_rows ORDER BY seq ASC`,
      [
        params.now, // locked_wallets: lease_until > ?
        params.now, // blocked_wallets: next_attempt_at > ?
        maxAttempts, // blocked_wallets: attempts >= ?
        ...laneIds, // claimable: aggregate_id IN (...)
        maxAttempts, // claimable: o.attempts < ?
        params.now, // claimable: o.next_attempt_at <= ?
        params.now, // claimable: o.lease_until <= ?
        params.batchSize, // claimable: LIMIT ?
        leaseUntil, // claimed_rows: SET lease_until = ?
      ],
    );

    return rows.map((r) => this.toDomain(r));
  }

  public async markPublished(id: string, publishedAt: Date): Promise<void> {
    await this.markPublishedMany([id], publishedAt);
  }

  public async markPublishedMany(ids: string[], publishedAt: Date): Promise<void> {
    if (ids.length === 0) {
      return;
    }
    const normalized = ids.map((id) => id.toLowerCase());
    const placeholders = normalized.map(() => "?").join(", ");
    await this.em.execute(
      `UPDATE outbox_messages
          SET published_at = ?,
              next_attempt_at = NULL,
              lease_until = NULL
        WHERE id IN (${placeholders})`,
      [publishedAt, ...normalized],
    );
  }

  public async scheduleRetry(message: OutboxMessage): Promise<void> {
    await this.em.execute(
      `UPDATE outbox_messages
          SET attempts = ?,
              next_attempt_at = ?,
              lease_until = NULL
        WHERE id = ? AND published_at IS NULL`,
      [message.attempts, message.nextAttemptAt ?? null, message.id.toLowerCase()],
    );
  }

  private toDomain(row: RawOutboxRow): OutboxMessage {
    const parsedPayload =
      typeof row.payload === "string"
        ? (JSON.parse(row.payload) as Record<string, unknown>)
        : row.payload;

    return OutboxMessage.rehydrate({
      id: row.id,
      aggregateId: row.aggregate_id,
      eventType: row.event_type,
      payload: parsedPayload,
      occurredAt: new Date(row.occurred_at),
      attempts: row.attempts,
      nextAttemptAt: row.next_attempt_at ? new Date(row.next_attempt_at) : undefined,
      publishedAt: row.published_at ? new Date(row.published_at) : undefined,
    });
  }
}
