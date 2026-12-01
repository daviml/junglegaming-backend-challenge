import "reflect-metadata";
import type { AddressInfo } from "node:net";
import { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { AppModule } from "../../src/app.module";
import { StructuredLogger } from "../../src/infrastructure/observability/structured-logger.service";

describe("Integration — NestJS Bootstrap, Health Checks & Observability (Real PostgreSQL + SQS)", () => {
  let app: NestExpressApplication;
  let baseUrl: string;

  beforeAll(async () => {
    process.env.LOG_LEVEL = "silent";
    app = await NestFactory.create<NestExpressApplication>(AppModule, {
      logger: new StructuredLogger(),
    });
    app.enableShutdownHooks();
    await app.listen(0, "127.0.0.1");
    const address = app.getHttpServer().address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  it("responds 200 on GET /health/live and propagates X-Correlation-Id", async () => {
    const res = await fetch(`${baseUrl}/health/live`, {
      headers: { "X-Correlation-Id": "test-corr-123" },
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("x-correlation-id")).toBe("test-corr-123");
    const body = (await res.json()) as { status: string };
    expect(body.status).toBe("ok");
  });

  it("responds 200 ready on GET /health/ready probing real PostgreSQL 17 and MiniStack SQS", async () => {
    const res = await fetch(`${baseUrl}/health/ready`);
    expect(res.status).toBe(200);

    const body = (await res.json()) as {
      status: string;
      checks: { postgres: string; sqs: string };
    };

    expect(body.status).toBe("ready");
    expect(body.checks).toEqual({
      postgres: "up",
      sqs: "up",
    });
  });

  it("exposes required Prometheus metrics on GET /metrics (§12)", async () => {
    const res = await fetch(`${baseUrl}/metrics`);
    expect(res.status).toBe(200);

    const text = await res.text();
    expect(text).toContain("wagering_transactions_total");
    expect(text).toContain("wagering_duplicates_detected_total");
    expect(text).toContain("wagering_retries_total");
    expect(text).toContain("wagering_dlq_messages_total");
    expect(text).toContain("wagering_lock_conflicts_total");
    expect(text).toContain("wagering_outbox_lag_seconds");
    expect(text).toContain("wagering_processing_duration_seconds");
  });
});
