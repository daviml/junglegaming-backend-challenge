import {
  Controller,
  ForbiddenException,
  Get,
  HttpStatus,
  Req,
  Res,
} from "@nestjs/common";
import type { Response } from "express";
import { SystemCheckupService } from "../../../infrastructure/diagnostics/system-checkup.service";
import type { AuthenticatedRequest } from "../guards/auth.guard";

@Controller("ops")
export class OpsController {
  public constructor(private readonly checkup: SystemCheckupService) {}

  @Get("checkup")
  public async runCheckup(
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    if (req.principal && req.principal.role !== "backoffice") {
      throw new ForbiddenException({
        code: "INSUFFICIENT_SCOPE",
        message: "Only backoffice principals may execute system checkup",
      });
    }

    const report = await this.checkup.runFullCheckup();
    const httpStatus =
      report.overallStatus === "critical"
        ? HttpStatus.SERVICE_UNAVAILABLE
        : HttpStatus.OK;

    res.status(httpStatus).json(report);
  }
}
