export abstract class DomainError extends Error {
  public abstract readonly code: string;

  protected constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

export class InvalidMoneyError extends DomainError {
  public readonly code = "INVALID_MONEY";

  public constructor(message: string) {
    super(message);
  }
}

export class CurrencyMismatchError extends DomainError {
  public readonly code = "CURRENCY_MISMATCH";

  public constructor(expectedCurrency: string, actualCurrency: string) {
    super(`Currency mismatch: expected ${expectedCurrency}, received ${actualCurrency}`);
  }
}

export class InvalidTransactionStateError extends DomainError {
  public readonly code = "INVALID_TRANSACTION_STATE";

  public constructor(currentStatus: string, attemptedTransition: string) {
    super(`Cannot transition transaction from terminal/invalid state '${currentStatus}' via '${attemptedTransition}'`);
  }
}

export class LedgerImbalanceError extends DomainError {
  public readonly code = "LEDGER_IMBALANCE";

  public constructor(message: string) {
    super(message);
  }
}

export class DomainInvariantError extends DomainError {
  public readonly code: string;

  public constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}
