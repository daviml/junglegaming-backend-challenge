import "reflect-metadata";
import { randomUUID } from "node:crypto";
import { createServer, Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { createHttpApplication } from "../../src/http-application.factory";
import { loadAppEnv, resetAppEnvCache } from "../../src/infrastructure/config/env.config";
import { StructuredLogger } from "../../src/infrastructure/observability/structured-logger.service";
import { DatabaseService } from "../../src/infrastructure/persistence/database.service";
import type { AuthenticatedRequest } from "../../src/presentation/http/guards/auth.guard";
import { requireAuthorization } from "../../src/presentation/http/guards/authorization.helper";

describe("Phase 4 — HTTP REST API, Semantic Status Codes & OIDC/JWKS Anti-IDOR Security (Real Postgres + SQS)", () => {
  let app: NestExpressApplication;
  let baseUrl: string;

  beforeAll(async () => {
    process.env.LOG_LEVEL = "silent";
    process.env.AUTH_MODE = "noop";
    resetAppEnvCache();

    app = await createHttpApplication(new StructuredLogger());

    await app.listen(0, "127.0.0.1");
    const db = app.get(DatabaseService);
    await db.getOrm().getMigrator().up();
    const addr = app.getHttpServer().address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
    process.env.AUTH_MODE = "noop";
    resetAppEnvCache();
  });

  it("covers full HTTP lifecycle: 201 wallet, 409 conflict, 201 BET, replay header, 400 validation, 422 business reject, 202 pending-ref, ledger cursor & reconciliation", async () => {
    const playerId = `http-player-${randomUUID()}`;

    // 1. POST /wallets -> 201 Created
    const openRes = await fetch(`${baseUrl}/wallets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        playerId,
        initialBalance: { amount: "100.00", currency: "BRL" },
      }),
    });
    expect(openRes.status).toBe(201);
    const wallet = (await openRes.json()) as {
      id: string;
      playerId: string;
      balance: { amount: string; currency: string };
      version: number;
    };
    expect(wallet.version).toBe(1);
    expect(wallet.balance).toEqual({ amount: "100.00", currency: "BRL" });

    // 2. Duplicate POST /wallets -> 409 Conflict
    const dupWalletRes = await fetch(`${baseUrl}/wallets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        playerId,
        initialBalance: { amount: "10.00", currency: "BRL" },
      }),
    });
    expect(dupWalletRes.status).toBe(409);

    // 3. Reject JSON number in money.amount (Inviolable Rule #1 enforced at HTTP boundary -> 400)
    const floatRes = await fetch(`${baseUrl}/wagering/transactions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": `provider-a:float-${randomUUID()}`,
      },
      body: JSON.stringify({
        providerId: "provider-a",
        externalTransactionId: `float-${randomUUID()}`,
        playerId,
        walletId: wallet.id,
        roundId: "r-1",
        gameId: "fortune-chimp",
        kind: "BET",
        money: { amount: 25, currency: "BRL" },
      }),
    });
    expect(floatRes.status).toBe(400);

    // 4. Reject missing Idempotency-Key header -> 400
    const missingKeyRes = await fetch(`${baseUrl}/wagering/transactions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        providerId: "provider-a",
        externalTransactionId: `nokey-${randomUUID()}`,
        playerId,
        walletId: wallet.id,
        roundId: "r-1",
        gameId: "fortune-chimp",
        kind: "BET",
        money: { amount: "25.00", currency: "BRL" },
      }),
    });
    expect(missingKeyRes.status).toBe(400);

    // 5. Valid BET 25.00 -> 201 Created, Idempotent-Replayed: false
    const betExtId = `http-bet-${randomUUID()}`;
    const betIdemKey = `provider-a:${betExtId}`;
    const betPayload = {
      providerId: "provider-a",
      externalTransactionId: betExtId,
      playerId,
      walletId: wallet.id,
      roundId: "round-http-1",
      gameId: "fortune-chimp",
      kind: "BET",
      money: { amount: "25.00", currency: "BRL" },
    };

    const betRes = await fetch(`${baseUrl}/wagering/transactions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": betIdemKey,
      },
      body: JSON.stringify(betPayload),
    });
    expect(betRes.status).toBe(201);
    expect(betRes.headers.get("idempotent-replayed")).toBe("false");
    const betBody = (await betRes.json()) as {
      transactionId: string;
      status: string;
      balance: { amount: string; currency: string };
      idempotentReplay: boolean;
    };
    expect(betBody.status).toBe("PROCESSED");
    expect(betBody.balance).toEqual({ amount: "75.00", currency: "BRL" });
    expect(betBody.idempotentReplay).toBe(false);

    // 6. Exact retry -> 201, Idempotent-Replayed: true, idempotentReplay: true
    const replayRes = await fetch(`${baseUrl}/wagering/transactions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": betIdemKey,
      },
      body: JSON.stringify(betPayload),
    });
    expect(replayRes.status).toBe(201);
    expect(replayRes.headers.get("idempotent-replayed")).toBe("true");
    const replayBody = (await replayRes.json()) as { idempotentReplay: boolean; balance: { amount: string } };
    expect(replayBody.idempotentReplay).toBe(true);
    expect(replayBody.balance.amount).toBe("75.00");

    // 7. Same Idempotency-Key with divergent payload -> 409 Conflict
    const conflictRes = await fetch(`${baseUrl}/wagering/transactions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": betIdemKey,
      },
      body: JSON.stringify({
        ...betPayload,
        money: { amount: "30.00", currency: "BRL" },
      }),
    });
    expect(conflictRes.status).toBe(409);

    // 8. Insufficient funds BET 500.00 -> 422 Unprocessable Entity with failureCode=INSUFFICIENT_FUNDS
    const overBetExt = `over-${randomUUID()}`;
    const overRes = await fetch(`${baseUrl}/wagering/transactions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": `provider-a:${overBetExt}`,
      },
      body: JSON.stringify({
        providerId: "provider-a",
        externalTransactionId: overBetExt,
        playerId,
        walletId: wallet.id,
        roundId: "round-http-2",
        gameId: "fortune-chimp",
        kind: "BET",
        money: { amount: "500.00", currency: "BRL" },
      }),
    });
    expect(overRes.status).toBe(422);
    const overBody = (await overRes.json()) as { status: string; failureCode: string };
    expect(overBody.status).toBe("REJECTED");
    expect(overBody.failureCode).toBe("INSUFFICIENT_FUNDS");

    // 9. Out-of-order ROLLBACK -> 202 Accepted (PENDING_REFERENCE)
    const oooRbExt = `ooo-rb-${randomUUID()}`;
    const oooRes = await fetch(`${baseUrl}/wagering/transactions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": `provider-a:${oooRbExt}`,
      },
      body: JSON.stringify({
        providerId: "provider-a",
        externalTransactionId: oooRbExt,
        playerId,
        walletId: wallet.id,
        roundId: "round-ooo-http",
        gameId: "fortune-chimp",
        kind: "ROLLBACK",
        money: { amount: "10.00", currency: "BRL" },
        referenceExternalTransactionId: `future-bet-${randomUUID()}`,
      }),
    });
    expect(oooRes.status).toBe(202);
    const oooBody = (await oooRes.json()) as { status: string };
    expect(oooBody.status).toBe("PENDING_REFERENCE");

    // 10. Query endpoints: GET wallet, GET ledger (with cursor), GET transaction by ID & external ID
    const getWalletRes = await fetch(`${baseUrl}/wallets/${wallet.id}`);
    expect(getWalletRes.status).toBe(200);

    const ledgerRes = await fetch(`${baseUrl}/wallets/${wallet.id}/ledger?limit=1`);
    expect(ledgerRes.status).toBe(200);
    const ledgerPage1 = (await ledgerRes.json()) as {
      items: unknown[];
      nextCursor: string | null;
    };
    expect(ledgerPage1.items.length).toBe(1);
    expect(ledgerPage1.nextCursor).not.toBeNull();

    const badCursorRes = await fetch(`${baseUrl}/wallets/${wallet.id}/ledger?cursor=invalid`);
    expect(badCursorRes.status).toBe(400);

    const txByIdRes = await fetch(`${baseUrl}/wagering/transactions/${betBody.transactionId}`);
    expect(txByIdRes.status).toBe(200);

    const txByExtRes = await fetch(
      `${baseUrl}/providers/provider-a/wagering/transactions/${betExtId}`,
    );
    expect(txByExtRes.status).toBe(200);

    // 11. POST /wallets/:walletId/reconciliation & GET /ops/checkup -> 200 OK
    const recRes = await fetch(`${baseUrl}/wallets/${wallet.id}/reconciliation`, {
      method: "POST",
    });
    expect(recRes.status).toBe(200);
    const recBody = (await recRes.json()) as { consistent: boolean };
    expect(recBody.consistent).toBe(true);

    const checkupRes = await fetch(`${baseUrl}/ops/checkup`);
    expect(checkupRes.status).toBe(200);
  });

  async function openWallet(amount: string): Promise<{ id: string; playerId: string }> {
    const playerId = `edge-player-${randomUUID()}`;
    const res = await fetch(`${baseUrl}/wallets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ playerId, initialBalance: { amount, currency: "BRL" } }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { id: string };
    return { id: body.id, playerId };
  }

  async function submitWager(
    idempotencyKey: string,
    payload: Record<string, unknown>,
  ): Promise<{ status: number; code?: string }> {
    const res = await fetch(`${baseUrl}/wagering/transactions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": idempotencyKey },
      body: JSON.stringify(payload),
    });
    const body = (await res.json()) as { code?: string };
    return { status: res.status, code: body.code };
  }

  function wagerPayload(
    wallet: { id: string; playerId: string },
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return {
      providerId: "provider-a",
      externalTransactionId: `edge-${randomUUID()}`,
      playerId: wallet.playerId,
      walletId: wallet.id,
      roundId: "round-edge",
      gameId: "fortune-chimp",
      kind: "BET",
      money: { amount: "10.00", currency: "BRL" },
      ...overrides,
    };
  }

  it("returns 400 INVALID_IDEMPOTENCY_KEY for a 300-char Idempotency-Key instead of 500", async () => {
    const wallet = await openWallet("100.00");
    const result = await submitWager("k".repeat(300), wagerPayload(wallet));

    expect(result.status).toBe(400);
    expect(result.code).toBe("INVALID_IDEMPOTENCY_KEY");
  });

  it("returns 400 INVALID_MONEY for a 25-digit BET amount instead of 500", async () => {
    const wallet = await openWallet("100.00");
    const result = await submitWager(
      `provider-a:${randomUUID()}`,
      wagerPayload(wallet, { money: { amount: "1234567890123456789012345.00", currency: "BRL" } }),
    );

    expect(result.status).toBe(400);
    expect(result.code).toBe("INVALID_MONEY");
  });

  it("returns 400 INVALID_MONEY when opening a wallet with a 25-digit initial balance", async () => {
    const res = await fetch(`${baseUrl}/wallets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        playerId: `edge-player-${randomUUID()}`,
        initialBalance: { amount: "1234567890123456789012345.00", currency: "BRL" },
      }),
    });
    const body = (await res.json()) as { code?: string };

    expect(res.status).toBe(400);
    expect(body.code).toBe("INVALID_MONEY");
  });

  it("returns 400 UNEXPECTED_REFERENCE_TRANSACTION for BET with referenceExternalTransactionId instead of 202", async () => {
    const wallet = await openWallet("100.00");
    const result = await submitWager(
      `provider-a:${randomUUID()}`,
      wagerPayload(wallet, { referenceExternalTransactionId: `ghost-${randomUUID()}` }),
    );

    expect(result.status).toBe(400);
    expect(result.code).toBe("UNEXPECTED_REFERENCE_TRANSACTION");
  });

  it("returns 422 WALLET_BALANCE_OVERFLOW when a WIN would exceed NUMERIC(20,2) and keeps the balance intact", async () => {
    const wallet = await openWallet("999999999999999990.00");
    const result = await submitWager(
      `provider-a:${randomUUID()}`,
      wagerPayload(wallet, { kind: "WIN", money: { amount: "20.00", currency: "BRL" } }),
    );

    expect(result.status).toBe(422);
    expect(result.code).toBe("WALLET_BALANCE_OVERFLOW");

    const walletRes = await fetch(`${baseUrl}/wallets/${wallet.id}`);
    const walletBody = (await walletRes.json()) as { balance: { amount: string }; version: number };
    expect(walletBody.balance.amount).toBe("999999999999999990.00");
    expect(walletBody.version).toBe(1);
  });

  it("returns 413 PAYLOAD_TOO_LARGE with correlationId for bodies above 32kb (no 500 fallback)", async () => {
    const res = await fetch(`${baseUrl}/wallets`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Correlation-Id": "corr-too-large" },
      body: JSON.stringify({ playerId: "x".repeat(40 * 1024) }),
    });
    const body = (await res.json()) as { code?: string; correlationId?: string };

    expect(res.status).toBe(413);
    expect(body.code).toBe("PAYLOAD_TOO_LARGE");
    expect(body.correlationId).toBe("corr-too-large");
    expect(res.headers.get("x-correlation-id")).toBe("corr-too-large");
  });

  it("rejects a 64kb body with 413 (the 32kb limit is not overridden by the 100kb default parser)", async () => {
    const res = await fetch(`${baseUrl}/wallets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ playerId: "y".repeat(64 * 1024) }),
    });
    expect(res.status).toBe(413);
  });

  it("returns 400 with correlationId for malformed JSON bodies", async () => {
    const res = await fetch(`${baseUrl}/wallets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: '{"playerId": ',
    });
    const body = (await res.json()) as { code?: string; correlationId?: string };

    expect(res.status).toBe(400);
    expect(body.correlationId).toBeString();
    expect(body.correlationId).toBe(res.headers.get("x-correlation-id") ?? "");
  });

  it("rejects Authorization headers with extra segments after the Bearer token (401)", async () => {
    const res = await fetch(`${baseUrl}/ops/checkup`, {
      headers: { Authorization: "Bearer backoffice extra" },
    });
    expect(res.status).toBe(401);
  });

  it("reserves providerId 'internal': provider token 403, body 400 and provider route 400", async () => {
    const tokenRes = await fetch(`${baseUrl}/wagering/transactions/${randomUUID()}`, {
      headers: { Authorization: "Bearer provider:internal" },
    });
    const tokenBody = (await tokenRes.json()) as { code?: string };
    expect(tokenRes.status).toBe(403);
    expect(tokenBody.code).toBe("RESERVED_PROVIDER_ID");

    const wallet = await openWallet("100.00");
    const bodyResult = await submitWager(
      `internal:${randomUUID()}`,
      wagerPayload(wallet, { providerId: "Internal" }),
    );
    expect(bodyResult.status).toBe(400);

    // The OPENING transaction of this wallet lives under providerId 'internal'
    const routeRes = await fetch(
      `${baseUrl}/providers/internal/wagering/transactions/opening:${wallet.id}`,
    );
    expect(routeRes.status).toBe(400);
  });

  it("rejects WIN on a BET already refunded with REFERENCE_ALREADY_REVERSED and keeps the balance", async () => {
    const wallet = await openWallet("100.00");
    const betExternalId = `edge-bet-${randomUUID()}`;

    const bet = await submitWager(
      `provider-a:${randomUUID()}`,
      wagerPayload(wallet, { externalTransactionId: betExternalId }),
    );
    expect(bet.status).toBe(201);

    const refund = await submitWager(
      `provider-a:${randomUUID()}`,
      wagerPayload(wallet, { kind: "REFUND", referenceExternalTransactionId: betExternalId }),
    );
    expect(refund.status).toBe(201);

    const winRes = await fetch(`${baseUrl}/wagering/transactions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": `provider-a:${randomUUID()}` },
      body: JSON.stringify(
        wagerPayload(wallet, {
          kind: "WIN",
          money: { amount: "50.00", currency: "BRL" },
          referenceExternalTransactionId: betExternalId,
        }),
      ),
    });
    const win = (await winRes.json()) as { status?: string; failureCode?: string };
    expect(winRes.status).toBe(422);
    expect(win.status).toBe("REJECTED");
    expect(win.failureCode).toBe("REFERENCE_ALREADY_REVERSED");

    const walletRes = await fetch(`${baseUrl}/wallets/${wallet.id}`);
    const walletBody = (await walletRes.json()) as { balance: { amount: string } };
    expect(walletBody.balance.amount).toBe("100.00");
  });

  it("enforces cryptographic OIDC/JWKS Bearer validation (AUTH_MODE=jwks), backoffice RBAC and cross-provider anti-IDOR", async () => {
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const jwk = await exportJWK(publicKey);
    jwk.kid = "test-kid-1";
    jwk.alg = "RS256";
    jwk.use = "sig";

    // Spin up ephemeral local OIDC JWKS server
    const jwksServer: HttpServer = createServer((req, res) => {
      if (req.url === "/certs") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ keys: [jwk] }));
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => jwksServer.listen(0, "127.0.0.1", resolve));
    const jwksPort = (jwksServer.address() as AddressInfo).port;
    const issuer = `http://127.0.0.1:${jwksPort}/realms/wagering`;

    process.env.AUTH_MODE = "jwks";
    process.env.AUTH_JWKS_URI = `http://127.0.0.1:${jwksPort}/certs`;
    process.env.AUTH_ISSUER = issuer;
    process.env.AUTH_AUDIENCE = "wagering-processor";
    resetAppEnvCache();

    const jwksApp = await createHttpApplication(new StructuredLogger());
    await jwksApp.listen(0, "127.0.0.1");
    const jwksAppUrl = `http://127.0.0.1:${(jwksApp.getHttpServer().address() as AddressInfo).port}`;

    try {
      // 1. Public health routes remain accessible without Authorization token (§2 & §9)
      const liveRes = await fetch(`${jwksAppUrl}/health/live`);
      expect(liveRes.status).toBe(200);

      // 2. Unauthenticated business route is blocked with 401 Unauthorized
      const unauthRes = await fetch(`${jwksAppUrl}/ops/checkup`);
      expect(unauthRes.status).toBe(401);

      // Mint real RS256 JWTs for backoffice, provider-a, and provider-b
      const backofficeJwt = await new SignJWT({ scope: "wallets:write wallets:read ops:reconcile" })
        .setProtectedHeader({ alg: "RS256", kid: "test-kid-1" })
        .setSubject("backoffice-admin")
        .setIssuer(issuer)
        .setAudience("wagering-processor")
        .setExpirationTime("5m")
        .sign(privateKey);

      const providerAJwt = await new SignJWT({
        provider_id: "provider-a",
        scope: "wagering:write wagering:read",
      })
        .setProtectedHeader({ alg: "RS256", kid: "test-kid-1" })
        .setSubject("client-provider-a")
        .setIssuer(issuer)
        .setAudience("wagering-processor")
        .setExpirationTime("5m")
        .sign(privateKey);

      const providerBJwt = await new SignJWT({
        provider_id: "provider-b",
        scope: "wagering:write wagering:read",
      })
        .setProtectedHeader({ alg: "RS256", kid: "test-kid-1" })
        .setSubject("client-provider-b")
        .setIssuer(issuer)
        .setAudience("wagering-processor")
        .setExpirationTime("5m")
        .sign(privateKey);

      // 3. Provider token CANNOT create wallets (403 Forbidden)
      const providerCreateWallet = await fetch(`${jwksAppUrl}/wallets`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${providerAJwt}`,
        },
        body: JSON.stringify({
          playerId: `p-${randomUUID()}`,
          initialBalance: { amount: "100.00", currency: "BRL" },
        }),
      });
      expect(providerCreateWallet.status).toBe(403);

      // 4. Backoffice JWT creates wallet -> 201 Created
      const playerId = `jwks-player-${randomUUID()}`;
      const createRes = await fetch(`${jwksAppUrl}/wallets`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${backofficeJwt}`,
        },
        body: JSON.stringify({
          playerId,
          initialBalance: { amount: "50.00", currency: "BRL" },
        }),
      });
      expect(createRes.status).toBe(201);
      const secWallet = (await createRes.json()) as { id: string };

      // 5. Provider-A submits valid BET -> 201 Created
      const extA = `jwks-bet-${randomUUID()}`;
      const betARes = await fetch(`${jwksAppUrl}/wagering/transactions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${providerAJwt}`,
          "Idempotency-Key": `provider-a:${extA}`,
        },
        body: JSON.stringify({
          providerId: "provider-a",
          externalTransactionId: extA,
          playerId,
          walletId: secWallet.id,
          roundId: "r-sec",
          gameId: "fortune-chimp",
          kind: "BET",
          money: { amount: "10.00", currency: "BRL" },
        }),
      });
      expect(betARes.status).toBe(201);
      const betABody = (await betARes.json()) as { transactionId: string };

      // 6. Anti-IDOR: Provider-B cannot spoof providerId="provider-a" (403) nor read Provider-A's tx (404/403)
      const spoofRes = await fetch(`${jwksAppUrl}/wagering/transactions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${providerBJwt}`,
          "Idempotency-Key": `provider-a:spoof-${randomUUID()}`,
        },
        body: JSON.stringify({
          providerId: "provider-a",
          externalTransactionId: `spoof-${randomUUID()}`,
          playerId,
          walletId: secWallet.id,
          roundId: "r-sec",
          gameId: "fortune-chimp",
          kind: "BET",
          money: { amount: "5.00", currency: "BRL" },
        }),
      });
      expect(spoofRes.status).toBe(403);

      const idorById = await fetch(
        `${jwksAppUrl}/wagering/transactions/${betABody.transactionId}`,
        { headers: { Authorization: `Bearer ${providerBJwt}` } },
      );
      expect(idorById.status).toBe(404);

      const idorByExt = await fetch(
        `${jwksAppUrl}/providers/provider-a/wagering/transactions/${extA}`,
        { headers: { Authorization: `Bearer ${providerBJwt}` } },
      );
      expect(idorByExt.status).toBe(403);
    } finally {
      await jwksApp.close();
      await new Promise<void>((resolve) => jwksServer.close(() => resolve()));
      process.env.AUTH_MODE = "noop";
      delete process.env.AUTH_JWKS_URI;
      delete process.env.AUTH_ISSUER;
      delete process.env.AUTH_AUDIENCE;
      resetAppEnvCache();
    }
  });

  it("denies JWT without provider_id and without backoffice claims/scopes (prevents privilege escalation)", async () => {
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const jwk = await exportJWK(publicKey);
    jwk.kid = "test-kid-escalation";
    jwk.alg = "RS256";
    jwk.use = "sig";

    const jwksServer: HttpServer = createServer((req, res) => {
      if (req.url === "/certs") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ keys: [jwk] }));
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => jwksServer.listen(0, "127.0.0.1", resolve));
    const jwksPort = (jwksServer.address() as AddressInfo).port;
    const issuer = `http://127.0.0.1:${jwksPort}/realms/wagering`;

    process.env.AUTH_MODE = "jwks";
    process.env.AUTH_JWKS_URI = `http://127.0.0.1:${jwksPort}/certs`;
    process.env.AUTH_ISSUER = issuer;
    process.env.AUTH_AUDIENCE = "wagering-processor";
    resetAppEnvCache();

    const jwksApp = await createHttpApplication(new StructuredLogger());
    await jwksApp.listen(0, "127.0.0.1");
    const jwksAppUrl = `http://127.0.0.1:${(jwksApp.getHttpServer().address() as AddressInfo).port}`;

    try {
      const unprivilegedJwt = await new SignJWT({ scope: "openid profile" })
        .setProtectedHeader({ alg: "RS256", kid: "test-kid-escalation" })
        .setSubject("regular-user-1")
        .setIssuer(issuer)
        .setAudience("wagering-processor")
        .setExpirationTime("5m")
        .sign(privateKey);

      const createWalletRes = await fetch(`${jwksAppUrl}/wallets`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${unprivilegedJwt}`,
        },
        body: JSON.stringify({
          playerId: `p-${randomUUID()}`,
          initialBalance: { amount: "100.00", currency: "BRL" },
        }),
      });
      expect(createWalletRes.status).toBe(403);
      const createWalletBody = (await createWalletRes.json()) as { code?: string };
      expect(createWalletBody.code).toBe("INSUFFICIENT_SCOPE");

      const checkupRes = await fetch(`${jwksAppUrl}/ops/checkup`, {
        headers: { Authorization: `Bearer ${unprivilegedJwt}` },
      });
      expect(checkupRes.status).toBe(403);
      const checkupBody = (await checkupRes.json()) as { code?: string };
      expect(checkupBody.code).toBe("INSUFFICIENT_SCOPE");
    } finally {
      await jwksApp.close();
      await new Promise<void>((resolve) => jwksServer.close(() => resolve()));
      process.env.AUTH_MODE = "noop";
      delete process.env.AUTH_JWKS_URI;
      delete process.env.AUTH_ISSUER;
      delete process.env.AUTH_AUDIENCE;
      resetAppEnvCache();
    }
  });

  it("rejects unknown Bearer tokens in AUTH_MODE=noop with 401 and accepts explicit Bearer backoffice", async () => {
    const unknownRes = await fetch(`${baseUrl}/ops/checkup`, {
      headers: { Authorization: "Bearer banana" },
    });
    expect(unknownRes.status).toBe(401);

    const backofficeRes = await fetch(`${baseUrl}/ops/checkup`, {
      headers: { Authorization: "Bearer backoffice" },
    });
    expect(backofficeRes.status).toBe(200);
  });

  it("refuses AUTH_MODE=noop in production without override and requires AUTH_AUDIENCE in jwks mode", () => {
    const prodDatabaseUrl = "postgresql://prod_user:prod_pass@db.internal:5432/wagering_db";

    expect(() =>
      loadAppEnv({
        NODE_ENV: "production",
        DATABASE_URL: prodDatabaseUrl,
        AUTH_MODE: "noop",
      }),
    ).toThrow(/ALLOW_INSECURE_NOOP_AUTH=true/);

    const overridden = loadAppEnv({
      NODE_ENV: "production",
      DATABASE_URL: prodDatabaseUrl,
      AUTH_MODE: "noop",
      ALLOW_INSECURE_NOOP_AUTH: "true",
    });
    expect(overridden.AUTH_MODE).toBe("noop");
    expect(overridden.ALLOW_INSECURE_NOOP_AUTH).toBe("true");

    expect(() =>
      loadAppEnv({
        NODE_ENV: "production",
        DATABASE_URL: prodDatabaseUrl,
        AUTH_MODE: "jwks",
        AUTH_JWKS_URI: "http://127.0.0.1:8081/certs",
        AUTH_ISSUER: "http://127.0.0.1:8081/realms/wagering",
      }),
    ).toThrow(/AUTH_AUDIENCE/);
  });

  it("requires explicit DATABASE_URL when NODE_ENV=production", () => {
    expect(() =>
      loadAppEnv({
        NODE_ENV: "production",
        AUTH_MODE: "noop",
        ALLOW_INSECURE_NOOP_AUTH: "true",
      }),
    ).toThrow(/DATABASE_URL must be explicitly provided/);
  });

  async function withJwksApp<T>(
    run: (ctx: {
      url: string;
      signToken: (claims: Record<string, unknown>, subject: string) => Promise<string>;
    }) => Promise<T>,
  ): Promise<T> {
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const jwk = await exportJWK(publicKey);
    const kid = `test-kid-${randomUUID()}`;
    jwk.kid = kid;
    jwk.alg = "RS256";
    jwk.use = "sig";

    const jwksServer: HttpServer = createServer((req, res) => {
      if (req.url === "/certs") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ keys: [jwk] }));
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => jwksServer.listen(0, "127.0.0.1", resolve));
    const jwksPort = (jwksServer.address() as AddressInfo).port;
    const issuer = `http://127.0.0.1:${jwksPort}/realms/wagering`;

    process.env.AUTH_MODE = "jwks";
    process.env.AUTH_JWKS_URI = `http://127.0.0.1:${jwksPort}/certs`;
    process.env.AUTH_ISSUER = issuer;
    process.env.AUTH_AUDIENCE = "wagering-processor";
    resetAppEnvCache();

    const jwksApp = await createHttpApplication(new StructuredLogger());
    await jwksApp.listen(0, "127.0.0.1");
    const url = `http://127.0.0.1:${(jwksApp.getHttpServer().address() as AddressInfo).port}`;

    const signToken = (claims: Record<string, unknown>, subject: string) =>
      new SignJWT(claims)
        .setProtectedHeader({ alg: "RS256", kid })
        .setSubject(subject)
        .setIssuer(issuer)
        .setAudience("wagering-processor")
        .setExpirationTime("5m")
        .sign(privateKey);

    try {
      return await run({ url, signToken });
    } finally {
      await jwksApp.close();
      await new Promise<void>((resolve) => jwksServer.close(() => resolve()));
      process.env.AUTH_MODE = "noop";
      delete process.env.AUTH_JWKS_URI;
      delete process.env.AUTH_ISSUER;
      delete process.env.AUTH_AUDIENCE;
      resetAppEnvCache();
    }
  }

  it("blocks cross-provider access to GET /wallets/:id and GET /wallets/:id/ledger with 403 Forbidden", async () => {
    await withJwksApp(async ({ url, signToken }) => {
      const backofficeJwt = await signToken(
        { scope: "wallets:write wallets:read ops:reconcile" },
        "backoffice-admin",
      );
      const providerBJwt = await signToken(
        { provider_id: "provider-b", scope: "wagering:write wagering:read wallets:read" },
        "client-provider-b",
      );

      const createRes = await fetch(`${url}/wallets`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${backofficeJwt}`,
        },
        body: JSON.stringify({
          playerId: `idor-wallet-player-${randomUUID()}`,
          initialBalance: { amount: "100.00", currency: "BRL" },
        }),
      });
      expect(createRes.status).toBe(201);
      const secWallet = (await createRes.json()) as { id: string };

      const providerGetWallet = await fetch(`${url}/wallets/${secWallet.id}`, {
        headers: { Authorization: `Bearer ${providerBJwt}` },
      });
      expect(providerGetWallet.status).toBe(403);
      const providerGetWalletBody = (await providerGetWallet.json()) as { code?: string };
      expect(providerGetWalletBody.code).toBe("INSUFFICIENT_ROLE");

      const providerGetLedger = await fetch(`${url}/wallets/${secWallet.id}/ledger`, {
        headers: { Authorization: `Bearer ${providerBJwt}` },
      });
      expect(providerGetLedger.status).toBe(403);
      const providerGetLedgerBody = (await providerGetLedger.json()) as { code?: string };
      expect(providerGetLedgerBody.code).toBe("INSUFFICIENT_ROLE");

      const backofficeGetWallet = await fetch(`${url}/wallets/${secWallet.id}`, {
        headers: { Authorization: `Bearer ${backofficeJwt}` },
      });
      expect(backofficeGetWallet.status).toBe(200);

      const backofficeGetLedger = await fetch(`${url}/wallets/${secWallet.id}/ledger`, {
        headers: { Authorization: `Bearer ${backofficeJwt}` },
      });
      expect(backofficeGetLedger.status).toBe(200);
    });
  });

  it("enforces granular OAuth2 scopes even when role is valid (e.g. provider with wagering:read only cannot POST bet)", async () => {
    await withJwksApp(async ({ url, signToken }) => {
      const backofficeJwt = await signToken(
        { scope: "wallets:write wallets:read ops:reconcile" },
        "backoffice-admin",
      );
      const providerAWriteJwt = await signToken(
        { provider_id: "provider-a", scope: "wagering:write wagering:read" },
        "client-provider-a-writer",
      );
      const providerAReadOnlyJwt = await signToken(
        { provider_id: "provider-a", scope: "wagering:read" },
        "client-provider-a-reader",
      );

      const playerId = `scope-player-${randomUUID()}`;
      const createRes = await fetch(`${url}/wallets`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${backofficeJwt}`,
        },
        body: JSON.stringify({
          playerId,
          initialBalance: { amount: "80.00", currency: "BRL" },
        }),
      });
      expect(createRes.status).toBe(201);
      const wallet = (await createRes.json()) as { id: string };

      const extId = `scope-bet-${randomUUID()}`;
      const betRes = await fetch(`${url}/wagering/transactions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${providerAWriteJwt}`,
          "Idempotency-Key": `provider-a:${extId}`,
        },
        body: JSON.stringify({
          providerId: "provider-a",
          externalTransactionId: extId,
          playerId,
          walletId: wallet.id,
          roundId: "r-scope",
          gameId: "fortune-chimp",
          kind: "BET",
          money: { amount: "10.00", currency: "BRL" },
        }),
      });
      expect(betRes.status).toBe(201);
      const betBody = (await betRes.json()) as { transactionId: string };

      // Read-only provider token CAN read its own transaction
      const readByIdRes = await fetch(`${url}/wagering/transactions/${betBody.transactionId}`, {
        headers: { Authorization: `Bearer ${providerAReadOnlyJwt}` },
      });
      expect(readByIdRes.status).toBe(200);

      const readByExtRes = await fetch(
        `${url}/providers/provider-a/wagering/transactions/${extId}`,
        { headers: { Authorization: `Bearer ${providerAReadOnlyJwt}` } },
      );
      expect(readByExtRes.status).toBe(200);

      // Read-only provider token CANNOT submit a new BET -> 403 INSUFFICIENT_SCOPE
      const forbiddenBetRes = await fetch(`${url}/wagering/transactions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${providerAReadOnlyJwt}`,
          "Idempotency-Key": `provider-a:forbidden-${randomUUID()}`,
        },
        body: JSON.stringify({
          providerId: "provider-a",
          externalTransactionId: `forbidden-${randomUUID()}`,
          playerId,
          walletId: wallet.id,
          roundId: "r-scope-2",
          gameId: "fortune-chimp",
          kind: "BET",
          money: { amount: "5.00", currency: "BRL" },
        }),
      });
      expect(forbiddenBetRes.status).toBe(403);
      const forbiddenBetBody = (await forbiddenBetRes.json()) as { code?: string };
      expect(forbiddenBetBody.code).toBe("INSUFFICIENT_SCOPE");
    });
  });

  it("fails closed with 401 UNAUTHENTICATED when requireAuthorization receives a request without principal", () => {
    const reqWithoutPrincipal = {} as AuthenticatedRequest;
    expect(() =>
      requireAuthorization(reqWithoutPrincipal, {
        allowedRoles: ["backoffice"],
        requiredScope: "wallets:read",
        action: "wallets:read",
      }),
    ).toThrow(/Authentication principal is required/);
  });

  it("sanitizes malformed X-Correlation-Id headers and sets nosniff + Cache-Control: no-store", async () => {
    const malformedRes = await fetch(`${baseUrl}/health/live`, {
      headers: {
        "X-Correlation-Id": "bad id with spaces;injected",
      },
    });
    expect(malformedRes.status).toBe(200);
    const replacedId = malformedRes.headers.get("x-correlation-id") ?? "";
    expect(replacedId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
    expect(malformedRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(malformedRes.headers.get("cache-control")).toBe("no-store");

    const validCorrelationId = "corr-valid_123:trace.42";
    const validRes = await fetch(`${baseUrl}/health/live`, {
      headers: {
        "X-Correlation-Id": validCorrelationId,
      },
    });
    expect(validRes.status).toBe(200);
    expect(validRes.headers.get("x-correlation-id")).toBe(validCorrelationId);
    expect(validRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(validRes.headers.get("cache-control")).toBe("no-store");
  });
});
