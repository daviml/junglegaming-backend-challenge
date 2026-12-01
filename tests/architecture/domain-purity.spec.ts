import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import "reflect-metadata";
import { HealthController } from "../../src/presentation/http/controllers/health.controller";
import { OpsController } from "../../src/presentation/http/controllers/ops.controller";
import { WageringController } from "../../src/presentation/http/controllers/wagering.controller";
import { WalletsController } from "../../src/presentation/http/controllers/wallets.controller";
import { IS_PUBLIC_ROUTE_KEY } from "../../src/presentation/http/decorators/public.decorator";

const ROOT = process.cwd();

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...collectTsFiles(full));
    } else if (entry.endsWith(".ts")) {
      out.push(full);
    }
  }
  return out;
}

describe("Architecture & Security Boundary Guardrails", () => {
  it("keeps src/domain 100% pure without framework, ORM or SDK dependencies", () => {
    const forbiddenImports = [
      "@nestjs/",
      "@mikro-orm/",
      "@aws-sdk/",
      "express",
      "pino",
      "prom-client",
      "jose",
    ];

    const domainFiles = collectTsFiles(join(ROOT, "src/domain"));
    expect(domainFiles.length).toBeGreaterThan(0);

    for (const file of domainFiles) {
      const source = readFileSync(file, "utf8");
      for (const forbidden of forbiddenImports) {
        expect(source.includes(forbidden)).toBe(false);
      }
      // Domain cannot depend on application, infrastructure or presentation layers
      expect(source).not.toMatch(/from\s+["'](?:\.\.\/)+(?:application|infrastructure|presentation)/);
    }
  });

  it("keeps src/application independent of NestJS, MikroORM and HTTP/SQS adapters", () => {
    const forbiddenImports = ["@nestjs/", "@mikro-orm/", "@aws-sdk/", "express"];
    const appFiles = collectTsFiles(join(ROOT, "src/application"));
    expect(appFiles.length).toBeGreaterThan(0);

    for (const file of appFiles) {
      const source = readFileSync(file, "utf8");
      for (const forbidden of forbiddenImports) {
        if (source.includes(forbidden)) {
          throw new Error(
            `Forbidden import '${forbidden}' found in ${relative(ROOT, file)}`,
          );
        }
      }
    }
  });

  it("enforces explicit @Public() metadata only on operational health/metrics endpoints (deny-by-default ratchet)", () => {
    const proto = HealthController.prototype;
    expect(Reflect.getMetadata(IS_PUBLIC_ROUTE_KEY, proto.live)).toBe(true);
    expect(Reflect.getMetadata(IS_PUBLIC_ROUTE_KEY, proto.ready)).toBe(true);
    expect(Reflect.getMetadata(IS_PUBLIC_ROUTE_KEY, proto.prometheusMetrics)).toBe(true);

    const protectedControllers = [WalletsController, WageringController, OpsController];
    for (const ctrl of protectedControllers) {
      expect(Reflect.getMetadata(IS_PUBLIC_ROUTE_KEY, ctrl)).toBeUndefined();
      for (const key of Object.getOwnPropertyNames(ctrl.prototype)) {
        if (key === "constructor") continue;
        const handler = (ctrl.prototype as unknown as Record<string, unknown>)[key];
        if (typeof handler === "function") {
          expect(Reflect.getMetadata(IS_PUBLIC_ROUTE_KEY, handler)).toBeUndefined();
        }
      }
    }
  });
});
