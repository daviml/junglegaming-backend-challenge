import { randomUUID } from "node:crypto";
import { Injectable, NestMiddleware } from "@nestjs/common";
import type { NextFunction, Request, Response } from "express";
import { CorrelationContext } from "../../../infrastructure/observability/correlation.context";

export const CORRELATION_ID_HEADER = "x-correlation-id";
export const SAFE_CORRELATION_ID_REGEX = /^[a-zA-Z0-9._:-]{1,128}$/;

@Injectable()
export class CorrelationMiddleware implements NestMiddleware {
  public use(req: Request, res: Response, next: NextFunction): void {
    const incoming = req.headers[CORRELATION_ID_HEADER];
    const trimmed = typeof incoming === "string" ? incoming.trim() : "";
    const correlationId = SAFE_CORRELATION_ID_REGEX.test(trimmed)
      ? trimmed
      : randomUUID();

    res.setHeader("X-Correlation-Id", correlationId);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "no-store");

    CorrelationContext.run(
      {
        correlationId,
        channel: "http",
      },
      () => next(),
    );
  }
}
