import {
  CreateQueueCommand,
  GetQueueAttributesCommand,
  GetQueueUrlCommand,
  SQSClient,
} from "@aws-sdk/client-sqs";

const endpoint = process.env.SQS_ENDPOINT ?? "http://localhost:4566";
const region = process.env.AWS_REGION ?? "us-east-1";
const commandsQueue = process.env.SQS_COMMANDS_QUEUE_NAME ?? "wager-transactions.fifo";
const commandsDlq = process.env.SQS_COMMANDS_DLQ_NAME ?? "wager-transactions-dlq.fifo";
const eventsQueue = process.env.SQS_EVENTS_QUEUE_NAME ?? "wagering-events.fifo";
const maxReceiveCount = process.env.SQS_MAX_RECEIVE_COUNT ?? "5";

const client = new SQSClient({
  region,
  endpoint,
  credentials: {
    accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? "test",
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? "test",
  },
});

async function ensureFifoQueue(
  queueName: string,
  extraAttributes: Record<string, string> = {},
): Promise<{ queueUrl: string; queueArn: string }> {
  let queueUrl: string | undefined;
  try {
    const existing = await client.send(new GetQueueUrlCommand({ QueueName: queueName }));
    queueUrl = existing.QueueUrl;
  } catch {
    const created = await client.send(
      new CreateQueueCommand({
        QueueName: queueName,
        Attributes: {
          FifoQueue: "true",
          ContentBasedDeduplication: "false",
          ...extraAttributes,
        },
      }),
    );
    queueUrl = created.QueueUrl;
  }

  if (!queueUrl) {
    throw new Error(`Failed to resolve QueueUrl for ${queueName}`);
  }

  const attrs = await client.send(
    new GetQueueAttributesCommand({
      QueueUrl: queueUrl,
      AttributeNames: ["QueueArn"],
    }),
  );

  const queueArn = attrs.Attributes?.QueueArn;
  if (!queueArn) {
    throw new Error(`Failed to resolve QueueArn for ${queueName}`);
  }

  return { queueUrl, queueArn };
}

async function main(): Promise<void> {
  const dlq = await ensureFifoQueue(commandsDlq);
  const redrivePolicy = JSON.stringify({
    deadLetterTargetArn: dlq.queueArn,
    maxReceiveCount: Number(maxReceiveCount),
  });

  const mainQueue = await ensureFifoQueue(commandsQueue, {
    RedrivePolicy: redrivePolicy,
    VisibilityTimeout: "30",
  });

  const events = await ensureFifoQueue(eventsQueue, {
    VisibilityTimeout: "30",
  });

  console.log(
    JSON.stringify({
      level: "info",
      msg: "SQS FIFO queues bootstrapped successfully",
      endpoint,
      queues: {
        commands: mainQueue.queueUrl,
        dlq: dlq.queueUrl,
        events: events.queueUrl,
      },
    }),
  );
}

main().catch((err: unknown) => {
  console.error("Failed to initialize SQS FIFO queues:", err);
  process.exit(1);
});
