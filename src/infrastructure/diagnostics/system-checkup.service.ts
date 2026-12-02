import { GetQueueAttributesCommand, GetQueueUrlCommand } from "@aws-sdk/client-sqs";
import { Injectable } from "@nestjs/common";
import { loadAppEnv } from "../config/env.config";
import { SqsService } from "../messaging/sqs.service";
import { MetricsService } from "../observability/metrics.service";
import { StructuredLogger } from "../observability/structured-logger.service";
import { DatabaseService } from "../persistence/database.service";

export interface CheckupItemResult {
  name: string;
  status: "pass" | "warn" | "fail";
  details: Record<string, unknown>;
}

export interface SystemCheckupReport {
  overallStatus: "healthy" | "degraded" | "critical";
  checkedAt: string;
  durationMs: number;
  checks: CheckupItemResult[];
}

/**
 * Motor contínuo de verificação de invariantes financeiras e saúde operacional.
 * Verifica paridade global `wallets.balance == Σ(ledger)`, continuidade encadeada de versões,
 * transações presas em `PENDING_REFERENCE`, lag da Transactional Outbox e profundidade da DLQ.
 */
@Injectable()
export class SystemCheckupService {
  public constructor(
    private readonly database: DatabaseService,
    private readonly sqs: SqsService,
    private readonly metrics: MetricsService,
    private readonly logger: StructuredLogger,
  ) {}

