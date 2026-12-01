import { Injectable } from "@nestjs/common";
import { ObservabilityPort } from "../../application/ports/ports";
import { MetricsService } from "./metrics.service";
import { StructuredLogger } from "./structured-logger.service";

@Injectable()
export class ObservabilityAdapter implements ObservabilityPort {
  public constructor(
    private readonly metrics: MetricsService,
    private readonly logger: StructuredLogger,
  ) {}

  public recordTransaction(params: {
    kind: string;
    status: string;
    channel: "http" | "sqs" | "worker";
    durationSeconds: number;
  }): void {
    this.metrics.transactionsTotal.inc({
      kind: params.kind,
      status: params.status,
      channel: params.channel,
    });
    this.metrics.processingDurationSeconds.observe(
      {
        channel: params.channel,
        kind: params.kind,
        status: params.status,
      },
      params.durationSeconds,
    );
  }

  public recordDuplicate(params: {
    source: "http_idempotency" | "sqs_inbox" | "sqs_idempotency";
    outcome: "replay" | "conflict";
  }): void {
    this.metrics.duplicatesDetectedTotal.inc({
      source: params.source,
      outcome: params.outcome,
    });
  }

  public recordRetry(params: { component: string; reason: string }): void {
    this.metrics.retriesTotal.inc({
      component: params.component,
      reason: params.reason,
    });
  }

  public recordReconciliationDivergence(details: {
    walletId: string;
    storedBalance: string;
    calculatedBalance: string;
    difference: string;
  }): void {
    this.metrics.reconciliationDivergencesTotal.inc();
    this.logger.error("Wallet balance vs ledger divergence detected", {
      walletId: details.walletId,
      consistent: false,
    });
  }

  public setOutboxLagSeconds(lagSeconds: number): void {
    this.metrics.outboxLagSeconds.set(lagSeconds);
  }

  public info(msg: string, bindings?: Record<string, unknown>): void {
    this.logger.info(msg, bindings);
  }

  public warn(msg: string, bindings?: Record<string, unknown>): void {
    this.logger.warn(msg, bindings);
  }

  public error(msg: string, bindings?: Record<string, unknown>): void {
    this.logger.error(msg, bindings);
  }
}
