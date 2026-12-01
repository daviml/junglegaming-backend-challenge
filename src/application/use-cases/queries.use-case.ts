import {
  FailureCode,
  LedgerDirection,
  MoneyProps,
  WagerTransaction,
  WagerTransactionKind,
  WagerTransactionStatus,
} from "../../domain";
import {
  ProviderAccessDeniedError,
  ResourceNotFoundError,
} from "../errors/application.errors";
import { AuthenticatedPrincipal, UnitOfWorkPort } from "../ports/ports";

export interface WalletDetailsDto {
  id: string;
  playerId: string;
  balance: MoneyProps;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface LedgerEntryDto {
  id: string;
  walletId: string;
  transactionId: string;
  direction: LedgerDirection;
  money: MoneyProps;
  balanceBefore: MoneyProps;
  balanceAfter: MoneyProps;
  createdAt: string;
}

export interface PaginatedLedgerDto {
  walletId: string;
  items: LedgerEntryDto[];
  nextCursor: string | null;
}

export interface WagerTransactionDetailsDto {
  id: string;
  providerId: string;
  externalTransactionId: string;
  idempotencyKey: string;
  walletId: string;
  playerId: string;
  roundId: string;
  gameId: string;
  kind: WagerTransactionKind;
  status: WagerTransactionStatus;
  money: MoneyProps;
  referenceExternalTransactionId?: string;
  referenceTransactionId?: string;
  failureCode?: FailureCode;
  observedBalance?: MoneyProps;
  createdAt: string;
  processedAt?: string;
}

function mapTransactionToDto(tx: WagerTransaction): WagerTransactionDetailsDto {
  return {
    id: tx.id,
    providerId: tx.providerId,
    externalTransactionId: tx.externalTransactionId,
    idempotencyKey: tx.idempotencyKey,
    walletId: tx.walletId,
    playerId: tx.playerId,
    roundId: tx.roundId,
    gameId: tx.gameId,
    kind: tx.kind,
    status: tx.status,
    money: tx.money.toJSON(),
    ...(tx.referenceExternalTransactionId
      ? { referenceExternalTransactionId: tx.referenceExternalTransactionId }
      : {}),
    ...(tx.referenceTransactionId ? { referenceTransactionId: tx.referenceTransactionId } : {}),
    ...(tx.failureCode ? { failureCode: tx.failureCode } : {}),
    ...(tx.observedBalance ? { observedBalance: tx.observedBalance.toJSON() } : {}),
    createdAt: tx.createdAt.toISOString(),
    ...(tx.processedAt ? { processedAt: tx.processedAt.toISOString() } : {}),
  };
}

export class GetWalletUseCase {
  public constructor(private readonly unitOfWork: UnitOfWorkPort) {}

  public async execute(walletId: string): Promise<WalletDetailsDto> {
    return this.unitOfWork.runInTransaction(async (ctx) => {
      const wallet = await ctx.wallets.findById(walletId);
      if (!wallet) {
        throw new ResourceNotFoundError(
          "WALLET_NOT_FOUND",
          `Wallet '${walletId}' was not found`,
        );
      }

      return {
        id: wallet.id,
        playerId: wallet.playerId,
        balance: wallet.balance.toJSON(),
        version: wallet.version,
        createdAt: wallet.createdAt.toISOString(),
        updatedAt: wallet.updatedAt.toISOString(),
      };
    });
  }
}

export class ListWalletLedgerUseCase {
  public constructor(private readonly unitOfWork: UnitOfWorkPort) {}

  public async execute(params: {
    walletId: string;
    cursor?: string;
    limit?: number;
  }): Promise<PaginatedLedgerDto> {
    return this.unitOfWork.runInTransaction(async (ctx) => {
      const wallet = await ctx.wallets.findById(params.walletId);
      if (!wallet) {
        throw new ResourceNotFoundError(
          "WALLET_NOT_FOUND",
          `Wallet '${params.walletId}' was not found`,
        );
      }

      const page = await ctx.ledger.listByWalletCursor({
        walletId: wallet.id,
        cursor: params.cursor,
        limit: params.limit ?? 50,
      });

      return {
        walletId: wallet.id,
        items: page.items.map((entry) => ({
          id: entry.id,
          walletId: entry.walletId,
          transactionId: entry.transactionId,
          direction: entry.direction,
          money: entry.money.toJSON(),
          balanceBefore: entry.balanceBefore.toJSON(),
          balanceAfter: entry.balanceAfter.toJSON(),
          createdAt: entry.createdAt.toISOString(),
        })),
        nextCursor: page.nextCursor,
      };
    });
  }
}

export class GetWagerTransactionUseCase {
  public constructor(private readonly unitOfWork: UnitOfWorkPort) {}

  public async getById(
    transactionId: string,
    principal?: AuthenticatedPrincipal,
  ): Promise<WagerTransactionDetailsDto> {
    return this.unitOfWork.runInTransaction(async (ctx) => {
      const tx = await ctx.transactions.findById(transactionId);
      if (!tx) {
        throw new ResourceNotFoundError(
          "TRANSACTION_NOT_FOUND",
          `Transaction '${transactionId}' was not found`,
        );
      }

      // Anti-IDOR: a provider principal can never inspect another provider's transactions
      if (principal?.role === "provider" && principal.providerId !== tx.providerId) {
        throw new ResourceNotFoundError(
          "TRANSACTION_NOT_FOUND",
          `Transaction '${transactionId}' was not found`,
        );
      }

      return mapTransactionToDto(tx);
    });
  }

  public async getByProviderAndExternalId(
    providerId: string,
    externalTransactionId: string,
    principal?: AuthenticatedPrincipal,
  ): Promise<WagerTransactionDetailsDto> {
    if (principal?.role === "provider" && principal.providerId !== providerId) {
      throw new ProviderAccessDeniedError(
        `Provider '${principal.providerId}' cannot access transactions of provider '${providerId}'`,
      );
    }

    return this.unitOfWork.runInTransaction(async (ctx) => {
      const tx = await ctx.transactions.findByProviderAndExternalId(
        providerId,
        externalTransactionId,
      );
      if (!tx) {
        throw new ResourceNotFoundError(
          "TRANSACTION_NOT_FOUND",
          `Transaction '${providerId}:${externalTransactionId}' was not found`,
        );
      }

      return mapTransactionToDto(tx);
    });
  }
}
