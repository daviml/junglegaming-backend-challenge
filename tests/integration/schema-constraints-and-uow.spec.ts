import "reflect-metadata";
import { randomUUID } from "node:crypto";
import { NestFactory } from "@nestjs/core";
import type { INestApplicationContext } from "@nestjs/common";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { AppModule } from "../../src/app.module";
import {
  DomainInvariantError,
  FailureCode,
  InboxMessage,
  LedgerDirection,
  Money,
  OutboxMessage,
  WagerTransaction,
  WagerTransactionKind,
  WagerTransactionProcessed,
  Wallet,
  WalletBalanceChanged,
  WalletLedgerEntry,
} from "../../src/domain";
import { StructuredLogger } from "../../src/infrastructure/observability/structured-logger.service";
import { DatabaseService } from "../../src/infrastructure/persistence/database.service";
import { PgOutboxRepository } from "../../src/infrastructure/persistence/repositories/outbox.repository";
import { MikroOrmUnitOfWork } from "../../src/infrastructure/persistence/unit-of-work";

describe("Phase 2 — PostgreSQL Schema Constraints, Deferred Triggers & UnitOfWork (Real Postgres 17)", () => {
  let app: INestApplicationContext;
  let db: DatabaseService;
  let uow: MikroOrmUnitOfWork;

  beforeAll(async () => {
    process.env.LOG_LEVEL = "silent";
    app = await NestFactory.createApplicationContext(AppModule, {
      logger: new StructuredLogger(),
    });
    db = app.get(DatabaseService);
    uow = app.get(MikroOrmUnitOfWork);

    // Ensure schema is clean and reversible (down -> up)
    const migrator = db.getOrm().getMigrator();
    await migrator.up();
    await migrator.down();
    await migrator.up();
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  it("supports zero-balance wallet creation without ledger entry and positive opening balance with atomic OPENING ledger entry", async () => {
    const zeroWalletId = randomUUID();
    const zeroPlayerId = `player-zero-${randomUUID()}`;

    await uow.runInTransaction(async (ctx) => {
      const zeroWallet = Wallet.open({
        id: zeroWalletId,
        playerId: zeroPlayerId,
        initialBalance: Money.zero("BRL"),
      });
      await ctx.wallets.insert(zeroWallet);
    });

    const loadedZero = await uow.runInTransaction((ctx) => ctx.wallets.findById(zeroWalletId));
    expect(loadedZero?.balance.toJSON()).toEqual({ amount: "0.00", currency: "BRL" });
    expect(loadedZero?.version).toBe(1);

    // Positive initial balance -> OPENING tx + CREDIT ledger entry (wallet_version = 1) in one SQL transaction
    const fundedWalletId = randomUUID();
    const fundedPlayerId = `player-funded-${randomUUID()}`;
    const openingTxId = randomUUID();

    await uow.runInTransaction(async (ctx) => {
      const initial = Money.from({ amount: "1000.00", currency: "BRL" });
      const wallet = Wallet.open({
        id: fundedWalletId,
        playerId: fundedPlayerId,
        initialBalance: initial,
      });
      await ctx.wallets.insert(wallet);

      const openingTx = WagerTransaction.create({
        id: openingTxId,
        providerId: "internal",
        externalTransactionId: `opening:${fundedWalletId}`,
        idempotencyKey: `opening:${fundedWalletId}`,
        payloadHash: "sha256:opening",
        walletId: fundedWalletId,
        playerId: fundedPlayerId,
        roundId: "opening",
        gameId: "opening",
        kind: WagerTransactionKind.Opening,
        money: initial,
        allowInternalOpening: true,
      });
      openingTx.markProcessed(undefined, initial);
      await ctx.transactions.insert(openingTx);

      const openingEntry = WalletLedgerEntry.create({
        id: randomUUID(),
        walletId: fundedWalletId,
        transactionId: openingTxId,
        direction: LedgerDirection.Credit,
        money: initial,
        balanceBefore: Money.zero("BRL"),
        balanceAfter: initial,
        walletVersion: 1,
      });
      await ctx.ledger.insert(openingEntry);
    });

    const loadedFunded = await uow.runInTransaction((ctx) =>
      ctx.wallets.findById(fundedWalletId),
    );
    expect(loadedFunded?.balance.toJSON()).toEqual({ amount: "1000.00", currency: "BRL" });
    expect(loadedFunded?.version).toBe(1);
  });

  it("executes atomic BET, WIN, LOSS, Inbox, Outbox (SKIP LOCKED head-of-line) and opaque cursor pagination", async () => {
    const walletId = randomUUID();
    const playerId = `player-flow-${randomUUID()}`;
    const openTxId = randomUUID();

    await uow.runInTransaction(async (ctx) => {
      const initial = Money.from({ amount: "200.00", currency: "BRL" });
      const wallet = Wallet.open({ id: walletId, playerId, initialBalance: initial });
      await ctx.wallets.insert(wallet);

      const openTx = WagerTransaction.create({
        id: openTxId,
        providerId: "internal",
        externalTransactionId: `opening:${walletId}`,
        idempotencyKey: `opening:${walletId}`,
        payloadHash: "sha256:open",
        walletId,
        playerId,
        roundId: "open",
        gameId: "open",
        kind: WagerTransactionKind.Opening,
        money: initial,
        allowInternalOpening: true,
      });
      openTx.markProcessed(undefined, initial);
      await ctx.transactions.insert(openTx);

      await ctx.ledger.insert(
        WalletLedgerEntry.create({
          id: randomUUID(),
          walletId,
          transactionId: openTxId,
          direction: LedgerDirection.Credit,
          money: initial,
          balanceBefore: Money.zero("BRL"),
          balanceAfter: initial,
          walletVersion: 1,
        }),
      );
    });

    // 1. BET 50.00 via SQS Inbox + Outbox in a single SQL transaction
    const betTxId = randomUUID();
    const msgId = `msg-${randomUUID()}`;
    await uow.runInTransaction(async (ctx) => {
      const inbox = InboxMessage.receive({
        consumerName: "wagering-sqs-consumer",
        messageId: msgId,
        payloadHash: "sha256:bet50",
      });
      const inboxRes = await ctx.inbox.tryInsert(inbox);
      expect(inboxRes.inserted).toBe(true);

      const lockedWallet = await ctx.wallets.findByIdForUpdate(walletId);
      expect(lockedWallet).not.toBeNull();

      const betAmount = Money.from({ amount: "50.00", currency: "BRL" });
      const betTx = WagerTransaction.create({
        id: betTxId,
        providerId: "provider-a",
        externalTransactionId: `ext-bet-${betTxId}`,
        idempotencyKey: `provider-a:ext-bet-${betTxId}`,
        payloadHash: "sha256:bet50",
        walletId,
        playerId,
        roundId: "round-1",
        gameId: "fortune-chimp",
        kind: WagerTransactionKind.Bet,
        money: betAmount,
      });

      const entry = lockedWallet!.debit({
        entryId: randomUUID(),
        transactionId: betTxId,
        amount: betAmount,
      });
      betTx.markProcessed(undefined, lockedWallet!.balance);

      await ctx.transactions.insert(betTx);
      await ctx.wallets.save(lockedWallet!);
      await ctx.ledger.insert(entry);
      await ctx.inbox.markProcessed("wagering-sqs-consumer", msgId, new Date());

      const ev1 = WagerTransactionProcessed.from(betTx, lockedWallet!.balance.toJSON(), {
        eventId: randomUUID(),
        correlationId: "corr-bet",
      });
      const ev2 = WalletBalanceChanged.from(lockedWallet!, entry, {
        eventId: randomUUID(),
        correlationId: "corr-bet",
      });

      await ctx.outbox.insertMany([OutboxMessage.enqueue(ev1), OutboxMessage.enqueue(ev2)]);
    });

    // Duplicate SQS delivery hits persistent Inbox
    await uow.runInTransaction(async (ctx) => {
      const dup = await ctx.inbox.tryInsert(
        InboxMessage.receive({
          consumerName: "wagering-sqs-consumer",
          messageId: msgId,
          payloadHash: "sha256:bet50",
        }),
      );
      expect(dup.inserted).toBe(false);
      expect(dup.existing?.isProcessed()).toBe(true);
    });

    // 2. WIN 80.00 + LOSS 0.00 (LOSS generates NO ledger entry and does NOT increment version!)
    const winTxId = randomUUID();
    const lossTxId = randomUUID();
    await uow.runInTransaction(async (ctx) => {
      const w = (await ctx.wallets.findByIdForUpdate(walletId))!;
      const winAmount = Money.from({ amount: "80.00", currency: "BRL" });
      const winTx = WagerTransaction.create({
        id: winTxId,
        providerId: "provider-a",
        externalTransactionId: `ext-win-${winTxId}`,
        idempotencyKey: `provider-a:ext-win-${winTxId}`,
        payloadHash: "sha256:win80",
        walletId,
        playerId,
        roundId: "round-1",
        gameId: "fortune-chimp",
        kind: WagerTransactionKind.Win,
        money: winAmount,
      });
      const winEntry = w.credit({
        entryId: randomUUID(),
        transactionId: winTxId,
        amount: winAmount,
      });
      winTx.markProcessed(undefined, w.balance);

      await ctx.transactions.insert(winTx);
      await ctx.wallets.save(w);
      await ctx.ledger.insert(winEntry);

      // LOSS in round-2 -> balance stays 230.00, version stays 3
      const lossTx = WagerTransaction.create({
        id: lossTxId,
        providerId: "provider-a",
        externalTransactionId: `ext-loss-${lossTxId}`,
        idempotencyKey: `provider-a:ext-loss-${lossTxId}`,
        payloadHash: "sha256:loss0",
        walletId,
        playerId,
        roundId: "round-2",
        gameId: "fortune-chimp",
        kind: WagerTransactionKind.Loss,
        money: Money.zero("BRL"),
      });
      lossTx.markProcessed(undefined, w.balance);
      await ctx.transactions.insert(lossTx);
    });

    // Verify opaque cursor pagination (3 ledger entries: OPENING 200, DEBIT 50, CREDIT 80)
    await uow.runInTransaction(async (ctx) => {
      const page1 = await ctx.ledger.listByWalletCursor({ walletId, limit: 2 });
      expect(page1.items.length).toBe(2);
      expect(page1.items[0]?.direction).toBe(LedgerDirection.Credit); // WIN 80
      expect(page1.items[1]?.direction).toBe(LedgerDirection.Debit); // BET 50
      expect(page1.nextCursor).not.toBeNull();

      const page2 = await ctx.ledger.listByWalletCursor({
        walletId,
        cursor: page1.nextCursor!,
        limit: 2,
      });
      expect(page2.items.length).toBe(1);
      expect(page2.items[0]?.transactionId).toBe(openTxId);
      expect(page2.nextCursor).toBeNull();

      expect(() =>
        ctx.ledger.listByWalletCursor({ walletId, cursor: "tampered-cursor", limit: 2 }),
      ).toThrow(DomainInvariantError);
    });

    // Verify Outbox head-of-line claim across two concurrent transactions (SKIP LOCKED)
    const em1 = db.getOrm().em.fork();
    const em2 = db.getOrm().em.fork();
    const now = new Date(Date.now() + 5_000);

    const claimed1 = await em1.transactional(async (tx1) => {
      const repo1 = new PgOutboxRepository(tx1);
      return repo1.claimDueBatch({ batchSize: 10, now, leaseSeconds: 30 });
    });

    // Because lease_until is active on the head message of `walletId`, second worker skips it cleanly!
    const claimed2 = await em2.transactional(async (tx2) => {
      const repo2 = new PgOutboxRepository(tx2);
      return repo2.claimDueBatch({ batchSize: 10, now, leaseSeconds: 30 });
    });

    const forThisWallet1 = claimed1.filter((m) => m.aggregateId === walletId);
    const forThisWallet2 = claimed2.filter((m) => m.aggregateId === walletId);
    expect(forThisWallet1.length).toBe(2); // lane-aware batch claims both ordered events of walletId!
    expect(forThisWallet2.length).toBe(0); // second worker skips locked wallet lane cleanly!

    // Clean up test lease so subsequent suites see 0 leased outbox rows
    await em1.transactional(async (txClean) => {
      const repoClean = new PgOutboxRepository(txClean);
      await repoClean.markPublishedMany(
        claimed1.map((m) => m.id),
        new Date(),
      );
    });
  });

  it("enforces all database-level constraints and deferred/append-only triggers against raw SQL violations (§5.9)", async () => {
    const walletId = randomUUID();
    const playerId = `player-guard-${randomUUID()}`;
    const openTxId = randomUUID();
    const betTxId = randomUUID();

    // Seed a valid funded wallet (100.00 BRL) + 1 BET (40.00 BRL -> balance 60.00, version 2)
    await uow.runInTransaction(async (ctx) => {
      const init = Money.from({ amount: "100.00", currency: "BRL" });
      const w = Wallet.open({ id: walletId, playerId, initialBalance: init });
      await ctx.wallets.insert(w);

      const openTx = WagerTransaction.create({
        id: openTxId,
        providerId: "internal",
        externalTransactionId: `open:${walletId}`,
        idempotencyKey: `open:${walletId}`,
        payloadHash: "sha256:open",
        walletId,
        playerId,
        roundId: "open",
        gameId: "open",
        kind: WagerTransactionKind.Opening,
        money: init,
        allowInternalOpening: true,
      });
      openTx.markProcessed(undefined, init);
      await ctx.transactions.insert(openTx);
      await ctx.ledger.insert(
        WalletLedgerEntry.create({
          id: randomUUID(),
          walletId,
          transactionId: openTxId,
          direction: LedgerDirection.Credit,
          money: init,
          balanceBefore: Money.zero("BRL"),
          balanceAfter: init,
          walletVersion: 1,
        }),
      );

      const betAmt = Money.from({ amount: "40.00", currency: "BRL" });
      const betTx = WagerTransaction.create({
        id: betTxId,
        providerId: "provider-a",
        externalTransactionId: `bet:${betTxId}`,
        idempotencyKey: `key:${betTxId}`,
        payloadHash: "sha256:bet",
        walletId,
        playerId,
        roundId: "r-guard",
        gameId: "g-guard",
        kind: WagerTransactionKind.Bet,
        money: betAmt,
      });
      const debitEntry = w.debit({
        entryId: randomUUID(),
        transactionId: betTxId,
        amount: betAmt,
      });
      betTx.markProcessed(undefined, w.balance);
      await ctx.transactions.insert(betTx);
      await ctx.wallets.save(w);
      await ctx.ledger.insert(debitEntry);
    });

    const rawRun = (fn: (em: ReturnType<ReturnType<typeof db.getOrm>["em"]["fork"]>) => Promise<unknown>) =>
      db.getOrm().em.fork().transactional(fn);

    // (C1) Negative balance rejected by CHECK constraint
    await expect(
      rawRun((em) =>
        em.execute(`UPDATE wallets SET balance = -1.00 WHERE id = ?`, [walletId]),
      ),
    ).rejects.toThrow();

    // (C2) Duplicate (player_id, currency) wallet rejected by UNIQUE constraint
    await expect(
      rawRun((em) =>
        em.execute(
          `INSERT INTO wallets (id, player_id, currency, balance, version) VALUES (?, ?, 'BRL', 0.00, 1)`,
          [randomUUID(), playerId],
        ),
      ),
    ).rejects.toThrow();

    // (C3) Wallet balance modified WITHOUT inserting matching ledger entry -> rejected at COMMIT by DEFERRABLE trigger!
    await expect(
      rawRun((em) =>
        em.execute(`UPDATE wallets SET balance = 999.00, version = version + 1 WHERE id = ?`, [
          walletId,
        ]),
      ),
    ).rejects.toThrow(/parity mismatch/i);

    // (C4) Ledger UPDATE and DELETE blocked by append-only trigger
    await expect(
      rawRun((em) =>
        em.execute(`UPDATE wallet_ledger_entries SET amount = 1.00 WHERE wallet_id = ?`, [
          walletId,
        ]),
      ),
    ).rejects.toThrow(/append-only/i);

    await expect(
      rawRun((em) =>
        em.execute(`DELETE FROM wallet_ledger_entries WHERE wallet_id = ?`, [walletId]),
      ),
    ).rejects.toThrow(/append-only/i);

    // (C5) Mutating or deleting a terminal PROCESSED transaction blocked by lifecycle trigger
    await expect(
      rawRun((em) =>
        em.execute(
          `UPDATE wager_transactions SET status = 'REJECTED', failure_code = 'INSUFFICIENT_FUNDS' WHERE id = ?`,
          [betTxId],
        ),
      ),
    ).rejects.toThrow(/terminal status/i);

    // (C6) Inserting ledger entry for a REJECTED transaction blocked by trigger
    const rejectedTxId = randomUUID();
    await uow.runInTransaction(async (ctx) => {
      const rej = WagerTransaction.create({
        id: rejectedTxId,
        providerId: "provider-a",
        externalTransactionId: `rej:${rejectedTxId}`,
        idempotencyKey: `rej:${rejectedTxId}`,
        payloadHash: "sha256:rej",
        walletId,
        playerId,
        roundId: "r-guard",
        gameId: "g-guard",
        kind: WagerTransactionKind.Bet,
        money: Money.from({ amount: "500.00", currency: "BRL" }),
      });
      rej.reject(FailureCode.InsufficientFunds, Money.from({ amount: "60.00", currency: "BRL" }));
      await ctx.transactions.insert(rej);
    });

    await expect(
      rawRun((em) =>
        em.execute(
          `INSERT INTO wallet_ledger_entries (id, wallet_id, wallet_version, transaction_id, direction, currency, amount, balance_before, balance_after)
           VALUES (?, ?, 3, ?, 'DEBIT', 'BRL', 10.00, 60.00, 50.00)`,
          [randomUUID(), walletId, rejectedTxId],
        ),
      ),
    ).rejects.toThrow(/cannot produce a ledger entry/i);

    // (C6b) Non-terminal PENDING_REFERENCE transaction cannot produce a ledger entry either:
    // the trigger accepts only PROCESSED, so intermediate states never move balance.
    const pendingTxId = randomUUID();
    await uow.runInTransaction(async (ctx) => {
      const pending = WagerTransaction.create({
        id: pendingTxId,
        providerId: "provider-a",
        externalTransactionId: `pend:${pendingTxId}`,
        idempotencyKey: `pend:${pendingTxId}`,
        payloadHash: "sha256:pend",
        walletId,
        playerId,
        roundId: "r-guard",
        gameId: "g-guard",
        kind: WagerTransactionKind.Win,
        money: Money.from({ amount: "10.00", currency: "BRL" }),
        referenceExternalTransactionId: `missing-bet:${pendingTxId}`,
      });
      pending.markPendingReference(Money.from({ amount: "60.00", currency: "BRL" }));
      await ctx.transactions.insert(pending);
    });

    await expect(
      rawRun((em) =>
        em.execute(
          `INSERT INTO wallet_ledger_entries (id, wallet_id, wallet_version, transaction_id, direction, currency, amount, balance_before, balance_after)
           VALUES (?, ?, 3, ?, 'CREDIT', 'BRL', 10.00, 60.00, 70.00)`,
          [randomUUID(), walletId, pendingTxId],
        ),
      ),
    ).rejects.toThrow(/cannot produce a ledger entry/i);

    // (C7) Single reversal partial unique index: REFUND succeeds once, second reversal (ROLLBACK) on same BET fails!
    const refundTxId = randomUUID();
    await uow.runInTransaction(async (ctx) => {
      const w = (await ctx.wallets.findByIdForUpdate(walletId))!;
      const refAmt = Money.from({ amount: "40.00", currency: "BRL" });
      const refundTx = WagerTransaction.create({
        id: refundTxId,
        providerId: "provider-a",
        externalTransactionId: `ref:${refundTxId}`,
        idempotencyKey: `ref:${refundTxId}`,
        payloadHash: "sha256:ref",
        walletId,
        playerId,
        roundId: "r-guard",
        gameId: "g-guard",
        kind: WagerTransactionKind.Refund,
        money: refAmt,
        referenceExternalTransactionId: `bet:${betTxId}`,
      });
      const creditEntry = w.credit({
        entryId: randomUUID(),
        transactionId: refundTxId,
        amount: refAmt,
      });
      refundTx.markProcessed(betTxId, w.balance);
      await ctx.transactions.insert(refundTx);
      await ctx.wallets.save(w);
      await ctx.ledger.insert(creditEntry);
    });

    await expect(
      rawRun((em) =>
        em.execute(
          `INSERT INTO wager_transactions (
             id, provider_id, external_transaction_id, idempotency_key, payload_hash,
             wallet_id, player_id, round_id, game_id, kind, status, amount, currency,
             reference_external_transaction_id, reference_transaction_id, processed_at
           ) VALUES (?, 'provider-a', ?, ?, 'sha256:dup-rev', ?, ?, 'r-guard', 'g-guard', 'ROLLBACK', 'PROCESSED', 40.00, 'BRL', ?, ?, NOW())`,
          [
            randomUUID(),
            `rb-dup-${randomUUID()}`,
            `rb-dup-key-${randomUUID()}`,
            walletId,
            playerId,
            `bet:${betTxId}`,
            betTxId,
          ],
        ),
      ),
    ).rejects.toThrow(/wager_tx_single_reversal_uq/i);
  });
});
