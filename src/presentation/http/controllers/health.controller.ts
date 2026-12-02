import { Controller, Get, HttpStatus, Res } from "@nestjs/common";
import { ApiOperation, ApiProduces, ApiResponse, ApiTags } from "@nestjs/swagger";
import type { Response } from "express";
import { SqsService } from "../../../infrastructure/messaging/sqs.service";
import { MetricsService } from "../../../infrastructure/observability/metrics.service";
import { DatabaseService } from "../../../infrastructure/persistence/database.service";
import { Public } from "../decorators/public.decorator";
import { HealthLiveModel, HealthReadyModel } from "../openapi/openapi.models";

/**
 * Endpoints públicos de diagnóstico operacional (§9 e §12):
 * - `/health/live`: valida apenas que o processo e o event loop estão vivos
 *   (evita restart em cascata caso dependências externas oscilem).
 * - `/health/ready`: valida conectividade real com PostgreSQL e AWS SQS, sem vazar
 *   credenciais ou stacktraces no payload HTTP.
 * - `/metrics`: expõe métricas Prometheus (protegido na borda Nginx em produção).
 */
@ApiTags("Health")
@Controller()
export class HealthController {
  public constructor(
    private readonly database: DatabaseService,
    private readonly sqs: SqsService,
    private readonly metrics: MetricsService,
  ) {}

  @Public()
  @Get("health/live")
  @ApiOperation({ summary: "Liveness — processo e event loop ativos (público)" })
  @ApiResponse({ status: 200, type: HealthLiveModel })
  public live() {
    return {
      status: "ok",
      timestamp: new Date().toISOString(),
    };
  }

  @Public()
  @Get("health/ready")
  @ApiOperation({ summary: "Readiness — conectividade com PostgreSQL e SQS (público)" })
  @ApiResponse({ status: 200, description: "Dependências disponíveis", type: HealthReadyModel })
  @ApiResponse({ status: 503, description: "Alguma dependência indisponível", type: HealthReadyModel })
  public async ready(@Res() res: Response): Promise<void> {
    const [postgresOk, sqsOk] = await Promise.all([
      this.database.ping(),
      this.sqs.ping(),
    ]);

    const ready = postgresOk && sqsOk;
    res.status(ready ? HttpStatus.OK : HttpStatus.SERVICE_UNAVAILABLE).json({
      status: ready ? "ready" : "degraded",
      checks: {
        postgres: postgresOk ? "up" : "unavailable",
        sqs: sqsOk ? "up" : "unavailable",
      },
      timestamp: new Date().toISOString(),
    });
  }

  @Public()
  @Get("metrics")
  @ApiOperation({
    summary: "Métricas Prometheus (exposição em texto)",
    description: "Público na instância; bloqueado com 403 na borda Nginx (porta 8080).",
  })
  @ApiProduces("text/plain")
  @ApiResponse({ status: 200, description: "Formato de exposição Prometheus", schema: { type: "string" } })
  public async prometheusMetrics(@Res() res: Response): Promise<void> {
    const body = await this.metrics.renderPrometheusMetrics();
    res.setHeader("Content-Type", this.metrics.contentType);
    res.status(HttpStatus.OK).send(body);
  }
}
