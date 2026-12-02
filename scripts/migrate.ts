import { MikroORM } from "@mikro-orm/core";
import { Migrator } from "@mikro-orm/migrations";
import { PostgreSqlDriver } from "@mikro-orm/postgresql";
import { loadAppEnv } from "../src/infrastructure/config/env.config";
import { MIGRATIONS_LIST } from "../src/infrastructure/persistence/migrations";
import { ALL_PERSISTENCE_SCHEMAS } from "../src/infrastructure/persistence/schemas/persistence.schemas";

async function main(): Promise<void> {
  const direction = process.argv[2] ?? "up";
  // O migrator não expõe HTTP: força o papel dedicado para não herdar as travas de `api`.
  const env = loadAppEnv({ ...process.env, APP_ROLES: process.env.APP_ROLES ?? "migrator" });

  const orm = await MikroORM.init<PostgreSqlDriver>({
    driver: PostgreSqlDriver,
    clientUrl: env.DATABASE_URL,
    entities: ALL_PERSISTENCE_SCHEMAS,
    extensions: [Migrator],
    migrations: {
      migrationsList: MIGRATIONS_LIST,
      transactional: true,
      allOrNothing: true,
    },
  });

  try {
    const migrator = orm.getMigrator();
    if (direction === "down") {
      await migrator.down();
      console.log(JSON.stringify({ level: "info", msg: "Reverted last database migration" }));
    } else {
      const executed = await migrator.up();
      console.log(
        JSON.stringify({
          level: "info",
          msg: "Database migrations applied",
          executedCount: executed.length,
        }),
      );
    }
  } finally {
    await orm.close(true);
  }
}

main().catch((err: unknown) => {
  console.error("Database migration command failed:", err);
  process.exit(1);
});
