import {
  Controller,
  Get,
  HttpStatus,
  Req,
  Res,
} from "@nestjs/common";
import type { Response } from "express";
import { SystemCheckupService } from "../../../infrastructure/diagnostics/system-checkup.service";
import type { AuthenticatedRequest } from "../guards/auth.guard";
import { requireAuthorization } from "../guards/authorization.helper";

@Controller("ops")
export class OpsController {
  public constructor(private readonly checkup: SystemCheckupService) {}

  @Get("checkup")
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
