import { DomainInvariantError, InvalidTransactionStateError } from "../shared/domain-error";
import { FailureCode } from "../shared/failure-code";
import { Money } from "../shared/money";
import { LedgerDirection } from "../wallet/wallet-ledger-entry";

/**
 * Namespace reservado às transações internas do sistema (ex.: `OPENING` de saldo inicial).
 * Nenhum provedor externo pode operar ou consultar transações sob este `providerId`.
 */
export const INTERNAL_PROVIDER_ID = "internal";

export function isReservedProviderId(providerId: string): boolean {
  return providerId.trim().toLowerCase() === INTERNAL_PROVIDER_ID;
}

export enum WagerTransactionKind {
  Opening = "OPENING",
  Bet = "BET",
  Win = "WIN",
  Loss = "LOSS",
  Refund = "REFUND",
  Rollback = "ROLLBACK",
}

export enum WagerTransactionStatus {
  Pending = "PENDING",
  PendingReference = "PENDING_REFERENCE",
  Processed = "PROCESSED",
  Rejected = "REJECTED",
  Failed = "FAILED",
}

export interface CreateWagerTransactionProps {
  id: string;
  providerId: string;
  externalTransactionId: string;
  idempotencyKey: string;
  payloadHash: string;
  walletId: string;
  playerId: string;
  roundId: string;
  gameId: string;
  kind: WagerTransactionKind;
  money: Money;
  referenceExternalTransactionId?: string;
  allowInternalOpening?: boolean;
  createdAt?: Date;
}

export interface WagerTransactionState {
  id: string;
  providerId: string;
  externalTransactionId: string;
  idempotencyKey: string;
  payloadHash: string;
  walletId: string;
  playerId: string;
  roundId: string;
  gameId: string;
  kind: WagerTransactionKind;
  money: Money;
  referenceExternalTransactionId?: string;
  createdAt: Date;
  status: WagerTransactionStatus;
  referenceTransactionId?: string;
  failureCode?: FailureCode;
  observedBalance?: Money;
  processedAt?: Date;
}

/**
 * Entidade de transação de aposta com máquina de estados explícita (§6.3 e §7).
 * Estados terminais (`PROCESSED`, `REJECTED`, `FAILED`) são imutáveis.
 */
export class WagerTransaction {
  private constructor(
    public readonly id: string,
    public readonly providerId: string,
    public readonly externalTransactionId: string,
    public readonly idempotencyKey: string,
    public readonly payloadHash: string,
    public readonly walletId: string,
    public readonly playerId: string,
    public readonly roundId: string,
    public readonly gameId: string,
    public readonly kind: WagerTransactionKind,
    public readonly money: Money,
    public readonly referenceExternalTransactionId: string | undefined,
    public readonly createdAt: Date,
    private _status: WagerTransactionStatus,
    private _referenceTransactionId?: string,
    private _failureCode?: FailureCode,
    private _observedBalance?: Money,
    private _processedAt?: Date,
  ) {}

  public static create(props: CreateWagerTransactionProps): WagerTransaction {
    if (isReservedProviderId(props.providerId) && !props.allowInternalOpening) {
      throw new DomainInvariantError(
        "RESERVED_PROVIDER_ID",
        `providerId '${INTERNAL_PROVIDER_ID}' is reserved for internal system transactions`,
      );
    }

    if (props.kind === WagerTransactionKind.Opening && !props.allowInternalOpening) {
      throw new DomainInvariantError(
        "INTERNAL_KIND_FORBIDDEN",
        "OPENING transactions are strictly internal and cannot be submitted externally",
      );
    }

    if (
      props.kind === WagerTransactionKind.Bet &&
      props.referenceExternalTransactionId !== undefined
    ) {
      throw new DomainInvariantError(
        "UNEXPECTED_REFERENCE_TRANSACTION",
        "BET transactions must not include referenceExternalTransactionId",
      );
    }

    if (
      (props.kind === WagerTransactionKind.Refund || props.kind === WagerTransactionKind.Rollback) &&
      (!props.referenceExternalTransactionId || !props.referenceExternalTransactionId.trim())
    ) {
      throw new DomainInvariantError(
        "MISSING_REFERENCE_TRANSACTION",
        `${props.kind} requires referenceExternalTransactionId`,
      );
    }

    if (props.kind !== WagerTransactionKind.Loss && !props.money.isPositive()) {
      throw new DomainInvariantError(
        "NON_POSITIVE_WAGER_AMOUNT",
        `${props.kind} amount must be strictly greater than zero`,
      );
    }

    return new WagerTransaction(
      props.id,
      props.providerId,
      props.externalTransactionId,
      props.idempotencyKey,
      props.payloadHash,
      props.walletId,
      props.playerId,
      props.roundId,
      props.gameId,
      props.kind,
      props.money,
      props.referenceExternalTransactionId,
      props.createdAt ?? new Date(),
      WagerTransactionStatus.Pending,
    );
  }

