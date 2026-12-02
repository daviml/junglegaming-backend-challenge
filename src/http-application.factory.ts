import type { LoggerService } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { AppModule } from "./app.module";

export const HTTP_JSON_BODY_LIMIT = "32kb";

/**
 * Bootstrap HTTP único (produção e testes). `bodyParser: false` impede que o Nest registre o
 * parser JSON padrão (100kb) antes do nosso, garantindo que o limite de 32kb valha de fato e
 * que payloads maiores terminem em `413 PAYLOAD_TOO_LARGE` pelo `GlobalExceptionFilter`.
 */
export async function createHttpApplication(
  logger: LoggerService,
): Promise<NestExpressApplication> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger,
    bodyParser: false,
  });

  app.disable("x-powered-by");
  app.useBodyParser("json", { limit: HTTP_JSON_BODY_LIMIT });
  app.enableShutdownHooks();
  return app;
}
