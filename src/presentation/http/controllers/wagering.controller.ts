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
import {
  ApiBearerAuth,
  ApiBody,
  ApiHeader,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
} from "@nestjs/swagger";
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
import {
  ApiCorrelationIdHeader,
  ApiStandardErrorResponses,
} from "../openapi/openapi.decorators";
import {
  ErrorResponseModel,
  SubmitWagerTransactionRequestModel,
  WagerTransactionDetailsModel,
  WagerTransactionOutcomeModel,
} from "../openapi/openapi.models";
import { BEARER_AUTH_SCHEME } from "../openapi/openapi.setup";

const IDEMPOTENT_REPLAYED_HEADER = {
  "Idempotent-Replayed": {
    description: "true quando a resposta reproduz uma submissão anterior com a mesma Idempotency-Key",
    schema: { type: "string", enum: ["true", "false"] },
  },
};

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

@ApiTags("Wagering")
@ApiBearerAuth(BEARER_AUTH_SCHEME)
@ApiCorrelationIdHeader()
@Controller()
export class WageringController {
  public constructor(
    private readonly processWager: ProcessWagerTransactionUseCase,
    private readonly getTransaction: GetWagerTransactionUseCase,
  ) {}

  @Post("wagering/transactions")
  @ApiOperation({
    summary: "Submete uma transação de aposta (BET/WIN/LOSS/REFUND/ROLLBACK)",
    description: [
      "Papel `provider` (restrito ao próprio providerId) ou `backoffice`, com scope `wagering:write`.",
      "Idempotente por `Idempotency-Key`: repetir com o mesmo payload devolve o mesmo resultado",
      "(header `Idempotent-Replayed: true`); repetir com payload diferente devolve 409.",
      "Transações com referenceExternalTransactionId (REFUND/ROLLBACK sempre; WIN/LOSS quando informada)",
      "cuja transação referenciada (BET, WIN ou REFUND, conforme o kind) ainda não chegou ficam em",
      "PENDING_REFERENCE (202) e são resolvidas de forma assíncrona pelo worker.",
    ].join(" "),
  })
  @ApiHeader({
    name: "Idempotency-Key",
    required: true,
    description: "1 a 255 caracteres ASCII imprimíveis; um único header por requisição.",
    example: "provider-a:bet-0001",
  })
  @ApiBody({ type: SubmitWagerTransactionRequestModel })
  @ApiResponse({
    status: 201,
    description: "PROCESSED — efeito financeiro aplicado no ledger",
    type: WagerTransactionOutcomeModel,
    headers: IDEMPOTENT_REPLAYED_HEADER,
  })
  @ApiResponse({
    status: 202,
    description: "PENDING_REFERENCE — aguardando a transação referenciada (BET, WIN ou REFUND, conforme o kind)",
    type: WagerTransactionOutcomeModel,
    headers: IDEMPOTENT_REPLAYED_HEADER,
  })
  @ApiResponse({
    status: 422,
    description:
      "REJECTED — transação auditada como rejeitada (failureCode: INSUFFICIENT_FUNDS, REFERENCE_NOT_FOUND...) ou erro de regra (ErrorResponse)",
    type: WagerTransactionOutcomeModel,
    headers: IDEMPOTENT_REPLAYED_HEADER,
  })
  @ApiResponse({
    status: 409,
    description: "IDEMPOTENCY_CONFLICT — Idempotency-Key ou externalTransactionId reutilizado com payload diferente",
    type: ErrorResponseModel,
  })
  @ApiStandardErrorResponses(400, 401, 403, 404, 413, 429, 503)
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
  @ApiOperation({
    summary: "Consulta uma transação pelo id interno",
    description: "Papel `provider` (apenas transações do próprio provedor) ou `backoffice`, com scope `wagering:read`.",
  })
  @ApiParam({ name: "transactionId", type: String })
  @ApiResponse({ status: 200, type: WagerTransactionDetailsModel })
  @ApiStandardErrorResponses(401, 403, 404)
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
  @ApiOperation({
    summary: "Consulta uma transação pelo par (providerId, externalTransactionId)",
    description:
      "Papel `provider` (apenas o próprio providerId) ou `backoffice`, com scope `wagering:read`. providerId 'internal' é reservado (400).",
  })
  @ApiParam({ name: "providerId", type: String, example: "provider-a" })
  @ApiParam({ name: "externalTransactionId", type: String, example: "bet-0001" })
  @ApiResponse({ status: 200, type: WagerTransactionDetailsModel })
  @ApiStandardErrorResponses(400, 401, 403, 404)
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
