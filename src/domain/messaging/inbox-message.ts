import { DomainInvariantError } from "../shared/domain-error";

export interface ReceiveInboxProps {
  messageId: string;
  consumerName: string;
  payloadHash: string;
  receivedAt?: Date;
}

export interface InboxMessageState {
  messageId: string;
  consumerName: string;
  payloadHash: string;
  receivedAt: Date;
  processedAt?: Date;
}

/**
 * Registro persistente de deduplicação de entrada SQS por `(consumerName, messageId)` (§6.5 e §10).
 */
export class InboxMessage {
  private constructor(
    public readonly messageId: string,
    public readonly consumerName: string,
    public readonly payloadHash: string,
    public readonly receivedAt: Date,
    private _processedAt?: Date,
  ) {}

  public static receive(props: ReceiveInboxProps): InboxMessage {
    if (!props.messageId.trim() || !props.consumerName.trim()) {
      throw new DomainInvariantError(
        "INVALID_INBOX_IDENTITY",
        "Inbox messageId and consumerName are required",
      );
    }

    return new InboxMessage(
      props.messageId,
      props.consumerName,
      props.payloadHash,
      props.receivedAt ?? new Date(),
    );
  }

  public static rehydrate(state: InboxMessageState): InboxMessage {
    return new InboxMessage(
      state.messageId,
      state.consumerName,
      state.payloadHash,
      state.receivedAt,
      state.processedAt,
    );
  }

  public get processedAt(): Date | undefined {
    return this._processedAt;
  }

  public isProcessed(): boolean {
    return this._processedAt !== undefined;
  }

  public markProcessed(at: Date = new Date()): void {
    if (this.isProcessed()) {
      throw new DomainInvariantError(
        "INBOX_ALREADY_PROCESSED",
        `Inbox message '${this.consumerName}:${this.messageId}' is already marked processed`,
      );
    }
    this._processedAt = at;
  }
}
