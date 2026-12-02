import "reflect-metadata";
import { createServer } from "node:http";
import { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { AppModule } from "./app.module";
import { loadAppEnv } from "./infrastructure/config/env.config";
import { SqsService } from "./infrastructure/messaging/sqs.service";
import { StructuredLogger } from "./infrastructure/observability/structured-logger.service";
import { DatabaseService } from "./infrastructure/persistence/database.service";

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

    if (env.WORKER_HEALTH_PORT !== undefined) {
      const database = app.get(DatabaseService);
      const sqs = app.get(SqsService);

      const healthServer = createServer(async (req, res) => {
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Cache-Control", "no-store");

        const pathname = (req.url ?? "/").split("?")[0];

        if (req.method === "GET" && pathname === "/health/live") {
          res.statusCode = 200;
          res.end(
            JSON.stringify({
              status: "ok",
              timestamp: new Date().toISOString(),
            }),
          );
          return;
        }

        if (req.method === "GET" && pathname === "/health/ready") {
          try {
            const [postgresOk, sqsOk] = await Promise.all([
              database.ping(),
              sqs.ping(),
            ]);
            const ready = postgresOk && sqsOk;
            res.statusCode = ready ? 200 : 503;
            res.end(
              JSON.stringify({
                status: ready ? "ready" : "degraded",
                checks: {
                  postgres: postgresOk ? "up" : "unavailable",
                  sqs: sqsOk ? "up" : "unavailable",
                },
                timestamp: new Date().toISOString(),
              }),
            );
          } catch {
            res.statusCode = 503;
            res.end(
              JSON.stringify({
                status: "degraded",
                checks: {
                  postgres: "unavailable",
                  sqs: "unavailable",
                },
                timestamp: new Date().toISOString(),
              }),
            );
          }
          return;
        }

        res.statusCode = 404;
        res.end(JSON.stringify({ code: "NOT_FOUND", message: "Not Found" }));
      });

      await new Promise<void>((resolve, reject) => {
        healthServer.once("error", reject);
        healthServer.listen(env.WORKER_HEALTH_PORT, "0.0.0.0", () => {
          healthServer.off("error", reject);
          resolve();
        });
      });

      const closeHealthServer = () => {
        healthServer.closeIdleConnections?.();
        healthServer.close();
      };
      process.once("SIGTERM", closeHealthServer);
      process.once("SIGINT", closeHealthServer);

      logger.info("Wagering Processor worker initialized with HTTP healthcheck probe", {
        workerHealthPort: env.WORKER_HEALTH_PORT,
        roles: Array.from(env.rolesSet),
      });
    } else {
      logger.info("Wagering Processor worker initialized without HTTP listener", {
        roles: Array.from(env.rolesSet),
      });
    }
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
