import { Injectable } from "@nestjs/common";
import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from "prom-client";

/**
 * Métricas Prometheus obrigatórias (§12):
 * - transações por status e tipo
 * - duplicatas/replays detectados
 * - retries transitórios
 * - mensagens enviadas à DLQ
 * - conflitos de lock
 * - outbox lag
 * - latência de processamento
 * - divergências de reconciliação (§9)
 */
@Injectable()
export class MetricsService {
  public readonly registry: Registry;

  public readonly transactionsTotal: Counter<"kind" | "status" | "channel">;
  public readonly duplicatesDetectedTotal: Counter<"source" | "outcome">;
  public readonly retriesTotal: Counter<"component" | "reason">;
  public readonly dlqMessagesTotal: Counter<"queue" | "reason">;
  public readonly lockConflictsTotal: Counter<"operation">;
  public readonly reconciliationDivergencesTotal: Counter;
  public readonly outboxLagSeconds: Gauge;
  public readonly processingDurationSeconds: Histogram<"channel" | "kind" | "status">;

  public constructor() {
    this.registry = new Registry();
    collectDefaultMetrics({ register: this.registry, prefix: "wagering_" });

    this.transactionsTotal = new Counter({
      name: "wagering_transactions_total",
      help: "Total wagering transactions processed partitioned by kind, final status and channel",
      labelNames: ["kind", "status", "channel"],
      registers: [this.registry],
    });

    this.duplicatesDetectedTotal = new Counter({
      name: "wagering_duplicates_detected_total",
      help: "Total duplicate requests/messages detected via Idempotency-Key or Inbox",
      labelNames: ["source", "outcome"],
      registers: [this.registry],
    });

    this.retriesTotal = new Counter({
      name: "wagering_retries_total",
      help: "Total retries scheduled across SQS consumer, outbox publisher and pending-reference worker",
      labelNames: ["component", "reason"],
      registers: [this.registry],
    });

    this.dlqMessagesTotal = new Counter({
      name: "wagering_dlq_messages_total",
      help: "Total messages routed to Dead Letter Queue",
      labelNames: ["queue", "reason"],
      registers: [this.registry],
    });

    this.lockConflictsTotal = new Counter({
      name: "wagering_lock_conflicts_total",
      help: "Total database lock timeouts or serialization conflicts encountered",
      labelNames: ["operation"],
      registers: [this.registry],
    });

    this.reconciliationDivergencesTotal = new Counter({
      name: "wagering_reconciliation_divergences_total",
      help: "Total wallet balance vs ledger divergences detected during reconciliation or checkup",
      registers: [this.registry],
    });

    this.outboxLagSeconds = new Gauge({
      name: "wagering_outbox_lag_seconds",
      help: "Age in seconds of the oldest unpublished message in outbox_messages",
      registers: [this.registry],
    });

    this.processingDurationSeconds = new Histogram({
      name: "wagering_processing_duration_seconds",
      help: "End-to-end processing latency of wagering commands in seconds",
      labelNames: ["channel", "kind", "status"],
      buckets: [0.002, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
      registers: [this.registry],
    });
  }

  public async renderPrometheusMetrics(): Promise<string> {
    return this.registry.metrics();
  }

  public get contentType(): string {
    return this.registry.contentType;
  }
}
