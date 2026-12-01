import { randomUUID } from "node:crypto";
import { Injectable, NestMiddleware } from "@nestjs/common";
import type { NextFunction, Request, Response } from "express";
import { CorrelationContext } from "../../../infrastructure/observability/correlation.context";

export const CORRELATION_ID_HEADER = "x-correlation-id";

@Injectable()
export class CorrelationMiddleware implements NestMiddleware {
  public use(req: Request, res: Response, next: NextFunction): void {
    const incoming = req.headers[CORRELATION_ID_HEADER];
    const correlationId =
      typeof incoming === "string" && incoming.trim().length > 0 && incoming.length <= 128
        ? incoming.trim()
        : randomUUID();

    res.setHeader("X-Correlation-Id", correlationId);

    CorrelationContext.run(
      {
        correlationId,
        channel: "http",
      },
      () => next(),
    );
  }
}
