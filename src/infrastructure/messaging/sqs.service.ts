import { GetQueueUrlCommand, ListQueuesCommand, SQSClient } from "@aws-sdk/client-sqs";
import { Injectable, OnApplicationShutdown } from "@nestjs/common";
import { loadAppEnv } from "../config/env.config";
import { StructuredLogger } from "../observability/structured-logger.service";

@Injectable()
export class SqsService implements OnApplicationShutdown {
  public readonly client: SQSClient;
  private readonly commandsQueueName: string;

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
        // Fallback probe if queue hasn't been created yet in dev mode, checking broker reachability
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
