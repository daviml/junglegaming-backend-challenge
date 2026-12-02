import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import { AppModule } from "../src/app.module";
import { SystemCheckupService } from "../src/infrastructure/diagnostics/system-checkup.service";
import { StructuredLogger } from "../src/infrastructure/observability/structured-logger.service";

async function main(): Promise<void> {
  process.env.LOG_LEVEL = process.env.LOG_LEVEL ?? "warn";
  process.env.WORKERS_AUTO_START = "false";
  // O checkup roda como processo administrativo sem borda HTTP.
  process.env.APP_ROLES = "checkup";
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: new StructuredLogger(),
  });

  try {
    const checkup = app.get(SystemCheckupService);
    const report = await checkup.runFullCheckup();
    console.log(JSON.stringify(report, null, 2));
    if (report.overallStatus === "critical") {
      process.exitCode = 1;
    }
  } finally {
    await app.close();
  }
}

main().catch((err: unknown) => {
  console.error("System checkup failed:", err);
  process.exit(1);
});
