import type { INestApplication } from "@nestjs/common";
import { DocumentBuilder, type OpenAPIObject, SwaggerModule } from "@nestjs/swagger";

export const OPENAPI_UI_PATH = "docs";
export const OPENAPI_JSON_PATH = "docs-json";
export const BEARER_AUTH_SCHEME = "bearer";

const API_DESCRIPTION = [
  "Processador distribuído de transações de aposta (BET/WIN/LOSS/REFUND/ROLLBACK) com carteira,",
  "ledger imutável append-only encadeado por carteira, idempotência por `Idempotency-Key` e Outbox/SQS FIFO.",
  "",
  "**Autenticação:** `Authorization: Bearer <token>`.",
  "- `AUTH_MODE=noop` (demo local): use `backoffice` ou `provider:<providerId>` como token.",
  "- `AUTH_MODE=jwks`: JWT RS256/ES256 validado contra `AUTH_JWKS_URI`, `AUTH_ISSUER` e `AUTH_AUDIENCE`, com RBAC por papel e scopes.",
  "",
  "**Dinheiro:** valores trafegam sempre como string decimal com 2 casas (`\"25.00\"`); número JSON é rejeitado com 400.",
  "",
  "**Correlação:** envie `X-Correlation-Id` (opcional); toda resposta devolve o header e todo erro inclui `correlationId`.",
].join("\n");

export function buildOpenApiDocument(app: INestApplication): OpenAPIObject {
  const config = new DocumentBuilder()
    .setTitle("Distributed Wagering Processor")
    .setDescription(API_DESCRIPTION)
    .setVersion("0.1.0")
    .addBearerAuth(
      {
        type: "http",
        scheme: "bearer",
        bearerFormat: "JWT",
        description: "JWT do IdP (jwks) ou 'backoffice' / 'provider:<id>' em AUTH_MODE=noop.",
      },
      BEARER_AUTH_SCHEME,
    )
    .addTag("Wallets", "Carteiras, ledger paginado e reconciliação (backoffice)")
    .addTag("Wagering", "Submissão e consulta de transações de aposta")
    .addTag("Health", "Probes de liveness/readiness e métricas Prometheus")
    .addTag("Ops", "Checkup de invariantes financeiras e operacionais")
    .build();

  return SwaggerModule.createDocument(app, config);
}

/**
 * Expõe o Swagger UI em `/docs` e o schema OpenAPI 3 em `/docs-json`.
 * As rotas são registradas direto no adapter HTTP (fora dos controllers), por isso não passam
 * pelo `AuthGuard` global: a documentação é pública, mas as chamadas "Try it out" continuam
 * sujeitas a autenticação e RBAC como qualquer cliente.
 */
export function setupOpenApiDocs(app: INestApplication): OpenAPIObject {
  const document = buildOpenApiDocument(app);
  SwaggerModule.setup(OPENAPI_UI_PATH, app, document, {
    jsonDocumentUrl: OPENAPI_JSON_PATH,
    yamlDocumentUrl: "docs-yaml",
    customSiteTitle: "Distributed Wagering Processor — API Docs",
    swaggerOptions: {
      persistAuthorization: true,
      displayRequestDuration: true,
    },
  });
  return document;
}
