import {
  BeforeApplicationShutdown,
  Injectable,
  OnApplicationBootstrap,
} from "@nestjs/common";
import { OutboxMessage } from "../../domain";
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
 * - Faz claim seguro de lotes ordenados por `seq` (`FOR UPDATE SKIP LOCKED` + lease por carteira);
 * - Publica carteiras distintas em paralelo enquanto preserva ordem estrita dentro da mesma carteira;
 * - Marca todo o lote publicado em um único `UPDATE ... WHERE id IN (...)`;
 * - Atualiza continuamente a métrica `wagering_outbox_lag_seconds`.
 */
@Injectable()
export class OutboxPublisherWorker
  implements OnApplicationBootstrap, BeforeApplicationShutdown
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

  public async beforeApplicationShutdown(signal?: string): Promise<void> {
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
          maxAttempts: env.OUTBOX_MAX_ATTEMPTS,
        });
      });

    if (claimedMessages.length === 0) {
      await this.refreshOutboxLagMetric();
      return { claimed: 0, published: 0, retried: 0 };
    }

    // Agrupa por walletId (`aggregateId`): paralelo entre carteiras, estritamente sequencial por carteira.
    const lanes = new Map<string, OutboxMessage[]>();
    for (const msg of claimedMessages) {
      const lane = lanes.get(msg.aggregateId);
      if (lane) {
        lane.push(msg);
      } else {
        lanes.set(msg.aggregateId, [msg]);
      }
    }

    const publishedIds: string[] = [];
    const failedMessages: OutboxMessage[] = [];

    await Promise.all(
      Array.from(lanes.values()).map(async (walletLane) => {
        for (const msg of walletLane) {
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

            publishedIds.push(msg.id);
          } catch (err: unknown) {
            msg.scheduleRetry(new Date());
            failedMessages.push(msg);

            this.metrics.retriesTotal.inc({
              component: "outbox_publisher",
              reason: "publish_failed",
            });

            this.logger.warn(
              "Failed to publish Outbox message; halting wallet lane to preserve FIFO order",
              {
                eventId: msg.id,
                eventType: msg.eventType,
                attempts: msg.attempts,
                error: err instanceof Error ? err.message : String(err),
              },
            );

            if (msg.attempts >= env.OUTBOX_MAX_ATTEMPTS) {
              this.logger.error(
                "Outbox message exhausted max retry attempts; wallet lane quarantined for operator inspection",
                {
                  eventId: msg.id,
                  walletId: msg.aggregateId,
                  eventType: msg.eventType,
                  attempts: msg.attempts,
                },
              );
              this.metrics.dlqMessagesTotal.inc({
                queue: "outbox_quarantine",
                reason: "MAX_ATTEMPTS_EXHAUSTED",
              });
            }

            // Interrompe a publicação dos eventos seguintes desta carteira para nunca violar a ordem.
            break;
          }
        }
      }),
    );

    if (publishedIds.length > 0 || failedMessages.length > 0) {
      await this.database
        .getOrm()
        .em.fork()
        .transactional(async (txEm) => {
          const repo = new PgOutboxRepository(txEm);
          if (publishedIds.length > 0) {
            await repo.markPublishedMany(publishedIds, new Date());
          }
          for (const failed of failedMessages) {
            await repo.scheduleRetry(failed);
          }
        });
    }

    await this.refreshOutboxLagMetric();

    return {
      claimed: claimedMessages.length,
      published: publishedIds.length,
      retried: failedMessages.length,
    };
  }

  private async refreshOutboxLagMetric(): Promise<void> {
    try {
      const rows = await this.database
        .getOrm()
        .em.fork()
        .execute<Array<{ max_lag_seconds: string }>>(
          // Mantém no lag as mensagens em quarentena (máximo de tentativas) para que ele siga alto até a resolução.
          `SELECT COALESCE(MAX(EXTRACT(EPOCH FROM (NOW() - occurred_at))), 0)::text AS max_lag_seconds
             FROM outbox_messages
            WHERE published_at IS NULL`,
        );
      const lag = Math.max(0, Number(rows[0]?.max_lag_seconds ?? "0"));
      this.metrics.outboxLagSeconds.set(lag);
    } catch {
      // Ignora erros transitórios da consulta da métrica de lag durante o shutdown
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
