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
