/**
 * Preload for the integration and concurrency suites.
 *
 * Each `bun test` run gets a throwaway PostgreSQL database with all migrations applied,
 * and `DATABASE_URL` points to it for the whole run (including child processes spawned by
 * the multi-process suite). This keeps the tests independent from any other process that
 * shares the base database — e.g. the docker compose replicas, whose Outbox, Inbox and
 * pending-reference workers would otherwise claim rows written by the tests.
 */
import { randomUUID } from "node:crypto";
import { afterAll } from "bun:test";
import { SQL } from "bun";

const baseDbUrl =
  process.env.DATABASE_URL ?? "postgresql://wagering:wagering_secret@localhost:5432/wagering_db";

const isolatedDbName = `wagering_test_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
const isolatedUrl = new URL(baseDbUrl);
isolatedUrl.pathname = `/${isolatedDbName}`;

const admin = new SQL(baseDbUrl);
await admin.unsafe(`CREATE DATABASE "${isolatedDbName}"`);

process.env.DATABASE_URL = isolatedUrl.toString();

const migrate = Bun.spawn(["bun", "run", "scripts/migrate.ts", "up"], {
  cwd: process.cwd(),
  env: { ...process.env, LOG_LEVEL: "silent" },
  stdout: "ignore",
  stderr: "inherit",
});
if ((await migrate.exited) !== 0) {
  await admin.unsafe(`DROP DATABASE IF EXISTS "${isolatedDbName}" WITH (FORCE)`);
  await admin.close();
  throw new Error(`Failed to apply migrations to isolated test database ${isolatedDbName}`);
}

afterAll(async () => {
  await admin.unsafe(`DROP DATABASE IF EXISTS "${isolatedDbName}" WITH (FORCE)`);
  await admin.close();
});
