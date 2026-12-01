import {
  ChangeMessageVisibilityCommand,
  CreateQueueCommand,
  DeleteMessageCommand,
  GetQueueUrlCommand,
  ListQueuesCommand,
  Message,
  ReceiveMessageCommand,
  SendMessageCommand,
  SQSClient,
} from "@aws-sdk/client-sqs";
import { Injectable, OnApplicationShutdown } from "@nestjs/common";
import { loadAppEnv } from "../config/env.config";
import { StructuredLogger } from "../observability/structured-logger.service";

@Injectable()
export class SqsService implements OnApplicationShutdown {
  public readonly client: SQSClient;
  private readonly commandsQueueName: string;
  private readonly queueUrlCache = new Map<string, string>();

  public constructor(private readonly logger: StructuredLogger) {
    const env = loadAppEnv();
    this.commandsQueueName = env.SQS_COMMANDS_QUEUE_NAME;
    this.client = new SQSClient({
      region: env.AWS_REGION,
      endpoint: env.SQS_ENDPOINT,
      credentials: {
        accessKeyId: env.AWS_ACCESS_KEY_ID,
        secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
      },
    });
  }

  public async resolveQueueUrl(queueName: string): Promise<string> {
    const cached = this.queueUrlCache.get(queueName);
    if (cached) {
      return cached;
    }

    try {
      const res = await this.client.send(new GetQueueUrlCommand({ QueueName: queueName }));
      if (res.QueueUrl) {
        this.queueUrlCache.set(queueName, res.QueueUrl);
        return res.QueueUrl;
      }
    } catch {
      const created = await this.client.send(
        new CreateQueueCommand({
          QueueName: queueName,
          Attributes: queueName.endsWith(".fifo")
            ? { FifoQueue: "true", ContentBasedDeduplication: "false" }
            : undefined,
        }),
      );
      if (created.QueueUrl) {
        this.queueUrlCache.set(queueName, created.QueueUrl);
        return created.QueueUrl;
      }
    }

    throw new Error(`Unable to resolve or create SQS queue '${queueName}'`);
  }

  public async receiveMessages(params: {
    queueUrl: string;
    maxMessages?: number;
    waitTimeSeconds?: number;
    visibilityTimeoutSeconds?: number;
    abortSignal?: AbortSignal;
  }): Promise<Message[]> {
    const res = await this.client.send(
      new ReceiveMessageCommand({
        QueueUrl: params.queueUrl,
        MaxNumberOfMessages: params.maxMessages ?? 10,
        WaitTimeSeconds: params.waitTimeSeconds ?? 2,
        VisibilityTimeout: params.visibilityTimeoutSeconds ?? 30,
        AttributeNames: ["All"],
        MessageAttributeNames: ["All"],
      }),
      params.abortSignal ? { abortSignal: params.abortSignal } : undefined,
    );
    return res.Messages ?? [];
  }

  public async deleteMessage(queueUrl: string, receiptHandle: string): Promise<void> {
    await this.client.send(
      new DeleteMessageCommand({
        QueueUrl: queueUrl,
        ReceiptHandle: receiptHandle,
      }),
    );
  }

  public async changeMessageVisibility(
    queueUrl: string,
    receiptHandle: string,
    visibilityTimeoutSeconds: number,
  ): Promise<void> {
    await this.client.send(
      new ChangeMessageVisibilityCommand({
        QueueUrl: queueUrl,
        ReceiptHandle: receiptHandle,
        VisibilityTimeout: visibilityTimeoutSeconds,
      }),
    );
  }

  public async sendFifoMessage(params: {
    queueUrl: string;
    messageGroupId: string;
    messageDeduplicationId: string;
    body: string;
    attributes?: Record<string, string>;
  }): Promise<void> {
    const messageAttributes = params.attributes
      ? Object.fromEntries(
          Object.entries(params.attributes).map(([key, value]) => [
            key,
            { DataType: "String", StringValue: value },
          ]),
        )
      : undefined;

    await this.client.send(
      new SendMessageCommand({
        QueueUrl: params.queueUrl,
        MessageGroupId: params.messageGroupId,
        MessageDeduplicationId: params.messageDeduplicationId,
        MessageBody: params.body,
        MessageAttributes: messageAttributes,
      }),
    );
  }

  public async ping(timeoutMs = 1500): Promise<boolean> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      try {
        await this.client.send(
          new GetQueueUrlCommand({ QueueName: this.commandsQueueName }),
          { abortSignal: controller.signal },
        );
      } catch {
        await this.client.send(new ListQueuesCommand({ MaxResults: 1 }), {
          abortSignal: controller.signal,
        });
      }
      return true;
    } catch (err: unknown) {
      this.logger.warn("SQS readiness check failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  public onApplicationShutdown(signal?: string): void {
    this.logger.info("Closing AWS SQS client", { signal });
    this.client.destroy();
  }
}
