import type { EntityManager } from "@mikro-orm/postgresql";
import { CursorPage, LedgerRepositoryPort } from "../../../application/ports/ports";
import {
  DomainInvariantError,
  LedgerDirection,
  Money,
  WalletLedgerEntry,
} from "../../../domain";

interface RawLedgerRow {
  seq: string;
  id: string;
  wallet_id: string;
  wallet_version: number;
  transaction_id: string;
  direction: string;
  currency: string;
  amount: string;
  balance_before: string;
  balance_after: string;
  created_at: Date | string;
}

export function encodeLedgerCursor(walletId: string, seq: bigint): string {
  const json = JSON.stringify({ w: walletId.toLowerCase(), s: seq.toString() });
  return Buffer.from(json, "utf8").toString("base64url");
}

export function decodeLedgerCursor(cursor: string, expectedWalletId: string): bigint {
  try {
    const raw = Buffer.from(cursor, "base64url").toString("utf8");
    const parsed = JSON.parse(raw) as { w?: unknown; s?: unknown };
    if (
      typeof parsed.w !== "string" ||
      parsed.w !== expectedWalletId.toLowerCase() ||
      typeof parsed.s !== "string" ||
      !/^\d+$/.test(parsed.s)
    ) {
      throw new Error("Cursor payload mismatch");
    }
    return BigInt(parsed.s);
  } catch {
    throw new DomainInvariantError("INVALID_CURSOR", "Invalid or tampered pagination cursor");
  }
}

export class PgLedgerRepository implements LedgerRepositoryPort {
  public constructor(private readonly em: EntityManager) {}

  public async insert(entry: WalletLedgerEntry): Promise<void> {
    if (entry.walletVersion === undefined) {
      throw new DomainInvariantError(
        "MISSING_LEDGER_WALLET_VERSION",
        `Ledger entry '${entry.id}' requires walletVersion before persistence`,
      );
    }

    await this.em.execute(
      `INSERT INTO wallet_ledger_entries (
         id,
         wallet_id,
         wallet_version,
         transaction_id,
         direction,
         currency,
         amount,
         balance_before,
         balance_after,
         created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        entry.id.toLowerCase(),
        entry.walletId.toLowerCase(),
        entry.walletVersion,
        entry.transactionId.toLowerCase(),
        entry.direction,
        entry.money.currency,
        entry.money.formatAmount(),
        entry.balanceBefore.formatAmount(),
        entry.balanceAfter.formatAmount(),
        entry.createdAt,
      ],
    );
  }

  public async listByWalletCursor(params: {
    walletId: string;
    cursor?: string;
    limit: number;
  }): Promise<CursorPage<WalletLedgerEntry>> {
    const walletId = params.walletId.toLowerCase();
    const safeLimit = Math.max(1, Math.min(200, params.limit));
    const cursorSeq = params.cursor
      ? decodeLedgerCursor(params.cursor, walletId)
      : undefined;

    const rows =
      cursorSeq !== undefined
        ? await this.em.execute<RawLedgerRow[]>(
            `SELECT seq, id, wallet_id, wallet_version, transaction_id, direction,
                    currency, amount, balance_before, balance_after, created_at
               FROM wallet_ledger_entries
              WHERE wallet_id = ?
                AND seq < ?
              ORDER BY seq DESC
              LIMIT ?`,
            [walletId, cursorSeq.toString(), safeLimit + 1],
          )
        : await this.em.execute<RawLedgerRow[]>(
            `SELECT seq, id, wallet_id, wallet_version, transaction_id, direction,
                    currency, amount, balance_before, balance_after, created_at
               FROM wallet_ledger_entries
              WHERE wallet_id = ?
              ORDER BY seq DESC
              LIMIT ?`,
            [walletId, safeLimit + 1],
          );

    const hasMore = rows.length > safeLimit;
    const slice = hasMore ? rows.slice(0, safeLimit) : rows;
    const items = slice.map((r) => this.toDomain(r));
    const last = items[items.length - 1];

    return {
      items,
      nextCursor: hasMore && last?.seq !== undefined ? encodeLedgerCursor(walletId, last.seq) : null,
    };
  }

  public async listAllByWalletOrdered(walletId: string): Promise<WalletLedgerEntry[]> {
    const rows = await this.em.execute<RawLedgerRow[]>(
      `SELECT seq, id, wallet_id, wallet_version, transaction_id, direction,
              currency, amount, balance_before, balance_after, created_at
         FROM wallet_ledger_entries
        WHERE wallet_id = ?
        ORDER BY wallet_version ASC`,
      [walletId.toLowerCase()],
    );
    return rows.map((r) => this.toDomain(r));
  }

  private toDomain(row: RawLedgerRow): WalletLedgerEntry {
    return WalletLedgerEntry.rehydrate({
      id: row.id,
      seq: BigInt(row.seq),
      walletId: row.wallet_id,
      walletVersion: row.wallet_version,
      transactionId: row.transaction_id,
      direction: row.direction as LedgerDirection,
      money: Money.rehydrate({ amount: String(row.amount), currency: row.currency }),
      balanceBefore: Money.rehydrate({
        amount: String(row.balance_before),
        currency: row.currency,
      }),
      balanceAfter: Money.rehydrate({
        amount: String(row.balance_after),
        currency: row.currency,
      }),
      createdAt: new Date(row.created_at),
    });
  }
}
