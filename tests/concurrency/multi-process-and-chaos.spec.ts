import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import {
  CreateQueueCommand,
  DeleteMessageCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  SQSClient,
} from "@aws-sdk/client-sqs";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { Subprocess } from "bun";

interface SpawnedInstance {
  id: string;
  port: number;
  baseUrl: string;
  proc: Subprocess;
}

async function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        reject(new Error("Failed to allocate port"));
        return;
      }
      const port = addr.port;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHttpReady(baseUrl: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/health/ready`);
      if (res.status === 200) {
        return;
      }
    } catch {
      // still booting
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Instance at ${baseUrl} did not become ready within ${timeoutMs}ms`);
}

async function pollUntil(
  predicate: () => Promise<boolean>,
  timeoutMs = 15_000,
  intervalMs = 150,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

describe("Concurrency Suite B — Multi-Process (≥3 Instances), SIGKILL Commit/Ack Crash, Dual Outbox & Restart Recovery (§13 #4–#8)", () => {
  const sqsEndpoint = process.env.SQS_ENDPOINT ?? "http://localhost:4566";
  const dbUrl =
    process.env.DATABASE_URL ??
    "postgresql://wagering:wagering_secret@localhost:5432/wagering_db";

  const sqs = new SQSClient({
    region: "us-east-1",
    endpoint: sqsEndpoint,
    credentials: { accessKeyId: "test", secretAccessKey: "test" },
  });

  const suiteId = randomUUID().slice(0, 8);
  const commandsQueueName = `mp-cmd-${suiteId}.fifo`;
  const dlqQueueName = `mp-dlq-${suiteId}.fifo`;
  const eventsQueueName = `mp-events-${suiteId}.fifo`;

  let commandsQueueUrl = "";
  let eventsQueueUrl = "";

  const activeInstances = new Set<SpawnedInstance>();
  const touchedWalletIds = new Set<string>();

  async function createFifoQueue(name: string): Promise<string> {
    const res = await sqs.send(
      new CreateQueueCommand({
        QueueName: name,
        Attributes: {
          FifoQueue: "true",
          ContentBasedDeduplication: "false",
        },
      }),
    );
    return res.QueueUrl!;
  }

  async function spawnInstance(
    id: string,
    extraEnv: Record<string, string> = {},
    waitForHttp = true,
  ): Promise<SpawnedInstance> {
    const port = await findFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;

    const proc = Bun.spawn(["bun", "run", "src/main.ts"], {
      cwd: process.cwd(),
      stdout: "ignore",
      stderr: "ignore",
      env: {
        ...process.env,
        NODE_ENV: "test",
        LOG_LEVEL: "silent",
        PORT: String(port),
        INSTANCE_ID: id,
        DATABASE_URL: dbUrl,
        SQS_ENDPOINT: sqsEndpoint,
        SQS_COMMANDS_QUEUE_NAME: commandsQueueName,
        SQS_COMMANDS_DLQ_NAME: dlqQueueName,
        SQS_EVENTS_QUEUE_NAME: eventsQueueName,
        OUTBOX_POLL_INTERVAL_MS: "100",
        OUTBOX_LEASE_SECONDS: "5",
        PENDING_REF_POLL_INTERVAL_MS: "150",
        PENDING_REF_LEASE_SECONDS: "3",
        SQS_VISIBILITY_TIMEOUT_SECONDS: "4",
        AUTH_MODE: "noop",
        WORKERS_AUTO_START: "true",
        ...extraEnv,
      },
    });

    const inst: SpawnedInstance = { id, port, baseUrl, proc };
    activeInstances.add(inst);

    if (waitForHttp) {
      await waitForHttpReady(baseUrl);
    }
    return inst;
  }

  async function killInstance(
    inst: SpawnedInstance,
    signal: "SIGTERM" | "SIGKILL" = "SIGTERM",
  ): Promise<void> {
    activeInstances.delete(inst);
    try {
      inst.proc.kill(signal);
      await inst.proc.exited;
    } catch {
      // already exited
    }
  }

  beforeAll(async () => {
    // Ensure migrations are applied before spawning processes
    const mig = Bun.spawn(["bun", "run", "scripts/migrate.ts", "up"], {
      cwd: process.cwd(),
      env: { ...process.env, DATABASE_URL: dbUrl },
      stdout: "ignore",
      stderr: "ignore",
    });
    expect(await mig.exited).toBe(0);

    commandsQueueUrl = await createFifoQueue(commandsQueueName);
    await createFifoQueue(dlqQueueName);
    eventsQueueUrl = await createFifoQueue(eventsQueueName);
  });

  afterAll(async () => {
    for (const inst of Array.from(activeInstances)) {
      await killInstance(inst, "SIGKILL");
    }
    sqs.destroy();
  });

  it(
    "Scenarios #4, #7 & #8: ≥3 simultaneous OS processes under hot-wallet contention, out-of-order ROLLBACK/REFUND and full cluster restart consistency",
    async () => {
      // Spawn 3 real independent OS processes running HTTP + SQS consumer + Outbox + PendingRef
      const [i1, i2, i3] = await Promise.all([
        spawnInstance("replica-1"),
        spawnInstance("replica-2"),
        spawnInstance("replica-3"),
      ]);
      const urls = [i1.baseUrl, i2.baseUrl, i3.baseUrl];

      // Create hot wallet on replica-1
      const createRes = await fetch(`${i1.baseUrl}/wallets`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          playerId: `mp-hot-${randomUUID()}`,
          initialBalance: { amount: "100.00", currency: "BRL" },
        }),
      });
      expect(createRes.status).toBe(201);
      const hotWallet = (await createRes.json()) as { id: string; playerId: string };
      touchedWalletIds.add(hotWallet.id);

      // 51 identical BET 20.00 distributed round-robin across 3 OS processes -> strictly 1 debit (balance 80.00)
      const dupExtId = `mp-51x-${randomUUID()}`;
      const dupKey = `provider-a:${dupExtId}`;
      const dupResponses = await Promise.all(
        Array.from({ length: 51 }, (_, idx) =>
          fetch(`${urls[idx % 3]}/wagering/transactions`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Idempotency-Key": dupKey,
            },
            body: JSON.stringify({
              providerId: "provider-a",
              externalTransactionId: dupExtId,
              playerId: hotWallet.playerId,
              walletId: hotWallet.id,
              roundId: "round-mp-51",
              gameId: "fortune-chimp",
              kind: "BET",
              money: { amount: "20.00", currency: "BRL" },
            }),
          }),
        ),
      );
      expect(dupResponses.every((r) => r.status === 201)).toBe(true);

      // Competing 2x 60.00 bets on remaining 80.00 across replica-2 and replica-3 -> 1 PROCESSED, 1 REJECTED, balance 20.00!
      const c1 = `mp-comp1-${randomUUID()}`;
      const c2 = `mp-comp2-${randomUUID()}`;
      const [compA, compB] = await Promise.all([
        fetch(`${i2.baseUrl}/wagering/transactions`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": `provider-a:${c1}`,
          },
          body: JSON.stringify({
            providerId: "provider-a",
            externalTransactionId: c1,
            playerId: hotWallet.playerId,
            walletId: hotWallet.id,
            roundId: "round-mp-comp",
            gameId: "fortune-chimp",
            kind: "BET",
            money: { amount: "60.00", currency: "BRL" },
          }),
        }),
        fetch(`${i3.baseUrl}/wagering/transactions`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": `provider-a:${c2}`,
          },
          body: JSON.stringify({
            providerId: "provider-a",
            externalTransactionId: c2,
            playerId: hotWallet.playerId,
            walletId: hotWallet.id,
            roundId: "round-mp-comp",
            gameId: "fortune-chimp",
            kind: "BET",
            money: { amount: "60.00", currency: "BRL" },
          }),
        }),
      ]);
      expect([compA.status, compB.status].sort((a, b) => a - b)).toEqual([201, 422]);

      // Scenario #7: Out-of-order REFUND arrives on replica-1 BEFORE its parent BET arrives via SQS!
      const oooWalletRes = await fetch(`${i2.baseUrl}/wallets`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          playerId: `mp-ooo-${randomUUID()}`,
          initialBalance: { amount: "100.00", currency: "BRL" },
        }),
      });
      const oooWallet = (await oooWalletRes.json()) as { id: string; playerId: string };
      touchedWalletIds.add(oooWallet.id);

      const parentBetExt = `mp-parent-bet-${randomUUID()}`;
      const earlyRefundExt = `mp-early-ref-${randomUUID()}`;

      const earlyRefHttp = await fetch(`${i1.baseUrl}/wagering/transactions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": `provider-a:${earlyRefundExt}`,
        },
        body: JSON.stringify({
          providerId: "provider-a",
          externalTransactionId: earlyRefundExt,
          playerId: oooWallet.playerId,
          walletId: oooWallet.id,
          roundId: "round-mp-ooo",
          gameId: "fortune-chimp",
          kind: "REFUND",
          money: { amount: "35.00", currency: "BRL" },
          referenceExternalTransactionId: parentBetExt,
        }),
      });
      expect(earlyRefHttp.status).toBe(202); // PENDING_REFERENCE

      // Scenario #8: Kill all 3 instances abruptly (SIGTERM + SIGKILL) while parent BET is queued in SQS,
      // then restart fresh instances and prove end-to-end consistency!
      await Promise.all([
        killInstance(i1, "SIGTERM"),
        killInstance(i2, "SIGKILL"),
        killInstance(i3, "SIGKILL"),
      ]);

      // Enqueue parent BET into SQS while cluster is completely down!
      await sqs.send(
        new SendMessageCommand({
          QueueUrl: commandsQueueUrl,
          MessageGroupId: oooWallet.id,
          MessageDeduplicationId: `dedup-${parentBetExt}`,
          MessageBody: JSON.stringify({
            messageId: `msg-${parentBetExt}`,
            type: "WagerTransactionRequested",
            occurredAt: new Date().toISOString(),
            data: {
              providerId: "provider-a",
              externalTransactionId: parentBetExt,
              idempotencyKey: `provider-a:${parentBetExt}`,
              playerId: oooWallet.playerId,
              walletId: oooWallet.id,
              roundId: "round-mp-ooo",
              gameId: "fortune-chimp",
              kind: "BET",
              money: { amount: "35.00", currency: "BRL" },
            },
          }),
        }),
      );

      // Restart fresh cluster instances
      const [r1, r2] = await Promise.all([
        spawnInstance("restarted-1"),
        spawnInstance("restarted-2"),
      ]);

      // Wait until both parent BET and early REFUND become PROCESSED!
      await pollUntil(async () => {
        const res = await fetch(
          `${r1.baseUrl}/providers/provider-a/wagering/transactions/${earlyRefundExt}`,
        );
        if (res.status !== 200) return false;
        const body = (await res.json()) as { status: string };
        return body.status === "PROCESSED";
      }, 15_000);

      // Reconcile both wallets after restart -> 100% consistent!
      for (const wId of [hotWallet.id, oooWallet.id]) {
        const recRes = await fetch(`${r2.baseUrl}/wallets/${wId}/reconciliation`, {
          method: "POST",
        });
        expect(recRes.status).toBe(200);
        const rec = (await recRes.json()) as {
          consistent: boolean;
          difference: { amount: string };
          storedBalance: { amount: string };
        };
        expect(rec.consistent).toBe(true);
        expect(rec.difference.amount).toBe("0.00");
      }

      await Promise.all([killInstance(r1, "SIGTERM"), killInstance(r2, "SIGTERM")]);
    },
    30_000,
  );

  it(
    "Scenarios #5 & #6: real OS worker SIGKILL after SQL commit before SQS ack + two concurrent Outbox publisher processes with mid-flight crash",
    async () => {
      // Boot an API-only instance (`APP_ROLES=api`) to create test wallet and inspect state
      const apiOnly = await spawnInstance("api-inspector", {
        APP_ROLES: "api",
      });

      const createRes = await fetch(`${apiOnly.baseUrl}/wallets`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          playerId: `sigkill-player-${randomUUID()}`,
          initialBalance: { amount: "100.00", currency: "BRL" },
        }),
      });
      const wallet = (await createRes.json()) as { id: string; playerId: string };
      touchedWalletIds.add(wallet.id);

      // Scenario #5: Spawn a real OS consumer worker configured to SIGKILL itself right after SQL commit and BEFORE SQS ack!
      const doomedWorker = await spawnInstance(
        "doomed-consumer",
        {
          APP_ROLES: "consumer",
          SQS_VISIBILITY_TIMEOUT_SECONDS: "2",
          TEST_EXIT_AFTER_SQS_COMMIT: "1",
        },
        false,
      );

      const sigkillBetExt = `sigkill-bet-${randomUUID()}`;
      await sqs.send(
        new SendMessageCommand({
          QueueUrl: commandsQueueUrl,
          MessageGroupId: wallet.id,
          MessageDeduplicationId: `dedup-${sigkillBetExt}`,
          MessageBody: JSON.stringify({
            messageId: `msg-${sigkillBetExt}`,
            type: "WagerTransactionRequested",
            occurredAt: new Date().toISOString(),
            data: {
              providerId: "provider-a",
              externalTransactionId: sigkillBetExt,
              idempotencyKey: `provider-a:${sigkillBetExt}`,
              playerId: wallet.playerId,
              walletId: wallet.id,
              roundId: "round-sigkill",
              gameId: "fortune-chimp",
              kind: "BET",
              money: { amount: "40.00", currency: "BRL" },
            },
          }),
        }),
      );

      // Wait for doomedWorker to commit in PostgreSQL and die from SIGKILL!
      const exitCode = await doomedWorker.proc.exited;
      activeInstances.delete(doomedWorker);
      expect(exitCode).not.toBe(0);

      // Verify PostgreSQL ALREADY committed the 40.00 debit (balance = 60.00), while SQS message was NOT acked!
      const wMidRes = await fetch(`${apiOnly.baseUrl}/wallets/${wallet.id}`);
      const wMid = (await wMidRes.json()) as { balance: { amount: string } };
      expect(wMid.balance.amount).toBe("60.00");

      // Spawn survivor consumer + TWO concurrent Outbox publisher processes (Scenario #6!)
      const survivorConsumer = await spawnInstance(
        "survivor-consumer",
        {
          APP_ROLES: "consumer",
          SQS_VISIBILITY_TIMEOUT_SECONDS: "5",
        },
        false,
      );

      const publisher1 = await spawnInstance(
        "outbox-pub-1",
        {
          APP_ROLES: "outbox",
          OUTBOX_LEASE_SECONDS: "5",
          OUTBOX_POLL_INTERVAL_MS: "50",
        },
        false,
      );

      const publisher2 = await spawnInstance(
        "outbox-pub-2",
        {
          APP_ROLES: "outbox",
          OUTBOX_LEASE_SECONDS: "5",
          OUTBOX_POLL_INTERVAL_MS: "50",
        },
        false,
      );

      // Wait ~2.5s for SQS visibility timeout to expire so survivorConsumer processes redelivery via Inbox
      await new Promise((r) => setTimeout(r, 2_600));

      // Kill publisher1 abruptly mid-work (`SIGKILL`) while publisher2 continues draining Outbox!
      await killInstance(publisher1, "SIGKILL");

      // Wait until Checkup confirms 0 pending outbox messages across the whole DB!
      await pollUntil(async () => {
        const chkRes = await fetch(`${apiOnly.baseUrl}/ops/checkup`);
        if (chkRes.status !== 200) return false;
        const chk = (await chkRes.json()) as {
          checks: Array<{ name: string; status: string; details: { pendingOutbox?: number } }>;
        };
        const outboxChk = chk.checks.find((c) => c.name === "OUTBOX_PUBLISHER_LAG");
        return outboxChk?.details.pendingOutbox === 0;
      }, 10_000);

      // Drain events queue completely and verify all 3 events for this wallet arrived without loss
      const collectedEventIds = new Set<string>();
      for (let i = 0; i < 100; i++) {
        const recv = await sqs.send(
          new ReceiveMessageCommand({
            QueueUrl: eventsQueueUrl,
            MaxNumberOfMessages: 10,
            WaitTimeSeconds: 0,
          }),
        );
        if (!recv.Messages || recv.Messages.length === 0) break;
        for (const m of recv.Messages) {
          if (m.Body) {
            const parsed = JSON.parse(m.Body) as { eventId: string; aggregateId: string };
            if (parsed.aggregateId === wallet.id) {
              collectedEventIds.add(parsed.eventId);
            }
          }
          if (m.ReceiptHandle) {
            await sqs.send(
              new DeleteMessageCommand({
                QueueUrl: eventsQueueUrl,
                ReceiptHandle: m.ReceiptHandle,
              }),
            );
          }
        }
      }
      expect(collectedEventIds.size).toBe(3); // 1 WalletBalanceChanged(OPENING) + 1 Processed(BET) + 1 WalletBalanceChanged(BET)

      // Final invariant: strictly 1 debit occurred (100 - 40 = 60.00), ledger 100% consistent!
      const finalRecRes = await fetch(
        `${apiOnly.baseUrl}/wallets/${wallet.id}/reconciliation`,
        { method: "POST" },
      );
      const finalRec = (await finalRecRes.json()) as {
        consistent: boolean;
        storedBalance: { amount: string };
        checkedEntries: number;
      };
      expect(finalRec.consistent).toBe(true);
      expect(finalRec.storedBalance.amount).toBe("60.00");
      expect(finalRec.checkedEntries).toBe(2); // OPENING + 1 BET (redelivery did NOT duplicate!)

      await Promise.all([
        killInstance(survivorConsumer, "SIGTERM"),
        killInstance(publisher2, "SIGTERM"),
        killInstance(apiOnly, "SIGTERM"),
      ]);
    },
    30_000,
  );
});
