import {
  INTERNAL_PROVIDER_ID,
  computePayloadHash,
  LedgerDirection,
  Money,
  MoneyProps,
  OutboxMessage,
  WagerTransaction,
  WagerTransactionKind,
  Wallet,
  WalletBalanceChanged,
  WalletLedgerEntry,
} from "../../domain";
import {
  ConflictError,
  UniqueConstraintViolationError,
  UnsupportedCurrencyError,
} from "../errors/application.errors";
import {
  ClockPort,
  IdGeneratorPort,
  ObservabilityPort,
  UnitOfWorkPort,
} from "../ports/ports";

export interface OpenWalletInput {
  playerId: string;
  initialBalance: MoneyProps;
  correlationId: string;
}

export interface OpenWalletOutput {
  id: string;
  playerId: string;
  balance: MoneyProps;
  version: number;
}

/**
 * Cria uma nova carteira (`POST /wallets`, §9).
 * Quando `initialBalance > 0`, grava atomicamente na mesma transação SQL uma transação
 * interna `OPENING`, o lançamento `CREDIT` correspondente no ledger (`wallet_version = 1`)
 * e o evento de integração `WalletBalanceChanged` na Outbox.
 */
export class OpenWalletUseCase {
  public constructor(
    private readonly unitOfWork: UnitOfWorkPort,
    private readonly idGenerator: IdGeneratorPort,
    private readonly clock: ClockPort,
    private readonly supportedCurrencies: ReadonlySet<string>,
    private readonly observability?: ObservabilityPort,
  ) {}

  public async execute(input: OpenWalletInput): Promise<OpenWalletOutput> {
    const playerId = input.playerId.trim();
    const initialMoney = Money.from(input.initialBalance);

    if (!this.supportedCurrencies.has(initialMoney.currency)) {
      throw new UnsupportedCurrencyError(initialMoney.currency);
    }

    const now = this.clock.now();
    const walletId = this.idGenerator.newId();

    try {
      const opened = await this.unitOfWork.runInTransaction(async (ctx) => {
        const existing = await ctx.wallets.findByPlayerAndCurrency(
          playerId,
          initialMoney.currency,
        );
        if (existing) {
          throw new ConflictError(
            "WALLET_ALREADY_EXISTS",
            `Wallet already exists for player '${playerId}' and currency '${initialMoney.currency}'`,
          );
        }

        const wallet = Wallet.open({
          id: walletId,
          playerId,
          initialBalance: initialMoney,
          createdAt: now,
        });
        await ctx.wallets.insert(wallet);

        if (initialMoney.isPositive()) {
          const openingTxId = this.idGenerator.newId();
          const payloadHash = computePayloadHash({
            kind: WagerTransactionKind.Opening,
            walletId,
            playerId,
            money: initialMoney.toJSON(),
          });

          const openingTx = WagerTransaction.create({
            id: openingTxId,
            providerId: INTERNAL_PROVIDER_ID,
            externalTransactionId: `opening:${walletId}`,
            idempotencyKey: `opening:${walletId}`,
            payloadHash,
            walletId,
            playerId,
            roundId: `opening:${walletId}`,
            gameId: "wallet-opening",
            kind: WagerTransactionKind.Opening,
            money: initialMoney,
            allowInternalOpening: true,
            createdAt: now,
          });
          openingTx.markProcessed(undefined, initialMoney, now);
          await ctx.transactions.insert(openingTx);

          const openingEntry = WalletLedgerEntry.create({
            id: this.idGenerator.newId(),
            walletId,
            transactionId: openingTxId,
            direction: LedgerDirection.Credit,
            money: initialMoney,
            balanceBefore: Money.zero(initialMoney.currency),
            balanceAfter: initialMoney,
            walletVersion: 1,
            createdAt: now,
          });
          await ctx.ledger.insert(openingEntry);

          const balanceEvent = WalletBalanceChanged.from(wallet, openingEntry, {
            eventId: this.idGenerator.newId(),
            correlationId: input.correlationId,
            occurredAt: now,
          });
          await ctx.outbox.insertMany([OutboxMessage.enqueue(balanceEvent)]);
        }

        return {
          id: wallet.id,
          playerId: wallet.playerId,
          balance: wallet.balance.toJSON(),
          version: wallet.version,
        };
      });

      this.observability?.info("Wallet opened", {
        walletId: opened.id,
        playerId: opened.playerId,
        currency: opened.balance.currency,
        version: opened.version,
      });

      return opened;
    } catch (err: unknown) {
      if (err instanceof UniqueConstraintViolationError) {
        throw new ConflictError(
          "WALLET_ALREADY_EXISTS",
          `Wallet already exists for player '${playerId}' and currency '${initialMoney.currency}'`,
        );
      }
      throw err;
    }
  }
}
