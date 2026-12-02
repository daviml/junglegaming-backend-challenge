import { describe, expect, it } from "bun:test";
import { UniqueConstraintViolationError } from "../../src/application/errors/application.errors";
import { MetricsService } from "../../src/infrastructure/observability/metrics.service";
import type { DatabaseService } from "../../src/infrastructure/persistence/database.service";
import {
  isLockConflictSqlState,
  MikroOrmUnitOfWork,
  TransientDatabaseError,
} from "../../src/infrastructure/persistence/unit-of-work";

function pgError(code: string): Error & { code: string } {
  return Object.assign(new Error(`pg error ${code}`), { code });
}

/** DatabaseService falso cujo `transactional()` falha com o erro informado. */
function failingDatabase(err: unknown): DatabaseService {
  return {
    getOrm: () => ({
      em: {
        fork: () => ({
          transactional: async () => {
            throw err;
          },
        }),
      },
    }),
  } as unknown as DatabaseService;
}

async function lockConflictCount(metrics: MetricsService): Promise<number> {
  const metric = await metrics.lockConflictsTotal.get();
  return metric.values.reduce((sum, v) => sum + v.value, 0);
}

async function runFailing(err: unknown): Promise<{ metrics: MetricsService; thrown: unknown }> {
  const metrics = new MetricsService();
  const uow = new MikroOrmUnitOfWork(failingDatabase(err), metrics);
  let thrown: unknown;
  try {
    await uow.runInTransaction(async () => undefined);
  } catch (e) {
    thrown = e;
  }
  return { metrics, thrown };
}

describe("UnitOfWork — wagering_lock_conflicts_total counts only lock/serialization conflicts", () => {
  it("recognizes exactly 55P03, 40P01 and 40001 as lock conflicts", () => {
    for (const code of ["55P03", "40P01", "40001"]) {
      expect(isLockConflictSqlState(code)).toBe(true);
    }
    for (const code of ["57014", "08006", "53300", "57P01", "ECONNREFUSED", "23505", undefined]) {
      expect(isLockConflictSqlState(code)).toBe(false);
    }
  });

  it("increments the metric for lock_timeout, deadlock and serialization failures (direct or wrapped in cause)", async () => {
    for (const err of [
      pgError("55P03"),
      pgError("40P01"),
      pgError("40001"),
      new Error("driver exception", { cause: pgError("55P03") }),
    ]) {
      const { metrics, thrown } = await runFailing(err);
      expect(thrown).toBeInstanceOf(TransientDatabaseError);
      expect(await lockConflictCount(metrics)).toBe(1);
    }
  });

  it("still maps statement_timeout, connection loss and pool timeout to 503 without counting a lock conflict", async () => {
    const poolTimeout = new Error("Knex: Timeout acquiring a connection. The pool is probably full.");
    poolTimeout.name = "TimeoutError";

    for (const err of [
      pgError("57014"),
      pgError("08006"),
      pgError("53300"),
      pgError("57P01"),
      pgError("ECONNREFUSED"),
      new Error("Connection terminated unexpectedly"),
      poolTimeout,
    ]) {
      const { metrics, thrown } = await runFailing(err);
      expect(thrown).toBeInstanceOf(TransientDatabaseError);
      expect(await lockConflictCount(metrics)).toBe(0);
    }
  });

  it("rethrows non-transient errors untouched and does not count them", async () => {
    const check = pgError("23514");
    const { metrics, thrown } = await runFailing(check);
    expect(thrown).toBe(check);
    expect(await lockConflictCount(metrics)).toBe(0);
  });

  it("translates unique violations (direct or wrapped in cause) to UniqueConstraintViolationError, never transient", async () => {
    const direct = Object.assign(pgError("23505"), { constraint: "wager_tx_idempotency_uq" });
    const wrapped = new Error("driver exception", { cause: direct });

    for (const err of [direct, wrapped]) {
      const { metrics, thrown } = await runFailing(err);
      expect(thrown).toBeInstanceOf(UniqueConstraintViolationError);
      expect(thrown).not.toBeInstanceOf(TransientDatabaseError);
      expect((thrown as UniqueConstraintViolationError).constraint).toBe("wager_tx_idempotency_uq");
      expect((thrown as UniqueConstraintViolationError).cause).toBe(err);
      expect(await lockConflictCount(metrics)).toBe(0);
    }
  });
});
