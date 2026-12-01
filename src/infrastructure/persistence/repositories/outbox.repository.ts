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
   * pulando carteiras (`aggregate_id`) que já possuam lease ativo em outro worker ou
   * mensagem anterior aguardando backoff — preservando ordem FIFO estrita por carteira
   * com alto throughput mesmo em hot wallets (§11).
   */
  public async claimDueBatch(params: {
    batchSize: number;
    now: Date;
    leaseSeconds: number;
  }): Promise<OutboxMessage[]> {
    const leaseUntil = new Date(params.now.getTime() + params.leaseSeconds * 1_000);

    const rows = await this.em.execute<RawOutboxRow[]>(
      `WITH locked_wallets AS (
         SELECT DISTINCT aggregate_id
           FROM outbox_messages
          WHERE published_at IS NULL
            AND lease_until IS NOT NULL
            AND lease_until > ?
       ),
       backoff_wallets AS (
         SELECT DISTINCT aggregate_id
           FROM outbox_messages
          WHERE published_at IS NULL
            AND next_attempt_at IS NOT NULL
            AND next_attempt_at > ?
       ),
       claimable AS (
         SELECT o.id, o.seq
           FROM outbox_messages o
          WHERE o.published_at IS NULL
            AND (o.next_attempt_at IS NULL OR o.next_attempt_at <= ?)
            AND (o.lease_until IS NULL OR o.lease_until <= ?)
            AND NOT EXISTS (
              SELECT 1 FROM locked_wallets lw WHERE lw.aggregate_id = o.aggregate_id
            )
            AND NOT EXISTS (
              SELECT 1 FROM backoff_wallets bw WHERE bw.aggregate_id = o.aggregate_id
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
      [params.now, params.now, params.now, params.now, params.batchSize, leaseUntil],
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
