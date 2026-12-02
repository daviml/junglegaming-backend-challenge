import { randomUUID } from "node:crypto";
import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
} from "@nestjs/common";
import type { Request, Response } from "express";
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
  InvalidTransactionStateError,
  LedgerImbalanceError,
} from "../../../domain/shared/domain-error";
import { CorrelationContext } from "../../../infrastructure/observability/correlation.context";
import { StructuredLogger } from "../../../infrastructure/observability/structured-logger.service";
import { TransientDatabaseError } from "../../../infrastructure/persistence/unit-of-work";
import {
  CORRELATION_ID_HEADER,
  SAFE_CORRELATION_ID_REGEX,
} from "../middleware/correlation.middleware";

const BAD_REQUEST_INVARIANT_CODES = new Set([
  "INVALID_CURSOR",
  "MISSING_IDEMPOTENCY_KEY",
  "INVALID_IDEMPOTENCY_KEY",
  "INTERNAL_KIND_FORBIDDEN",
  "MISSING_REFERENCE_TRANSACTION",
  "UNEXPECTED_REFERENCE_TRANSACTION",
  "NON_POSITIVE_WAGER_AMOUNT",
  "INVALID_WALLET_IDENTITY",
  "RESERVED_PROVIDER_ID",
]);

interface BodyParserError {
  type: string;
  status: number;
}

/**
 * Erros do `body-parser` (`http-errors`) chegam ao filtro sem passar pelo `HttpException`
 * do Nest: `entity.too.large` (413), `charset.unsupported`/`encoding.unsupported` (415) etc.
 */
function asBodyParserError(exception: unknown): BodyParserError | undefined {
  if (typeof exception !== "object" || exception === null) {
    return undefined;
  }
  const { type, status, statusCode } = exception as {
    type?: unknown;
    status?: unknown;
    statusCode?: unknown;
  };
  const resolvedStatus =
    typeof status === "number" ? status : typeof statusCode === "number" ? statusCode : undefined;
  if (typeof type !== "string" || resolvedStatus === undefined) {
    return undefined;
  }
  if (resolvedStatus < 400 || resolvedStatus > 499) {
    return undefined;
  }
  return { type, status: resolvedStatus };
}

/**
 * O body-parser roda antes do `CorrelationMiddleware`, então falhas de parsing (JSON malformado,
 * payload acima do limite) não têm contexto de correlação. Reaproveita o id já definido na
 * resposta ou o header recebido (se seguro); caso contrário gera um novo e o devolve no header.
 */
function resolveCorrelationId(req: Request | undefined, res: Response): string {
  const fromContext = CorrelationContext.get()?.correlationId;
  if (fromContext) {
    return fromContext;
  }

  const alreadySet = res.getHeader("X-Correlation-Id");
  if (typeof alreadySet === "string" && alreadySet) {
    return alreadySet;
  }

  const incoming = req?.headers?.[CORRELATION_ID_HEADER];
  const trimmed = typeof incoming === "string" ? incoming.trim() : "";
  const correlationId = SAFE_CORRELATION_ID_REGEX.test(trimmed) ? trimmed : randomUUID();

  if (!res.headersSent) {
    res.setHeader("X-Correlation-Id", correlationId);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "no-store");
  }
  return correlationId;
}

@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  public constructor(private readonly logger: StructuredLogger) {}

  public catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const correlationId = resolveCorrelationId(ctx.getRequest<Request | undefined>(), res);

    const bodyParserError = asBodyParserError(exception);
    if (bodyParserError) {
      if (bodyParserError.status === HttpStatus.PAYLOAD_TOO_LARGE) {
        res.status(HttpStatus.PAYLOAD_TOO_LARGE).json({
          code: "PAYLOAD_TOO_LARGE",
          message: "Request body exceeds the 32kb limit",
          correlationId,
        });
        return;
      }

      // JSON malformado chega aqui já convertido pelo Nest em `BadRequestException` (ramo HttpException).
      res.status(bodyParserError.status).json({
        code: "INVALID_REQUEST_BODY",
        message: "Request body could not be decoded",
        correlationId,
      });
      return;
    }

    if (exception instanceof InvalidTransactionStateError || exception instanceof LedgerImbalanceError) {
      this.logger.error("Domain invariant violated in HTTP pipeline", {
        code: exception.code,
        error: exception.message,
        correlationId,
      });
      res.status(HttpStatus.INTERNAL_SERVER_ERROR).json({
        code: "INTERNAL_SERVER_ERROR",
        message: "An unexpected internal error occurred",
        correlationId,
      });
      return;
    }

    if (exception instanceof ZodError) {
      res.status(HttpStatus.BAD_REQUEST).json({
        code: "INVALID_PAYLOAD",
        message: "Request validation failed",
        details: exception.issues.map((issue) => ({
          path: issue.path.join("."),
          message: issue.message,
        })),
        correlationId,
      });
      return;
    }

    if (exception instanceof InvalidMoneyError) {
      res.status(HttpStatus.BAD_REQUEST).json({
        code: exception.code,
        message: exception.message,
        correlationId,
      });
      return;
    }

    if (exception instanceof ResourceNotFoundError) {
      res.status(HttpStatus.NOT_FOUND).json({
        code: exception.code,
        message: exception.message,
        correlationId,
      });
      return;
    }

    if (exception instanceof ProviderAccessDeniedError) {
      res.status(HttpStatus.FORBIDDEN).json({
        code: exception.code,
        message: exception.message,
        correlationId,
      });
      return;
    }

    if (exception instanceof ConflictError) {
      res.status(HttpStatus.CONFLICT).json({
        code: exception.code,
        message: exception.message,
        correlationId,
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
        correlationId,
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
        correlationId,
      });
      return;
    }

    if (exception instanceof TransientDatabaseError) {
      res.setHeader("Retry-After", "1");
      res.status(HttpStatus.SERVICE_UNAVAILABLE).json({
        code: "TRANSIENT_INFRASTRUCTURE_ERROR",
        message: "Temporary contention or database unavailability; safe to retry with same Idempotency-Key",
        correlationId,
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
        correlationId,
      });
      return;
    }

    this.logger.error("Unhandled exception in HTTP pipeline", {
      error: exception instanceof Error ? exception.message : String(exception),
      correlationId,
    });

    res.status(HttpStatus.INTERNAL_SERVER_ERROR).json({
      code: "INTERNAL_SERVER_ERROR",
      message: "An unexpected internal error occurred",
      correlationId,
    });
  }
}
