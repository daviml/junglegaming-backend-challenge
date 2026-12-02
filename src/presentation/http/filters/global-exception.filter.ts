import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
} from "@nestjs/common";
import type { Response } from "express";
import { ZodError } from "zod";
import {
  ConflictError,
  ProviderAccessDeniedError,
  ResourceNotFoundError,
  UnsupportedCurrencyError,
} from "../../../application/errors/application.errors";
import {
  CurrencyMismatchError,
  DomainError,
  DomainInvariantError,
  InvalidMoneyError,
} from "../../../domain/shared/domain-error";
import { CorrelationContext } from "../../../infrastructure/observability/correlation.context";
import { StructuredLogger } from "../../../infrastructure/observability/structured-logger.service";
import { TransientDatabaseError } from "../../../infrastructure/persistence/unit-of-work";

const BAD_REQUEST_INVARIANT_CODES = new Set([
  "INVALID_CURSOR",
  "MISSING_IDEMPOTENCY_KEY",
  "INVALID_IDEMPOTENCY_KEY",
  "INTERNAL_KIND_FORBIDDEN",
  "MISSING_REFERENCE_TRANSACTION",
  "UNEXPECTED_REFERENCE_TRANSACTION",
  "NON_POSITIVE_WAGER_AMOUNT",
  "INVALID_WALLET_IDENTITY",
]);

@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  public constructor(private readonly logger: StructuredLogger) {}

  public catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const correlationId = CorrelationContext.get()?.correlationId;

    if (exception instanceof ZodError) {
      res.status(HttpStatus.BAD_REQUEST).json({
        code: "INVALID_PAYLOAD",
        message: "Request validation failed",
        details: exception.issues.map((issue) => ({
          path: issue.path.join("."),
          message: issue.message,
        })),
        ...(correlationId ? { correlationId } : {}),
      });
      return;
    }

    if (exception instanceof InvalidMoneyError) {
      res.status(HttpStatus.BAD_REQUEST).json({
        code: exception.code,
        message: exception.message,
        ...(correlationId ? { correlationId } : {}),
      });
      return;
    }

    if (exception instanceof ResourceNotFoundError) {
      res.status(HttpStatus.NOT_FOUND).json({
        code: exception.code,
        message: exception.message,
        ...(correlationId ? { correlationId } : {}),
      });
      return;
    }

    if (exception instanceof ProviderAccessDeniedError) {
      res.status(HttpStatus.FORBIDDEN).json({
        code: exception.code,
        message: exception.message,
        ...(correlationId ? { correlationId } : {}),
      });
      return;
    }

    if (exception instanceof ConflictError) {
      res.status(HttpStatus.CONFLICT).json({
        code: exception.code,
        message: exception.message,
        ...(correlationId ? { correlationId } : {}),
      });
      return;
    }

    if (
      exception instanceof DomainInvariantError &&
      BAD_REQUEST_INVARIANT_CODES.has(exception.code)
    ) {
      res.status(HttpStatus.BAD_REQUEST).json({
        code: exception.code,
        message: exception.message,
        ...(correlationId ? { correlationId } : {}),
      });
      return;
    }

    if (
      exception instanceof UnsupportedCurrencyError ||
      exception instanceof CurrencyMismatchError ||
      exception instanceof DomainError
    ) {
      res.status(HttpStatus.UNPROCESSABLE_ENTITY).json({
        code: exception.code,
        message: exception.message,
        ...(correlationId ? { correlationId } : {}),
      });
      return;
    }

    if (exception instanceof TransientDatabaseError) {
      res.setHeader("Retry-After", "1");
      res.status(HttpStatus.SERVICE_UNAVAILABLE).json({
        code: "TRANSIENT_INFRASTRUCTURE_ERROR",
        message: "Temporary contention or database unavailability; safe to retry with same Idempotency-Key",
        ...(correlationId ? { correlationId } : {}),
      });
      return;
    }

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const body = exception.getResponse();
      const message =
        typeof body === "string"
          ? body
          : typeof body === "object" && body !== null && "message" in body
            ? String((body as { message: unknown }).message)
            : exception.message;

      const code =
        typeof body === "object" && body !== null && "code" in body
          ? String((body as { code: unknown }).code)
          : HttpStatus[status] ?? "HTTP_ERROR";

      res.status(status).json({
        code,
        message,
        ...(correlationId ? { correlationId } : {}),
      });
      return;
    }

    this.logger.error("Unhandled exception in HTTP pipeline", {
      error: exception instanceof Error ? exception.message : String(exception),
    });

    res.status(HttpStatus.INTERNAL_SERVER_ERROR).json({
      code: "INTERNAL_SERVER_ERROR",
      message: "An unexpected internal error occurred",
      ...(correlationId ? { correlationId } : {}),
    });
  }
}
