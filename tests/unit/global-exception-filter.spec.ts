import { describe, expect, it } from "bun:test";
import type { ArgumentsHost } from "@nestjs/common";
import { InvalidTransactionStateError } from "../../src/domain";
import { StructuredLogger } from "../../src/infrastructure/observability/structured-logger.service";
import { GlobalExceptionFilter } from "../../src/presentation/http/filters/global-exception.filter";

function fakeHttp(requestHeaders: Record<string, string> = {}) {
  const headers = new Map<string, string>();
  const captured: { status?: number; body?: Record<string, unknown> } = {};
  const res = {
    headersSent: false,
    setHeader: (k: string, v: string) => headers.set(k.toLowerCase(), v),
    getHeader: (k: string) => headers.get(k.toLowerCase()),
    status(code: number) {
      captured.status = code;
      return this;
    },
    json(body: Record<string, unknown>) {
      captured.body = body;
      return this;
    },
  };
  const host = {
    switchToHttp: () => ({
      getResponse: () => res,
      getRequest: () => ({ headers: requestHeaders }),
    }),
  } as unknown as ArgumentsHost;
  return { host, captured, headers };
}

describe("GlobalExceptionFilter — status mapping", () => {
  const silentLogger = { error: () => {} } as unknown as StructuredLogger;
  const filter = new GlobalExceptionFilter(silentLogger);

  it("maps InvalidTransactionStateError (programming invariant) to 500, not 422", () => {
    const { host, captured } = fakeHttp();
    filter.catch(new InvalidTransactionStateError("PROCESSED", "markProcessed"), host);

    expect(captured.status).toBe(500);
    expect(captured.body?.code).toBe("INTERNAL_SERVER_ERROR");
    expect(captured.body?.correlationId).toBeString();
  });

  it("maps body-parser entity.too.large to 413 PAYLOAD_TOO_LARGE reusing a safe incoming correlation id", () => {
    const { host, captured, headers } = fakeHttp({ "x-correlation-id": "corr-413" });
    const tooLarge = Object.assign(new Error("request entity too large"), {
      type: "entity.too.large",
      status: 413,
      statusCode: 413,
      expose: true,
    });
    filter.catch(tooLarge, host);

    expect(captured.status).toBe(413);
    expect(captured.body).toEqual({
      code: "PAYLOAD_TOO_LARGE",
      message: "Request body exceeds the 32kb limit",
      correlationId: "corr-413",
    });
    expect(headers.get("x-correlation-id")).toBe("corr-413");
  });
});
