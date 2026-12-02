import { createHash } from "node:crypto";
import type { Message } from "@aws-sdk/client-sqs";
import {
  BeforeApplicationShutdown,
  Injectable,
  OnApplicationBootstrap,
} from "@nestjs/common";
import { z, ZodError } from "zod";
import {
  ConflictError,
  ProviderAccessDeniedError,
  ResourceNotFoundError,
  UnsupportedCurrencyError,
} from "../../application/errors/application.errors";
import { ProcessWagerTransactionUseCase } from "../../application/use-cases/process-wager-transaction.use-case";
import { DomainError, isReservedProviderId, WagerTransactionKind } from "../../domain";
import { loadAppEnv } from "../config/env.config";
import { CorrelationContext } from "../observability/correlation.context";
import { MetricsService } from "../observability/metrics.service";
import { StructuredLogger } from "../observability/structured-logger.service";
import { SqsService } from "./sqs.service";

export const SqsWagerMessageEnvelopeSchema = z
  .object({
    messageId: z.string().trim().min(1).max(255),
    type: z.literal("WagerTransactionRequested"),
    occurredAt: z.string().min(1),
    correlationId: z.string().trim().min(1).max(128).optional(),
    data: z
      .object({
        providerId: z
          .string()
          .trim()
          .min(1)
          .max(128)
          .refine((value) => !isReservedProviderId(value), {
            message: "providerId 'internal' is reserved for internal system transactions",
          }),
        externalTransactionId: z.string().trim().min(1).max(255),
        idempotencyKey: z.string().trim().min(1).max(255),
        playerId: z.string().trim().min(1).max(128),
        walletId: z.string().trim().min(1).max(64),
        roundId: z.string().trim().min(1).max(255),
        gameId: z.string().trim().min(1).max(255),
        kind: z.enum([
          WagerTransactionKind.Bet,
          WagerTransactionKind.Win,
          WagerTransactionKind.Loss,
          WagerTransactionKind.Refund,
          WagerTransactionKind.Rollback,
        ]),
        money: z
          .object({
            amount: z.string().min(1),
            currency: z.string().trim().length(3),
          })
          .strict(),
        referenceExternalTransactionId: z.string().trim().min(1).max(255).optional(),
      })
      .strict(),
  })
  .strict();

export interface SqsMessageHooks {
  afterCommitBeforeAck?: () => Promise<void> | void;
  simulateCrashBeforeAck?: boolean;
}

function isPermanentError(err: unknown): { permanent: boolean; reason: string } {
  if (err instanceof SyntaxError) {
    return { permanent: true, reason: "INVALID_JSON" };
  }
  if (err instanceof ZodError) {
    return { permanent: true, reason: "SCHEMA_VALIDATION_FAILED" };
  }
  if (err instanceof ConflictError) {
    return { permanent: true, reason: err.code };
  }
  if (err instanceof ResourceNotFoundError) {
    return { permanent: true, reason: err.code };
  }
  if (err instanceof ProviderAccessDeniedError) {
    return { permanent: true, reason: err.code };
  }
  if (err instanceof UnsupportedCurrencyError || err instanceof DomainError) {
    return { permanent: true, reason: err.code };
  }
  return { permanent: false, reason: "TRANSIENT_FAILURE" };
}

/**
 * Consumidor assíncrono de `wager-transactions.fifo` (§10):
 * - Reutiliza `ProcessWagerTransactionUseCase`;
 * - Deduplica via `inbox_messages` `(consumerName, messageId)` na mesma transação SQL;
 * - Faz `DeleteMessage` (`ack`) estritamente após o commit;
 * - Erros permanentes ou com tentativas esgotadas vão explicitamente para `wager-transactions-dlq.fifo`;
 * - Erros transitórios aplicam backoff em `VisibilityTimeout`;
 * - Em `SIGTERM`, aguarda a mensagem em voo e devolve visibilidade (`0s`) das não iniciadas.
 */
