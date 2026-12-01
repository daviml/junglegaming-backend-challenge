import { Writable } from "node:stream";
import { describe, expect, it } from "bun:test";
import pino from "pino";
import { CorrelationContext } from "../../src/infrastructure/observability/correlation.context";

describe("Observability Security — Structured JSON Log Redaction & Correlation (§12)", () => {
  it("redacts sensitive headers, tokens and monetary payloads while preserving correlation metadata", () => {
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk, _encoding, callback) {
        lines.push(chunk.toString("utf8"));
        callback();
      },
    });

    const logger = pino(
      {
        level: "info",
        redact: {
          paths: [
            "authorization",
            "headers.authorization",
            "password",
            "secret",
            "token",
            "money",
            "balance",
            "initialBalance",
          ],
          censor: "[REDACTED]",
        },
        mixin() {
          const ctx = CorrelationContext.get();
          return ctx ? { correlationId: ctx.correlationId, providerId: ctx.providerId } : {};
        },
      },
      sink,
    );

    CorrelationContext.run(
      { correlationId: "corr-sec-99", providerId: "provider-a", channel: "http" },
      () => {
        logger.info(
          {
            headers: { authorization: "Bearer super-secret-jwt" },
            token: "raw-secret-token",
            money: { amount: "9999.00", currency: "BRL" },
            balance: { amount: "50000.00", currency: "BRL" },
            transactionId: "tx-123",
          },
          "Processed wagering request",
        );
      },
    );

    expect(lines.length).toBe(1);
    const raw = lines[0]!;
    expect(raw).not.toContain("super-secret-jwt");
    expect(raw).not.toContain("raw-secret-token");
    expect(raw).not.toContain("9999.00");
    expect(raw).not.toContain("50000.00");

    const parsed = JSON.parse(raw) as Record<string, unknown>;
    expect(parsed.correlationId).toBe("corr-sec-99");
    expect(parsed.providerId).toBe("provider-a");
    expect(parsed.transactionId).toBe("tx-123");
    expect(parsed.money).toBe("[REDACTED]");
    expect(parsed.balance).toBe("[REDACTED]");
  });
});
