import { SetMetadata } from "@nestjs/common";

export const IS_PUBLIC_ROUTE_KEY = "isPublicRoute";

/**
 * Marca explicitamente endpoints públicos (ex.: `/health/live`, `/health/ready`).
 * Todas as demais rotas passam pela catraca global `AuthGuard` (deny-by-default).
 */
export const Public = () => SetMetadata(IS_PUBLIC_ROUTE_KEY, true);
