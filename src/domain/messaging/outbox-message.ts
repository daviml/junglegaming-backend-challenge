import { DomainInvariantError } from "../shared/domain-error";
import { IntegrationEvent } from "../shared/integration-event";

export interface OutboxMessageState {
  id: string;
  aggregateId: string;
  eventType: string;
  payload: Readonly<Record<string, unknown>>;
  occurredAt: Date;
  attempts: number;
  nextAttemptAt?: Date;
  publishedAt?: Date;
}

const BASE_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 60_000;

/**
 * Mensagem transacional da Outbox com retry e backoff exponencial determinístico (§6.5 e §11).
 */
export class OutboxMessage {
  private constructor(
    public readonly id: string,
    public readonly aggregateId: string,
    public readonly eventType: string,
    public readonly payload: Readonly<Record<string, unknown>>,
    public readonly occurredAt: Date,
    private _attempts: number,
    private _nextAttemptAt?: Date,
    private _publishedAt?: Date,
  ) {}

  public static enqueue<T>(event: IntegrationEvent<T>): OutboxMessage {
    const serialized = event.toJSON() as unknown as Record<string, unknown>;
    return new OutboxMessage(
      event.eventId,
      event.aggregateId,
      event.eventType,
      Object.freeze({ ...serialized }),
      event.occurredAt,
      0,
      event.occurredAt,
      undefined,
    );
  }

  public static rehydrate(state: OutboxMessageState): OutboxMessage {
    return new OutboxMessage(
      state.id,
      state.aggregateId,
      state.eventType,
      Object.freeze({ ...state.payload }),
      state.occurredAt,
      state.attempts,
      state.nextAttemptAt,
      state.publishedAt,
    );
  }

  public get attempts(): number {
    return this._attempts;
  }

  public get nextAttemptAt(): Date | undefined {
    return this._nextAttemptAt;
  }

  public get publishedAt(): Date | undefined {
    return this._publishedAt;
  }

  public isPending(): boolean {
    return this._publishedAt === undefined;
  }

  public isDue(now: Date): boolean {
    if (!this.isPending()) {
      return false;
    }
    if (!this._nextAttemptAt) {
      return true;
    }
    return this._nextAttemptAt.getTime() <= now.getTime();
  }

  public markPublished(at: Date = new Date()): void {
    if (!this.isPending()) {
      throw new DomainInvariantError(
        "OUTBOX_ALREADY_PUBLISHED",
        `Outbox message '${this.id}' is already published`,
      );
    }
    this._publishedAt = at;
    this._nextAttemptAt = undefined;
  }

  /** Incrementa `attempts` e calcula o próximo `nextAttemptAt` com backoff exponencial. */
  public scheduleRetry(now: Date = new Date()): void {
    if (!this.isPending()) {
      throw new DomainInvariantError(
        "OUTBOX_ALREADY_PUBLISHED",
        `Cannot schedule retry for published outbox message '${this.id}'`,
      );
    }
    this._attempts += 1;
    const delayMs = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * Math.pow(2, this._attempts - 1));
    this._nextAttemptAt = new Date(now.getTime() + delayMs);
  }
}
