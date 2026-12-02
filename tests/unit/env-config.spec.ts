import { describe, expect, it } from "bun:test";
import { loadAppEnv } from "../../src/infrastructure/config/env.config";

const PRODUCTION_BASE = {
  NODE_ENV: "production",
  DATABASE_URL: "postgresql://wagering:wagering_secret@postgres:5432/wagering_db",
} as const;

describe("loadAppEnv — authentication guards scoped to the api role", () => {
  it("allows AUTH_MODE=noop in production for the migrator role", () => {
    const env = loadAppEnv({ ...PRODUCTION_BASE, AUTH_MODE: "noop", APP_ROLES: "migrator" });

    expect(env.rolesSet.has("migrator")).toBe(true);
    expect(env.rolesSet.has("api")).toBe(false);
  });

  it("allows AUTH_MODE=noop in production for dedicated worker roles", () => {
    const env = loadAppEnv({
      ...PRODUCTION_BASE,
      AUTH_MODE: "noop",
      APP_ROLES: "consumer,outbox,pending-ref",
    });

    expect([...env.rolesSet].sort()).toEqual(["consumer", "outbox", "pending-ref"]);
  });

  it("allows the checkup role in production without IdP credentials", () => {
    expect(() =>
      loadAppEnv({ ...PRODUCTION_BASE, AUTH_MODE: "noop", APP_ROLES: "checkup" }),
    ).not.toThrow();
  });

  it("does not require JWKS settings when no process role exposes HTTP", () => {
    expect(() =>
      loadAppEnv({ ...PRODUCTION_BASE, AUTH_MODE: "jwks", APP_ROLES: "consumer,outbox" }),
    ).not.toThrow();
  });

  it("still forbids AUTH_MODE=noop in production for the api role", () => {
    expect(() =>
      loadAppEnv({ ...PRODUCTION_BASE, AUTH_MODE: "noop", APP_ROLES: "api" }),
    ).toThrow(/ALLOW_INSECURE_NOOP_AUTH=true/);
  });

  it("still forbids AUTH_MODE=noop in production when api is combined with worker roles", () => {
    expect(() =>
      loadAppEnv({ ...PRODUCTION_BASE, AUTH_MODE: "noop", APP_ROLES: "api,consumer,outbox" }),
    ).toThrow(/ALLOW_INSECURE_NOOP_AUTH=true/);
  });

  it("applies the guard to the default role set, which includes api", () => {
    expect(() => loadAppEnv({ ...PRODUCTION_BASE, AUTH_MODE: "noop" })).toThrow(
      /ALLOW_INSECURE_NOOP_AUTH=true/,
    );
  });

  it("still requires JWKS settings for the api role", () => {
    expect(() =>
      loadAppEnv({ ...PRODUCTION_BASE, AUTH_MODE: "jwks", APP_ROLES: "api" }),
    ).toThrow(/AUTH_JWKS_URI, AUTH_ISSUER and AUTH_AUDIENCE/);
  });

  it("still requires an explicit DATABASE_URL in production for non-api roles", () => {
    expect(() =>
      loadAppEnv({ NODE_ENV: "production", AUTH_MODE: "noop", APP_ROLES: "migrator" }),
    ).toThrow(/DATABASE_URL must be explicitly provided/);
  });
});

describe("loadAppEnv — SWAGGER_ENABLED", () => {
  it("enables OpenAPI docs by default outside production", () => {
    expect(loadAppEnv({ NODE_ENV: "development" }).swaggerEnabled).toBe(true);
    expect(loadAppEnv({ NODE_ENV: "test" }).swaggerEnabled).toBe(true);
  });

  it("disables OpenAPI docs by default in production", () => {
    expect(
      loadAppEnv({ ...PRODUCTION_BASE, AUTH_MODE: "noop", APP_ROLES: "migrator" }).swaggerEnabled,
    ).toBe(false);
  });

  it("honors an explicit SWAGGER_ENABLED override in both directions", () => {
    expect(
      loadAppEnv({
        ...PRODUCTION_BASE,
        AUTH_MODE: "noop",
        APP_ROLES: "migrator",
        SWAGGER_ENABLED: "true",
      }).swaggerEnabled,
    ).toBe(true);
    expect(
      loadAppEnv({ NODE_ENV: "development", SWAGGER_ENABLED: "false" }).swaggerEnabled,
    ).toBe(false);
  });
});
