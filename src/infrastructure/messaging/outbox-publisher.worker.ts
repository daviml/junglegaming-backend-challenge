import {
  Injectable,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from "@nestjs/common";
import { loadAppEnv } from "../config/env.config";
import { MetricsService } from "../observability/metrics.service";
import { StructuredLogger } from "../observability/structured-logger.service";
import { DatabaseService } from "../persistence/database.service";
import { PgOutboxRepository } from "../persistence/repositories/outbox.repository";
import { SqsService } from "./sqs.service";

export interface OutboxPublishHooks {
  afterPublishBeforeMark?: (eventId: string) => Promise<void> | void;
}

/**
 * Worker concorrente do Transactional Outbox (§11):
 * - Faz claim seguro de lotes com `FOR UPDATE SKIP LOCKED` + lease e head-of-line por carteira;
 * - Publica eventos em `wagering-events.fifo` usando `MessageGroupId = aggregateId` (`walletId`)
 *   e `MessageDeduplicationId = eventId`;
 * - Sobrevive a quedas entre `SendMessage` e `markPublished` (outra instância reassume após o lease);
 * - Atualiza continuamente a métrica `wagering_outbox_lag_seconds`.
 */
@Injectable()
export class OutboxPublisherWorker
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private stopping = false;
  private loopPromise?: Promise<void>;

  public constructor(
    private readonly database: DatabaseService,
    private readonly sqs: SqsService,
    private readonly metrics: MetricsService,
    private readonly logger: StructuredLogger,
  ) {}

  public onApplicationBootstrap(): void {
    const env = loadAppEnv();
    if (env.workersAutoStart && env.rolesSet.has("outbox")) {
      this.start();
    }
  }

  public start(): void {
    if (this.loopPromise) {
      return;
    }
    this.stopping = false;
    this.loopPromise = this.runLoop();
    this.logger.info("Transactional Outbox publisher worker started");
  }

  public async onApplicationShutdown(signal?: string): Promise<void> {
    await this.stop(signal);
  }

  public async stop(signal?: string): Promise<void> {
    this.stopping = true;
    if (this.loopPromise) {
      this.logger.info("Draining Outbox publisher worker before shutdown", { signal });
      await this.loopPromise;
      this.loopPromise = undefined;
    }
  }

  public async publishDueBatch(hooks?: OutboxPublishHooks): Promise<{
    claimed: number;
    published: number;
    retried: number;
  }> {
    const env = loadAppEnv();
    const eventsQueueUrl = await this.sqs.resolveQueueUrl(env.SQS_EVENTS_QUEUE_NAME);
    const now = new Date();

    const claimedMessages = await this.database
      .getOrm()
      .em.fork()
      .transactional(async (txEm) => {
        const repo = new PgOutboxRepository(txEm);
        return repo.claimDueBatch({
          batchSize: env.OUTBOX_BATCH_SIZE,
          now,
          leaseSeconds: env.OUTBOX_LEASE_SECONDS,
        });
      });

    let published = 0;
    let retried = 0;

    for (const msg of claimedMessages) {
      try {
        await this.sqs.sendFifoMessage({
          queueUrl: eventsQueueUrl,
          messageGroupId: msg.aggregateId,
          messageDeduplicationId: msg.id,
          body: JSON.stringify(msg.payload),
          attributes: {
            eventType: msg.eventType,
            eventId: msg.id,
          },
        });

        if (hooks?.afterPublishBeforeMark) {
          await hooks.afterPublishBeforeMark(msg.id);
        }

        await this.database
          .getOrm()
          .em.fork()
          .transactional(async (txEm) => {
            const repo = new PgOutboxRepository(txEm);
            await repo.markPublished(msg.id, new Date());
          });

        published += 1;
      } catch (err: unknown) {
        msg.scheduleRetry(new Date());
        await this.database
          .getOrm()
          .em.fork()
          .transactional(async (txEm) => {
            const repo = new PgOutboxRepository(txEm);
            await repo.scheduleRetry(msg);
          });

        this.metrics.retriesTotal.inc({
          component: "outbox_publisher",
          reason: "publish_failed",
        });

        this.logger.warn("Failed to publish Outbox message; scheduled exponential backoff retry", {
          eventId: msg.id,
          eventType: msg.eventType,
          attempts: msg.attempts,
          error: err instanceof Error ? err.message : String(err),
        });
        retried += 1;
      }
    }

    await this.refreshOutboxLagMetric();

    return {
      claimed: claimedMessages.length,
      published,
      retried,
    };
  }

  private async refreshOutboxLagMetric(): Promise<void> {
    try {
      const rows = await this.database
        .getOrm()
        .em.fork()
        .execute<Array<{ max_lag_seconds: string }>>(
          `SELECT COALESCE(MAX(EXTRACT(EPOCH FROM (NOW() - occurred_at))), 0)::text AS max_lag_seconds
             FROM outbox_messages
            WHERE published_at IS NULL`,
        );
      const lag = Math.max(0, Number(rows[0]?.max_lag_seconds ?? "0"));
      this.metrics.outboxLagSeconds.set(lag);
    } catch {
      // Ignore transient lag metric query errors during shutdown
    }
  }

  private async runLoop(): Promise<void> {
    const env = loadAppEnv();
    while (!this.stopping) {
      try {
        const res = await this.publishDueBatch();
        if (res.claimed === 0) {
          await new Promise((r) => setTimeout(r, env.OUTBOX_POLL_INTERVAL_MS));
        }
      } catch (err: unknown) {
        if (this.stopping) {
          break;
        }
        this.logger.warn("Outbox publisher loop error; backing off", {
          error: err instanceof Error ? err.message : String(err),
        });
        await new Promise((r) => setTimeout(r, env.OUTBOX_POLL_INTERVAL_MS));
      }
    }
  }
}
