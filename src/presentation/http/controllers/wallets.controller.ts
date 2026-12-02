import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Req,
} from "@nestjs/common";
import {
  ApiBearerAuth,
  ApiBody,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from "@nestjs/swagger";
import { OpenWalletUseCase } from "../../../application/use-cases/open-wallet.use-case";
import {
  GetWalletUseCase,
  ListWalletLedgerUseCase,
} from "../../../application/use-cases/queries.use-case";
import { ReconcileWalletUseCase } from "../../../application/use-cases/reconcile-wallet.use-case";
import { CorrelationContext } from "../../../infrastructure/observability/correlation.context";
import type { AuthenticatedRequest } from "../guards/auth.guard";
import { requireAuthorization } from "../guards/authorization.helper";
import {
  LedgerQueryHttpSchema,
  OpenWalletHttpSchema,
} from "../schemas/http.schemas";
import {
  ErrorResponseModel,
  OpenWalletRequestModel,
  OpenWalletResponseModel,
  PaginatedLedgerModel,
  ReconcileWalletResponseModel,
  WalletDetailsModel,
} from "../openapi/openapi.models";
import { BEARER_AUTH_SCHEME } from "../openapi/openapi.setup";
import {
  ApiCorrelationIdHeader,
  ApiStandardErrorResponses,
} from "../openapi/openapi.decorators";

const WALLET_ID_PARAM = ApiParam({ name: "walletId", type: String, description: "Id da carteira" });

@ApiTags("Wallets")
@ApiBearerAuth(BEARER_AUTH_SCHEME)
@ApiCorrelationIdHeader()
@Controller("wallets")
export class WalletsController {
  public constructor(
    private readonly openWallet: OpenWalletUseCase,
    private readonly getWallet: GetWalletUseCase,
    private readonly listLedger: ListWalletLedgerUseCase,
    private readonly reconcileWallet: ReconcileWalletUseCase,
  ) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: "Abre uma carteira",
    description: "Papel `backoffice` + scope `wallets:write`. Um saldo inicial gera a transação interna OPENING no ledger.",
  })
  @ApiBody({ type: OpenWalletRequestModel })
  @ApiResponse({ status: 201, description: "Carteira criada", type: OpenWalletResponseModel })
  @ApiStandardErrorResponses(400, 401, 403, 413, 422, 503)
  @ApiResponse({ status: 409, description: "Já existe carteira para o playerId", type: ErrorResponseModel })
  public async create(
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    requireAuthorization(req, {
      allowedRoles: ["backoffice"],
      requiredScope: "wallets:write",
      action: "wallets:create",
    });
    const body = OpenWalletHttpSchema.parse(rawBody);
    const correlationId = CorrelationContext.get()?.correlationId ?? "http-open-wallet";

    const created = await this.openWallet.execute({
      playerId: body.playerId,
      initialBalance: body.initialBalance ?? { amount: "0.00", currency: "BRL" },
      correlationId,
    });

    CorrelationContext.enrich({ walletId: created.id });
    return created;
  }

  @Get(":walletId")
  @ApiOperation({ summary: "Consulta uma carteira", description: "Papel `backoffice` + scope `wallets:read`." })
  @WALLET_ID_PARAM
  @ApiResponse({ status: 200, type: WalletDetailsModel })
  @ApiStandardErrorResponses(401, 403, 404)
  public async findOne(
    @Param("walletId") walletId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    requireAuthorization(req, {
      allowedRoles: ["backoffice"],
      requiredScope: "wallets:read",
      action: "wallets:read",
    });
    CorrelationContext.enrich({ walletId });
    return this.getWallet.execute(walletId);
  }

  @Get(":walletId/ledger")
  @ApiOperation({
    summary: "Lista o ledger da carteira (paginação por cursor)",
    description: "Papel `backoffice` + scope `wallets:read`. Ordem cronológica reversa (mais recentes primeiro); use `nextCursor` para avançar às páginas anteriores.",
  })
  @WALLET_ID_PARAM
  @ApiQuery({ name: "cursor", required: false, type: String, description: "Cursor opaco retornado em nextCursor" })
  @ApiQuery({ name: "limit", required: false, type: Number, description: "1 a 200 (default 50)" })
  @ApiResponse({ status: 200, type: PaginatedLedgerModel })
  @ApiStandardErrorResponses(400, 401, 403, 404)
  public async getLedger(
    @Param("walletId") walletId: string,
    @Query() rawQuery: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    requireAuthorization(req, {
      allowedRoles: ["backoffice"],
      requiredScope: "wallets:read",
      action: "wallets:ledger",
    });
    CorrelationContext.enrich({ walletId });
    const query = LedgerQueryHttpSchema.parse(rawQuery);
    return this.listLedger.execute({
      walletId,
      cursor: query.cursor,
      limit: query.limit,
    });
  }

  @Post(":walletId/reconciliation")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Reconcilia o saldo da carteira com o ledger",
    description:
      "Papel `backoffice` + scope `ops:reconcile`. Snapshot REPEATABLE READ READ ONLY; nunca corrige divergências, apenas reporta.",
  })
  @WALLET_ID_PARAM
  @ApiResponse({ status: 200, type: ReconcileWalletResponseModel })
  @ApiStandardErrorResponses(401, 403, 404, 429)
  public async reconcile(
    @Param("walletId") walletId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    requireAuthorization(req, {
      allowedRoles: ["backoffice"],
      requiredScope: "ops:reconcile",
      action: "wallets:reconcile",
    });
    CorrelationContext.enrich({ walletId });
    return this.reconcileWallet.execute(walletId);
  }
}
