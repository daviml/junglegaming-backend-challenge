import { applyDecorators } from "@nestjs/common";
import { ApiHeader, ApiResponse } from "@nestjs/swagger";
import { ErrorResponseModel } from "./openapi.models";

const STANDARD_ERROR_DESCRIPTIONS: Readonly<Record<number, string>> = {
  400: "Payload/parâmetros inválidos (INVALID_PAYLOAD, INVALID_MONEY, MISSING_IDEMPOTENCY_KEY, RESERVED_PROVIDER_ID...)",
  401: "Authorization Bearer ausente, malformado, inválido ou expirado",
  403: "Papel/scope insuficiente ou acesso a recurso de outro provedor",
  404: "Recurso não encontrado",
  409: "Conflito (ex.: Idempotency-Key reutilizada com payload diferente)",
  413: "Corpo acima de 32kb (PAYLOAD_TOO_LARGE)",
  422: "Regra de negócio violada (moeda não suportada, estouro de saldo...)",
  429: "Rate limit na borda (Nginx); repetir após Retry-After",
  503: "Contenção/indisponibilidade transitória do banco; seguro repetir com a mesma Idempotency-Key",
};

/** Documenta o header opcional `X-Correlation-Id`, aceito em todas as rotas e ecoado na resposta. */
export function ApiCorrelationIdHeader() {
  return ApiHeader({
    name: "X-Correlation-Id",
    required: false,
    description: "Id de correlação (1-128 chars [a-zA-Z0-9._:-]). Gerado pelo servidor quando ausente ou inválido.",
  });
}

/** Aplica respostas de erro padronizadas (`ErrorResponseModel`) para os status informados. */
export function ApiStandardErrorResponses(...statuses: number[]) {
  return applyDecorators(
    ...statuses.map((status) =>
      ApiResponse({
        status,
        description: STANDARD_ERROR_DESCRIPTIONS[status] ?? "Erro",
        type: ErrorResponseModel,
      }),
    ),
  );
}
