import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { AppModule } from "./app.module";
import { loadAppEnv } from "./infrastructure/config/env.config";
import { StructuredLogger } from "./infrastructure/observability/structured-logger.service";

async function bootstrap(): Promise<void> {
  const env = loadAppEnv();
  const logger = new StructuredLogger();

  if (env.NODE_ENV === "production" && env.AUTH_MODE === "noop") {
    logger.warn(
      "SECURITY WARNING: Running with AUTH_MODE=noop in production mode via ALLOW_INSECURE_NOOP_AUTH=true",
    );
  }

  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger,
    bodyParser: true,
  });

  app.disable("x-powered-by");
  app.useBodyParser("json", { limit: "32kb" });
  app.enableShutdownHooks();

  if (env.rolesSet.has("api")) {
    await app.listen(env.PORT, "0.0.0.0");
    const httpServer = app.getHttpServer() as { closeIdleConnections?: () => void };
    const releaseIdleOnSignal = () => {
      httpServer.closeIdleConnections?.();
    };
    process.once("SIGTERM", releaseIdleOnSignal);
    process.once("SIGINT", releaseIdleOnSignal);

    logger.info("Wagering Processor HTTP server listening", {
      port: env.PORT,
      roles: Array.from(env.rolesSet),
      authMode: env.AUTH_MODE,
    });
  } else {
    await app.init();
    logger.info("Wagering Processor worker initialized without HTTP listener", {
      roles: Array.from(env.rolesSet),
    });
  }
}

bootstrap().catch((err: unknown) => {
  console.error(
    JSON.stringify({
      level: "fatal",
      msg: "Failed to bootstrap Wagering Processor",
      error: err instanceof Error ? err.message : String(err),
    }),
  );
  process.exit(1);
});
