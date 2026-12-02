/**
 * Taxonomia estável e legível por máquina para rejeições de negócio e falhas permanentes (§7.2).
 * Suficiente para o provedor decidir de forma determinística entre corrigir payload,
 * não reenviar (rejeição terminal) ou acionar suporte operacional.
 */
export enum FailureCode {
  InsufficientFunds = "INSUFFICIENT_FUNDS",
  ReversalInsufficientFunds = "REVERSAL_INSUFFICIENT_FUNDS",
  CurrencyMismatch = "CURRENCY_MISMATCH",
  WalletNotFound = "WALLET_NOT_FOUND",
  WalletPlayerMismatch = "WALLET_PLAYER_MISMATCH",
  ReferenceNotFound = "REFERENCE_NOT_FOUND",
  ReferenceContextMismatch = "REFERENCE_CONTEXT_MISMATCH",
  InvalidReferenceKind = "INVALID_REFERENCE_KIND",
  ReferenceNotProcessed = "REFERENCE_NOT_PROCESSED",
  ReferenceAmountMismatch = "REFERENCE_AMOUNT_MISMATCH",
  DuplicateReversal = "DUPLICATE_REVERSAL",
  ReferenceAlreadyReversed = "REFERENCE_ALREADY_REVERSED",
  PermanentInfrastructureFailure = "PERMANENT_INFRASTRUCTURE_FAILURE",
}
