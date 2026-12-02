import { Injectable } from "@nestjs/common";
import { TransactionContext } from "@mikro-orm/core";
import { UniqueConstraintViolationError } from "../../application/errors/application.errors";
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

/**
 * SQLSTATEs do PostgreSQL considerados transitórios (seguros para retry com a mesma
 * `Idempotency-Key`): lock/concorrência, `statement_timeout` e indisponibilidade do servidor.
 * A classe `08xxx` (Connection Exception) é tratada por prefixo em `isTransientDatabaseFailure`.
 *
 * ATENÇÃO: violações de constraint (`23505`, `23503`, `23514`) e erros de dados
 * (`22001`, `22003`) NUNCA podem entrar aqui. `23505` é traduzido para
 * `UniqueConstraintViolationError`, que `ProcessWagerTransactionUseCase` usa para resolver
 * corridas cross-wallet de `Idempotency-Key`; um retry cego esconderia esse conflito.
 */
const PG_TRANSIENT_SQLSTATES = new Set([
  // Lock / concorrência
  "55P03", // lock_not_available (lock_timeout)
  "40P01", // deadlock_detected
  "40001", // serialization_failure
  // Timeout de query
  "57014", // query_canceled (statement_timeout)
  // Indisponibilidade / recursos do servidor
  "53300", // too_many_connections
  "53400", // configuration_limit_exceeded
  "57P01", // admin_shutdown
  "57P02", // crash_shutdown
  "57P03", // cannot_connect_now
]);

/**
 * Subconjunto de `PG_TRANSIENT_SQLSTATES` que representa conflito real de lock/serialização.
 * Só estes alimentam `wagering_lock_conflicts_total`: queda de conexão, pool esgotado ou
 * `statement_timeout` (`57014`) continuam virando `503`, mas não inflam a métrica de contenção.
 */
const PG_LOCK_CONFLICT_SQLSTATES = new Set([
  "55P03", // lock_not_available (lock_timeout)
  "40P01", // deadlock_detected
  "40001", // serialization_failure
]);

export function isLockConflictSqlState(code: string | undefined): boolean {
  return code !== undefined && PG_LOCK_CONFLICT_SQLSTATES.has(code);
}

/** Códigos de erro de rede/sistema operacional e de drivers PG (pg / postgres.js). */
const NETWORK_TRANSIENT_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
  "CONNECTION_ENDED",
  "CONNECT_TIMEOUT",
]);

/** Mensagens de timeout/queda emitidas por Knex/Tarn/pg ao adquirir ou perder conexões. */
const TRANSIENT_MESSAGE_FRAGMENTS = [
  "Knex: Timeout acquiring a connection",
  "Connection terminated unexpectedly",
];

const MAX_CAUSE_DEPTH = 5;

const PG_UNIQUE_VIOLATION = "23505";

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

function readStringProp(obj: object, key: string): string | undefined {
  const value = (obj as Record<string, unknown>)[key];
  return typeof value === "string" ? value : undefined;
}

/**
 * Classifica falhas de banco/pool como transitórias (`503` + `Retry-After`) ou não.
 * Função pura: inspeciona `code`/`sqlState`/`name`/`message` do erro e de sua cadeia `cause`.
 */
export function isTransientDatabaseFailure(err: unknown): { transient: boolean; code?: string } {
  let current: unknown = err;
  let firstCode: string | undefined;

  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth++) {
    if (typeof current !== "object" || current === null) {
      break;
    }

    const codes = [readStringProp(current, "code"), readStringProp(current, "sqlState")].filter(
      (c): c is string => c !== undefined,
    );
    firstCode ??= codes[0];

    for (const code of codes) {
      if (PG_TRANSIENT_SQLSTATES.has(code) || /^08[0-9A-Z]{3}$/.test(code)) {
        return { transient: true, code };
      }
      if (NETWORK_TRANSIENT_CODES.has(code)) {
        return { transient: true, code };
      }
    }

    const name = readStringProp(current, "name");
    const message = readStringProp(current, "message");
    if (name === "TimeoutError") {
      return { transient: true, code: codes[0] ?? "TimeoutError" };
    }
    if (message && TRANSIENT_MESSAGE_FRAGMENTS.some((fragment) => message.includes(fragment))) {
      return { transient: true, code: codes[0] };
    }

    current = (current as { cause?: unknown }).cause;
  }

  return { transient: false, code: firstCode };
}

/**
 * Procura `23505` (unique_violation) no erro e em sua cadeia `cause` e devolve o nó que o
 * carrega, para preservar o nome da constraint quando o driver o informa.
 */
export function findUniqueViolation(err: unknown): object | undefined {
  let current: unknown = err;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth++) {
    if (typeof current !== "object" || current === null) {
      return undefined;
    }
    if (
      readStringProp(current, "code") === PG_UNIQUE_VIOLATION ||
      readStringProp(current, "sqlState") === PG_UNIQUE_VIOLATION
    ) {
      return current;
    }
    current = (current as { cause?: unknown }).cause;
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
      if (err instanceof TransientDatabaseError) {
        throw err;
      }
      const classification = isTransientDatabaseFailure(err);
      if (classification.transient) {
        if (isLockConflictSqlState(classification.code)) {
          this.metrics.lockConflictsTotal.inc({ operation: "unit_of_work" });
        }
        throw new TransientDatabaseError(
          err instanceof Error ? err.message : "Transient database unavailability or timeout",
          classification.code,
        );
      }
      const uniqueViolation = findUniqueViolation(err);
      if (uniqueViolation) {
        throw new UniqueConstraintViolationError(
          err instanceof Error ? err.message : "Unique constraint violation",
          { constraint: readStringProp(uniqueViolation, "constraint"), cause: err },
        );
      }
      throw err;
    }
  }
}
