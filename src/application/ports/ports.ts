import {
  InboxMessage,
  OutboxMessage,
  WagerTransaction,
  Wallet,
  WalletLedgerEntry,
} from "../../domain";

export interface CursorPage<T> {
  items: T[];
  nextCursor: string | null;
}

export interface WalletRepositoryPort {
  findById(walletId: string): Promise<Wallet | null>;
  findByIdForUpdate(walletId: string): Promise<Wallet | null>;
  findByPlayerAndCurrency(playerId: string, currency: string): Promise<Wallet | null>;
  insert(wallet: Wallet): Promise<void>;
  save(wallet: Wallet): Promise<void>;
}

export interface WagerTransactionRepositoryPort {
  findById(transactionId: string): Promise<WagerTransaction | null>;
  findByProviderAndExternalId(
    providerId: string,
    externalTransactionId: string,
  ): Promise<WagerTransaction | null>;
  findByProviderAndIdempotencyKey(
    providerId: string,
    idempotencyKey: string,
  ): Promise<WagerTransaction | null>;
  hasProcessedReversalFor(referenceTransactionId: string): Promise<boolean>;
  insert(transaction: WagerTransaction): Promise<void>;
  save(transaction: WagerTransaction): Promise<void>;
}

export interface LedgerRepositoryPort {
  insert(entry: WalletLedgerEntry): Promise<void>;
  listByWalletCursor(params: {
    walletId: string;
    cursor?: string;
    limit: number;
  }): Promise<CursorPage<WalletLedgerEntry>>;
  listAllByWalletOrdered(walletId: string): Promise<WalletLedgerEntry[]>;
}

export interface InboxRepositoryPort {
  tryInsert(message: InboxMessage): Promise<{ inserted: boolean; existing?: InboxMessage }>;
  markProcessed(consumerName: string, messageId: string, processedAt: Date): Promise<void>;
}

export interface OutboxRepositoryPort {
  insertMany(messages: OutboxMessage[]): Promise<void>;
  claimDueBatch(params: {
    batchSize: number;
    now: Date;
    leaseSeconds: number;
  }): Promise<OutboxMessage[]>;
  markPublished(id: string, publishedAt: Date): Promise<void>;
  scheduleRetry(message: OutboxMessage): Promise<void>;
}

export interface TransactionalContext {
  wallets: WalletRepositoryPort;
  transactions: WagerTransactionRepositoryPort;
  ledger: LedgerRepositoryPort;
  inbox: InboxRepositoryPort;
  outbox: OutboxRepositoryPort;
}

export interface UnitOfWorkPort {
  runInTransaction<T>(work: (ctx: TransactionalContext) => Promise<T>): Promise<T>;
}

export type PrincipalRole = "provider" | "backoffice";

export interface AuthenticatedPrincipal {
  subject: string;
  role: PrincipalRole;
  providerId?: string;
  scopes: ReadonlySet<string>;
}

export interface ProviderIdentityPort {
  authenticateBearerToken(authorizationHeader?: string): Promise<AuthenticatedPrincipal>;
}

export interface ClockPort {
  now(): Date;
}

export interface IdGeneratorPort {
  newId(): string;
}
