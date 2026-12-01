import { CanActivate, ExecutionContext, Injectable } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import type { Request } from "express";
import { AuthenticatedPrincipal } from "../../../application/ports/ports";
import { ProviderIdentityAdapter } from "../../../infrastructure/auth/provider-identity.adapter";
import { CorrelationContext } from "../../../infrastructure/observability/correlation.context";
import { IS_PUBLIC_ROUTE_KEY } from "../decorators/public.decorator";

export interface AuthenticatedRequest extends Request {
  principal?: AuthenticatedPrincipal;
}

@Injectable()
export class AuthGuard implements CanActivate {
  public constructor(
    private readonly reflector: Reflector,
    private readonly identityAdapter: ProviderIdentityAdapter,
  ) {}

  public async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_ROUTE_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (isPublic) {
      return true;
    }

    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const principal = await this.identityAdapter.authenticateBearerToken(
      req.headers.authorization,
    );

    req.principal = principal;
    if (principal.providerId) {
      CorrelationContext.enrich({ providerId: principal.providerId });
    }

    return true;
  }
}
