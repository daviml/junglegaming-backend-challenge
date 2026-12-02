import { z } from "zod";

const EnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  INSTANCE_ID: z.string().min(1).default("local-1"),
  APP_ROLES: z.string().min(1).default("api,consumer,outbox,pending-ref"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  SUPPORTED_CURRENCIES: z.string().min(3).default("BRL,USD,EUR"),

  DATABASE_URL: z
    .string()
    .min(1)
    .default("postgresql://wagering:wagering_secret@localhost:5432/wagering_db"),
  DB_POOL_MIN: z.coerce.number().int().min(0).default(2),
  DB_POOL_MAX: z.coerce.number().int().min(1).default(20),
  DB_LOCK_TIMEOUT_MS: z.coerce.number().int().min(100).default(2000),
  DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(200).default(5000),

  AWS_REGION: z.string().min(1).default("us-east-1"),
  AWS_ACCESS_KEY_ID: z.string().min(1).default("test"),
  AWS_SECRET_ACCESS_KEY: z.string().min(1).default("test"),
  SQS_ENDPOINT: z.string().url().default("http://localhost:4566"),
  SQS_COMMANDS_QUEUE_NAME: z.string().min(1).default("wager-transactions.fifo"),
  SQS_COMMANDS_DLQ_NAME: z.string().min(1).default("wager-transactions-dlq.fifo"),
  SQS_EVENTS_QUEUE_NAME: z.string().min(1).default("wagering-events.fifo"),
  SQS_CONSUMER_NAME: z.string().min(1).default("wagering-sqs-consumer"),
  SQS_MAX_RECEIVE_COUNT: z.coerce.number().int().min(1).default(5),
  SQS_VISIBILITY_TIMEOUT_SECONDS: z.coerce.number().int().min(1).max(43200).default(30),

  OUTBOX_POLL_INTERVAL_MS: z.coerce.number().int().min(50).default(250),
  OUTBOX_BATCH_SIZE: z.coerce.number().int().min(1).max(500).default(50),
  OUTBOX_LEASE_SECONDS: z.coerce.number().int().min(5).default(30),
  OUTBOX_MAX_ATTEMPTS: z.coerce.number().int().min(1).default(15),
  PENDING_REF_POLL_INTERVAL_MS: z.coerce.number().int().min(100).default(1000),
  PENDING_REF_LEASE_SECONDS: z.coerce.number().int().min(2).default(15),
  PENDING_REF_MAX_ATTEMPTS: z.coerce.number().int().min(1).default(10),
  PENDING_REF_TTL_SECONDS: z.coerce.number().int().min(10).default(1800),
  WORKERS_AUTO_START: z.enum(["true", "false"]).optional(),
  WORKER_HEALTH_PORT: z.coerce.number().int().min(1).max(65535).optional(),

  AUTH_MODE: z.enum(["jwks", "noop"]).default("noop"),
  AUTH_JWKS_URI: z.string().url().optional(),
  AUTH_ISSUER: z.string().min(1).optional(),
  AUTH_AUDIENCE: z.string().min(1).optional(),
  ALLOW_INSECURE_NOOP_AUTH: z.enum(["true", "false"]).default("false"),

  SWAGGER_ENABLED: z.enum(["true", "false"]).optional(),
});

export type AppEnv = z.infer<typeof EnvSchema> & {
  rolesSet: ReadonlySet<string>;
  supportedCurrenciesSet: ReadonlySet<string>;
  workersAutoStart: boolean;
  swaggerEnabled: boolean;
};

let cachedEnv: AppEnv | undefined;

export function resetAppEnvCache(): void {
  cachedEnv = undefined;
}

export function loadAppEnv(raw: NodeJS.ProcessEnv = process.env): AppEnv {
  if (cachedEnv && raw === process.env) {
    return cachedEnv;
  }

  const parsed = EnvSchema.parse(raw);

  if (parsed.NODE_ENV === "production" && !raw.DATABASE_URL?.trim()) {
    throw new Error("DATABASE_URL must be explicitly provided when NODE_ENV=production");
  }

  const rolesSet = new Set(
    parsed.APP_ROLES.split(",")
      .map((r) => r.trim())
      .filter(Boolean),
  );

  // As travas de autenticação só se aplicam a processos que expõem a borda HTTP.
  // Processos sem o papel `api` (migrator, checkup, workers dedicados) não
  // autenticam requisições e não devem exigir credenciais de IdP para subir.
  const exposesHttpApi = rolesSet.has("api");

  if (
    exposesHttpApi &&
    parsed.AUTH_MODE === "jwks" &&
    (!parsed.AUTH_JWKS_URI || !parsed.AUTH_ISSUER || !parsed.AUTH_AUDIENCE)
  ) {
    throw new Error(
      "AUTH_MODE=jwks requires AUTH_JWKS_URI, AUTH_ISSUER and AUTH_AUDIENCE to be configured",
    );
  }

  if (
    exposesHttpApi &&
    parsed.NODE_ENV === "production" &&
    parsed.AUTH_MODE === "noop" &&
    parsed.ALLOW_INSECURE_NOOP_AUTH !== "true"
  ) {
    throw new Error(
      "AUTH_MODE=noop is forbidden when NODE_ENV=production unless ALLOW_INSECURE_NOOP_AUTH=true is explicitly set",
    );
  }

  const currencies = parsed.SUPPORTED_CURRENCIES.split(",")
    .map((c) => c.trim().toUpperCase())
    .filter(Boolean);

  for (const code of currencies) {
    if (!/^[A-Z]{3}$/.test(code)) {
      throw new Error(`Invalid ISO-4217 currency in SUPPORTED_CURRENCIES: '${code}'`);
    }
  }

  const workersAutoStart =
    parsed.WORKERS_AUTO_START !== undefined
      ? parsed.WORKERS_AUTO_START === "true"
      : parsed.NODE_ENV !== "test";

  // Swagger UI/OpenAPI ligado por padrão fora de produção; em produção só com opt-in explícito.
  const swaggerEnabled =
    parsed.SWAGGER_ENABLED !== undefined
      ? parsed.SWAGGER_ENABLED === "true"
      : parsed.NODE_ENV !== "production";

  const env: AppEnv = {
    ...parsed,
    rolesSet,
    supportedCurrenciesSet: new Set(currencies),
    workersAutoStart,
    swaggerEnabled,
  };

  if (raw === process.env) {
    cachedEnv = env;
  }
  return env;
}
