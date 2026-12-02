import "reflect-metadata";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Module } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import type { OpenAPIObject } from "@nestjs/swagger";
import { OpenWalletUseCase } from "../../src/application/use-cases/open-wallet.use-case";
import { ProcessWagerTransactionUseCase } from "../../src/application/use-cases/process-wager-transaction.use-case";
import {
  GetWagerTransactionUseCase,
  GetWalletUseCase,
  ListWalletLedgerUseCase,
} from "../../src/application/use-cases/queries.use-case";
import { ReconcileWalletUseCase } from "../../src/application/use-cases/reconcile-wallet.use-case";
import { SystemCheckupService } from "../../src/infrastructure/diagnostics/system-checkup.service";
import { SqsService } from "../../src/infrastructure/messaging/sqs.service";
import { MetricsService } from "../../src/infrastructure/observability/metrics.service";
import { DatabaseService } from "../../src/infrastructure/persistence/database.service";
import { HealthController } from "../../src/presentation/http/controllers/health.controller";
import { OpsController } from "../../src/presentation/http/controllers/ops.controller";
import { WageringController } from "../../src/presentation/http/controllers/wagering.controller";
import { WalletsController } from "../../src/presentation/http/controllers/wallets.controller";
import {
  BEARER_AUTH_SCHEME,
  buildOpenApiDocument,
} from "../../src/presentation/http/openapi/openapi.setup";

/**
 * Sobe apenas os controllers com dependências falsas (sem Postgres/SQS) para gerar o
 * documento OpenAPI e garantir que o contrato publicado acompanha as rotas reais.
 */
const STUB_PROVIDERS = [
  OpenWalletUseCase,
  GetWalletUseCase,
  ListWalletLedgerUseCase,
  ReconcileWalletUseCase,
  ProcessWagerTransactionUseCase,
  GetWagerTransactionUseCase,
  SystemCheckupService,
  DatabaseService,
  SqsService,
  MetricsService,
].map((token) => ({ provide: token, useValue: {} }));

@Module({
  controllers: [HealthController, WalletsController, WageringController, OpsController],
  providers: STUB_PROVIDERS,
})
class OpenApiContractModule {}

const EXPECTED_OPERATIONS: ReadonlyArray<{
  method: "get" | "post";
  path: string;
  statuses: string[];
  secured: boolean;
}> = [
  { method: "post", path: "/wallets", statuses: ["201", "400", "401", "403", "409", "413", "422", "503"], secured: true },
  { method: "get", path: "/wallets/{walletId}", statuses: ["200", "401", "403", "404"], secured: true },
  { method: "get", path: "/wallets/{walletId}/ledger", statuses: ["200", "400", "401", "403", "404"], secured: true },
  { method: "post", path: "/wallets/{walletId}/reconciliation", statuses: ["200", "401", "403", "404"], secured: true },
  {
    method: "post",
    path: "/wagering/transactions",
    statuses: ["201", "202", "400", "401", "403", "404", "409", "413", "422", "429", "503"],
    secured: true,
  },
  { method: "get", path: "/wagering/transactions/{transactionId}", statuses: ["200", "401", "403", "404"], secured: true },
  {
    method: "get",
    path: "/providers/{providerId}/wagering/transactions/{externalTransactionId}",
    statuses: ["200", "400", "401", "403", "404"],
    secured: true,
  },
  { method: "get", path: "/ops/checkup", statuses: ["200", "401", "403", "503"], secured: true },
  { method: "get", path: "/health/live", statuses: ["200"], secured: false },
  { method: "get", path: "/health/ready", statuses: ["200", "503"], secured: false },
  { method: "get", path: "/metrics", statuses: ["200"], secured: false },
];

describe("OpenAPI contract", () => {
  let app: INestApplication;
  let document: OpenAPIObject;

  beforeAll(async () => {
    app = await NestFactory.create(OpenApiContractModule, { logger: false });
    document = buildOpenApiDocument(app);
  });

  afterAll(async () => {
    await app?.close();
  });

  it("generates an OpenAPI 3 document with bearer security scheme", () => {
    expect(document.openapi.startsWith("3.")).toBe(true);
    expect(document.info.title).toBe("Distributed Wagering Processor");
    expect(document.components?.securitySchemes?.[BEARER_AUTH_SCHEME]).toMatchObject({
      type: "http",
      scheme: "bearer",
    });
  });

  it("documents every HTTP route with its real status codes and security requirement", () => {
    const documentedOperations = Object.entries(document.paths).flatMap(([path, item]) =>
      (["get", "post", "put", "patch", "delete"] as const)
        .filter((method) => item[method])
        .map((method) => `${method.toUpperCase()} ${path}`),
    );
    expect(documentedOperations.sort()).toEqual(
      EXPECTED_OPERATIONS.map((op) => `${op.method.toUpperCase()} ${op.path}`).sort(),
    );

    for (const expected of EXPECTED_OPERATIONS) {
      const operation = document.paths[expected.path]?.[expected.method];
      expect(operation).toBeDefined();
      expect(operation?.summary).toBeTruthy();
      for (const status of expected.statuses) {
        expect(Object.keys(operation?.responses ?? {})).toContain(status);
      }
      const securityNames = (operation?.security ?? []).flatMap((req) => Object.keys(req));
      if (expected.secured) {
        expect(securityNames).toContain(BEARER_AUTH_SCHEME);
      } else {
        expect(securityNames).toHaveLength(0);
      }
    }
  });

  it("documents the Idempotency-Key header and money as decimal string", () => {
    const submit = document.paths["/wagering/transactions"]?.post;
    const headers = (submit?.parameters ?? []) as Array<{ name: string; in: string; required?: boolean }>;
    expect(headers).toContainEqual(
      expect.objectContaining({ name: "Idempotency-Key", in: "header", required: true }),
    );
    expect(headers).toContainEqual(expect.objectContaining({ name: "X-Correlation-Id", in: "header" }));

    const money = document.components?.schemas?.MoneyModel as {
      properties: Record<string, { type?: string; pattern?: string }>;
    };
    expect(money.properties.amount?.type).toBe("string");
    expect(money.properties.amount?.pattern).toBeTruthy();
  });

  it("describes the ledger and the reference rules as implemented by the domain", () => {
    expect(document.info.description ?? "").not.toMatch(/partidas dobradas/i);

    const request = document.components?.schemas?.SubmitWagerTransactionRequestModel as {
      properties: Record<string, { description?: string }>;
    };
    const description = request.properties.referenceExternalTransactionId?.description ?? "";
    expect(description).toMatch(/obrigatório para REFUND/i);
    expect(description).toMatch(/opcional para WIN e LOSS/i);
    expect(description).not.toMatch(/obrigatório para WIN/i);
    expect(description).not.toMatch(/obrigatório para [^;]*LOSS/i);
  });
});