  /** Reconstrução a partir do banco — não revalida regras de transição (§6.0). */
  public static rehydrate(state: WagerTransactionState): WagerTransaction {
    return new WagerTransaction(
      state.id,
      state.providerId,
      state.externalTransactionId,
      state.idempotencyKey,
      state.payloadHash,
      state.walletId,
      state.playerId,
      state.roundId,
      state.gameId,
      state.kind,
      state.money,
      state.referenceExternalTransactionId,
      state.createdAt,
      state.status,
      state.referenceTransactionId,
      state.failureCode,
      state.observedBalance,
      state.processedAt,
    );
  }

  public get status(): WagerTransactionStatus {
    return this._status;
  }

  public get referenceTransactionId(): string | undefined {
    return this._referenceTransactionId;
  }

  public get failureCode(): FailureCode | undefined {
    return this._failureCode;
  }

  public get observedBalance(): Money | undefined {
    return this._observedBalance;
  }

  public get processedAt(): Date | undefined {
    return this._processedAt;
  }

  public markProcessed(
    referenceTransactionId: string | undefined,
    observedBalance: Money,
    at: Date = new Date(),
  ): void {
    this.assertNonTerminal("markProcessed");
    this._status = WagerTransactionStatus.Processed;
    this._referenceTransactionId = referenceTransactionId;
    this._observedBalance = observedBalance;
    this._failureCode = undefined;
    this._processedAt = at;
  }

  public markPendingReference(observedBalance?: Money): void {
    this.assertNonTerminal("markPendingReference");
    this._status = WagerTransactionStatus.PendingReference;
    if (observedBalance) {
      this._observedBalance = observedBalance;
    }
  }

  public reject(code: FailureCode, observedBalance?: Money, at: Date = new Date()): void {
    this.assertNonTerminal("reject");
    this._status = WagerTransactionStatus.Rejected;
    this._failureCode = code;
    if (observedBalance) {
      this._observedBalance = observedBalance;
    }
    this._processedAt = at;
  }

  public fail(code: FailureCode, at: Date = new Date()): void {
    this.assertNonTerminal("fail");
    this._status = WagerTransactionStatus.Failed;
    this._failureCode = code;
    this._processedAt = at;
  }

  public isTerminal(): boolean {
    return (
      this._status === WagerTransactionStatus.Processed ||
      this._status === WagerTransactionStatus.Rejected ||
      this._status === WagerTransactionStatus.Failed
    );
  }

  public affectsBalance(): boolean {
    return this.kind !== WagerTransactionKind.Loss;
  }

  public requiresReference(): boolean {
    return (
      this.kind === WagerTransactionKind.Refund ||
      this.kind === WagerTransactionKind.Rollback
    );
  }

  public matchesPayload(payloadHash: string): boolean {
    return this.payloadHash === payloadHash;
  }

  public ledgerDirectionFor(reference?: WagerTransaction): LedgerDirection {
    switch (this.kind) {
      case WagerTransactionKind.Opening:
      case WagerTransactionKind.Win:
      case WagerTransactionKind.Refund:
        return LedgerDirection.Credit;
      case WagerTransactionKind.Bet:
        return LedgerDirection.Debit;
      case WagerTransactionKind.Rollback: {
        if (!reference) {
          throw new DomainInvariantError(
            "ROLLBACK_REFERENCE_REQUIRED",
            "Cannot determine ledger direction of ROLLBACK without its referenced transaction",
          );
        }
        const refDirection = reference.ledgerDirectionFor();
        return refDirection === LedgerDirection.Debit
          ? LedgerDirection.Credit
          : LedgerDirection.Debit;
      }
      case WagerTransactionKind.Loss:
        throw new DomainInvariantError(
          "LOSS_HAS_NO_LEDGER_DIRECTION",
          "LOSS transactions do not generate ledger entries",
        );
    }
  }

  private assertNonTerminal(operation: string): void {
    if (this.isTerminal()) {
      throw new InvalidTransactionStateError(this._status, operation);
    }
  }
}
