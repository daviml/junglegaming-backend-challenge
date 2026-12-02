import { DomainError } from "../../domain/shared/domain-error";

export class ResourceNotFoundError extends DomainError {
  public readonly code: string;

  public constructor(code: "WALLET_NOT_FOUND" | "TRANSACTION_NOT_FOUND", message: string) {
    super(message);
    this.code = code;
  }
}

export class ConflictError extends DomainError {
  public readonly code: string;

  public constructor(
    code: "WALLET_ALREADY_EXISTS" | "IDEMPOTENCY_CONFLICT",
    message: string,
  ) {
    super(message);
    this.code = code;
  }
}

export class ProviderAccessDeniedError extends DomainError {
  public readonly code = "PROVIDER_ACCESS_DENIED";

  public constructor(message: string) {
    super(message);
  }
}

export class UnsupportedCurrencyError extends DomainError {
  public readonly code = "UNSUPPORTED_CURRENCY";

  public constructor(currency: string) {
    super(`Currency '${currency}' is not enabled in SUPPORTED_CURRENCIES`);
  }
}

/**
 * Violação de unicidade detectada pela persistência (corrida entre submissões concorrentes).
 * Não estende `DomainError`: quando nenhum caso de uso a trata, continua sendo erro interno.
 */
export class UniqueConstraintViolationError extends Error {
  public readonly constraint?: string;

  public constructor(message: string, options?: { constraint?: string; cause?: unknown }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "UniqueConstraintViolationError";
    this.constraint = options?.constraint;
  }
}

/**
 * Falha transitória de banco (lock, timeout, indisponibilidade), segura para repetir com a
 * mesma `Idempotency-Key`. Traduzida pelo `UnitOfWorkPort`; vira `503` no HTTP e backoff
 * nos workers.
 */
export class TransientDatabaseError extends Error {
  public readonly sqlState?: string;

  public constructor(message: string, sqlState?: string) {
    super(message);
    this.name = "TransientDatabaseError";
    this.sqlState = sqlState;
  }
}
