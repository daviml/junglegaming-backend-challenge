import "reflect-metadata";
import { randomUUID } from "node:crypto";
import {
  DeleteMessageCommand,
  GetQueueUrlCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
} from "@aws-sdk/client-sqs";
import type { INestApplicationContext } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { AppModule } from "../../src/app.module";
import {
  ConflictError,
  ProviderAccessDeniedError,
  ResourceNotFoundError,
} from "../../src/application/errors/application.errors";
import { OpenWalletUseCase } from "../../src/application/use-cases/open-wallet.use-case";
import { ProcessWagerTransactionUseCase } from "../../src/application/use-cases/process-wager-transaction.use-case";
import {
  GetWagerTransactionUseCase,
  GetWalletUseCase,
  ListWalletLedgerUseCase,
} from "../../src/application/use-cases/queries.use-case";
import { ReconcileWalletUseCase } from "../../src/application/use-cases/reconcile-wallet.use-case";
import { ResolvePendingReferencesUseCase } from "../../src/application/use-cases/resolve-pending-references.use-case";
import {
  FailureCode,
  WagerTransactionKind,
  WagerTransactionStatus,
} from "../../src/domain";
import { loadAppEnv } from "../../src/infrastructure/config/env.config";
import { SystemCheckupService } from "../../src/infrastructure/diagnostics/system-checkup.service";
import { SqsService } from "../../src/infrastructure/messaging/sqs.service";
import { StructuredLogger } from "../../src/infrastructure/observability/structured-logger.service";
import { DatabaseService } from "../../src/infrastructure/persistence/database.service";

