import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { INestApplicationContext } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { AppModule } from "../../src/app.module";
import { OpenWalletUseCase } from "../../src/application/use-cases/open-wallet.use-case";
import { ReconcileWalletUseCase } from "../../src/application/use-cases/reconcile-wallet.use-case";
import { resetAppEnvCache } from "../../src/infrastructure/config/env.config";
import { OutboxPublisherWorker } from "../../src/infrastructure/messaging/outbox-publisher.worker";
import { PendingReferenceWorker } from "../../src/infrastructure/messaging/pending-reference.worker";
import { SqsService } from "../../src/infrastructure/messaging/sqs.service";
import { WagerSqsConsumerWorker } from "../../src/infrastructure/messaging/wager-sqs-consumer.worker";
import { StructuredLogger } from "../../src/infrastructure/observability/structured-logger.service";
import { DatabaseService } from "../../src/infrastructure/persistence/database.service";
import { PgOutboxRepository } from "../../src/infrastructure/persistence/repositories/outbox.repository";

describe("Phase 5 — AWS SQS FIFO Consumer, Persistent Inbox, Outbox Publisher, DLQ & Crash Recovery (Real Postgres + MiniStack)", () => {
  let app: INestApplicationContext;
  let sqs: SqsService;
  let consumer: WagerSqsConsumerWorker;
  let outboxWorker: OutboxPublisherWorker;
  let pendingRefWorker: PendingReferenceWorker;
  let openWallet: OpenWalletUseCase;
  let reconcileWallet: ReconcileWalletUseCase;

  const suffix = randomUUID().slice(0, 8);
  const commandsQueueName = `wager-tx-${suffix}.fifo`;
  const dlqName = `wager-tx-dlq-${suffix}.fifo`;
  const eventsQueueName = `wagering-events-${suffix}.fifo`;

  beforeAll(async () => {
    process.env.LOG_LEVEL = "silent";
    process.env.NODE_ENV = "test";
    process.env.WORKERS_AUTO_START = "false";
    process.env.SQS_COMMANDS_QUEUE_NAME = commandsQueueName;
    process.env.SQS_COMMANDS_DLQ_NAME = dlqName;
    process.env.SQS_EVENTS_QUEUE_NAME = eventsQueueName;
    resetAppEnvCache();

    app = await NestFactory.createApplicationContext(AppModule, {
      logger: new StructuredLogger(),
    });

    const db = app.get(DatabaseService);
    await db.getOrm().getMigrator().up();

    sqs = app.get(SqsService);
    consumer = app.get(WagerSqsConsumerWorker);
    outboxWorker = app.get(OutboxPublisherWorker);
    pendingRefWorker = app.get(PendingReferenceWorker);
    openWallet = app.get(OpenWalletUseCase);
    reconcileWallet = app.get(ReconcileWalletUseCase);

    await sqs.resolveQueueUrl(commandsQueueName);
    await sqs.resolveQueueUrl(dlqName);
    await sqs.resolveQueueUrl(eventsQueueName);
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
    process.env.SQS_COMMANDS_QUEUE_NAME = "wager-transactions.fifo";
    process.env.SQS_COMMANDS_DLQ_NAME = "wager-transactions-dlq.fifo";
    process.env.SQS_EVENTS_QUEUE_NAME = "wagering-events.fifo";
    delete process.env.WORKERS_AUTO_START;
    resetAppEnvCache();
  });

  it("processes SQS FIFO commands, survives crash between SQL commit and SQS ack via Inbox, and publishes Outbox events concurrently", async () => {
    const commandsUrl = await sqs.resolveQueueUrl(commandsQueueName);
    const eventsUrl = await sqs.resolveQueueUrl(eventsQueueName);

    const playerId = `sqs-player-${randomUUID()}`;
    const wallet = await openWallet.execute({
      playerId,
      initialBalance: { amount: "200.00", currency: "BRL" },
      correlationId: "corr-sqs-open",
    });

    // 1. Crash after SQL commit and before SQS DeleteMessage (ack):
    // First delivery commits BET 50.00 -> balance becomes 150.00, then crashes before ack!
    const crashMsgId = `msg-crash-${randomUUID()}`;
    const crashExtId = `ext-crash-${randomUUID()}`;
    await sqs.sendFifoMessage({
      queueUrl: commandsUrl,
      messageGroupId: wallet.id,
      messageDeduplicationId: `dedup-1-${crashMsgId}`,
      body: JSON.stringify({
        messageId: crashMsgId,
        type: "WagerTransactionRequested",
        occurredAt: new Date().toISOString(),
        data: {
          providerId: "provider-a",
          externalTransactionId: crashExtId,
          idempotencyKey: `provider-a:${crashExtId}`,
          playerId,
          walletId: wallet.id,
          roundId: "round-sqs-1",
          gameId: "fortune-chimp",
          kind: "BET",
          money: { amount: "50.00", currency: "BRL" },
        },
      }),
    });

    // Poll #1 simulates worker death right after PostgreSQL COMMIT and before SQS DeleteMessage
    const firstPoll = await consumer.pollOnce(
      { maxMessages: 1, waitTimeSeconds: 1 },
      { simulateCrashBeforeAck: true },
    );
    expect(firstPoll).toBe(1);

    // Poll #2 receives the redelivered SQS message, deduplicates via persistent `inbox_messages`, and acks cleanly!
    const redeliveryPoll = await consumer.pollOnce({ maxMessages: 5, waitTimeSeconds: 1 });
    expect(redeliveryPoll).toBe(1);

    // Verify strictly 1 debit occurred (200.00 - 50.00 = 150.00)
    const afterCrashRec = await reconcileWallet.execute(wallet.id);
    expect(afterCrashRec.consistent).toBe(true);
    expect(afterCrashRec.storedBalance).toEqual({ amount: "150.00", currency: "BRL" });
    expect(afterCrashRec.checkedEntries).toBe(2); // OPENING + 1 BET

    // 2. Out-of-order SQS delivery: ROLLBACK of a second BET arrives BEFORE that BET!
    const bet2ExtId = `ext-bet2-${randomUUID()}`;
    const rb2ExtId = `ext-rb2-${randomUUID()}`;

    await sqs.sendFifoMessage({
      queueUrl: commandsUrl,
      messageGroupId: wallet.id,
      messageDeduplicationId: `dedup-rb2-${randomUUID()}`,
      body: JSON.stringify({
        messageId: `msg-rb2-${randomUUID()}`,
        type: "WagerTransactionRequested",
        occurredAt: new Date().toISOString(),
        data: {
          providerId: "provider-a",
          externalTransactionId: rb2ExtId,
          idempotencyKey: `provider-a:${rb2ExtId}`,
          playerId,
          walletId: wallet.id,
          roundId: "round-sqs-2",
          gameId: "fortune-chimp",
          kind: "ROLLBACK",
          money: { amount: "30.00", currency: "BRL" },
          referenceExternalTransactionId: bet2ExtId,
        },
      }),
    });

    await sqs.sendFifoMessage({
      queueUrl: commandsUrl,
      messageGroupId: wallet.id,
      messageDeduplicationId: `dedup-bet2-${randomUUID()}`,
      body: JSON.stringify({
        messageId: `msg-bet2-${randomUUID()}`,
        type: "WagerTransactionRequested",
        occurredAt: new Date().toISOString(),
        data: {
          providerId: "provider-a",
          externalTransactionId: bet2ExtId,
          idempotencyKey: `provider-a:${bet2ExtId}`,
          playerId,
          walletId: wallet.id,
          roundId: "round-sqs-2",
          gameId: "fortune-chimp",
          kind: "BET",
          money: { amount: "30.00", currency: "BRL" },
        },
      }),
    });

    // Drain SQS commands queue
    while ((await consumer.pollOnce({ maxMessages: 10, waitTimeSeconds: 0 })) > 0) {
      // keep draining
    }

    // Run scheduled PendingReferenceWorker -> resolves out-of-order ROLLBACK (+30.00 back to 150.00!)
    const pendingRes = await pendingRefWorker.tickOnce();
    expect(pendingRes.resolvedProcessed).toBeGreaterThanOrEqual(1);

    // 3. Two concurrent Outbox publishers drain `outbox_messages` simultaneously without collision
    const outboxWorkerB = new OutboxPublisherWorker(
      app.get(DatabaseService),
      sqs,
      app.get((await import("../../src/infrastructure/observability/metrics.service")).MetricsService),
      app.get(StructuredLogger),
    );

    for (let round = 0; round < 50; round++) {
      const [resA, resB] = await Promise.all([
        outboxWorker.publishDueBatch(),
        outboxWorkerB.publishDueBatch(),
      ]);
      if (resA.claimed === 0 && resB.claimed === 0) {
        break;
      }
    }

    // Verify published IntegrationEvents arrived on `wagering-events.fifo` for this wallet
    const receivedEvents: Array<{ eventId: string; eventType: string; aggregateId: string }> = [];
    for (let i = 0; i < 100; i++) {
      const batch = await sqs.receiveMessages({
        queueUrl: eventsUrl,
        maxMessages: 10,
        waitTimeSeconds: 0,
      });
      if (batch.length === 0) break;
      for (const m of batch) {
        if (m.Body) {
          receivedEvents.push(
            JSON.parse(m.Body) as { eventId: string; eventType: string; aggregateId: string },
          );
        }
        if (m.ReceiptHandle) {
          await sqs.deleteMessage(eventsUrl, m.ReceiptHandle);
        }
      }
    }

    const walletEvents = receivedEvents.filter((e) => e.aggregateId === wallet.id);
    expect(walletEvents.length).toBeGreaterThanOrEqual(6);
    const uniqueEventIds = new Set(walletEvents.map((e) => e.eventId));
    expect(uniqueEventIds.size).toBe(walletEvents.length); // Zero duplicates!

    const finalRec = await reconcileWallet.execute(wallet.id);
    expect(finalRec.consistent).toBe(true);
    expect(finalRec.storedBalance).toEqual({ amount: "150.00", currency: "BRL" });
    expect(finalRec.checkedEntries).toBe(4); // OPENING 200 - BET 50 - BET 30 + ROLLBACK 30 = 150.00
  });

  it("routes malformed JSON and schema-invalid poison messages explicitly to the SQS DLQ without blocking FIFO consumption", async () => {
    const commandsUrl = await sqs.resolveQueueUrl(commandsQueueName);
    const dlqUrl = await sqs.resolveQueueUrl(dlqName);

    // 1. Broken JSON
    await sqs.sendFifoMessage({
      queueUrl: commandsUrl,
      messageGroupId: "poison-group-1",
      messageDeduplicationId: `poison-json-${randomUUID()}`,
      body: "{not-valid-json",
    });

    // 2. Schema-invalid payload (float number instead of string in money.amount)
    await sqs.sendFifoMessage({
      queueUrl: commandsUrl,
      messageGroupId: "poison-group-1",
      messageDeduplicationId: `poison-schema-${randomUUID()}`,
      body: JSON.stringify({
        messageId: `msg-bad-${randomUUID()}`,
        type: "WagerTransactionRequested",
        occurredAt: new Date().toISOString(),
        data: {
          providerId: "provider-a",
          externalTransactionId: "bad-1",
          idempotencyKey: "provider-a:bad-1",
          playerId: "p-1",
          walletId: randomUUID(),
          roundId: "r-1",
          gameId: "g-1",
          kind: "BET",
          money: { amount: -999, currency: "BRL" },
        },
      }),
    });

    while ((await consumer.pollOnce({ maxMessages: 10, waitTimeSeconds: 0 })) > 0) {
      // drain poison messages
    }

    const dlqMessages = await sqs.receiveMessages({
      queueUrl: dlqUrl,
      maxMessages: 10,
      waitTimeSeconds: 1,
    });

    expect(dlqMessages.length).toBe(2);
    const reasons = dlqMessages
      .map((m) => m.MessageAttributes?.dlqReason?.StringValue)
      .sort();
    expect(reasons).toEqual(["INVALID_JSON", "SCHEMA_VALIDATION_FAILED"]);

    for (const m of dlqMessages) {
      if (m.ReceiptHandle) {
        await sqs.deleteMessage(dlqUrl, m.ReceiptHandle);
      }
    }
  });

  it("routes SQS message to DLQ when duplicate messageId arrives with a mutated payloadHash", async () => {
    const commandsUrl = await sqs.resolveQueueUrl(commandsQueueName);
    const dlqUrl = await sqs.resolveQueueUrl(dlqName);

    const playerId = `sqs-dup-hash-player-${randomUUID()}`;
    const wallet = await openWallet.execute({
      playerId,
      initialBalance: { amount: "100.00", currency: "BRL" },
      correlationId: "corr-sqs-dup-hash-open",
    });

    const dupMessageId = `msg-dup-hash-${randomUUID()}`;
    const firstExtId = `ext-dup-hash-1-${randomUUID()}`;
    const secondExtId = `ext-dup-hash-2-${randomUUID()}`;

    // 1. Original valid BET of 20.00 BRL
    await sqs.sendFifoMessage({
      queueUrl: commandsUrl,
      messageGroupId: wallet.id,
      messageDeduplicationId: `dedup-orig-${randomUUID()}`,
      body: JSON.stringify({
        messageId: dupMessageId,
        type: "WagerTransactionRequested",
        occurredAt: new Date().toISOString(),
        data: {
          providerId: "provider-a",
          externalTransactionId: firstExtId,
          idempotencyKey: `provider-a:${firstExtId}`,
          playerId,
          walletId: wallet.id,
          roundId: "round-dup-hash-1",
          gameId: "fortune-chimp",
          kind: "BET",
          money: { amount: "20.00", currency: "BRL" },
        },
      }),
    });

    while ((await consumer.pollOnce({ maxMessages: 10, waitTimeSeconds: 0 })) > 0) {
      // drain original message
    }

    // 2. Mutated replay with the SAME messageId but different amount, externalTransactionId and idempotencyKey
    await sqs.sendFifoMessage({
      queueUrl: commandsUrl,
      messageGroupId: wallet.id,
      messageDeduplicationId: `dedup-mutated-${randomUUID()}`,
      body: JSON.stringify({
        messageId: dupMessageId,
        type: "WagerTransactionRequested",
        occurredAt: new Date().toISOString(),
        data: {
          providerId: "provider-a",
          externalTransactionId: secondExtId,
          idempotencyKey: `provider-a:${secondExtId}`,
          playerId,
          walletId: wallet.id,
          roundId: "round-dup-hash-1",
          gameId: "fortune-chimp",
          kind: "BET",
          money: { amount: "35.00", currency: "BRL" },
        },
      }),
    });

    const handled = await consumer.pollOnce({ maxMessages: 10, waitTimeSeconds: 1 });
    expect(handled).toBe(1);

    // Wallet balance must remain 80.00 BRL (only the first BET applied)
    const rec = await reconcileWallet.execute(wallet.id);
    expect(rec.consistent).toBe(true);
    expect(rec.storedBalance).toEqual({ amount: "80.00", currency: "BRL" });
    expect(rec.checkedEntries).toBe(2); // OPENING + 1 BET

    // Mutated duplicate must be routed to DLQ with IDEMPOTENCY_CONFLICT
    const dlqMessages = await sqs.receiveMessages({
      queueUrl: dlqUrl,
      maxMessages: 10,
      waitTimeSeconds: 1,
    });
    const conflictMsg = dlqMessages.find((m) => m.Body?.includes(dupMessageId));
    expect(conflictMsg).toBeDefined();
    expect(conflictMsg?.MessageAttributes?.dlqReason?.StringValue).toBe("IDEMPOTENCY_CONFLICT");

    if (conflictMsg?.ReceiptHandle) {
      await sqs.deleteMessage(dlqUrl, conflictMsg.ReceiptHandle);
    }
  });

  it("continues processing remaining batch messages if routeToDlq fails transiently", async () => {
    const commandsUrl = await sqs.resolveQueueUrl(commandsQueueName);
    const dlqUrl = await sqs.resolveQueueUrl(dlqName);

    const playerId = `sqs-dlq-fail-player-${randomUUID()}`;
    const wallet = await openWallet.execute({
      playerId,
      initialBalance: { amount: "100.00", currency: "BRL" },
      correlationId: "corr-sqs-dlq-fail-open",
    });

    const validExtId = `ext-after-dlq-fail-${randomUUID()}`;

    // Enqueue 1st message: poison JSON that will trigger routeToDlq
    await sqs.sendFifoMessage({
      queueUrl: commandsUrl,
      messageGroupId: `poison-dlq-fail-${randomUUID()}`,
      messageDeduplicationId: `dedup-poison-dlq-fail-${randomUUID()}`,
      body: "{broken-json-dlq-failure",
    });

    // Enqueue 2nd message: valid BET in a separate message group so both arrive in one batch
    await sqs.sendFifoMessage({
      queueUrl: commandsUrl,
      messageGroupId: wallet.id,
      messageDeduplicationId: `dedup-valid-after-dlq-fail-${randomUUID()}`,
      body: JSON.stringify({
        messageId: `msg-valid-after-dlq-fail-${randomUUID()}`,
        type: "WagerTransactionRequested",
        occurredAt: new Date().toISOString(),
        data: {
          providerId: "provider-a",
          externalTransactionId: validExtId,
          idempotencyKey: `provider-a:${validExtId}`,
          playerId,
          walletId: wallet.id,
          roundId: "round-dlq-fail-1",
          gameId: "fortune-chimp",
          kind: "BET",
          money: { amount: "25.00", currency: "BRL" },
        },
      }),
    });

    // Inject transient failure into SQS sendFifoMessage when targeting the DLQ
    const originalSendFifo = sqs.sendFifoMessage.bind(sqs);
    let dlqFailureCount = 0;
    sqs.sendFifoMessage = async (params) => {
      if (params.queueUrl === dlqUrl) {
        dlqFailureCount += 1;
        throw new Error("Simulated transient SQS DLQ outage");
      }
      return originalSendFifo(params);
    };

    try {
      const handled = await consumer.pollOnce({ maxMessages: 10, waitTimeSeconds: 1 });
      expect(handled).toBe(2);
      expect(dlqFailureCount).toBe(1);
    } finally {
      sqs.sendFifoMessage = originalSendFifo;
    }

    // The 2nd message in the batch must have been processed normally (100.00 - 25.00 = 75.00 BRL)
    const rec = await reconcileWallet.execute(wallet.id);
    expect(rec.consistent).toBe(true);
    expect(rec.storedBalance).toEqual({ amount: "75.00", currency: "BRL" });
    expect(rec.checkedEntries).toBe(2); // OPENING + 1 BET
  });

  describe("Outbox strict per-wallet FIFO lanes and max-attempts quarantine", () => {
    const insertOutboxEvents = async (
      walletId: string,
      count: number,
      attemptsFor: (index: number) => number = () => 0,
    ): Promise<string[]> => {
      const em = app.get(DatabaseService).getOrm().em.fork();
      const ids: string[] = [];
      const dueAt = new Date(Date.now() - 1_000);
      for (let i = 0; i < count; i++) {
        const id = randomUUID();
        await em.execute(
          `INSERT INTO outbox_messages (id, aggregate_id, event_type, payload, occurred_at, attempts, next_attempt_at)
           VALUES (?, ?, 'OutboxFifoTestEvent', ?::jsonb, ?, ?, ?)`,
          [id, walletId, JSON.stringify({ index: i }), dueAt, attemptsFor(i), dueAt],
        );
        ids.push(id);
      }
      return ids;
    };

    /** Temporarily leases every other pending row so the claim under test only sees `walletId`. */
    const isolateWallet = async (walletId: string): Promise<() => Promise<void>> => {
      const em = app.get(DatabaseService).getOrm().em.fork();
      const hidden = await em.execute<Array<{ id: string }>>(
        `UPDATE outbox_messages
            SET lease_until = 'infinity'
          WHERE published_at IS NULL
            AND lease_until IS NULL
            AND aggregate_id <> ?
         RETURNING id`,
        [walletId],
      );
      return async () => {
        if (hidden.length === 0) {
          return;
        }
        await em.execute(
          `UPDATE outbox_messages SET lease_until = NULL WHERE id IN (${hidden.map(() => "?").join(", ")})`,
          hidden.map((r) => r.id),
        );
      };
    };

    const cleanupWallet = async (walletId: string): Promise<void> => {
      await app
        .get(DatabaseService)
        .getOrm()
        .em.fork()
        .execute(
          `UPDATE outbox_messages
              SET published_at = NOW(), lease_until = NULL, next_attempt_at = NULL
            WHERE aggregate_id = ? AND published_at IS NULL`,
          [walletId],
        );
    };

    it("preserves strict per-wallet FIFO claim order when two publishers claim concurrently", async () => {
      const walletId = randomUUID();
      const ids = await insertOutboxEvents(walletId, 12);
      const restore = await isolateWallet(walletId);

      try {
        const db = app.get(DatabaseService);
        const now = new Date();
        let releasePublisherA!: () => void;
        const publisherAMayCommit = new Promise<void>((resolve) => {
          releasePublisherA = resolve;
        });
        let signalAClaimed!: () => void;
        const publisherAClaimed = new Promise<void>((resolve) => {
          signalAClaimed = resolve;
        });

        // Publisher A claims and keeps its claim transaction OPEN (lease not committed yet)
        // while Publisher B claims concurrently — the exact window where SKIP LOCKED alone
        // would let B claim seq 6..10 of the same wallet.
        const [claimedA, claimedB] = await Promise.all([
          db.getOrm().em.fork().transactional(async (tx) => {
            const claimed = await new PgOutboxRepository(tx).claimDueBatch({
              batchSize: 5,
              now,
              leaseSeconds: 30,
            });
            signalAClaimed();
            await publisherAMayCommit;
            return claimed;
          }),
          (async () => {
            await publisherAClaimed;
            try {
              return await db.getOrm().em.fork().transactional(async (tx) =>
                new PgOutboxRepository(tx).claimDueBatch({ batchSize: 5, now, leaseSeconds: 30 }),
              );
            } finally {
              releasePublisherA();
            }
          })(),
        ]);

        const laneA = claimedA.filter((m) => m.aggregateId === walletId);
        const laneB = claimedB.filter((m) => m.aggregateId === walletId);
        expect(laneA.map((m) => m.id)).toEqual(ids.slice(0, 5));
        expect(laneB.length).toBe(0);
      } finally {
        await restore();
        await cleanupWallet(walletId);
      }
    });

    it("keeps the wallet lane skipped by a second publisher after the first claim commits its lease", async () => {
      const walletId = randomUUID();
      const ids = await insertOutboxEvents(walletId, 12);
      const restore = await isolateWallet(walletId);

      try {
        const db = app.get(DatabaseService);
        const now = new Date();
        const claim = () =>
          db
            .getOrm()
            .em.fork()
            .transactional(async (tx) =>
              new PgOutboxRepository(tx).claimDueBatch({ batchSize: 5, now, leaseSeconds: 30 }),
            );

        const [first, second] = await Promise.all([claim(), claim()]);
        const lanes = [first, second].map((c) => c.filter((m) => m.aggregateId === walletId));
        const nonEmpty = lanes.filter((lane) => lane.length > 0);

        expect(nonEmpty.length).toBe(1);
        expect(nonEmpty[0]!.map((m) => m.id)).toEqual(ids.slice(0, 5));

        const third = await claim();
        expect(third.filter((m) => m.aggregateId === walletId).length).toBe(0);
      } finally {
        await restore();
        await cleanupWallet(walletId);
      }
    });

    it("quarantines outbox lane after OUTBOX_MAX_ATTEMPTS is reached", async () => {
      const maxAttempts = 3;
      const walletId = randomUUID();
      await insertOutboxEvents(walletId, 3, (i) => (i === 0 ? maxAttempts : 0));
      const restore = await isolateWallet(walletId);

      try {
        const db = app.get(DatabaseService);
        const claim = () =>
          db
            .getOrm()
            .em.fork()
            .transactional(async (tx) =>
              new PgOutboxRepository(tx).claimDueBatch({
                batchSize: 10,
                now: new Date(),
                leaseSeconds: 30,
                maxAttempts,
              }),
            );

        // Head message exhausted max attempts: it is never re-claimed and blocks later events.
        for (let round = 0; round < 3; round++) {
          const claimed = await claim();
          expect(claimed.filter((m) => m.aggregateId === walletId).length).toBe(0);
        }
      } finally {
        await restore();
        await cleanupWallet(walletId);
      }
    });

    it("still claims a wallet lane whose head message is below OUTBOX_MAX_ATTEMPTS", async () => {
      const maxAttempts = 3;
      const walletId = randomUUID();
      const ids = await insertOutboxEvents(walletId, 3, (i) => (i === 0 ? maxAttempts - 1 : 0));
      const restore = await isolateWallet(walletId);

      try {
        const claimed = await app
          .get(DatabaseService)
          .getOrm()
          .em.fork()
          .transactional(async (tx) =>
            new PgOutboxRepository(tx).claimDueBatch({
              batchSize: 10,
              now: new Date(),
              leaseSeconds: 30,
              maxAttempts,
            }),
          );

        expect(claimed.filter((m) => m.aggregateId === walletId).map((m) => m.id)).toEqual(ids);
      } finally {
        await restore();
        await cleanupWallet(walletId);
      }
    });
  });
});
