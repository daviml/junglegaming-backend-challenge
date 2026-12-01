import type { EntityManager } from "@mikro-orm/postgresql";
import { InboxRepositoryPort } from "../../../application/ports/ports";
import { InboxMessage } from "../../../domain";

interface RawInboxRow {
  consumer_name: string;
  message_id: string;
  payload_hash: string;
  received_at: Date | string;
  processed_at: Date | string | null;
}

export class PgInboxRepository implements InboxRepositoryPort {
  public constructor(private readonly em: EntityManager) {}

  public async tryInsert(
    message: InboxMessage,
  ): Promise<{ inserted: boolean; existing?: InboxMessage }> {
    const insertedRows = await this.em.execute<RawInboxRow[]>(
      `INSERT INTO inbox_messages (consumer_name, message_id, payload_hash, received_at, processed_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (consumer_name, message_id) DO NOTHING
       RETURNING consumer_name, message_id, payload_hash, received_at, processed_at`,
      [
        message.consumerName,
        message.messageId,
        message.payloadHash,
        message.receivedAt,
        message.processedAt ?? null,
      ],
    );

    if (insertedRows.length > 0) {
      return { inserted: true };
    }

    const existingRows = await this.em.execute<RawInboxRow[]>(
      `SELECT consumer_name, message_id, payload_hash, received_at, processed_at
         FROM inbox_messages
        WHERE consumer_name = ? AND message_id = ?`,
      [message.consumerName, message.messageId],
    );

    const row = existingRows[0];
    return {
      inserted: false,
      existing: row
        ? InboxMessage.rehydrate({
            consumerName: row.consumer_name,
            messageId: row.message_id,
            payloadHash: row.payload_hash,
            receivedAt: new Date(row.received_at),
            processedAt: row.processed_at ? new Date(row.processed_at) : undefined,
          })
        : undefined,
    };
  }

  public async markProcessed(
    consumerName: string,
    messageId: string,
    processedAt: Date,
  ): Promise<void> {
    await this.em.execute(
      `UPDATE inbox_messages
          SET processed_at = ?
        WHERE consumer_name = ? AND message_id = ?`,
      [processedAt, consumerName, messageId],
    );
  }
}
