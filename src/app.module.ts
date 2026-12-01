import { MiddlewareConsumer, Module, NestModule } from "@nestjs/common";
import { APP_FILTER, APP_GUARD } from "@nestjs/core";
import { OpenWalletUseCase } from "./application/use-cases/open-wallet.use-case";
import { ProcessWagerTransactionUseCase } from "./application/use-cases/process-wager-transaction.use-case";
import {
  GetWagerTransactionUseCase,
  GetWalletUseCase,
  ListWalletLedgerUseCase,
} from "./application/use-cases/queries.use-case";
import { ReconcileWalletUseCase } from "./application/use-cases/reconcile-wallet.use-case";
import { ResolvePendingReferencesUseCase } from "./application/use-cases/resolve-pending-references.use-case";
import { APPLICATION_USE_CASE_PROVIDERS } from "./infrastructure/application.providers";
import { ProviderIdentityAdapter } from "./infrastructure/auth/provider-identity.adapter";
import { SystemCheckupService } from "./infrastructure/diagnostics/system-checkup.service";
import { OutboxPublisherWorker } from "./infrastructure/messaging/outbox-publisher.worker";
import { PendingReferenceWorker } from "./infrastructure/messaging/pending-reference.worker";
import { SqsService } from "./infrastructure/messaging/sqs.service";
import { WagerSqsConsumerWorker } from "./infrastructure/messaging/wager-sqs-consumer.worker";
import { MetricsService } from "./infrastructure/observability/metrics.service";
import { ObservabilityAdapter } from "./infrastructure/observability/observability.adapter";
import { StructuredLogger } from "./infrastructure/observability/structured-logger.service";
import { DatabaseService } from "./infrastructure/persistence/database.service";
import { MikroOrmUnitOfWork } from "./infrastructure/persistence/unit-of-work";
import { HealthController } from "./presentation/http/controllers/health.controller";
import { OpsController } from "./presentation/http/controllers/ops.controller";
import { WageringController } from "./presentation/http/controllers/wagering.controller";
import { WalletsController } from "./presentation/http/controllers/wallets.controller";
import { GlobalExceptionFilter } from "./presentation/http/filters/global-exception.filter";
import { AuthGuard } from "./presentation/http/guards/auth.guard";
import { CorrelationMiddleware } from "./presentation/http/middleware/correlation.middleware";

@Module({
  controllers: [
    HealthController,
    WalletsController,
    WageringController,
    OpsController,
  ],
  providers: [
    StructuredLogger,
    MetricsService,
    ObservabilityAdapter,
    DatabaseService,
    MikroOrmUnitOfWork,
    SqsService,
    WagerSqsConsumerWorker,
    OutboxPublisherWorker,
    PendingReferenceWorker,
    ProviderIdentityAdapter,
    SystemCheckupService,
    ...APPLICATION_USE_CASE_PROVIDERS,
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
    ObservabilityAdapter,
    DatabaseService,
    MikroOrmUnitOfWork,
    SqsService,
    WagerSqsConsumerWorker,
    OutboxPublisherWorker,
    PendingReferenceWorker,
    ProviderIdentityAdapter,
    SystemCheckupService,
    OpenWalletUseCase,
    GetWalletUseCase,
    ListWalletLedgerUseCase,
    GetWagerTransactionUseCase,
    ProcessWagerTransactionUseCase,
    ResolvePendingReferencesUseCase,
    ReconcileWalletUseCase,
  ],
})
export class AppModule implements NestModule {
  public configure(consumer: MiddlewareConsumer): void {
    consumer.apply(CorrelationMiddleware).forRoutes("*");
  }
}
