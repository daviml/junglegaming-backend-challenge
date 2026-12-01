import { randomUUID } from "node:crypto";
import { cpus, freemem, platform, release, totalmem } from "node:os";
import { GetQueueUrlCommand, SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";

/**
 * Runner reprodutível de Teste de Carga e Contenção (`bun run test:load`, §14 Diferenciais).
 *
 * Executa contra o cluster Docker Compose ativo (`http://localhost:8080`, Nginx -> 3 réplicas)
 * em 4 fases científicas:
 *   1. Carteiras distribuídas (40 wallets, 32 workers concorrentes, 1.200 transações mistas HTTP)
 *   2. Única Hot Wallet sob alta contenção (1 wallet, 32 workers concorrentes, 400 transações HTTP)
 *   3. Ingestão assíncrona SQS FIFO + drenagem Outbox (200 comandos em 20 wallets)
 *   4. Reconciliação contábil global (100% das carteiras verificadas + `/ops/checkup`)
 */

const BASE_URL = process.env.LOAD_TEST_URL ?? "http://localhost:8080";
const SQS_ENDPOINT = process.env.SQS_ENDPOINT ?? "http://localhost:4566";
const COMMANDS_QUEUE = process.env.SQS_COMMANDS_QUEUE_NAME ?? "wager-transactions.fifo";

interface PhaseMetrics {
  name: string;
  totalRequests: number;
  concurrency: number;
  elapsedSeconds: number;
  throughputRps: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
  statusCounts: Record<string, number>;
  unexpectedErrors: number;
}

function percentile(sortedMs: number[], p: number): number {
  if (sortedMs.length === 0) return 0;
  const idx = Math.min(sortedMs.length - 1, Math.ceil((p / 100) * sortedMs.length) - 1);
  return Number((sortedMs[Math.max(0, idx)] ?? 0).toFixed(2));
}

async function runWorkerPool<T>(
  items: T[],
  concurrency: number,
  workerFn: (item: T, index: number) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) break;
      await workerFn(items[idx]!, idx);
    }
  });
  await Promise.all(runners);
}

async function createWallet(initialAmount: string): Promise<{ id: string; playerId: string }> {
  const playerId = `load-player-${randomUUID()}`;
  const res = await fetch(`${BASE_URL}/wallets`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      playerId,
      initialBalance: { amount: initialAmount, currency: "BRL" },
    }),
  });
  if (res.status !== 201) {
    throw new Error(`Failed to create load-test wallet (HTTP ${res.status})`);
  }
  return (await res.json()) as { id: string; playerId: string };
}

