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

  // 1. Player ownership validation
  if (wallet.playerId !== tx.playerId) {
    tx.reject(FailureCode.WalletPlayerMismatch, wallet.balance, now);
    events.push(
      WagerTransactionRejected.from(tx, {
        eventId: idGenerator.newId(),
        correlationId,
        causationId,
        occurredAt: now,
      }),
    );
    return { events };
  }

  // 2. Currency match validation
  if (wallet.currency !== tx.money.currency) {
    tx.reject(FailureCode.CurrencyMismatch, wallet.balance, now);
    events.push(
      WagerTransactionRejected.from(tx, {
        eventId: idGenerator.newId(),
        correlationId,
        causationId,
        occurredAt: now,
      }),
    );
    return { events };
  }

  // 3. Reference resolution & invariants (REFUND, ROLLBACK, or WIN with explicit reference)
  let refTx: WagerTransaction | null = null;
  if (tx.referenceExternalTransactionId) {
    refTx = await ctx.transactions.findByProviderAndExternalId(
      tx.providerId,
      tx.referenceExternalTransactionId,
    );

    if (!refTx || !refTx.isTerminal()) {
      if (params.allowPendingReference) {
        tx.markPendingReference(wallet.balance);
        events.push(
          WagerTransactionPendingReference.from(tx, {
            eventId: idGenerator.newId(),
            correlationId,
            causationId,
            occurredAt: now,
          }),
        );
        return { events };
      }

      tx.reject(FailureCode.ReferenceNotFound, wallet.balance, now);
      events.push(
        WagerTransactionRejected.from(tx, {
          eventId: idGenerator.newId(),
          correlationId,
          causationId,
          occurredAt: now,
        }),
      );
      return { events };
    }

    // §7.2: Reference must belong to same provider, player, wallet, currency and round
    const sameContext =
      refTx.providerId === tx.providerId &&
      refTx.playerId === tx.playerId &&
      refTx.walletId.toLowerCase() === tx.walletId.toLowerCase() &&
      refTx.money.currency === tx.money.currency &&
      refTx.roundId === tx.roundId;

    if (!sameContext) {
      tx.reject(FailureCode.ReferenceContextMismatch, wallet.balance, now);
      events.push(
        WagerTransactionRejected.from(tx, {
          eventId: idGenerator.newId(),
          correlationId,
          causationId,
          occurredAt: now,
        }),
      );
      return { events };
    }

    // §7.3: Valid referenced kind
    const validKind =
      (tx.kind === WagerTransactionKind.Win && refTx.kind === WagerTransactionKind.Bet) ||
      (tx.kind === WagerTransactionKind.Loss && refTx.kind === WagerTransactionKind.Bet) ||
      (tx.kind === WagerTransactionKind.Refund && refTx.kind === WagerTransactionKind.Bet) ||
      (tx.kind === WagerTransactionKind.Rollback &&
        (refTx.kind === WagerTransactionKind.Bet ||
          refTx.kind === WagerTransactionKind.Win ||
          refTx.kind === WagerTransactionKind.Refund));

    if (!validKind) {
      tx.reject(FailureCode.InvalidReferenceKind, wallet.balance, now);
      events.push(
        WagerTransactionRejected.from(tx, {
          eventId: idGenerator.newId(),
          correlationId,
          causationId,
          occurredAt: now,
        }),
      );
      return { events };
    }

    // Referenced transaction must be PROCESSED
    if (refTx.status !== WagerTransactionStatus.Processed) {
      tx.reject(FailureCode.ReferenceNotProcessed, wallet.balance, now);
      events.push(
        WagerTransactionRejected.from(tx, {
          eventId: idGenerator.newId(),
          correlationId,
          causationId,
          occurredAt: now,
        }),
      );
      return { events };
    }

    // Reversal rules (§7.4 & §7.5)
    if (
      tx.kind === WagerTransactionKind.Refund ||
      tx.kind === WagerTransactionKind.Rollback
    ) {
      if (!tx.money.equals(refTx.money)) {
        tx.reject(FailureCode.ReferenceAmountMismatch, wallet.balance, now);
        events.push(
          WagerTransactionRejected.from(tx, {
            eventId: idGenerator.newId(),
            correlationId,
            causationId,
            occurredAt: now,
          }),
        );
        return { events };
      }

      const alreadyReversed = await ctx.transactions.hasProcessedReversalFor(refTx.id);
      if (alreadyReversed) {
        tx.reject(FailureCode.DuplicateReversal, wallet.balance, now);
        events.push(
          WagerTransactionRejected.from(tx, {
            eventId: idGenerator.newId(),
            correlationId,
            causationId,
            occurredAt: now,
          }),
        );
        return { events };
      }
    }

    // A WIN settles a BET; once that BET was refunded/rolled back the round is void and
    // crediting a payout on top of the returned stake would pay the player twice.
    if (tx.kind === WagerTransactionKind.Win) {
      const betReversed = await ctx.transactions.hasProcessedReversalFor(refTx.id);
      if (betReversed) {
        tx.reject(FailureCode.ReferenceAlreadyReversed, wallet.balance, now);
        events.push(
          WagerTransactionRejected.from(tx, {
            eventId: idGenerator.newId(),
            correlationId,
            causationId,
            occurredAt: now,
          }),
        );
        return { events };
      }
    }
  }

  // 4. Financial movement & ledger entry generation
  let ledgerEntry: WalletLedgerEntry | undefined;

  switch (tx.kind) {
    case WagerTransactionKind.Bet: {
      if (!wallet.canCover(tx.money)) {
        tx.reject(FailureCode.InsufficientFunds, wallet.balance, now);
        events.push(
          WagerTransactionRejected.from(tx, {
            eventId: idGenerator.newId(),
            correlationId,
            causationId,
            occurredAt: now,
          }),
        );
        return { events };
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
      // §6.2, §6.4 & §11: LOSS does not alter balance, version or ledger!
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
        // §7.9: Reversal producing negative balance uses distinct REVERSAL_INSUFFICIENT_FUNDS
        if (!wallet.canCover(tx.money)) {
          tx.reject(FailureCode.ReversalInsufficientFunds, wallet.balance, now);
          events.push(
            WagerTransactionRejected.from(tx, {
              eventId: idGenerator.newId(),
              correlationId,
              causationId,
              occurredAt: now,
            }),
          );
          return { events };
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
    WagerTransactionProcessed.from(tx, wallet.balance.toJSON(), {
      eventId: idGenerator.newId(),
      correlationId,
      causationId,
      occurredAt: now,
    }),
  );

  if (ledgerEntry) {
    events.push(
      WalletBalanceChanged.from(wallet, ledgerEntry, {
        eventId: idGenerator.newId(),
        correlationId,
        causationId,
        occurredAt: now,
      }),
    );
  }

  return { ledgerEntry, events };
}

function isPgUniqueViolation(err: unknown): boolean {
  if (typeof err === "object" && err !== null) {
    if ("code" in err && (err as { code?: unknown }).code === "23505") {
      return true;
    }
    if (
      "cause" in err &&
      typeof (err as { cause?: unknown }).cause === "object" &&
      (err as { cause: { code?: unknown } | null }).cause?.code === "23505"
    ) {
      return true;
    }
  }
  return false;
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

    // Canonical business-only payload hash (§9 line 504)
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
      // 1. Optional SQS persistent Inbox deduplication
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

      // 2. Pessimistic lock on target wallet (`SELECT ... FOR UPDATE`)
      // Serializes all concurrent operations & retries targeting this wallet across N instances!
      const wallet = await ctx.wallets.findByIdForUpdate(normalizedWalletId);
      if (!wallet) {
        // Before throwing 404, still verify if this exact Idempotency-Key already existed on another valid wallet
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

      // 3. Persistent idempotency evaluation under the wallet lock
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

      // 4. Instantiate and apply business rules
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

      // 5. Persist transaction, wallet update, immutable ledger, outbox and inbox atomically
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

      // 6. Nudge out-of-order dependent transactions waiting on this externalTransactionId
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
      // Defense against cross-wallet simultaneous Idempotency-Key / externalTransactionId races (SQLSTATE 23505)
      if (isPgUniqueViolation(err)) {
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
