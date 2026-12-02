import { randomUUID } from "node:crypto";
import type { Provider } from "@nestjs/common";
import { ClockPort, IdGeneratorPort } from "../application/ports/ports";
import { OpenWalletUseCase } from "../application/use-cases/open-wallet.use-case";
import { ProcessWagerTransactionUseCase } from "../application/use-cases/process-wager-transaction.use-case";
import {
  GetWagerTransactionUseCase,
  GetWalletUseCase,
  ListWalletLedgerUseCase,
} from "../application/use-cases/queries.use-case";
import { ReconcileWalletUseCase } from "../application/use-cases/reconcile-wallet.use-case";
import { ResolvePendingReferencesUseCase } from "../application/use-cases/resolve-pending-references.use-case";
import { loadAppEnv } from "./config/env.config";
import { ObservabilityAdapter } from "./observability/observability.adapter";
import { MikroOrmUnitOfWork } from "./persistence/unit-of-work";

export const SYSTEM_CLOCK_TOKEN = Symbol("SYSTEM_CLOCK_TOKEN");
export const UUID_GENERATOR_TOKEN = Symbol("UUID_GENERATOR_TOKEN");

export const APPLICATION_USE_CASE_PROVIDERS: Provider[] = [
  {
    provide: SYSTEM_CLOCK_TOKEN,
    useValue: {
      now: () => new Date(),
    } satisfies ClockPort,
  },
  {
    provide: UUID_GENERATOR_TOKEN,
    useValue: {
      newId: () => randomUUID(),
    } satisfies IdGeneratorPort,
  },
  {
    provide: OpenWalletUseCase,
    useFactory: (
      uow: MikroOrmUnitOfWork,
      idGen: IdGeneratorPort,
      clock: ClockPort,
      obs: ObservabilityAdapter,
    ) => new OpenWalletUseCase(uow, idGen, clock, loadAppEnv().supportedCurrenciesSet, obs),
    inject: [
      MikroOrmUnitOfWork,
      UUID_GENERATOR_TOKEN,
      SYSTEM_CLOCK_TOKEN,
      ObservabilityAdapter,
    ],
  },
  {
    provide: GetWalletUseCase,
    useFactory: (uow: MikroOrmUnitOfWork) => new GetWalletUseCase(uow),
    inject: [MikroOrmUnitOfWork],
  },
  {
    provide: ListWalletLedgerUseCase,
    useFactory: (uow: MikroOrmUnitOfWork) => new ListWalletLedgerUseCase(uow),
    inject: [MikroOrmUnitOfWork],
  },
  {
    provide: GetWagerTransactionUseCase,
    useFactory: (uow: MikroOrmUnitOfWork) => new GetWagerTransactionUseCase(uow),
    inject: [MikroOrmUnitOfWork],
  },
  {
    provide: ProcessWagerTransactionUseCase,
    useFactory: (
      uow: MikroOrmUnitOfWork,
      idGen: IdGeneratorPort,
      clock: ClockPort,
      obs: ObservabilityAdapter,
    ) => new ProcessWagerTransactionUseCase(uow, idGen, clock, obs),
    inject: [
      MikroOrmUnitOfWork,
      UUID_GENERATOR_TOKEN,
      SYSTEM_CLOCK_TOKEN,
      ObservabilityAdapter,
    ],
  },
  {
    provide: ResolvePendingReferencesUseCase,
    useFactory: (
      uow: MikroOrmUnitOfWork,
      idGen: IdGeneratorPort,
      clock: ClockPort,
      obs: ObservabilityAdapter,
    ) => new ResolvePendingReferencesUseCase(uow, idGen, clock, obs),
    inject: [
      MikroOrmUnitOfWork,
      UUID_GENERATOR_TOKEN,
      SYSTEM_CLOCK_TOKEN,
      ObservabilityAdapter,
    ],
  },
  {
    provide: ReconcileWalletUseCase,
    useFactory: (uow: MikroOrmUnitOfWork, obs: ObservabilityAdapter) =>
      new ReconcileWalletUseCase(uow, obs),
    inject: [MikroOrmUnitOfWork, ObservabilityAdapter],
  },
];