  public async runFullCheckup(): Promise<SystemCheckupReport> {
    const startedAt = performance.now();
    const env = loadAppEnv();
    const checks: CheckupItemResult[] = [];

    // Checks SQL #1–#4 rodam num único snapshot MVCC (REPEATABLE READ READ ONLY), evitando
    // falsos positivos quando apostas comitam entre as queries. Não bloqueia escritas.
    await this.database.getOrm().em.fork().transactional(async (txEm) => {
      await txEm.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
      await txEm.execute(`SET LOCAL statement_timeout = '${env.DB_STATEMENT_TIMEOUT_MS}ms'`);

      // 1. Global Wallet vs Ledger Balance Parity
      const parityRows = await txEm.execute<Array<{ divergent_count: string; total_wallets: string }>>(
        `WITH ledger_totals AS (
           SELECT wallet_id,
                  COALESCE(SUM(CASE WHEN direction = 'CREDIT' THEN amount ELSE -amount END), 0::numeric(20,2)) AS net_amount
             FROM wallet_ledger_entries
            GROUP BY wallet_id
         )
         SELECT COUNT(*) FILTER (WHERE w.balance <> COALESCE(lt.net_amount, 0::numeric(20,2)))::text AS divergent_count,
                COUNT(*)::text AS total_wallets
           FROM wallets w
           LEFT JOIN ledger_totals lt ON lt.wallet_id = w.id`,
      );
      const divergentWallets = Number(parityRows[0]?.divergent_count ?? "0");
      const totalWallets = Number(parityRows[0]?.total_wallets ?? "0");

      if (divergentWallets > 0) {
        this.metrics.reconciliationDivergencesTotal.inc(divergentWallets);
        this.logger.error("CRITICAL: Wallet vs Ledger parity divergence detected in checkup", {
          divergentWallets,
        });
      }

      checks.push({
        name: "WALLET_LEDGER_PARITY",
        status: divergentWallets === 0 ? "pass" : "fail",
        details: { totalWallets, divergentWallets },
      });

      // 2. Ledger Chain Continuity (balance_before == prev.balance_after)
      const chainRows = await txEm.execute<Array<{ broken_links: string }>>(
        `WITH ordered AS (
           SELECT wallet_id,
                  wallet_version,
                  balance_before,
                  balance_after,
                  LAG(balance_after) OVER (PARTITION BY wallet_id ORDER BY wallet_version ASC) AS prev_after,
                  LAG(wallet_version) OVER (PARTITION BY wallet_id ORDER BY wallet_version ASC) AS prev_version
             FROM wallet_ledger_entries
         )
         SELECT COUNT(*) FILTER (
           WHERE (prev_after IS NULL AND balance_before <> 0)
              OR (prev_after IS NOT NULL AND (balance_before <> prev_after OR wallet_version <> prev_version + 1))
         )::text AS broken_links
         FROM ordered`,
      );
      const brokenLinks = Number(chainRows[0]?.broken_links ?? "0");
      checks.push({
        name: "LEDGER_CHAIN_CONTINUITY",
        status: brokenLinks === 0 ? "pass" : "fail",
        details: { brokenLinks },
      });

      // 3. Expired PENDING_REFERENCE transactions
      const stuckRows = await txEm.execute<Array<{ expired_count: string; active_pending_count: string }>>(
        `SELECT COUNT(*) FILTER (WHERE EXTRACT(EPOCH FROM (NOW() - created_at)) > ?)::text AS expired_count,
                COUNT(*)::text AS active_pending_count
           FROM wager_transactions
          WHERE status = 'PENDING_REFERENCE'`,
        [env.PENDING_REF_TTL_SECONDS],
      );
      const expiredPending = Number(stuckRows[0]?.expired_count ?? "0");
      const activePending = Number(stuckRows[0]?.active_pending_count ?? "0");
      checks.push({
        name: "PENDING_REFERENCE_SLA",
        status: expiredPending === 0 ? "pass" : "warn",
        details: { activePending, expiredPending, ttlSeconds: env.PENDING_REF_TTL_SECONDS },
      });

      // 4. Outbox Lag & Pending Event Count
      const outboxRows = await txEm.execute<Array<{ pending_count: string; max_lag_seconds: string }>>(
        `SELECT COUNT(*)::text AS pending_count,
                COALESCE(MAX(EXTRACT(EPOCH FROM (NOW() - occurred_at))), 0)::text AS max_lag_seconds
           FROM outbox_messages
          WHERE published_at IS NULL`,
      );
      const pendingOutbox = Number(outboxRows[0]?.pending_count ?? "0");
      const maxLagSeconds = Math.max(0, Number(outboxRows[0]?.max_lag_seconds ?? "0"));
      this.metrics.outboxLagSeconds.set(maxLagSeconds);

      checks.push({
        name: "OUTBOX_PUBLISHER_LAG",
        status: maxLagSeconds < 30 ? "pass" : "warn",
        details: { pendingOutbox, maxLagSeconds: Number(maxLagSeconds.toFixed(3)) },
      });
    });

    // SQS fica FORA da transação para não segurar conexão do pool durante I/O HTTP.

    // 5. SQS Dead Letter Queue Depth
    let dlqMessages = 0;
    let dlqReachable = true;
    try {
      const dlqUrlRes = await this.sqs.client.send(
        new GetQueueUrlCommand({ QueueName: env.SQS_COMMANDS_DLQ_NAME }),
      );
      if (dlqUrlRes.QueueUrl) {
        const attrs = await this.sqs.client.send(
          new GetQueueAttributesCommand({
            QueueUrl: dlqUrlRes.QueueUrl,
            AttributeNames: ["ApproximateNumberOfMessages"],
          }),
        );
        dlqMessages = Number(attrs.Attributes?.ApproximateNumberOfMessages ?? "0");
      }
    } catch {
      dlqReachable = false;
    }

    checks.push({
      name: "SQS_DLQ_DEPTH",
      status: !dlqReachable || dlqMessages > 0 ? "warn" : "pass",
      details: { dlqReachable, dlqMessages, queueName: env.SQS_COMMANDS_DLQ_NAME },
    });

    const hasFail = checks.some((c) => c.status === "fail");
    const hasWarn = checks.some((c) => c.status === "warn");

    return {
      overallStatus: hasFail ? "critical" : hasWarn ? "degraded" : "healthy",
      checkedAt: new Date().toISOString(),
      durationMs: Math.round(performance.now() - startedAt),
      checks,
    };
  }
}
