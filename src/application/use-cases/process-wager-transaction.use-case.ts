import {
  computePayloadHash,
  DomainInvariantError,
  FailureCode,
  InboxMessage,
  IntegrationEvent,
  isReservedProviderId,
  LedgerDirection,
  Money,
  MoneyProps,
  OutboxMessage,
  WagerTransaction,
  WagerTransactionKind,
  WagerTransactionPendingReference,
  WagerTransactionProcessed,
  WagerTransactionRejected,
  WagerTransactionStatus,
  Wallet,
  WalletBalanceChanged,
  WalletLedgerEntry,
} from "../../domain";
import {
  ConflictError,
  ProviderAccessDeniedError,
  ResourceNotFoundError,
  UniqueConstraintViolationError,
} from "../errors/application.errors";
import {
  ClockPort,
  IdGeneratorPort,
  ObservabilityPort,
  TransactionalContext,
  UnitOfWorkPort,
} from "../ports/ports";

export interface SqsInboxEnvelope {
  consumerName: string;
  messageId: string;
}

export interface ProcessWagerTransactionInput {
  idempotencyKey: string;
  providerId: string;
  externalTransactionId: string;
  playerId: string;
  walletId: string;
  roundId: string;
  gameId: string;
  kind: WagerTransactionKind;
  money: MoneyProps;
  referenceExternalTransactionId?: string;
  correlationId: string;
  causationId?: string;
  callerProviderId?: string;
  channel: "http" | "sqs";
  inboxEnvelope?: SqsInboxEnvelope;
}

export interface ProcessWagerTransactionOutput {
  transactionId: string;
  status: WagerTransactionStatus;
  balance: MoneyProps;
  failureCode?: FailureCode;
  idempotentReplay: boolean;
}

/**
 * Avalia regras de referência e aplica o efeito financeiro sobre uma `Wallet` já travada
 * com `SELECT ... FOR UPDATE` (reutilizado tanto na submissão inicial quanto no worker
 * de `PENDING_REFERENCE`).
 */
