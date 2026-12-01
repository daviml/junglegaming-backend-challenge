import { LockMode } from "@mikro-orm/core";
import type { EntityManager } from "@mikro-orm/postgresql";
import { WalletRepositoryPort } from "../../../application/ports/ports";
import { Money, Wallet } from "../../../domain";
import { WalletEntitySchema, WalletRecord } from "../schemas/persistence.schemas";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function normalizeUuidOrNull(value: string): string | null {
  const trimmed = value.trim().toLowerCase();
  return UUID_REGEX.test(trimmed) ? trimmed : null;
}

export class PgWalletRepository implements WalletRepositoryPort {
  public constructor(private readonly em: EntityManager) {}

  public async findById(walletId: string): Promise<Wallet | null> {
    const normalized = normalizeUuidOrNull(walletId);
    if (!normalized) {
      return null;
    }
    const row = await this.em.findOne(
      WalletEntitySchema,
      { id: normalized },
      { refresh: true },
    );
    return row ? this.toDomain(row) : null;
  }

  public async findByIdForUpdate(walletId: string): Promise<Wallet | null> {
    const normalized = normalizeUuidOrNull(walletId);
    if (!normalized) {
      return null;
    }
    const row = await this.em.findOne(
      WalletEntitySchema,
      { id: normalized },
      { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
    );
    return row ? this.toDomain(row) : null;
  }

  public async findByPlayerAndCurrency(
    playerId: string,
    currency: string,
  ): Promise<Wallet | null> {
    const row = await this.em.findOne(
      WalletEntitySchema,
      { playerId, currency: currency.toUpperCase() },
      { refresh: true },
    );
    return row ? this.toDomain(row) : null;
  }

  public async insert(wallet: Wallet): Promise<void> {
    await this.em.execute(
      `INSERT INTO wallets (id, player_id, currency, balance, version, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        wallet.id.toLowerCase(),
        wallet.playerId,
        wallet.currency,
        wallet.balance.formatAmount(),
        wallet.version,
        wallet.createdAt,
        wallet.updatedAt,
      ],
    );
  }

  public async save(wallet: Wallet): Promise<void> {
    await this.em.execute(
      `UPDATE wallets
          SET balance = ?,
              version = ?,
              updated_at = ?
        WHERE id = ?`,
      [
        wallet.balance.formatAmount(),
        wallet.version,
        wallet.updatedAt,
        wallet.id.toLowerCase(),
      ],
    );
  }

  private toDomain(row: WalletRecord): Wallet {
    return Wallet.rehydrate({
      id: row.id,
      playerId: row.playerId,
      currency: row.currency,
      balance: Money.rehydrate({
        amount: String(row.balanceValue),
        currency: row.currency,
      }),
      version: row.version,
      createdAt: new Date(row.createdAt),
      updatedAt: new Date(row.updatedAt),
    });
  }
}