async function runHttpPhase(params: {
  name: string;
  totalRequests: number;
  concurrency: number;
  buildRequest: (idx: number) => {
    idempotencyKey: string;
    body: Record<string, unknown>;
    expectedStatuses: Set<number>;
  };
}): Promise<PhaseMetrics> {
  const latenciesMs: number[] = [];
  const statusCounts: Record<string, number> = {};
  let unexpectedErrors = 0;

  const indices = Array.from({ length: params.totalRequests }, (_, i) => i);
  const startedAt = performance.now();

  await runWorkerPool(indices, params.concurrency, async (idx) => {
    const reqSpec = params.buildRequest(idx);
    const t0 = performance.now();
    try {
      const res = await fetch(`${BASE_URL}/wagering/transactions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": reqSpec.idempotencyKey,
        },
        body: JSON.stringify(reqSpec.body),
      });
      // Consume response body to keep HTTP keep-alive sockets healthy
      await res.arrayBuffer();
      const dt = performance.now() - t0;
      latenciesMs.push(dt);

      const codeKey = String(res.status);
      statusCounts[codeKey] = (statusCounts[codeKey] ?? 0) + 1;

      if (!reqSpec.expectedStatuses.has(res.status)) {
        unexpectedErrors += 1;
      }
    } catch {
      const dt = performance.now() - t0;
      latenciesMs.push(dt);
      statusCounts["NETWORK_ERR"] = (statusCounts["NETWORK_ERR"] ?? 0) + 1;
      unexpectedErrors += 1;
    }
  });

  const elapsedSeconds = (performance.now() - startedAt) / 1_000;
  latenciesMs.sort((a, b) => a - b);

  return {
    name: params.name,
    totalRequests: params.totalRequests,
    concurrency: params.concurrency,
    elapsedSeconds: Number(elapsedSeconds.toFixed(3)),
    throughputRps: Number((params.totalRequests / elapsedSeconds).toFixed(2)),
    p50Ms: percentile(latenciesMs, 50),
    p95Ms: percentile(latenciesMs, 95),
    p99Ms: percentile(latenciesMs, 99),
    maxMs: percentile(latenciesMs, 100),
    statusCounts,
    unexpectedErrors,
  };
}

async function main(): Promise<void> {
  // Verify target cluster readiness
  const readyRes = await fetch(`${BASE_URL}/health/ready`);
  if (readyRes.status !== 200) {
    throw new Error(
      `Target stack at ${BASE_URL} is not ready (status ${readyRes.status}). Run 'docker compose up -d --build --wait' first.`,
    );
  }

  const cpuList = cpus();
  const envSummary = {
    os: `${platform()} ${release()}`,
    cpuModel: cpuList[0]?.model ?? "unknown",
    logicalCores: cpuList.length,
    totalRamGb: Number((totalmem() / 1024 ** 3).toFixed(2)),
    freeRamGb: Number((freemem() / 1024 ** 3).toFixed(2)),
    bunVersion: Bun.version,
    targetUrl: BASE_URL,
  };

  console.log("🚀 Starting Distributed Wagering Processor Load & Contention Benchmark...");
  console.log("Environment:", JSON.stringify(envSummary));

  const allLoadWallets: Array<{ id: string; playerId: string }> = [];

  // Warmup
  const warmupWallet = await createWallet("1000.00");
  allLoadWallets.push(warmupWallet);
  for (let i = 0; i < 15; i++) {
    const ext = `warmup-${i}-${randomUUID()}`;
    await fetch(`${BASE_URL}/wagering/transactions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": `provider-load:${ext}`,
      },
      body: JSON.stringify({
        providerId: "provider-load",
        externalTransactionId: ext,
        playerId: warmupWallet.playerId,
        walletId: warmupWallet.id,
        roundId: `r-warm-${i}`,
        gameId: "fortune-chimp",
        kind: "BET",
        money: { amount: "1.00", currency: "BRL" },
      }),
    });
  }

  // Phase 1: Distributed Wallets (40 wallets, 32 VUs, 1,200 transactions)
  const distWallets = await Promise.all(
    Array.from({ length: 40 }, () => createWallet("5000.00")),
  );
  allLoadWallets.push(...distWallets);

  const phase1 = await runHttpPhase({
    name: "Phase 1 — Distributed Wallets (40 wallets, 32 VUs)",
    totalRequests: 1_200,
    concurrency: 32,
    buildRequest: (idx) => {
      const w = distWallets[idx % distWallets.length]!;
      const kind = idx % 5 === 0 ? "WIN" : idx % 7 === 0 ? "LOSS" : "BET";
      const amount = kind === "LOSS" ? "0.00" : kind === "WIN" ? "15.00" : "10.00";
      const ext = `dist-${idx}-${randomUUID()}`;
      return {
        idempotencyKey: `provider-load:${ext}`,
        expectedStatuses: new Set([201]),
        body: {
          providerId: "provider-load",
          externalTransactionId: ext,
          playerId: w.playerId,
          walletId: w.id,
          roundId: `round-dist-${idx}`,
          gameId: "fortune-chimp",
          kind,
          money: { amount, currency: "BRL" },
        },
      };
    },
  });
  console.log("Phase 1 complete:", JSON.stringify(phase1));

  // Phase 2: Single Hot Wallet Contention (1 wallet with 1,500.00 BRL, 32 VUs, 400 competing requests + replays + insufficient funds)
  const hotWallet = await createWallet("1500.00");
  allLoadWallets.push(hotWallet);
  const sharedReplayExt = `hot-shared-${randomUUID()}`;

  const phase2 = await runHttpPhase({
    name: "Phase 2 — Single Hot Wallet Contention (1 wallet, 32 VUs)",
    totalRequests: 400,
    concurrency: 32,
    buildRequest: (idx) => {
      // Every 10th request is an idempotent replay of the exact same transaction!
      if (idx % 10 === 0) {
        return {
          idempotencyKey: `provider-load:${sharedReplayExt}`,
          expectedStatuses: new Set([201]),
          body: {
            providerId: "provider-load",
            externalTransactionId: sharedReplayExt,
            playerId: hotWallet.playerId,
            walletId: hotWallet.id,
            roundId: "round-hot-replay",
            gameId: "fortune-chimp",
            kind: "BET",
            money: { amount: "5.00", currency: "BRL" },
          },
        };
      }

      const ext = `hot-${idx}-${randomUUID()}`;
      const isWin = idx % 6 === 0;
      return {
        idempotencyKey: `provider-load:${ext}`,
        expectedStatuses: new Set([201, 422, 503]),
        body: {
          providerId: "provider-load",
          externalTransactionId: ext,
          playerId: hotWallet.playerId,
          walletId: hotWallet.id,
          roundId: `round-hot-${idx}`,
          gameId: "fortune-chimp",
          kind: isWin ? "WIN" : "BET",
          money: { amount: isWin ? "20.00" : "10.00", currency: "BRL" },
        },
      };
    },
  });
  console.log("Phase 2 complete:", JSON.stringify(phase2));

  // Phase 3: Asynchronous SQS FIFO Ingestion + Outbox Drain (200 commands across 20 wallets)
  const sqsWallets = await Promise.all(
    Array.from({ length: 20 }, () => createWallet("1000.00")),
  );
  allLoadWallets.push(...sqsWallets);

  const sqs = new SQSClient({
    region: "us-east-1",
    endpoint: SQS_ENDPOINT,
    credentials: { accessKeyId: "test", secretAccessKey: "test" },
  });

  let sqsThroughputCmdPerSec = 0;
  let sqsDrainSeconds = 0;
  let peakOutboxLagSeconds = 0;

  try {
    const qUrlRes = await sqs.send(new GetQueueUrlCommand({ QueueName: COMMANDS_QUEUE }));
    const queueUrl = qUrlRes.QueueUrl!;
    const sqsCount = 200;
    const lastTxPerWallet: Array<{ extId: string }> = [];

    const sqsStart = performance.now();
    await runWorkerPool(
      Array.from({ length: sqsCount }, (_, i) => i),
      16,
      async (idx) => {
        const w = sqsWallets[idx % sqsWallets.length]!;
        const ext = `sqs-load-${idx}-${randomUUID()}`;
        if (idx >= sqsCount - 20) {
          lastTxPerWallet.push({ extId: ext });
        }
        await sqs.send(
          new SendMessageCommand({
            QueueUrl: queueUrl,
            MessageGroupId: w.id,
            MessageDeduplicationId: `dedup-${ext}`,
            MessageBody: JSON.stringify({
              messageId: `msg-${ext}`,
              type: "WagerTransactionRequested",
              occurredAt: new Date().toISOString(),
              data: {
                providerId: "provider-load",
                externalTransactionId: ext,
                idempotencyKey: `provider-load:${ext}`,
                playerId: w.playerId,
                walletId: w.id,
                roundId: `round-sqs-load-${idx}`,
                gameId: "fortune-chimp",
                kind: idx % 4 === 0 ? "WIN" : "BET",
                money: { amount: "10.00", currency: "BRL" },
              },
            }),
          }),
        );
      },
    );

    // Wait until all tail transactions are processed AND outbox pending reaches 0
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const chkRes = await fetch(`${BASE_URL}/ops/checkup`);
      const chk = (await chkRes.json()) as {
        checks: Array<{
          name: string;
          details: { pendingOutbox?: number; maxLagSeconds?: number };
        }>;
      };
      const outboxChk = chk.checks.find((c) => c.name === "OUTBOX_PUBLISHER_LAG");
      const lag = outboxChk?.details.maxLagSeconds ?? 0;
      if (lag > peakOutboxLagSeconds) {
        peakOutboxLagSeconds = lag;
      }

      let allTailDone = true;
      for (const tail of lastTxPerWallet) {
        const r = await fetch(
          `${BASE_URL}/providers/provider-load/wagering/transactions/${tail.extId}`,
        );
        if (r.status !== 200) {
          allTailDone = false;
          break;
        }
      }

      if (allTailDone && (outboxChk?.details.pendingOutbox ?? 1) === 0) {
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }

    sqsDrainSeconds = Number(((performance.now() - sqsStart) / 1_000).toFixed(3));
    sqsThroughputCmdPerSec = Number((sqsCount / sqsDrainSeconds).toFixed(2));
  } finally {
    sqs.destroy();
  }

  // Phase 4: Reconcile 100% of load-test wallets + Global System Checkup
  let consistentCount = 0;
  for (const w of allLoadWallets) {
    let recRes = await fetch(`${BASE_URL}/wallets/${w.id}/reconciliation`, {
      method: "POST",
    });
    while (recRes.status === 429) {
      await new Promise((r) => setTimeout(r, 250));
      recRes = await fetch(`${BASE_URL}/wallets/${w.id}/reconciliation`, {
        method: "POST",
      });
    }
    if (recRes.status !== 200) {
      throw new Error(`Reconciliation returned unexpected HTTP ${recRes.status} for wallet ${w.id}`);
    }
    const rec = (await recRes.json()) as { consistent: boolean };
    if (rec.consistent) {
      consistentCount += 1;
    }
  }

  const finalCheckupRes = await fetch(`${BASE_URL}/ops/checkup`);
  const finalCheckup = (await finalCheckupRes.json()) as {
    overallStatus: string;
    checks: unknown[];
  };

  const finalSummary = {
    environment: envSummary,
    httpDistributed: phase1,
    httpHotWallet: phase2,
    sqsAsyncAndOutbox: {
      totalCommands: 200,
      drainSeconds: sqsDrainSeconds,
      throughputCmdPerSec: sqsThroughputCmdPerSec,
      peakOutboxLagSeconds: Number(peakOutboxLagSeconds.toFixed(3)),
    },
    reconciliation: {
      walletsChecked: allLoadWallets.length,
      consistentWallets: consistentCount,
      allConsistent: consistentCount === allLoadWallets.length,
    },
    finalCheckupStatus: finalCheckup.overallStatus,
    finalCheckupChecks: finalCheckup.checks,
  };

  console.log("\n📊 FINAL LOAD TEST SUMMARY:\n" + JSON.stringify(finalSummary, null, 2));

  if (
    phase1.unexpectedErrors > 0 ||
    phase2.unexpectedErrors > 0 ||
    consistentCount !== allLoadWallets.length ||
    finalCheckup.overallStatus === "critical"
  ) {
    process.exit(1);
  }
}

main().catch((err: unknown) => {
  console.error("Load test failed:", err);
  process.exit(1);
});