export async function applyWagerRulesUnderWalletLock(params: {
  tx: WagerTransaction;
  wallet: Wallet;
  ctx: TransactionalContext;
  idGenerator: IdGeneratorPort;
  now: Date;
  correlationId: string;
  causationId?: string;
  allowPendingReference: boolean;
}): Promise<{
  ledgerEntry?: WalletLedgerEntry;
  events: Array<IntegrationEvent<unknown>>;
}> {
  const { tx, wallet, ctx, idGenerator, now, correlationId, causationId } = params;
  const events: Array<IntegrationEvent<unknown>> = [];

  const eventContext = () => ({
    eventId: idGenerator.newId(),
    correlationId,
    causationId,
    occurredAt: now,
  });

  const rejectWith = (code: FailureCode) => {
    tx.reject(code, wallet.balance, now);
    events.push(WagerTransactionRejected.from(tx, eventContext()));
    return { events };
  };

  // 1. Validação de posse do jogador
  if (wallet.playerId !== tx.playerId) {
    return rejectWith(FailureCode.WalletPlayerMismatch);
  }

  // 2. Validação de moeda
  if (wallet.currency !== tx.money.currency) {
    return rejectWith(FailureCode.CurrencyMismatch);
  }

  // 3. Resolução da referência e invariantes (REFUND, ROLLBACK ou WIN com referência explícita)
  let refTx: WagerTransaction | null = null;
  if (tx.referenceExternalTransactionId) {
    refTx = await ctx.transactions.findByProviderAndExternalId(
      tx.providerId,
      tx.referenceExternalTransactionId,
    );

    if (!refTx || !refTx.isTerminal()) {
      if (params.allowPendingReference) {
        tx.markPendingReference(wallet.balance);
        events.push(WagerTransactionPendingReference.from(tx, eventContext()));
        return { events };
      }

      return rejectWith(FailureCode.ReferenceNotFound);
    }

    // §7.2: a referência precisa ser do mesmo provedor, jogador, carteira, moeda e rodada
    const sameContext =
      refTx.providerId === tx.providerId &&
      refTx.playerId === tx.playerId &&
      refTx.walletId.toLowerCase() === tx.walletId.toLowerCase() &&
      refTx.money.currency === tx.money.currency &&
      refTx.roundId === tx.roundId;

    if (!sameContext) {
      return rejectWith(FailureCode.ReferenceContextMismatch);
    }

    // §7.3: tipo referenciado válido
    const validKind =
      (tx.kind === WagerTransactionKind.Win && refTx.kind === WagerTransactionKind.Bet) ||
      (tx.kind === WagerTransactionKind.Loss && refTx.kind === WagerTransactionKind.Bet) ||
      (tx.kind === WagerTransactionKind.Refund && refTx.kind === WagerTransactionKind.Bet) ||
      (tx.kind === WagerTransactionKind.Rollback &&
        (refTx.kind === WagerTransactionKind.Bet ||
          refTx.kind === WagerTransactionKind.Win ||
          refTx.kind === WagerTransactionKind.Refund));

    if (!validKind) {
      return rejectWith(FailureCode.InvalidReferenceKind);
    }

    // A transação referenciada precisa estar PROCESSED
    if (refTx.status !== WagerTransactionStatus.Processed) {
      return rejectWith(FailureCode.ReferenceNotProcessed);
    }

    // Regras de estorno (§7.4 e §7.5)
    if (
      tx.kind === WagerTransactionKind.Refund ||
      tx.kind === WagerTransactionKind.Rollback
    ) {
      if (!tx.money.equals(refTx.money)) {
        return rejectWith(FailureCode.ReferenceAmountMismatch);
      }

      const alreadyReversed = await ctx.transactions.hasProcessedReversalFor(refTx.id);
      if (alreadyReversed) {
        return rejectWith(FailureCode.DuplicateReversal);
      }
    }

    // Um WIN liquida uma BET; se essa BET já foi estornada (REFUND/ROLLBACK), a rodada está anulada e
    // creditar o prêmio sobre a aposta devolvida pagaria o jogador duas vezes.
    if (tx.kind === WagerTransactionKind.Win) {
      const betReversed = await ctx.transactions.hasProcessedReversalFor(refTx.id);
      if (betReversed) {
        return rejectWith(FailureCode.ReferenceAlreadyReversed);
      }
    }
  }

  // 4. Movimentação financeira e geração do lançamento no ledger
  let ledgerEntry: WalletLedgerEntry | undefined;

  switch (tx.kind) {
    case WagerTransactionKind.Bet: {
      if (!wallet.canCover(tx.money)) {
        return rejectWith(FailureCode.InsufficientFunds);
      }

      ledgerEntry = wallet.debit({
        entryId: idGenerator.newId(),
        transactionId: tx.id,
        amount: tx.money,
        occurredAt: now,
      });
      tx.markProcessed(undefined, wallet.balance, now);
      break;
    }

    case WagerTransactionKind.Win: {
      ledgerEntry = wallet.credit({
        entryId: idGenerator.newId(),
        transactionId: tx.id,
        amount: tx.money,
        occurredAt: now,
      });
      tx.markProcessed(refTx?.id, wallet.balance, now);
      break;
    }

    case WagerTransactionKind.Loss: {
      // §6.2, §6.4 e §11: LOSS não altera saldo, versão nem ledger.
      tx.markProcessed(refTx?.id, wallet.balance, now);
      break;
    }

    case WagerTransactionKind.Refund: {
      ledgerEntry = wallet.credit({
        entryId: idGenerator.newId(),
        transactionId: tx.id,
        amount: tx.money,
        occurredAt: now,
      });
      tx.markProcessed(refTx!.id, wallet.balance, now);
      break;
    }

    case WagerTransactionKind.Rollback: {
      const direction = tx.ledgerDirectionFor(refTx!);
      if (direction === LedgerDirection.Credit) {
        ledgerEntry = wallet.credit({
          entryId: idGenerator.newId(),
          transactionId: tx.id,
          amount: tx.money,
          occurredAt: now,
        });
      } else {
        // §7.9: estorno que deixaria saldo negativo usa o código próprio REVERSAL_INSUFFICIENT_FUNDS
        if (!wallet.canCover(tx.money)) {
          return rejectWith(FailureCode.ReversalInsufficientFunds);
        }
        ledgerEntry = wallet.debit(
          {
            entryId: idGenerator.newId(),
            transactionId: tx.id,
            amount: tx.money,
            occurredAt: now,
          },
          FailureCode.ReversalInsufficientFunds,
        );
      }
      tx.markProcessed(refTx!.id, wallet.balance, now);
      break;
    }

    case WagerTransactionKind.Opening:
      throw new DomainInvariantError(
        "INTERNAL_KIND_FORBIDDEN",
        "OPENING cannot be processed as an external wager transaction",
      );
  }

  events.push(
    WagerTransactionProcessed.from(tx, wallet.balance.toJSON(), eventContext()),
  );

  if (ledgerEntry) {
    events.push(
      WalletBalanceChanged.from(wallet, ledgerEntry, eventContext()),
    );
  }

  return { ledgerEntry, events };
}

