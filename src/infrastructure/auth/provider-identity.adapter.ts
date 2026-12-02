import { ForbiddenException, Injectable, UnauthorizedException } from "@nestjs/common";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { AuthenticatedPrincipal, ProviderIdentityPort } from "../../application/ports/ports";
import { INTERNAL_PROVIDER_ID, isReservedProviderId } from "../../domain";
import { loadAppEnv } from "../config/env.config";

const NOOP_BACKOFFICE_SCOPES = [
  "wallets:write",
  "wallets:read",
  "wagering:write",
  "wagering:read",
  "ops:reconcile",
  "ops:backoffice",
] as const;

/**
 * Ponto de extensão de identidade externa (§2).
 * - `AUTH_MODE=jwks`: valida JWT assinado por IdP OIDC externo (Keycloak/Zitadel) via JWKS,
 *   extraindo `provider_id` e `scope` para isolamento multi-tenant entre provedores.
 * - `AUTH_MODE=noop`: modo explícito de desenvolvimento/avaliação rápida sem IdP externo.
 *   Aceita `Bearer provider:<providerId>` ou `Bearer backoffice` (ou default `backoffice` se ausente).
 */
@Injectable()
export class ProviderIdentityAdapter implements ProviderIdentityPort {
  private readonly jwks?: ReturnType<typeof createRemoteJWKSet>;

  public constructor() {
    const env = loadAppEnv();
    if (env.AUTH_MODE === "jwks" && env.AUTH_JWKS_URI) {
      this.jwks = createRemoteJWKSet(new URL(env.AUTH_JWKS_URI), {
        timeoutDuration: 3_000,
        cooldownDuration: 30_000,
      });
    }
  }

  public async authenticateBearerToken(
    authorizationHeader?: string,
  ): Promise<AuthenticatedPrincipal> {
    const env = loadAppEnv();

    if (env.AUTH_MODE === "noop") {
      if (!authorizationHeader) {
        return {
          subject: "noop-backoffice",
          role: "backoffice",
          scopes: new Set(NOOP_BACKOFFICE_SCOPES),
        };
      }

      const token = this.extractBearerToken(authorizationHeader);
      if (token === "backoffice") {
        return {
          subject: "noop-backoffice",
          role: "backoffice",
          scopes: new Set(NOOP_BACKOFFICE_SCOPES),
        };
      }

      if (token.startsWith("provider:")) {
        const providerId = token.slice("provider:".length).trim();
        if (!providerId) {
          throw new UnauthorizedException("Invalid provider token format");
        }
        this.assertProviderIdNotReserved(providerId);
        return {
          subject: `provider:${providerId}`,
          role: "provider",
          providerId,
          scopes: new Set(["wagering:write", "wagering:read"]),
        };
      }

      throw new UnauthorizedException(
        "Unsupported noop Bearer token; expected 'Bearer provider:<id>' or 'Bearer backoffice'",
      );
    }

    if (!authorizationHeader) {
      throw new UnauthorizedException("Missing Authorization Bearer header");
    }

    const token = this.extractBearerToken(authorizationHeader);
    if (!this.jwks || !env.AUTH_ISSUER || !env.AUTH_AUDIENCE) {
      throw new UnauthorizedException("JWKS identity provider is not configured");
    }

    try {
      const { payload } = await jwtVerify(token, this.jwks, {
        issuer: env.AUTH_ISSUER,
        audience: env.AUTH_AUDIENCE,
        algorithms: ["RS256", "ES256"],
      });

      const rawScopes = typeof payload.scope === "string" ? payload.scope.split(" ") : [];
      const scopes = new Set(rawScopes.filter(Boolean));
      const providerId =
        typeof payload.provider_id === "string" && payload.provider_id.trim().length > 0
          ? payload.provider_id.trim()
          : undefined;

      const hasExplicitBackofficeRole =
        payload.role === "backoffice" ||
        (Array.isArray(payload.roles) && payload.roles.includes("backoffice"));

      const hasBackofficePrivilege =
        hasExplicitBackofficeRole ||
        scopes.has("ops:backoffice") ||
        scopes.has("ops:reconcile") ||
        scopes.has("wallets:write") ||
        scopes.has("wallets:read");

      if (providerId) {
        this.assertProviderIdNotReserved(providerId);
        return {
          subject: payload.sub ?? `provider:${providerId}`,
          role: "provider",
          providerId,
          scopes,
        };
      }

      if (hasBackofficePrivilege) {
        return {
          subject: payload.sub ?? "backoffice",
          role: "backoffice",
          scopes,
        };
      }

      throw new ForbiddenException({
        code: "INSUFFICIENT_SCOPE",
        message: "JWT lacks both provider_id and backoffice role/scopes",
      });
    } catch (err: unknown) {
      if (err instanceof ForbiddenException || err instanceof UnauthorizedException) {
        throw err;
      }
      throw new UnauthorizedException("Invalid or expired Bearer token");
    }
  }

  private extractBearerToken(header: string): string {
    const parts = header.trim().split(/\s+/);
    if (parts.length !== 2 || parts[0]!.toLowerCase() !== "bearer" || !parts[1]) {
      throw new UnauthorizedException("Expected 'Authorization: Bearer <token>'");
    }
    return parts[1];
  }

  private assertProviderIdNotReserved(providerId: string): void {
    if (isReservedProviderId(providerId)) {
      throw new ForbiddenException({
        code: "RESERVED_PROVIDER_ID",
        message: `providerId '${INTERNAL_PROVIDER_ID}' is reserved for internal system transactions`,
      });
    }
  }
}
