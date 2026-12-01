import { existsSync, mkdirSync } from "node:fs";
import { EntitySchema, MikroORM } from "@mikro-orm/core";
import { Migrator } from "@mikro-orm/migrations";
import { PostgreSqlDriver } from "@mikro-orm/postgresql";
import { loadAppEnv } from "../src/infrastructure/config/env.config";

const BootstrapMetaSchema = new EntitySchema<{ id: number }>({
  name: "BootstrapMeta",
  tableName: "_wagering_bootstrap_meta",
  properties: {
    id: { type: "integer", primary: true },
  },
});

async function main(): Promise<void> {
  const direction = process.argv[2] ?? "up";
  const migrationsDir = "./src/infrastructure/persistence/migrations";
  if (!existsSync(migrationsDir)) {
    mkdirSync(migrationsDir, { recursive: true });
  }

  const env = loadAppEnv();
  const orm = await MikroORM.init<PostgreSqlDriver>({
    driver: PostgreSqlDriver,
    clientUrl: env.DATABASE_URL,
    entities: [BootstrapMetaSchema],
    extensions: [Migrator],
    migrations: {
      path: migrationsDir,
      pathTs: migrationsDir,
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