/**
 * Use Case único compartilhado entre HTTP (`POST /wagering/transactions`) e SQS (`wager-transactions.fifo`).
 * Executa Inbox + Lock pessimista por Wallet + Idempotência + Regras + Ledger + Outbox em 1 transação SQL.
 */
export class ProcessWagerTransactionUseCase {
  public constructor(
    private readonly unitOfWork: UnitOfWorkPort,
    private readonly idGenerator: IdGeneratorPort,
    private readonly clock: ClockPort,
    private readonly observability: ObservabilityPort,
  ) {}

  public async execute(
    input: ProcessWagerTransactionInput,
  ): Promise<ProcessWagerTransactionOutput> {
    const startedAt = performance.now();

    if (input.kind === WagerTransactionKind.Opening) {
      throw new DomainInvariantError(
        "INTERNAL_KIND_FORBIDDEN",
        "OPENING transactions are internal and cannot be submitted externally",
      );
    }

    if (isReservedProviderId(input.providerId)) {
      throw new DomainInvariantError(
        "RESERVED_PROVIDER_ID",
        "providerId 'internal' is reserved for internal system transactions",
      );
    }

    const idempotencyKey = input.idempotencyKey.trim();
    if (!idempotencyKey) {
      throw new DomainInvariantError(
        "MISSING_IDEMPOTENCY_KEY",
        "Idempotency-Key is mandatory",
      );
    }

    if (idempotencyKey.length > 255 || !/^[\x20-\x7E]+$/.test(idempotencyKey)) {
      throw new DomainInvariantError(
        "INVALID_IDEMPOTENCY_KEY",
        "Idempotency-Key must contain 1 to 255 printable ASCII characters",
      );
    }

    if (input.callerProviderId && input.callerProviderId !== input.providerId) {
      throw new ProviderAccessDeniedError(
        `Provider '${input.callerProviderId}' cannot submit transactions on behalf of '${input.providerId}'`,
      );
    }

    const money = Money.from(input.money);
    const normalizedWalletId = input.walletId.trim().toLowerCase();

    // Hash canônico só do payload de negócio (§9)
    const payloadHash = computePayloadHash({
      providerId: input.providerId,
      externalTransactionId: input.externalTransactionId,
      playerId: input.playerId,
      walletId: normalizedWalletId,
      roundId: input.roundId,
      gameId: input.gameId,
      kind: input.kind,
      money: money.toJSON(),
      ...(input.referenceExternalTransactionId
        ? { referenceExternalTransactionId: input.referenceExternalTransactionId }
        : {}),
    });

    const now = this.clock.now();

    let result: ProcessWagerTransactionOutput;
    try {
      result = await this.unitOfWork.runInTransaction(async (ctx) => {
      // 1. Deduplicação persistente opcional pela Inbox do SQS
      if (input.inboxEnvelope) {
        const inboxMsg = InboxMessage.receive({
          consumerName: input.inboxEnvelope.consumerName,
          messageId: input.inboxEnvelope.messageId,
          payloadHash,
          receivedAt: now,
        });
        const inboxRes = await ctx.inbox.tryInsert(inboxMsg);
        if (!inboxRes.inserted && inboxRes.existing) {
          if (inboxRes.existing.payloadHash !== payloadHash) {
            this.observability.recordDuplicate({
              source: "sqs_inbox",
              outcome: "conflict",
            });
            throw new ConflictError(
              "IDEMPOTENCY_CONFLICT",
              `SQS messageId '${input.inboxEnvelope.messageId}' was already received with a different payload`,
            );
          }

          if (inboxRes.existing.isProcessed()) {
            const prev =
              (await ctx.transactions.findByProviderAndIdempotencyKey(
                input.providerId,
                idempotencyKey,
              )) ??
              (await ctx.transactions.findByProviderAndExternalId(
                input.providerId,
                input.externalTransactionId,
              ));

            if (prev) {
              this.observability.recordDuplicate({
                source: "sqs_inbox",
                outcome: "replay",
              });
              const wallet = await ctx.wallets.findById(prev.walletId);
              return {
                transactionId: prev.id,
                status: prev.status,
                balance: (prev.observedBalance ?? wallet?.balance ?? Money.zero(money.currency)).toJSON(),
                ...(prev.failureCode ? { failureCode: prev.failureCode } : {}),
                idempotentReplay: true,
              };
            }
          }
        }
      }

      // 2. Lock pessimista na carteira alvo (`SELECT ... FOR UPDATE`)
      // Serializa todas as operações e retries concorrentes nesta carteira entre N instâncias.
      const wallet = await ctx.wallets.findByIdForUpdate(normalizedWalletId);
      if (!wallet) {
        // Antes de lançar 404, verifica se esta mesma Idempotency-Key já existe em outra carteira válida
        const existingByKey = await ctx.transactions.findByProviderAndIdempotencyKey(
          input.providerId,
          idempotencyKey,
        );
        if (existingByKey) {
          this.observability.recordDuplicate({
            source: input.channel === "sqs" ? "sqs_idempotency" : "http_idempotency",
            outcome: "conflict",
          });
          throw new ConflictError(
            "IDEMPOTENCY_CONFLICT",
            `Idempotency-Key '${idempotencyKey}' was already used with different business parameters`,
          );
        }

        throw new ResourceNotFoundError(
          "WALLET_NOT_FOUND",
          `Wallet '${input.walletId}' does not exist`,
        );
      }

      // 3. Avaliação persistente de idempotência sob o lock da carteira
      const dupSource =
        input.channel === "sqs" ? "sqs_idempotency" : "http_idempotency";

      const existingByKey = await ctx.transactions.findByProviderAndIdempotencyKey(
        input.providerId,
        idempotencyKey,
      );

      if (existingByKey) {
        if (!existingByKey.matchesPayload(payloadHash)) {
          this.observability.recordDuplicate({ source: dupSource, outcome: "conflict" });
          throw new ConflictError(
            "IDEMPOTENCY_CONFLICT",
            `Idempotency-Key '${idempotencyKey}' already exists for provider '${input.providerId}' with a different payload`,
          );
        }

        this.observability.recordDuplicate({ source: dupSource, outcome: "replay" });
        if (input.inboxEnvelope) {
          await ctx.inbox.markProcessed(
            input.inboxEnvelope.consumerName,
            input.inboxEnvelope.messageId,
            now,
          );
        }

        return {
          transactionId: existingByKey.id,
          status: existingByKey.status,
          balance: (existingByKey.observedBalance ?? wallet.balance).toJSON(),
          ...(existingByKey.failureCode ? { failureCode: existingByKey.failureCode } : {}),
          idempotentReplay: true,
        };
      }

      const existingByExternalId = await ctx.transactions.findByProviderAndExternalId(
        input.providerId,
        input.externalTransactionId,
      );

      if (existingByExternalId) {
        this.observability.recordDuplicate({ source: dupSource, outcome: "conflict" });
        throw new ConflictError(
          "IDEMPOTENCY_CONFLICT",
          `externalTransactionId '${input.externalTransactionId}' already exists for provider '${input.providerId}' under another Idempotency-Key`,
        );
      }

      // 4. Instancia e aplica as regras de negócio
      const tx = WagerTransaction.create({
        id: this.idGenerator.newId(),
        providerId: input.providerId,
        externalTransactionId: input.externalTransactionId,
        idempotencyKey,
        payloadHash,
        walletId: wallet.id,
        playerId: input.playerId,
        roundId: input.roundId,
        gameId: input.gameId,
        kind: input.kind,
        money,
        referenceExternalTransactionId: input.referenceExternalTransactionId,
        createdAt: now,
      });

      const { ledgerEntry, events } = await applyWagerRulesUnderWalletLock({
        tx,
        wallet,
        ctx,
        idGenerator: this.idGenerator,
        now,
        correlationId: input.correlationId,
        causationId: input.causationId,
        allowPendingReference: true,
      });

      // 5. Persiste transação, atualização da carteira, ledger imutável, outbox e inbox de forma atômica
      await ctx.transactions.insert(tx);

      if (ledgerEntry) {
        await ctx.wallets.save(wallet);
        await ctx.ledger.insert(ledgerEntry);
      }

      if (events.length > 0) {
        await ctx.outbox.insertMany(events.map((ev) => OutboxMessage.enqueue(ev)));
      }

      if (input.inboxEnvelope) {
        await ctx.inbox.markProcessed(
          input.inboxEnvelope.consumerName,
          input.inboxEnvelope.messageId,
          now,
        );
      }

      // 6. Acorda transações dependentes fora de ordem que aguardam este externalTransactionId
      if (tx.isTerminal()) {
        await ctx.transactions.nudgePendingDependents(
          tx.providerId,
          tx.externalTransactionId,
          now,
        );
      }

      return {
        transactionId: tx.id,
        status: tx.status,
        balance: (tx.observedBalance ?? wallet.balance).toJSON(),
        ...(tx.failureCode ? { failureCode: tx.failureCode } : {}),
        idempotentReplay: false,
      };
    });
    } catch (err: unknown) {
      // Defesa contra corridas simultâneas de Idempotency-Key / externalTransactionId entre carteiras
      if (err instanceof UniqueConstraintViolationError) {
        const dupSource =
          input.channel === "sqs" ? "sqs_idempotency" : "http_idempotency";

        const recovered = await this.unitOfWork.runInTransaction(async (ctx) => {
          const winner =
            (await ctx.transactions.findByProviderAndIdempotencyKey(
              input.providerId,
              idempotencyKey,
            )) ??
            (await ctx.transactions.findByProviderAndExternalId(
              input.providerId,
              input.externalTransactionId,
            ));

          if (
            winner &&
            winner.idempotencyKey === idempotencyKey &&
            winner.matchesPayload(payloadHash)
          ) {
            this.observability.recordDuplicate({ source: dupSource, outcome: "replay" });
            const w = await ctx.wallets.findById(winner.walletId);
            return {
              transactionId: winner.id,
              status: winner.status,
              balance: (winner.observedBalance ?? w?.balance ?? Money.zero(money.currency)).toJSON(),
              ...(winner.failureCode ? { failureCode: winner.failureCode } : {}),
              idempotentReplay: true,
            };
          }

          this.observability.recordDuplicate({ source: dupSource, outcome: "conflict" });
          throw new ConflictError(
            "IDEMPOTENCY_CONFLICT",
            `Idempotency-Key '${idempotencyKey}' or externalTransactionId '${input.externalTransactionId}' conflicted under concurrent submission`,
          );
        });
        result = recovered;
      } else {
        throw err;
      }
    }

    const elapsedSeconds = (performance.now() - startedAt) / 1_000;
    this.observability.recordTransaction({
      kind: input.kind,
      status: result.status,
      channel: input.channel,
      durationSeconds: elapsedSeconds,
    });

    this.observability.info("Wager transaction handled", {
      transactionId: result.transactionId,
      externalTransactionId: input.externalTransactionId,
      providerId: input.providerId,
      walletId: normalizedWalletId,
      roundId: input.roundId,
      kind: input.kind,
      status: result.status,
      ...(result.failureCode ? { failureCode: result.failureCode } : {}),
      idempotentReplay: result.idempotentReplay,
      channel: input.channel,
      durationMs: Math.round(elapsedSeconds * 1_000),
    });

    return result;
  }
}
