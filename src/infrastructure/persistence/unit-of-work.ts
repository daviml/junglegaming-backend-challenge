import { Injectable } from "@nestjs/common";
import { TransactionContext } from "@mikro-orm/core";
import {
  TransactionalContext,
  TransactionOptions,
  UnitOfWorkPort,
} from "../../application/ports/ports";
import { loadAppEnv } from "../config/env.config";
import { MetricsService } from "../observability/metrics.service";
import { DatabaseService } from "./database.service";
import { PgInboxRepository } from "./repositories/inbox.repository";
import { PgLedgerRepository } from "./repositories/ledger.repository";
import { PgOutboxRepository } from "./repositories/outbox.repository";
import { PgWagerTransactionRepository } from "./repositories/wager-transaction.repository";
import { PgWalletRepository } from "./repositories/wallet.repository";

const PG_LOCK_CONFLICT_CODES = new Set(["55P03", "40P01", "40001"]);

export class TransientDatabaseError extends Error {
  public readonly sqlState?: string;

  public constructor(message: string, sqlState?: string) {
    super(message);
    this.name = "TransientDatabaseError";
    this.sqlState = sqlState;
  }
}

export function extractPgSqlState(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null) {
    if ("code" in err && typeof (err as { code: unknown }).code === "string") {
      return (err as { code: string }).code;
    }
    if (
      "cause" in err &&
      typeof (err as { cause: unknown }).cause === "object" &&
      (err as { cause: { code?: unknown } | null }).cause !== null &&
      typeof (err as { cause: { code?: unknown } }).cause.code === "string"
    ) {
      return (err as { cause: { code: string } }).cause.code;
    }
  }
  return undefined;
}

/**
 * Implementação MikroORM do `UnitOfWorkPort` garantindo que Inbox, Wallet, Transação,
 * Ledger e Outbox rodem em uma única transação SQL com `lock_timeout` e `statement_timeout`
 * locais (protegendo o pool de conexões sob contenção).
 */
@Injectable()
export class MikroOrmUnitOfWork implements UnitOfWorkPort {
  public constructor(
    private readonly database: DatabaseService,
    private readonly metrics: MetricsService,
  ) {}

  public async runInTransaction<T>(
    work: (ctx: TransactionalContext) => Promise<T>,
    options?: TransactionOptions,
  ): Promise<T> {
    const env = loadAppEnv();
    const fork = this.database.getOrm().em.fork({ clear: true });

    try {
      return await fork.transactional(
        async (txEm) => {
          // `SET TRANSACTION` precisa ser o primeiro comando, antes de qualquer query
          // que abra o snapshot da transação.
          if (options?.isolationLevel === "REPEATABLE READ" && options?.readOnly) {
            await txEm.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
          } else if (options?.isolationLevel === "REPEATABLE READ") {
            await txEm.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
          } else if (options?.readOnly) {
            await txEm.execute("SET TRANSACTION READ ONLY");
          }

          await txEm.execute(`SET LOCAL lock_timeout = '${env.DB_LOCK_TIMEOUT_MS}ms'`);
          await txEm.execute(`SET LOCAL statement_timeout = '${env.DB_STATEMENT_TIMEOUT_MS}ms'`);

          const ctx: TransactionalContext = {
            wallets: new PgWalletRepository(txEm),
            transactions: new PgWagerTransactionRepository(txEm),
            ledger: new PgLedgerRepository(txEm),
            inbox: new PgInboxRepository(txEm),
            outbox: new PgOutboxRepository(txEm),
          };

          return work(ctx);
        },
        { ctx: TransactionContext.currentTransactionContext() },
      );
    } catch (err: unknown) {
      const sqlState = extractPgSqlState(err);
      if (sqlState && PG_LOCK_CONFLICT_CODES.has(sqlState)) {
        this.metrics.lockConflictsTotal.inc({ operation: "unit_of_work" });
        throw new TransientDatabaseError(
          err instanceof Error ? err.message : "Database lock/serialization timeout",
          sqlState,
        );
      }
      throw err;
    }
  }
}
