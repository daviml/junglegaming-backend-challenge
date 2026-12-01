import { Injectable, UnauthorizedException } from "@nestjs/common";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { AuthenticatedPrincipal, ProviderIdentityPort } from "../../application/ports/ports";
import { loadAppEnv } from "../config/env.config";

/**
 * Ponto de extensão de identidade externa (§2).
 * - `AUTH_MODE=jwks`: valida JWT assinado por IdP OIDC externo (Keycloak/Zitadel) via JWKS,
 *   extraindo `provider_id` e `scope` para isolamento multi-tenant entre provedores.
 * - `AUTH_MODE=noop`: modo explícito de desenvolvimento/avaliação rápida sem IdP externo.
 *   Aceita `Bearer dev:<providerId>` ou `Bearer backoffice` (ou default `backoffice` se ausente).
 */
@Injectable()
export class ProviderIdentityAdapter implements ProviderIdentityPort {
  private readonly jwks?: ReturnType<typeof createRemoteJWKSet>;

  public constructor() {
    const env = loadAppEnv();
    if (env.AUTH_MODE === "jwks" && env.AUTH_JWKS_URI) {
      this.jwks = createRemoteJWKSet(new URL(env.AUTH_JWKS_URI));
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
          scopes: new Set(["wallets:write", "wallets:read", "wagering:write", "ops:reconcile"]),
        };
      }

      const token = this.extractBearerToken(authorizationHeader);
      if (token.startsWith("provider:")) {
        const providerId = token.slice("provider:".length).trim();
        if (!providerId) {
          throw new UnauthorizedException("Invalid provider token format");
        }
        return {
          subject: `provider:${providerId}`,
          role: "provider",
          providerId,
          scopes: new Set(["wagering:write", "wagering:read", "wallets:read"]),
        };
      }

      return {
        subject: "noop-backoffice",
        role: "backoffice",
        scopes: new Set(["wallets:write", "wallets:read", "wagering:write", "ops:reconcile"]),
      };
    }

    if (!authorizationHeader) {
      throw new UnauthorizedException("Missing Authorization Bearer header");
    }

    const token = this.extractBearerToken(authorizationHeader);
    if (!this.jwks || !env.AUTH_ISSUER) {
      throw new UnauthorizedException("JWKS identity provider is not configured");
    }

    try {
      const { payload } = await jwtVerify(token, this.jwks, {
        issuer: env.AUTH_ISSUER,
        ...(env.AUTH_AUDIENCE ? { audience: env.AUTH_AUDIENCE } : {}),
      });

      const rawScopes = typeof payload.scope === "string" ? payload.scope.split(" ") : [];
      const scopes = new Set(rawScopes.filter(Boolean));
      const providerId =
        typeof payload.provider_id === "string" ? payload.provider_id : undefined;

      return {
        subject: payload.sub ?? "unknown",
        role: providerId ? "provider" : "backoffice",
        providerId,
        scopes,
      };
    } catch {
      throw new UnauthorizedException("Invalid or expired Bearer token");
    }
  }

  private extractBearerToken(header: string): string {
    const [scheme, value] = header.split(" ");
    if (!scheme || scheme.toLowerCase() !== "bearer" || !value?.trim()) {
      throw new UnauthorizedException("Expected 'Authorization: Bearer <token>'");
    }
    return value.trim();
  }
}
