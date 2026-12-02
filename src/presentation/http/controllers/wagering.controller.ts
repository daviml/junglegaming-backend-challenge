import {
  Body,
  Controller,
  Get,
  Headers,
  HttpStatus,
  Param,
  Post,
  Req,
  Res,
} from "@nestjs/common";
import type { Response } from "express";
import { ProcessWagerTransactionUseCase } from "../../../application/use-cases/process-wager-transaction.use-case";
import { GetWagerTransactionUseCase } from "../../../application/use-cases/queries.use-case";
import { DomainInvariantError, WagerTransactionStatus } from "../../../domain";
import { CorrelationContext } from "../../../infrastructure/observability/correlation.context";
import type { AuthenticatedRequest } from "../guards/auth.guard";
import { requireAuthorization } from "../guards/authorization.helper";
import {
  ExternalProviderIdHttpSchema,
  SubmitWagerTransactionHttpSchema,
} from "../schemas/http.schemas";

const MAX_IDEMPOTENCY_KEY_LENGTH = 255;
const PRINTABLE_ASCII_REGEX = /^[\x20-\x7E]+$/;

function isValidIdempotencyKey(key: string): boolean {
  return key.length <= MAX_IDEMPOTENCY_KEY_LENGTH && PRINTABLE_ASCII_REGEX.test(key);
}

function resolveSemanticHttpStatus(status: WagerTransactionStatus): number {
  switch (status) {
    case WagerTransactionStatus.Processed:
      return HttpStatus.CREATED;
    case WagerTransactionStatus.PendingReference:
      return HttpStatus.ACCEPTED;
    case WagerTransactionStatus.Rejected:
      return HttpStatus.UNPROCESSABLE_ENTITY;
    case WagerTransactionStatus.Pending:
      return HttpStatus.ACCEPTED;
    case WagerTransactionStatus.Failed:
      return HttpStatus.INTERNAL_SERVER_ERROR;
  }
}

@Controller()
export class WageringController {
  public constructor(
    private readonly processWager: ProcessWagerTransactionUseCase,
    private readonly getTransaction: GetWagerTransactionUseCase,
  ) {}

  @Post("wagering/transactions")
  public async submitTransaction(
    @Headers("idempotency-key") idempotencyKeyHeader: string | string[] | undefined,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const principal = requireAuthorization(req, {
      allowedRoles: ["provider", "backoffice"],
      requiredScope: "wagering:write",
      action: "wagering:submit",
    });

    if (Array.isArray(idempotencyKeyHeader)) {
      throw new DomainInvariantError(
        "INVALID_IDEMPOTENCY_KEY",
        "Multiple Idempotency-Key headers are not allowed",
      );
    }

    const idempotencyKey =
      typeof idempotencyKeyHeader === "string" ? idempotencyKeyHeader.trim() : "";

    if (!idempotencyKey) {
      throw new DomainInvariantError(
        "MISSING_IDEMPOTENCY_KEY",
        "Header 'Idempotency-Key' is mandatory for POST /wagering/transactions",
      );
    }

    if (!isValidIdempotencyKey(idempotencyKey)) {
      throw new DomainInvariantError(
        "INVALID_IDEMPOTENCY_KEY",
        "Header 'Idempotency-Key' must contain 1 to 255 printable ASCII characters",
      );
    }

    const body = SubmitWagerTransactionHttpSchema.parse(rawBody);
    const correlationId = CorrelationContext.get()?.correlationId ?? "http-wager";

    CorrelationContext.enrich({
      providerId: body.providerId,
      walletId: body.walletId,
    });

    const outcome = await this.processWager.execute({
      idempotencyKey,
      providerId: body.providerId,
      externalTransactionId: body.externalTransactionId,
      playerId: body.playerId,
      walletId: body.walletId,
      roundId: body.roundId,
      gameId: body.gameId,
      kind: body.kind,
      money: body.money,
      referenceExternalTransactionId: body.referenceExternalTransactionId,
      correlationId,
      callerProviderId:
        principal.role === "provider" ? principal.providerId : undefined,
      channel: "http",
    });

    CorrelationContext.enrich({ transactionId: outcome.transactionId });

    res.setHeader("Idempotent-Replayed", outcome.idempotentReplay ? "true" : "false");
    res.status(resolveSemanticHttpStatus(outcome.status)).json(outcome);
  }

  @Get("wagering/transactions/:transactionId")
  public async findById(
    @Param("transactionId") transactionId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    const principal = requireAuthorization(req, {
      allowedRoles: ["provider", "backoffice"],
      requiredScope: "wagering:read",
      action: "wagering:read",
    });
    CorrelationContext.enrich({ transactionId });
    return this.getTransaction.getById(transactionId, principal);
  }

  @Get("providers/:providerId/wagering/transactions/:externalTransactionId")
  public async findByProviderExternalId(
    @Param("providerId") providerId: string,
    @Param("externalTransactionId") externalTransactionId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    const principal = requireAuthorization(req, {
      allowedRoles: ["provider", "backoffice"],
      requiredScope: "wagering:read",
      action: "wagering:read",
    });
    ExternalProviderIdHttpSchema.parse(providerId);
    CorrelationContext.enrich({ providerId });
    return this.getTransaction.getByProviderAndExternalId(
      providerId,
      externalTransactionId,
      principal,
    );
  }
}
