import {
  Controller,
  Get,
  HttpStatus,
  Req,
  Res,
} from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import type { Response } from "express";
import { SystemCheckupService } from "../../../infrastructure/diagnostics/system-checkup.service";
import type { AuthenticatedRequest } from "../guards/auth.guard";
import { requireAuthorization } from "../guards/authorization.helper";
import {
  ApiCorrelationIdHeader,
  ApiStandardErrorResponses,
} from "../openapi/openapi.decorators";
import { SystemCheckupReportModel } from "../openapi/openapi.models";
import { BEARER_AUTH_SCHEME } from "../openapi/openapi.setup";

@ApiTags("Ops")
@ApiBearerAuth(BEARER_AUTH_SCHEME)
@ApiCorrelationIdHeader()
@Controller("ops")
export class OpsController {
  public constructor(private readonly checkup: SystemCheckupService) {}

  @Get("checkup")
  @ApiOperation({
    summary: "Executa o checkup completo de invariantes",
    description:
      "Papel `backoffice` + scope `ops:reconcile`. 7 verificações em snapshot REPEATABLE READ READ ONLY (paridade carteira × ledger, continuidade da cadeia, cobertura transação → ledger, SLA de PENDING_REFERENCE, lag da Outbox, Inbox presa e profundidade da DLQ).",
  })
  @ApiResponse({ status: 200, description: "healthy ou degraded", type: SystemCheckupReportModel })
  @ApiResponse({ status: 503, description: "critical — alguma verificação falhou", type: SystemCheckupReportModel })
  @ApiStandardErrorResponses(401, 403, 429)
  public async runCheckup(
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    requireAuthorization(req, {
      allowedRoles: ["backoffice"],
      requiredScope: "ops:reconcile",
      action: "ops:checkup",
    });

    const report = await this.checkup.runFullCheckup();
    const httpStatus =
      report.overallStatus === "critical"
        ? HttpStatus.SERVICE_UNAVAILABLE
        : HttpStatus.OK;

    res.status(httpStatus).json(report);
  }
}
