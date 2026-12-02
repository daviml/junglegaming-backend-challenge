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
