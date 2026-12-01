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
  CurrencyMismatchError,
  DomainError,
  InvalidMoneyError,
} from "../../../domain/shared/domain-error";
import { CorrelationContext } from "../../../infrastructure/observability/correlation.context";
import { StructuredLogger } from "../../../infrastructure/observability/structured-logger.service";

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

    if (exception instanceof CurrencyMismatchError) {
      res.status(HttpStatus.UNPROCESSABLE_ENTITY).json({
        code: exception.code,
        message: exception.message,
        ...(correlationId ? { correlationId } : {}),
      });
      return;
    }

    if (exception instanceof DomainError) {
      res.status(HttpStatus.UNPROCESSABLE_ENTITY).json({
        code: exception.code,
        message: exception.message,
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
