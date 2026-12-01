import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { AppModule } from "../../src/app.module";
import { resetAppEnvCache } from "../../src/infrastructure/config/env.config";
import { StructuredLogger } from "../../src/infrastructure/observability/structured-logger.service";
import { DatabaseService } from "../../src/infrastructure/persistence/database.service";

interface WalletDto {
  id: string;
  playerId: string;
  balance: { amount: string; currency: string };
  version: number;
}

interface WagerHttpResponse {
  httpStatus: number;
  body: {
    transactionId: string;
    status: string;
    balance: { amount: string; currency: string };
    failureCode?: string;
    idempotentReplay: boolean;
  };
}

interface ReconciliationDto {
  walletId: string;
  storedBalance: { amount: string; currency: string };
  calculatedBalance: { amount: string; currency: string };
  difference: { amount: string; currency: string };
  consistent: boolean;
  checkedEntries: number;
}

describe("Concurrency Suite A — Mandatory Parallelism Scenarios #1, #2 & #3 (Real HTTP + PostgreSQL 17)", () => {
  let app: NestExpressApplication;
  let baseUrl: string;
  const touchedWalletIds = new Set<string>();

  beforeAll(async () => {
    process.env.LOG_LEVEL = "silent";
    process.env.NODE_ENV = "test";
    process.env.AUTH_MODE = "noop";
    process.env.WORKERS_AUTO_START = "false";
    resetAppEnvCache();

    app = await NestFactory.create<NestExpressApplication>(AppModule, {
      logger: new StructuredLogger(),
      bodyParser: true,
    });
    await app.listen(0, "127.0.0.1");

    const db = app.get(DatabaseService);
    await db.getOrm().getMigrator().up();

    const port = (app.getHttpServer().address() as AddressInfo).port;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    // Final Invariant across ALL wallets touched in the suite (§13):
    // wallet.balance == saldo reconstruído pelo ledger
    for (const walletId of touchedWalletIds) {
      const recRes = await fetch(`${baseUrl}/wallets/${walletId}/reconciliation`, {
        method: "POST",
      });
      expect(recRes.status).toBe(200);
      const rec = (await recRes.json()) as ReconciliationDto;
      expect(rec.consistent).toBe(true);
      expect(rec.difference.amount).toBe("0.00");
      expect(rec.storedBalance).toEqual(rec.calculatedBalance);
    }

    if (app) {
      await app.close();
    }
  });

  async function createWallet(initialAmount: string): Promise<WalletDto> {
    const res = await fetch(`${baseUrl}/wallets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        playerId: `race-player-${randomUUID()}`,
        initialBalance: { amount: initialAmount, currency: "BRL" },
      }),
    });
    expect(res.status).toBe(201);
    const wallet = (await res.json()) as WalletDto;
    touchedWalletIds.add(wallet.id);
    return wallet;
  }

  async function postWager(
    idempotencyKey: string,
    payload: Record<string, unknown>,
  ): Promise<WagerHttpResponse> {
    const res = await fetch(`${baseUrl}/wagering/transactions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": idempotencyKey,
      },
      body: JSON.stringify(payload),
    });
    const body = (await res.json()) as WagerHttpResponse["body"];
    return { httpStatus: res.status, body };
  }

  it("Scenario #1: same bet sent 50 times in parallel over HTTP -> strictly 1 debit, 49 idempotent replays", async () => {
    const wallet = await createWallet("500.00");
    const extId = `bet-50x-${randomUUID()}`;
    const idemKey = `provider-a:${extId}`;

    const responses = await Promise.all(
      Array.from({ length: 50 }, () =>
        postWager(idemKey, {
          providerId: "provider-a",
          externalTransactionId: extId,
          playerId: wallet.playerId,
          walletId: wallet.id,
          roundId: "round-50x",
          gameId: "fortune-chimp",
          kind: "BET",
          money: { amount: "25.00", currency: "BRL" },
        }),
      ),
    );

    expect(responses.every((r) => r.httpStatus === 201)).toBe(true);
    const fresh = responses.filter((r) => !r.body.idempotentReplay);
    const replays = responses.filter((r) => r.body.idempotentReplay);

    expect(fresh.length).toBe(1);
    expect(replays.length).toBe(49);
    expect(responses.every((r) => r.body.balance.amount === "475.00")).toBe(true);

    const recRes = await fetch(`${baseUrl}/wallets/${wallet.id}/reconciliation`, {
      method: "POST",
    });
    const rec = (await recRes.json()) as ReconciliationDto;
    expect(rec.consistent).toBe(true);
    expect(rec.storedBalance.amount).toBe("475.00");
    expect(rec.checkedEntries).toBe(2); // OPENING + 1 BET
  });

  it("Scenario #2: competing operations on a hot wallet (100.00 vs 2x80.00 x10 rounds, 50x10.00 drain, and 20x parallel ROLLBACK)", async () => {
    // Part A: Mandatory §8 scenario (100.00 BRL vs 2x 80.00 BRL simultaneously) repeated 10 rounds
    for (let round = 0; round < 10; round++) {
      const w = await createWallet("100.00");
      const ext1 = `hot-80a-${round}-${randomUUID()}`;
      const ext2 = `hot-80b-${round}-${randomUUID()}`;

      const [a, b] = await Promise.all([
        postWager(`provider-a:${ext1}`, {
          providerId: "provider-a",
          externalTransactionId: ext1,
          playerId: w.playerId,
          walletId: w.id,
          roundId: `r-80-${round}`,
          gameId: "fortune-chimp",
          kind: "BET",
          money: { amount: "80.00", currency: "BRL" },
        }),
        postWager(`provider-a:${ext2}`, {
          providerId: "provider-a",
          externalTransactionId: ext2,
          playerId: w.playerId,
          walletId: w.id,
          roundId: `r-80-${round}`,
          gameId: "fortune-chimp",
          kind: "BET",
          money: { amount: "80.00", currency: "BRL" },
        }),
      ]);

      const codes = [a.httpStatus, b.httpStatus].sort((x, y) => x - y);
      expect(codes).toEqual([201, 422]);

      const recRes = await fetch(`${baseUrl}/wallets/${w.id}/reconciliation`, {
        method: "POST",
      });
      const rec = (await recRes.json()) as ReconciliationDto;
      expect(rec.consistent).toBe(true);
      expect(rec.storedBalance.amount).toBe("20.00");
      expect(rec.checkedEntries).toBe(2);
    }

    // Part B: 50 distinct BET 10.00 against 100.00 wallet -> strictly 10 PROCESSED, 40 REJECTED, final 0.00
    const drainWallet = await createWallet("100.00");
    const drainResults = await Promise.all(
      Array.from({ length: 50 }, (_, idx) => {
        const ext = `drain-${idx}-${randomUUID()}`;
        return postWager(`provider-a:${ext}`, {
          providerId: "provider-a",
          externalTransactionId: ext,
          playerId: drainWallet.playerId,
          walletId: drainWallet.id,
          roundId: `r-drain-${idx}`,
          gameId: "fortune-chimp",
          kind: "BET",
          money: { amount: "10.00", currency: "BRL" },
        });
      }),
    );

    expect(drainResults.filter((r) => r.body.status === "PROCESSED").length).toBe(10);
    expect(drainResults.filter((r) => r.body.status === "REJECTED").length).toBe(40);

    // Part C: 20 distinct concurrent ROLLBACKs targeting the SAME processed BET -> strictly 1 credit applied!
    const targetBet = drainResults.find((r) => r.body.status === "PROCESSED");
    expect(targetBet).toBeDefined();

    // Create a clean bet on a fresh wallet and fire 20 concurrent reversals (10 REFUND + 10 ROLLBACK)
    const revWallet = await createWallet("100.00");
    const baseBetExt = `base-bet-${randomUUID()}`;
    await postWager(`provider-a:${baseBetExt}`, {
      providerId: "provider-a",
      externalTransactionId: baseBetExt,
      playerId: revWallet.playerId,
      walletId: revWallet.id,
      roundId: "round-rev-race",
      gameId: "fortune-chimp",
      kind: "BET",
      money: { amount: "40.00", currency: "BRL" },
    });

    const revResults = await Promise.all(
      Array.from({ length: 20 }, (_, idx) => {
        const ext = `rev-${idx}-${randomUUID()}`;
        const kind = idx % 2 === 0 ? "REFUND" : "ROLLBACK";
        return postWager(`provider-a:${ext}`, {
          providerId: "provider-a",
          externalTransactionId: ext,
          playerId: revWallet.playerId,
          walletId: revWallet.id,
          roundId: "round-rev-race",
          gameId: "fortune-chimp",
          kind,
          money: { amount: "40.00", currency: "BRL" },
          referenceExternalTransactionId: baseBetExt,
        });
      }),
    );

    expect(revResults.filter((r) => r.body.status === "PROCESSED").length).toBe(1);
    expect(revResults.filter((r) => r.body.status === "REJECTED").length).toBe(19);

    const revRecRes = await fetch(`${baseUrl}/wallets/${revWallet.id}/reconciliation`, {
      method: "POST",
    });
    const revRec = (await revRecRes.json()) as ReconciliationDto;
    expect(revRec.consistent).toBe(true);
    expect(revRec.storedBalance.amount).toBe("100.00"); // 100 - 40 + 40 = 100
  });

  it("Scenario #3: 25 distinct wallets processed in parallel without global lock contention", async () => {
    const wallets = await Promise.all(
      Array.from({ length: 25 }, () => createWallet("200.00")),
    );

    await Promise.all(
      wallets.map(async (w, idx) => {
        const betExt = `par-bet-${idx}-${randomUUID()}`;
        const winExt = `par-win-${idx}-${randomUUID()}`;

        const betRes = await postWager(`provider-a:${betExt}`, {
          providerId: "provider-a",
          externalTransactionId: betExt,
          playerId: w.playerId,
          walletId: w.id,
          roundId: `round-par-${idx}`,
          gameId: "fortune-chimp",
          kind: "BET",
          money: { amount: "50.00", currency: "BRL" },
        });
        expect(betRes.httpStatus).toBe(201);

        const winRes = await postWager(`provider-a:${winExt}`, {
          providerId: "provider-a",
          externalTransactionId: winExt,
          playerId: w.playerId,
          walletId: w.id,
          roundId: `round-par-${idx}`,
          gameId: "fortune-chimp",
          kind: "WIN",
          money: { amount: "85.00", currency: "BRL" },
          referenceExternalTransactionId: betExt,
        });
        expect(winRes.httpStatus).toBe(201);
        expect(winRes.body.balance.amount).toBe("235.00");
      }),
    );
  });

  it("Adversarial Audit: concurrent cross-wallet Idempotency-Key collision returns 1x 201 and 9x 409 (zero 500s) & handles uppercase/malformed UUIDs", async () => {
    const wallets = await Promise.all(
      Array.from({ length: 10 }, () => createWallet("100.00")),
    );

    const sharedKey = `provider-a:cross-wallet-collision-${randomUUID()}`;
    const collisionResults = await Promise.all(
      wallets.map((w, idx) =>
        postWager(sharedKey, {
          providerId: "provider-a",
          externalTransactionId: `cross-ext-${idx}-${randomUUID()}`,
          playerId: w.playerId,
          walletId: w.id,
          roundId: "r-cross",
          gameId: "fortune-chimp",
          kind: "BET",
          money: { amount: "10.00", currency: "BRL" },
        }),
      ),
    );

    const status201 = collisionResults.filter((r) => r.httpStatus === 201);
    const status409 = collisionResults.filter((r) => r.httpStatus === 409);
    const status500 = collisionResults.filter((r) => r.httpStatus >= 500);

    expect(status201.length).toBe(1);
    expect(status409.length).toBe(9);
    expect(status500.length).toBe(0);

    // Uppercase UUID normalization & malformed UUID safety
    const targetWallet = wallets[0]!;
    const upperExt = `upper-${randomUUID()}`;
    const upperBet = await postWager(`provider-a:${upperExt}`, {
      providerId: "provider-a",
      externalTransactionId: upperExt,
      playerId: targetWallet.playerId,
      walletId: targetWallet.id.toUpperCase(),
      roundId: "r-upper",
      gameId: "fortune-chimp",
      kind: "BET",
      money: { amount: "5.00", currency: "BRL" },
    });
    expect(upperBet.httpStatus).toBe(201);

    const malformedRes = await fetch(`${baseUrl}/wallets/not-a-valid-uuid`);
    expect(malformedRes.status).toBe(404);
  });
});
