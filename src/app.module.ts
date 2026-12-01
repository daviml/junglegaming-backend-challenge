import { MiddlewareConsumer, Module, NestModule } from "@nestjs/common";
import { APP_FILTER, APP_GUARD } from "@nestjs/core";
import { ProviderIdentityAdapter } from "./infrastructure/auth/provider-identity.adapter";
import { SqsService } from "./infrastructure/messaging/sqs.service";
import { MetricsService } from "./infrastructure/observability/metrics.service";
import { StructuredLogger } from "./infrastructure/observability/structured-logger.service";
import { DatabaseService } from "./infrastructure/persistence/database.service";
import { MikroOrmUnitOfWork } from "./infrastructure/persistence/unit-of-work";
import { HealthController } from "./presentation/http/controllers/health.controller";
import { GlobalExceptionFilter } from "./presentation/http/filters/global-exception.filter";
import { AuthGuard } from "./presentation/http/guards/auth.guard";
import { CorrelationMiddleware } from "./presentation/http/middleware/correlation.middleware";

@Module({
  controllers: [HealthController],
  providers: [
    StructuredLogger,
    MetricsService,
    DatabaseService,
    MikroOrmUnitOfWork,
    SqsService,
    ProviderIdentityAdapter,
    {
      provide: APP_GUARD,
      useClass: AuthGuard,
    },
    {
      provide: APP_FILTER,
      useClass: GlobalExceptionFilter,
    },
  ],
  exports: [
    StructuredLogger,
    MetricsService,
    DatabaseService,
    MikroOrmUnitOfWork,
    SqsService,
    ProviderIdentityAdapter,
  ],
})
export class AppModule implements NestModule {
  public configure(consumer: MiddlewareConsumer): void {
    consumer.apply(CorrelationMiddleware).forRoutes("*");
  }
}