describe("Application Use Cases, Idempotency, Pending References & Checkup (Real Postgres 17)", () => {
  let app: INestApplicationContext;
  let openWallet: OpenWalletUseCase;
  let getWallet: GetWalletUseCase;
  let listLedger: ListWalletLedgerUseCase;
  let getTx: GetWagerTransactionUseCase;
  let processWager: ProcessWagerTransactionUseCase;
  let resolvePending: ResolvePendingReferencesUseCase;
  let reconcileWallet: ReconcileWalletUseCase;
  let checkup: SystemCheckupService;

  beforeAll(async () => {
    process.env.LOG_LEVEL = "silent";
    app = await NestFactory.createApplicationContext(AppModule, {
      logger: new StructuredLogger(),
    });

    const db = app.get(DatabaseService);
    await db.getOrm().getMigrator().up();

    openWallet = app.get(OpenWalletUseCase);
    getWallet = app.get(GetWalletUseCase);
    listLedger = app.get(ListWalletLedgerUseCase);
    getTx = app.get(GetWagerTransactionUseCase);
    processWager = app.get(ProcessWagerTransactionUseCase);
    resolvePending = app.get(ResolvePendingReferencesUseCase);
    reconcileWallet = app.get(ReconcileWalletUseCase);
    checkup = app.get(SystemCheckupService);
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  it("handles wallet creation, BET/WIN/LOSS/REFUND/ROLLBACK, historical replay balance (§7.7), conflicts and provider isolation", async () => {
    const playerId = `player-uc-${randomUUID()}`;
    const wallet = await openWallet.execute({
      playerId,
      initialBalance: { amount: "1000.00", currency: "BRL" },
      correlationId: "corr-open",
    });

    expect(wallet.version).toBe(1);
    expect(wallet.balance).toEqual({ amount: "1000.00", currency: "BRL" });

    // Duplicate wallet for same player + currency -> ConflictError
    await expect(
      openWallet.execute({
        playerId,
        initialBalance: { amount: "50.00", currency: "BRL" },
        correlationId: "corr-dup",
      }),
    ).rejects.toBeInstanceOf(ConflictError);

    // 1. BET 25.00 -> balance 975.00
    const betExtId = `bet-${randomUUID()}`;
    const betKey = `provider-a:${betExtId}`;
    const betRes = await processWager.execute({
      idempotencyKey: betKey,
      providerId: "provider-a",
      externalTransactionId: betExtId,
      playerId,
      walletId: wallet.id,
      roundId: "round-100",
      gameId: "fortune-chimp",
      kind: WagerTransactionKind.Bet,
      money: { amount: "25.00", currency: "BRL" },
      correlationId: "corr-bet-1",
      channel: "http",
    });

    expect(betRes.status).toBe(WagerTransactionStatus.Processed);
    expect(betRes.balance).toEqual({ amount: "975.00", currency: "BRL" });
    expect(betRes.idempotentReplay).toBe(false);

    // 2. Subsequent WIN 100.00 changes live balance to 1075.00
    const winExtId = `win-${randomUUID()}`;
    const winRes = await processWager.execute({
      idempotencyKey: `provider-a:${winExtId}`,
      providerId: "provider-a",
      externalTransactionId: winExtId,
      playerId,
      walletId: wallet.id,
      roundId: "round-100",
      gameId: "fortune-chimp",
      kind: WagerTransactionKind.Win,
      money: { amount: "100.00", currency: "BRL" },
      referenceExternalTransactionId: betExtId,
      correlationId: "corr-win-1",
      channel: "http",
    });

    expect(winRes.status).toBe(WagerTransactionStatus.Processed);
    expect(winRes.balance).toEqual({ amount: "1075.00", currency: "BRL" });

    // 3. Replaying BET 25.00 MUST return historical observedBalance ("975.00"), NOT "1075.00" (§7.7)!
    const betReplay = await processWager.execute({
      idempotencyKey: betKey,
      providerId: "provider-a",
      externalTransactionId: betExtId,
      playerId,
      walletId: wallet.id,
      roundId: "round-100",
      gameId: "fortune-chimp",
      kind: WagerTransactionKind.Bet,
      money: { amount: "25.00", currency: "BRL" },
      correlationId: "corr-bet-replay",
      channel: "http",
    });

    expect(betReplay.idempotentReplay).toBe(true);
    expect(betReplay.transactionId).toBe(betRes.transactionId);
    expect(betReplay.balance).toEqual({ amount: "975.00", currency: "BRL" });

    // 4. Same Idempotency-Key with divergent amount -> ConflictError (409)
    await expect(
      processWager.execute({
        idempotencyKey: betKey,
        providerId: "provider-a",
        externalTransactionId: betExtId,
        playerId,
        walletId: wallet.id,
        roundId: "round-100",
        gameId: "fortune-chimp",
        kind: WagerTransactionKind.Bet,
        money: { amount: "30.00", currency: "BRL" },
        correlationId: "corr-conflict",
        channel: "http",
      }),
    ).rejects.toBeInstanceOf(ConflictError);

    // 5. LOSS 0.00 -> PROCESSED, version unchanged, zero ledger entry
    const beforeLoss = await getWallet.execute(wallet.id);
    const lossExtId = `loss-${randomUUID()}`;
    const lossRes = await processWager.execute({
      idempotencyKey: `provider-a:${lossExtId}`,
      providerId: "provider-a",
      externalTransactionId: lossExtId,
      playerId,
      walletId: wallet.id,
      roundId: "round-101",
      gameId: "fortune-chimp",
      kind: WagerTransactionKind.Loss,
      money: { amount: "0.00", currency: "BRL" },
      correlationId: "corr-loss",
      channel: "http",
    });
    expect(lossRes.status).toBe(WagerTransactionStatus.Processed);
    const afterLoss = await getWallet.execute(wallet.id);
    expect(afterLoss.version).toBe(beforeLoss.version);

    // 6. Single reversal enforcement: REFUND on BET succeeds once; ROLLBACK on same BET is REJECTED(DUPLICATE_REVERSAL)
    const refExtId = `ref-${randomUUID()}`;
    const refRes = await processWager.execute({
      idempotencyKey: `provider-a:${refExtId}`,
      providerId: "provider-a",
      externalTransactionId: refExtId,
      playerId,
      walletId: wallet.id,
      roundId: "round-100",
      gameId: "fortune-chimp",
      kind: WagerTransactionKind.Refund,
      money: { amount: "25.00", currency: "BRL" },
      referenceExternalTransactionId: betExtId,
      correlationId: "corr-ref",
      channel: "http",
    });
    expect(refRes.status).toBe(WagerTransactionStatus.Processed);
    expect(refRes.balance).toEqual({ amount: "1100.00", currency: "BRL" });

    const dupRbExtId = `rb-dup-${randomUUID()}`;
    const dupRbRes = await processWager.execute({
      idempotencyKey: `provider-a:${dupRbExtId}`,
      providerId: "provider-a",
      externalTransactionId: dupRbExtId,
      playerId,
      walletId: wallet.id,
      roundId: "round-100",
      gameId: "fortune-chimp",
      kind: WagerTransactionKind.Rollback,
      money: { amount: "25.00", currency: "BRL" },
      referenceExternalTransactionId: betExtId,
      correlationId: "corr-rb-dup",
      channel: "http",
    });
    expect(dupRbRes.status).toBe(WagerTransactionStatus.Rejected);
    expect(dupRbRes.failureCode).toBe(FailureCode.DuplicateReversal);

    // 7. Reversal insufficient funds uses distinct FailureCode (§7.9)
    // Drain 1050.00 via BET -> remaining 50.00 -> attempt ROLLBACK of WIN 100.00 -> REVERSAL_INSUFFICIENT_FUNDS!
    const drainExtId = `drain-${randomUUID()}`;
    await processWager.execute({
      idempotencyKey: `provider-a:${drainExtId}`,
      providerId: "provider-a",
      externalTransactionId: drainExtId,
      playerId,
      walletId: wallet.id,
      roundId: "round-102",
      gameId: "fortune-chimp",
      kind: WagerTransactionKind.Bet,
      money: { amount: "1050.00", currency: "BRL" },
      correlationId: "corr-drain",
      channel: "http",
    });

    const rbWinExtId = `rb-win-${randomUUID()}`;
    const rbWinRes = await processWager.execute({
      idempotencyKey: `provider-a:${rbWinExtId}`,
      providerId: "provider-a",
      externalTransactionId: rbWinExtId,
      playerId,
      walletId: wallet.id,
      roundId: "round-100",
      gameId: "fortune-chimp",
      kind: WagerTransactionKind.Rollback,
      money: { amount: "100.00", currency: "BRL" },
      referenceExternalTransactionId: winExtId,
      correlationId: "corr-rb-win",
      channel: "http",
    });
    expect(rbWinRes.status).toBe(WagerTransactionStatus.Rejected);
    expect(rbWinRes.failureCode).toBe(FailureCode.ReversalInsufficientFunds);

    // 8. Provider isolation (Anti-IDOR)
    await expect(
      processWager.execute({
        idempotencyKey: `provider-a:spoof-${randomUUID()}`,
        providerId: "provider-a",
        externalTransactionId: `spoof-${randomUUID()}`,
        playerId,
        walletId: wallet.id,
        roundId: "r-spoof",
        gameId: "fortune-chimp",
        kind: WagerTransactionKind.Bet,
        money: { amount: "1.00", currency: "BRL" },
        callerProviderId: "provider-b",
        correlationId: "corr-spoof",
        channel: "http",
      }),
    ).rejects.toBeInstanceOf(ProviderAccessDeniedError);

    await expect(
      getTx.getById(betRes.transactionId, {
        subject: "provider:provider-b",
        role: "provider",
        providerId: "provider-b",
        scopes: new Set(["wagering:read"]),
      }),
    ).rejects.toBeInstanceOf(ResourceNotFoundError);

    // 9. Reconcile wallet -> 100% consistent
    const ledgerPage = await listLedger.execute({ walletId: wallet.id, limit: 20 });
    expect(ledgerPage.items.length).toBe(5); // OPENING + BET 25 + WIN 100 + REFUND 25 + BET 1050

    const reconciliation = await reconcileWallet.execute(wallet.id);
    expect(reconciliation.consistent).toBe(true);
    expect(reconciliation.storedBalance).toEqual({ amount: "50.00", currency: "BRL" });
    expect(reconciliation.calculatedBalance).toEqual({ amount: "50.00", currency: "BRL" });
    expect(reconciliation.difference).toEqual({ amount: "0.00", currency: "BRL" });
    expect(reconciliation.checkedEntries).toBe(5);
  });

  it("resolves out-of-order PENDING_REFERENCE reversals when parent BET arrives and expires orphan references (§7.1)", async () => {
    const playerId = `player-ooo-${randomUUID()}`;
    const wallet = await openWallet.execute({
      playerId,
      initialBalance: { amount: "100.00", currency: "BRL" },
      correlationId: "corr-ooo-open",
    });

    const lateBetExtId = `late-bet-${randomUUID()}`;
    const earlyRollbackExtId = `early-rb-${randomUUID()}`;

    // 1. ROLLBACK arrives BEFORE the BET -> PENDING_REFERENCE, balance untouched (100.00)
    const pendingRes = await processWager.execute({
      idempotencyKey: `provider-a:${earlyRollbackExtId}`,
      providerId: "provider-a",
      externalTransactionId: earlyRollbackExtId,
      playerId,
      walletId: wallet.id,
      roundId: "round-ooo",
      gameId: "fortune-chimp",
      kind: WagerTransactionKind.Rollback,
      money: { amount: "40.00", currency: "BRL" },
      referenceExternalTransactionId: lateBetExtId,
      correlationId: "corr-early-rb",
      channel: "sqs",
      inboxEnvelope: {
        consumerName: "wagering-sqs-consumer",
        messageId: `msg-rb-${randomUUID()}`,
      },
    });

    expect(pendingRes.status).toBe(WagerTransactionStatus.PendingReference);
    expect(pendingRes.balance).toEqual({ amount: "100.00", currency: "BRL" });

    // 2. Referenced BET arrives -> debits 40.00 (balance -> 60.00) and nudges dependent ROLLBACK
    const betRes = await processWager.execute({
      idempotencyKey: `provider-a:${lateBetExtId}`,
      providerId: "provider-a",
      externalTransactionId: lateBetExtId,
      playerId,
      walletId: wallet.id,
      roundId: "round-ooo",
      gameId: "fortune-chimp",
      kind: WagerTransactionKind.Bet,
      money: { amount: "40.00", currency: "BRL" },
      correlationId: "corr-late-bet",
      channel: "sqs",
      inboxEnvelope: {
        consumerName: "wagering-sqs-consumer",
        messageId: `msg-bet-${randomUUID()}`,
      },
    });
    expect(betRes.status).toBe(WagerTransactionStatus.Processed);
    expect(betRes.balance).toEqual({ amount: "60.00", currency: "BRL" });

    // 3. Pending reference worker runs -> resolves ROLLBACK -> credits 40.00 back to 100.00!
    const workerRun = await resolvePending.executeBatch({
      batchSize: 20,
      leaseSeconds: 30,
      maxAttempts: 5,
      ttlSeconds: 1800,
    });
    expect(workerRun.resolvedProcessed).toBeGreaterThanOrEqual(1);

    const resolvedRb = await getTx.getById(pendingRes.transactionId);
    expect(resolvedRb.status).toBe(WagerTransactionStatus.Processed);

    // 4. Orphan REFUND whose reference never arrives -> expires with REFERENCE_NOT_FOUND when maxAttempts=1
    const orphanExtId = `orphan-ref-${randomUUID()}`;
    const orphanRes = await processWager.execute({
      idempotencyKey: `provider-a:${orphanExtId}`,
      providerId: "provider-a",
      externalTransactionId: orphanExtId,
      playerId,
      walletId: wallet.id,
      roundId: "round-ghost",
      gameId: "fortune-chimp",
      kind: WagerTransactionKind.Refund,
      money: { amount: "10.00", currency: "BRL" },
      referenceExternalTransactionId: `missing-bet-${randomUUID()}`,
      correlationId: "corr-orphan",
      channel: "http",
    });
    expect(orphanRes.status).toBe(WagerTransactionStatus.PendingReference);

    await resolvePending.executeBatch({
      batchSize: 20,
      leaseSeconds: 30,
      maxAttempts: 1,
      ttlSeconds: 1800,
    });

    const expiredOrphan = await getTx.getById(orphanRes.transactionId);
    expect(expiredOrphan.status).toBe(WagerTransactionStatus.Rejected);
    expect(expiredOrphan.failureCode).toBe(FailureCode.ReferenceNotFound);

    const rec = await reconcileWallet.execute(wallet.id);
    expect(rec.consistent).toBe(true);
    expect(rec.storedBalance).toEqual({ amount: "100.00", currency: "BRL" });
  });

  it("passes mandatory hot-wallet race (100.00 vs 2x80.00), 50x parallel identical retry and full SystemCheckup (§8 & §13)", async () => {
    // Scenario §8: 100.00 BRL vs two simultaneous 80.00 BRL bets
    const racePlayer = `player-race-${randomUUID()}`;
    const raceWallet = await openWallet.execute({
      playerId: racePlayer,
      initialBalance: { amount: "100.00", currency: "BRL" },
      correlationId: "corr-race-open",
    });

    const [r1, r2] = await Promise.all([
      processWager.execute({
        idempotencyKey: `provider-a:race-1-${randomUUID()}`,
        providerId: "provider-a",
        externalTransactionId: `race-1-${randomUUID()}`,
        playerId: racePlayer,
        walletId: raceWallet.id,
        roundId: "round-race",
        gameId: "fortune-chimp",
        kind: WagerTransactionKind.Bet,
        money: { amount: "80.00", currency: "BRL" },
        correlationId: "corr-r1",
        channel: "http",
      }),
      processWager.execute({
        idempotencyKey: `provider-a:race-2-${randomUUID()}`,
        providerId: "provider-a",
        externalTransactionId: `race-2-${randomUUID()}`,
        playerId: racePlayer,
        walletId: raceWallet.id,
        roundId: "round-race",
        gameId: "fortune-chimp",
        kind: WagerTransactionKind.Bet,
        money: { amount: "80.00", currency: "BRL" },
        correlationId: "corr-r2",
        channel: "http",
      }),
    ]);

    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([
      WagerTransactionStatus.Processed,
      WagerTransactionStatus.Rejected,
    ]);

    const raceRec = await reconcileWallet.execute(raceWallet.id);
    expect(raceRec.consistent).toBe(true);
    expect(raceRec.storedBalance).toEqual({ amount: "20.00", currency: "BRL" });
    expect(raceRec.checkedEntries).toBe(2); // 1 OPENING + 1 DEBIT

    // Scenario §13.1: Same bet sent 50 times in parallel -> strictly 1 debit, 49 replays!
    const dupPlayer = `player-50x-${randomUUID()}`;
    const dupWallet = await openWallet.execute({
      playerId: dupPlayer,
      initialBalance: { amount: "500.00", currency: "BRL" },
      correlationId: "corr-50x-open",
    });

    const sharedExtId = `bet-50x-${randomUUID()}`;
    const sharedKey = `provider-a:${sharedExtId}`;

    const outcomes = await Promise.all(
      Array.from({ length: 50 }, (_, idx) =>
        processWager.execute({
          idempotencyKey: sharedKey,
          providerId: "provider-a",
          externalTransactionId: sharedExtId,
          playerId: dupPlayer,
          walletId: dupWallet.id,
          roundId: "round-50x",
          gameId: "fortune-chimp",
          kind: WagerTransactionKind.Bet,
          money: { amount: "35.00", currency: "BRL" },
          correlationId: `corr-50x-${idx}`,
          channel: "http",
        }),
      ),
    );

    const freshExecutions = outcomes.filter((o) => !o.idempotentReplay);
    const replays = outcomes.filter((o) => o.idempotentReplay);
    expect(freshExecutions.length).toBe(1);
    expect(replays.length).toBe(49);

    const dupRec = await reconcileWallet.execute(dupWallet.id);
    expect(dupRec.consistent).toBe(true);
    expect(dupRec.storedBalance).toEqual({ amount: "465.00", currency: "BRL" });
    expect(dupRec.checkedEntries).toBe(2); // 1 OPENING + 1 DEBIT

    // Global SystemCheckup verifies zero divergences across the entire PostgreSQL database!
    const report = await checkup.runFullCheckup();
    const parityCheck = report.checks.find((c) => c.name === "WALLET_LEDGER_PARITY");
    const chainCheck = report.checks.find((c) => c.name === "LEDGER_CHAIN_CONTINUITY");
    expect(parityCheck?.status).toBe("pass");
    expect(chainCheck?.status).toBe("pass");
  });

  it("never reports false-positive reconciliation divergence under concurrent bets (REPEATABLE READ snapshot)", async () => {
    const playerId = `player-snapshot-${randomUUID()}`;
    const wallet = await openWallet.execute({
      playerId,
      initialBalance: { amount: "1000.00", currency: "BRL" },
      correlationId: "corr-snapshot-open",
    });

    const betPromises = Array.from({ length: 40 }, (_, idx) => {
      const extId = `bet-snapshot-${randomUUID()}`;
      return processWager.execute({
        idempotencyKey: `provider-a:${extId}`,
        providerId: "provider-a",
        externalTransactionId: extId,
        playerId,
        walletId: wallet.id,
        roundId: `round-snapshot-${idx}`,
        gameId: "fortune-chimp",
        kind: WagerTransactionKind.Bet,
        money: { amount: "5.00", currency: "BRL" },
        correlationId: `corr-snapshot-bet-${idx}`,
        channel: "http",
      });
    });
    const reconcilePromises = Array.from({ length: 25 }, () =>
      reconcileWallet.execute(wallet.id),
    );
    const checkupPromises = Array.from({ length: 5 }, () => checkup.runFullCheckup());

    const [, reconciliations, reports] = await Promise.all([
      Promise.all(betPromises),
      Promise.all(reconcilePromises),
      Promise.all(checkupPromises),
    ]);

    const inconsistent = reconciliations.filter((r) => !r.consistent);
    expect(inconsistent).toHaveLength(0);

    const parityStatuses = reports.map(
      (r) => r.checks.find((c) => c.name === "WALLET_LEDGER_PARITY")?.status,
    );
    expect(parityStatuses.every((s) => s === "pass")).toBe(true);

    const finalRec = await reconcileWallet.execute(wallet.id);
    expect(finalRec.consistent).toBe(true);
    expect(finalRec.storedBalance).toEqual({ amount: "800.00", currency: "BRL" });
  });

  it("verifies all extended checkup invariants including TRANSACTION_LEDGER_COVERAGE, INBOX_STUCK_MESSAGES and in-flight DLQ messages", async () => {
    const db = app.get(DatabaseService);
    const sqs = app.get(SqsService);
    const env = loadAppEnv();
    const em = db.getOrm().em.fork();

    const baseline = await checkup.runFullCheckup();
    const chainCheck = baseline.checks.find((c) => c.name === "LEDGER_CHAIN_CONTINUITY");
    const coverageCheck = baseline.checks.find((c) => c.name === "TRANSACTION_LEDGER_COVERAGE");
    const outboxCheck = baseline.checks.find((c) => c.name === "OUTBOX_PUBLISHER_LAG");
    const inboxCheck = baseline.checks.find((c) => c.name === "INBOX_STUCK_MESSAGES");
    const dlqCheck = baseline.checks.find((c) => c.name === "SQS_DLQ_DEPTH");

    expect(chainCheck?.status).toBe("pass");
    expect(chainCheck?.details).toEqual({ brokenLinks: 0, tailMismatches: 0 });
    expect(coverageCheck?.status).toBe("pass");
    expect(coverageCheck?.details).toEqual({
      processedWithoutLedger: 0,
      stuckPendingCount: 0,
      failedCount: 0,
    });
    expect(outboxCheck).toBeDefined();
    expect(typeof outboxCheck?.details.maxAttempts).toBe("number");
    expect(typeof outboxCheck?.details.quarantinedCount).toBe("number");
    expect(inboxCheck).toBeDefined();
    expect(dlqCheck).toBeDefined();
    expect(typeof dlqCheck?.details.visibleMessages).toBe("number");
    expect(typeof dlqCheck?.details.inFlightMessages).toBe("number");
    expect(dlqCheck?.details.dlqMessages).toBe(
      Number(dlqCheck?.details.visibleMessages) + Number(dlqCheck?.details.inFlightMessages),
    );

    // Inject a stale unprocessed inbox message and an in-flight DLQ message, then verify detection
    const staleMessageId = `stale-inbox-${randomUUID()}`;
    let dlqUrl: string | undefined;
    let receiptHandle: string | undefined;

    try {
      await em.execute(
        `INSERT INTO inbox_messages (consumer_name, message_id, payload_hash, received_at, processed_at)
         VALUES (?, ?, ?, NOW() - INTERVAL '5 minutes', NULL)`,
        ["wagering-sqs-consumer", staleMessageId, "deadbeef"],
      );

      const urlRes = await sqs.client.send(
        new GetQueueUrlCommand({ QueueName: env.SQS_COMMANDS_DLQ_NAME }),
      );
      dlqUrl = urlRes.QueueUrl;

      if (dlqUrl) {
        const dedupId = `checkup-inflight-${randomUUID()}`;
        await sqs.client.send(
          new SendMessageCommand({
            QueueUrl: dlqUrl,
            MessageBody: JSON.stringify({ test: "in-flight-dlq-checkup" }),
            MessageGroupId: "checkup-dlq-test",
            MessageDeduplicationId: dedupId,
          }),
        );

        const received = await sqs.client.send(
          new ReceiveMessageCommand({
            QueueUrl: dlqUrl,
            MaxNumberOfMessages: 1,
            VisibilityTimeout: 30,
          }),
        );
        receiptHandle = received.Messages?.[0]?.ReceiptHandle;
      }

      const detected = await checkup.runFullCheckup();
      const detectedInbox = detected.checks.find((c) => c.name === "INBOX_STUCK_MESSAGES");
      expect(detectedInbox?.status).toBe("warn");
      expect(Number(detectedInbox?.details.staleUnprocessed)).toBeGreaterThanOrEqual(1);

      const detectedDlq = detected.checks.find((c) => c.name === "SQS_DLQ_DEPTH");
      expect(dlqUrl).toBeDefined();
      expect(receiptHandle).toBeDefined();
      expect(detectedDlq?.status).toBe("warn");
      expect(Number(detectedDlq?.details.dlqMessages)).toBeGreaterThanOrEqual(1);
      expect(Number(detectedDlq?.details.inFlightMessages)).toBeGreaterThanOrEqual(1);
    } finally {
      await em.execute(
        `DELETE FROM inbox_messages WHERE consumer_name = ? AND message_id = ?`,
        ["wagering-sqs-consumer", staleMessageId],
      );
      if (dlqUrl && receiptHandle) {
        await sqs.client.send(
          new DeleteMessageCommand({
            QueueUrl: dlqUrl,
            ReceiptHandle: receiptHandle,
          }),
        );
      }
    }
  });

  it("escalates OUTBOX_PUBLISHER_LAG to fail (overallStatus: critical) when an outbox event exhausts max attempts", async () => {
    const db = app.get(DatabaseService);
    const env = loadAppEnv();
    const em = db.getOrm().em.fork();
    const quarantinedEventId = randomUUID();
    const aggregateId = randomUUID();

    try {
      await em.execute(
        `INSERT INTO outbox_messages (id, aggregate_id, event_type, payload, occurred_at, attempts, next_attempt_at, lease_until, published_at)
         VALUES (?, ?, ?, ?::jsonb, NOW(), ?, NULL, NULL, NULL)`,
        [
          quarantinedEventId,
          aggregateId,
          "WalletBalanceChanged",
          JSON.stringify({ eventId: quarantinedEventId }),
          env.OUTBOX_MAX_ATTEMPTS,
        ],
      );

      const report = await checkup.runFullCheckup();
      const outboxCheck = report.checks.find((c) => c.name === "OUTBOX_PUBLISHER_LAG");

      expect(outboxCheck?.status).toBe("fail");
      expect(Number(outboxCheck?.details.quarantinedCount)).toBeGreaterThanOrEqual(1);
      expect(Number(outboxCheck?.details.maxAttempts)).toBeGreaterThanOrEqual(
        env.OUTBOX_MAX_ATTEMPTS,
      );
      expect(report.overallStatus).toBe("critical");
    } finally {
      await em.execute(`DELETE FROM outbox_messages WHERE id = ?`, [quarantinedEventId]);
    }
  });

  // Fica por último no arquivo: grava uma linha FAILED imutável, e o teste de checkup acima
  // exige `failedCount: 0` no banco inteiro.
  it("terminates a PENDING_REFERENCE candidate that keeps failing with a non-transient error as FAILED, without touching balance/ledger or blocking the batch", async () => {
    const db = app.get(DatabaseService);
    const em = db.getOrm().em.fork();

    // Carteira no teto de NUMERIC(20,2): o WIN pendente estoura o saldo ao ser aplicado.
    const playerId = `player-overflow-${randomUUID()}`;
    const wallet = await openWallet.execute({
      playerId,
      initialBalance: { amount: "999999999999999999.99", currency: "BRL" },
      correlationId: "corr-overflow-open",
    });
    const betExtId = `overflow-bet-${randomUUID()}`;
    const winExtId = `overflow-win-${randomUUID()}`;

    const pendingWin = await processWager.execute({
      idempotencyKey: `provider-a:${winExtId}`,
      providerId: "provider-a",
      externalTransactionId: winExtId,
      playerId,
      walletId: wallet.id,
      roundId: "round-overflow",
      gameId: "fortune-chimp",
      kind: WagerTransactionKind.Win,
      money: { amount: "10.00", currency: "BRL" },
      referenceExternalTransactionId: betExtId,
      correlationId: "corr-overflow-win",
      channel: "http",
    });
    expect(pendingWin.status).toBe(WagerTransactionStatus.PendingReference);

    const bet = await processWager.execute({
      idempotencyKey: `provider-a:${betExtId}`,
      providerId: "provider-a",
      externalTransactionId: betExtId,
      playerId,
      walletId: wallet.id,
      roundId: "round-overflow",
      gameId: "fortune-chimp",
      kind: WagerTransactionKind.Bet,
      money: { amount: "1.00", currency: "BRL" },
      correlationId: "corr-overflow-bet",
      channel: "http",
    });
    expect(bet.status).toBe(WagerTransactionStatus.Processed);
    const balanceAfterBet = { amount: "999999999999999998.99", currency: "BRL" };

    const retryState = async (txId: string) => {
      const rows = await em.execute<Array<{ status: string; retry_attempts: number }>>(
        `SELECT status, retry_attempts FROM wager_transactions WHERE id = ?`,
        [txId],
      );
      return rows[0];
    };

    // 1ª passada: a falha conta tentativa e reagenda com backoff, sem virar terminal.
    await resolvePending.executeBatch({
      batchSize: 50,
      leaseSeconds: 30,
      maxAttempts: 2,
      ttlSeconds: 1800,
    });
    expect(await retryState(pendingWin.transactionId)).toEqual({
      status: WagerTransactionStatus.PendingReference,
      retry_attempts: 1,
    });

    // Candidato saudável no mesmo lote da 2ª passada: ROLLBACK que chegou antes da BET.
    const healthyPlayer = `player-healthy-${randomUUID()}`;
    const healthyWallet = await openWallet.execute({
      playerId: healthyPlayer,
      initialBalance: { amount: "100.00", currency: "BRL" },
      correlationId: "corr-healthy-open",
    });
    const healthyBetExtId = `healthy-bet-${randomUUID()}`;
    const healthyRbExtId = `healthy-rb-${randomUUID()}`;
    const healthyRb = await processWager.execute({
      idempotencyKey: `provider-a:${healthyRbExtId}`,
      providerId: "provider-a",
      externalTransactionId: healthyRbExtId,
      playerId: healthyPlayer,
      walletId: healthyWallet.id,
      roundId: "round-healthy",
      gameId: "fortune-chimp",
      kind: WagerTransactionKind.Rollback,
      money: { amount: "30.00", currency: "BRL" },
      referenceExternalTransactionId: healthyBetExtId,
      correlationId: "corr-healthy-rb",
      channel: "http",
    });
    expect(healthyRb.status).toBe(WagerTransactionStatus.PendingReference);
    await processWager.execute({
      idempotencyKey: `provider-a:${healthyBetExtId}`,
      providerId: "provider-a",
      externalTransactionId: healthyBetExtId,
      playerId: healthyPlayer,
      walletId: healthyWallet.id,
      roundId: "round-healthy",
      gameId: "fortune-chimp",
      kind: WagerTransactionKind.Bet,
      money: { amount: "30.00", currency: "BRL" },
      correlationId: "corr-healthy-bet",
      channel: "http",
    });

    // Antecipa o backoff do candidato que falha para ele entrar no mesmo lote.
    await em.execute(
      `UPDATE wager_transactions SET next_attempt_at = NOW() - INTERVAL '1 second' WHERE id = ?`,
      [pendingWin.transactionId],
    );

    // 2ª passada: tentativas esgotadas -> FAILED(PERMANENT_INFRASTRUCTURE_FAILURE).
    const secondRun = await resolvePending.executeBatch({
      batchSize: 50,
      leaseSeconds: 30,
      maxAttempts: 2,
      ttlSeconds: 1800,
    });
    expect(secondRun.failed).toBeGreaterThanOrEqual(1);
    expect(secondRun.resolvedProcessed).toBeGreaterThanOrEqual(1);

    const failedWin = await getTx.getById(pendingWin.transactionId);
    expect(failedWin.status).toBe(WagerTransactionStatus.Failed);
    expect(failedWin.failureCode).toBe(FailureCode.PermanentInfrastructureFailure);

    const failedEvents = await em.execute<Array<{ event_type: string }>>(
      `SELECT event_type FROM outbox_messages
        WHERE aggregate_id = ? AND payload->'data'->>'transactionId' = ?`,
      [wallet.id, pendingWin.transactionId],
    );
    expect(failedEvents.map((e) => e.event_type)).toContain("WagerTransactionFailed");

    // Saldo e ledger intactos: apenas OPENING + BET.
    const overflowRec = await reconcileWallet.execute(wallet.id);
    expect(overflowRec.consistent).toBe(true);
    expect(overflowRec.storedBalance).toEqual(balanceAfterBet);
    expect(overflowRec.checkedEntries).toBe(2);

    // O restante do lote seguiu normalmente.
    const resolvedHealthy = await getTx.getById(healthyRb.transactionId);
    expect(resolvedHealthy.status).toBe(WagerTransactionStatus.Processed);
    const healthyRec = await reconcileWallet.execute(healthyWallet.id);
    expect(healthyRec.storedBalance).toEqual({ amount: "100.00", currency: "BRL" });

    // Terminal: novas passadas não voltam a reivindicá-lo.
    await resolvePending.executeBatch({
      batchSize: 50,
      leaseSeconds: 30,
      maxAttempts: 2,
      ttlSeconds: 1800,
    });
    expect((await getTx.getById(pendingWin.transactionId)).status).toBe(
      WagerTransactionStatus.Failed,
    );
  });
});
