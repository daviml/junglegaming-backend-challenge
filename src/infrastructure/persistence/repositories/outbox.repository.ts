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
   * Faz claim concorrente seguro usando `FOR UPDATE SKIP LOCKED` + lease temporal,
   * respeitando head-of-line por `aggregate_id` (`walletId`) para preservar a ordem FIFO
   * dos eventos de uma mesma carteira mesmo com múltiplos publishers simultâneos (§11).
   */
  public async claimDueBatch(params: {
    batchSize: number;
    now: Date;
    leaseSeconds: number;
  }): Promise<OutboxMessage[]> {
    const leaseUntil = new Date(params.now.getTime() + params.leaseSeconds * 1_000);

    const rows = await this.em.execute<RawOutboxRow[]>(
      `WITH head_per_wallet AS (
         SELECT DISTINCT ON (aggregate_id) id, seq
           FROM outbox_messages
          WHERE published_at IS NULL
          ORDER BY aggregate_id, seq ASC
       ),
       claimable AS (
         SELECT o.id
           FROM outbox_messages o
           JOIN head_per_wallet h ON h.id = o.id
          WHERE o.published_at IS NULL
            AND (o.next_attempt_at IS NULL OR o.next_attempt_at <= ?)
            AND (o.lease_until IS NULL OR o.lease_until <= ?)
          ORDER BY o.seq ASC
          LIMIT ?
          FOR UPDATE OF o SKIP LOCKED
       )
       UPDATE outbox_messages target
          SET lease_until = ?
         FROM claimable
        WHERE target.id = claimable.id
       RETURNING target.id, target.seq, target.aggregate_id, target.event_type,
                 target.payload, target.occurred_at, target.attempts,
                 target.next_attempt_at, target.lease_until, target.published_at`,
      [params.now, params.now, params.batchSize, leaseUntil],
    );

    return rows.map((r) => this.toDomain(r));
  }

  public async markPublished(id: string, publishedAt: Date): Promise<void> {
    await this.em.execute(
      `UPDATE outbox_messages
          SET published_at = ?,
              next_attempt_at = NULL,
              lease_until = NULL
        WHERE id = ?`,
      [publishedAt, id.toLowerCase()],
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
