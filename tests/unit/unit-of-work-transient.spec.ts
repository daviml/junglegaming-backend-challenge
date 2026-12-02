import { describe, expect, it } from "bun:test";
import { InvalidMoneyError, InvalidTransactionStateError } from "../../src/domain";
import { isTransientDatabaseFailure } from "../../src/infrastructure/persistence/unit-of-work";

function pgError(code: string, message = `pg error ${code}`): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

describe("isTransientDatabaseFailure (Passo 03 — 503 em falhas transitórias de DB)", () => {
  it("classifies PostgreSQL lock, serialization and statement_timeout SQLSTATEs as transient", () => {
    for (const code of ["55P03", "40P01", "40001", "57014"]) {
      expect(isTransientDatabaseFailure(pgError(code))).toEqual({ transient: true, code });
    }
  });

  it("classifies PostgreSQL connection class 08xxx, pool exhaustion 53300 and shutdown 57P01-57P03 as transient", () => {
    for (const code of ["08000", "08001", "08003", "08004", "08006", "53300", "53400", "57P01", "57P02", "57P03"]) {
      expect(isTransientDatabaseFailure(pgError(code))).toEqual({ transient: true, code });
    }
  });

  it("classifies socket ECONNREFUSED/ECONNRESET and Tarn pool TimeoutError as transient", () => {
    expect(isTransientDatabaseFailure(pgError("ECONNREFUSED")).transient).toBe(true);
    expect(isTransientDatabaseFailure(pgError("ECONNRESET")).transient).toBe(true);

    const tarnTimeout = new Error("Knex: Timeout acquiring a connection. The pool is probably full.");
    tarnTimeout.name = "TimeoutError";
    expect(isTransientDatabaseFailure(tarnTimeout).transient).toBe(true);
  });

  it("classifies a transient SQLSTATE wrapped in err.cause (MikroORM driver exception) as transient", () => {
    const wrapped = new Error("driver exception", { cause: pgError("57014") });
    expect(isTransientDatabaseFailure(wrapped)).toEqual({ transient: true, code: "57014" });
  });

  it("classifies 'Connection terminated unexpectedly' message as transient", () => {
    expect(isTransientDatabaseFailure(new Error("Connection terminated unexpectedly")).transient).toBe(true);
  });

  it("does NOT classify constraint violations (23505, 23514, 22003) or domain errors as transient", () => {
    for (const code of ["23505", "23503", "23514", "22001", "22003"]) {
      expect(isTransientDatabaseFailure(pgError(code))).toEqual({ transient: false, code });
    }
    expect(isTransientDatabaseFailure(new InvalidMoneyError("amount out of range")).transient).toBe(false);
    expect(isTransientDatabaseFailure(new InvalidTransactionStateError("SETTLED", "WIN")).transient).toBe(false);
    expect(isTransientDatabaseFailure(new Error("boom")).transient).toBe(false);
    expect(isTransientDatabaseFailure(undefined).transient).toBe(false);
  });
});