@Injectable()
export class WagerSqsConsumerWorker
  implements OnApplicationBootstrap, BeforeApplicationShutdown
{
  private stopping = false;
  private loopPromise?: Promise<void>;
  private pollAbortController?: AbortController;

  public constructor(
    private readonly sqs: SqsService,
    private readonly processWager: ProcessWagerTransactionUseCase,
    private readonly metrics: MetricsService,
    private readonly logger: StructuredLogger,
  ) {}

  public onApplicationBootstrap(): void {
    const env = loadAppEnv();
    if (env.workersAutoStart && env.rolesSet.has("consumer")) {
      this.start();
    }
  }

  public start(): void {
    if (this.loopPromise) {
      return;
    }
    this.stopping = false;
    this.loopPromise = this.runLoop();
    this.logger.info("SQS wagering consumer worker started");
  }

  public async beforeApplicationShutdown(signal?: string): Promise<void> {
    await this.stop(signal);
  }

  public async stop(signal?: string): Promise<void> {
    this.stopping = true;
    this.pollAbortController?.abort();
    if (this.loopPromise) {
      this.logger.info("Draining SQS consumer worker before shutdown", { signal });
      await this.loopPromise;
      this.loopPromise = undefined;
    }
  }

  public async pollOnce(
    options: { maxMessages?: number; waitTimeSeconds?: number } = {},
    hooks?: SqsMessageHooks,
  ): Promise<number> {
    const env = loadAppEnv();
    const commandsQueueUrl = await this.sqs.resolveQueueUrl(env.SQS_COMMANDS_QUEUE_NAME);
    const dlqUrl = await this.sqs.resolveQueueUrl(env.SQS_COMMANDS_DLQ_NAME);

    this.pollAbortController = new AbortController();
    let messages: Message[] = [];
    try {
      messages = await this.sqs.receiveMessages({
        queueUrl: commandsQueueUrl,
        maxMessages: options.maxMessages ?? 10,
        waitTimeSeconds: options.waitTimeSeconds ?? 2,
        visibilityTimeoutSeconds: env.SQS_VISIBILITY_TIMEOUT_SECONDS,
        abortSignal: this.pollAbortController.signal,
      });
    } catch (err: unknown) {
      if (this.stopping) {
        return 0;
      }
      throw err;
    } finally {
      this.pollAbortController = undefined;
    }

    let handledCount = 0;

    for (let idx = 0; idx < messages.length; idx++) {
      const msg = messages[idx]!;

      // No SIGTERM, libera imediatamente a visibilidade das mensagens do lote ainda não iniciadas (§10)
      if (this.stopping) {
        if (msg.ReceiptHandle) {
          await this.sqs
            .changeMessageVisibility(commandsQueueUrl, msg.ReceiptHandle, 0)
            .catch(() => undefined);
        }
        continue;
      }

      await this.handleSingleMessage(msg, commandsQueueUrl, dlqUrl, hooks);
      handledCount += 1;
    }

    return handledCount;
  }

  public async handleSingleMessage(
    msg: Message,
    commandsQueueUrl: string,
    dlqUrl: string,
    hooks?: SqsMessageHooks,
  ): Promise<void> {
    const env = loadAppEnv();
    const receiptHandle = msg.ReceiptHandle;
    const receiveCount = Number(msg.Attributes?.ApproximateReceiveCount ?? "1");
    const rawBody = msg.Body ?? "";

    try {
      const parsedJson: unknown = JSON.parse(rawBody);
      const envelope = SqsWagerMessageEnvelopeSchema.parse(parsedJson);
      const correlationId = envelope.correlationId ?? `sqs:${envelope.messageId}`;

      await CorrelationContext.run(
        {
          correlationId,
          messageId: envelope.messageId,
          providerId: envelope.data.providerId,
          walletId: envelope.data.walletId,
          channel: "sqs",
        },
        async () => {
          const outcome = await this.processWager.execute({
            idempotencyKey: envelope.data.idempotencyKey,
            providerId: envelope.data.providerId,
            externalTransactionId: envelope.data.externalTransactionId,
            playerId: envelope.data.playerId,
            walletId: envelope.data.walletId,
            roundId: envelope.data.roundId,
            gameId: envelope.data.gameId,
            kind: envelope.data.kind,
            money: envelope.data.money,
            referenceExternalTransactionId: envelope.data.referenceExternalTransactionId,
            correlationId,
            channel: "sqs",
            inboxEnvelope: {
              consumerName: env.SQS_CONSUMER_NAME,
              messageId: envelope.messageId,
            },
          });

          CorrelationContext.enrich({ transactionId: outcome.transactionId });

          // Gancho opcional e determinístico de injeção de falha, restrito aos cenários de crash dos testes (§13.5)
          if (hooks?.afterCommitBeforeAck) {
            await hooks.afterCommitBeforeAck();
          }
          if (hooks?.simulateCrashBeforeAck) {
            if (receiptHandle) {
              await this.sqs.changeMessageVisibility(commandsQueueUrl, receiptHandle, 0);
            }
            return;
          }
          if (
            env.NODE_ENV === "test" &&
            process.env.TEST_EXIT_AFTER_SQS_COMMIT === "1"
          ) {
            process.kill(process.pid, "SIGKILL");
          }

          // ACK estritamente após o commit SQL bem-sucedido (§10)
          if (receiptHandle) {
            await this.sqs.deleteMessage(commandsQueueUrl, receiptHandle);
          }
        },
      );
    } catch (err: unknown) {
      const classification = isPermanentError(err);
      const exhaustedRetries = receiveCount >= env.SQS_MAX_RECEIVE_COUNT;

      if (classification.permanent || exhaustedRetries) {
        const dlqReason = classification.permanent
          ? classification.reason
          : "MAX_RECEIVE_COUNT_EXHAUSTED";

        try {
          await this.routeToDlq({
            dlqUrl,
            commandsQueueUrl,
            receiptHandle,
            rawBody,
            sqsMessageId: msg.MessageId ?? "unknown",
            reason: dlqReason,
            receiveCount,
          });
        } catch (dlqErr: unknown) {
          this.logger.error(
            "Failed to route message to SQS DLQ; leaving message unacknowledged for broker redelivery",
            {
              sqsMessageId: msg.MessageId,
              reason: dlqReason,
              error: dlqErr instanceof Error ? dlqErr.message : String(dlqErr),
            },
          );
        }
        return;
      }

      // Erro transitório: agenda backoff via VisibilityTimeout e não faz ack (§10)
      this.metrics.retriesTotal.inc({
        component: "sqs_consumer",
        reason: classification.reason,
      });

      const backoffSeconds = Math.min(60, Math.pow(2, Math.max(1, receiveCount)));
      this.logger.warn("Transient error processing SQS message; scheduling retry backoff", {
        sqsMessageId: msg.MessageId,
        receiveCount,
        backoffSeconds,
        error: err instanceof Error ? err.message : String(err),
      });

      if (receiptHandle) {
        await this.sqs
          .changeMessageVisibility(commandsQueueUrl, receiptHandle, backoffSeconds)
          .catch(() => undefined);
      }
    }
  }

  private async routeToDlq(params: {
    dlqUrl: string;
    commandsQueueUrl: string;
    receiptHandle?: string;
    rawBody: string;
    sqsMessageId: string;
    reason: string;
    receiveCount: number;
  }): Promise<void> {
    const env = loadAppEnv();
    const dedupId = createHash("sha256")
      .update(`${params.sqsMessageId}:${params.rawBody}`)
      .digest("hex")
      .slice(0, 64);

    await this.sqs.sendFifoMessage({
      queueUrl: params.dlqUrl,
      messageGroupId: "dlq-permanent-failures",
      messageDeduplicationId: dedupId,
      body: params.rawBody || "{}",
      attributes: {
        dlqReason: params.reason,
        originalSqsMessageId: params.sqsMessageId,
        receiveCount: String(params.receiveCount),
      },
    });

    this.metrics.dlqMessagesTotal.inc({
      queue: env.SQS_COMMANDS_DLQ_NAME,
      reason: params.reason,
    });

    this.logger.warn("Message routed explicitly to SQS DLQ", {
      sqsMessageId: params.sqsMessageId,
      reason: params.reason,
      receiveCount: params.receiveCount,
    });

    if (params.receiptHandle) {
      await this.sqs.deleteMessage(params.commandsQueueUrl, params.receiptHandle);
    }
  }

  private async runLoop(): Promise<void> {
    while (!this.stopping) {
      try {
        await this.pollOnce({ maxMessages: 10, waitTimeSeconds: 2 });
      } catch (err: unknown) {
        if (this.stopping) {
          break;
        }
        this.logger.warn("SQS consumer loop encountered broker/db error; backing off", {
          error: err instanceof Error ? err.message : String(err),
        });
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  }
}
