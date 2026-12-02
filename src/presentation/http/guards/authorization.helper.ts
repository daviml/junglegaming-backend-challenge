import { ForbiddenException, UnauthorizedException } from "@nestjs/common";
import type { AuthenticatedPrincipal, PrincipalRole } from "../../../application/ports/ports";
import type { AuthenticatedRequest } from "./auth.guard";

export function requireAuthorization(
  req: AuthenticatedRequest,
  policy: {
    allowedRoles: readonly PrincipalRole[];
    requiredScope: string;
    action: string;
  },
): AuthenticatedPrincipal {
  const principal = req.principal;
  if (!principal) {
    throw new UnauthorizedException({
      code: "UNAUTHENTICATED",
      message: "Authentication principal is required",
    });
  }

  if (!policy.allowedRoles.includes(principal.role)) {
    throw new ForbiddenException({
      code: "INSUFFICIENT_ROLE",
      message: `Role '${principal.role}' is not permitted to perform '${policy.action}'`,
    });
  }

  if (
    !principal.scopes.has(policy.requiredScope) &&
    !principal.scopes.has("ops:backoffice")
  ) {
    throw new ForbiddenException({
      code: "INSUFFICIENT_SCOPE",
      message: `Missing required scope '${policy.requiredScope}' for '${policy.action}'`,
    });
  }

  return principal;
}
