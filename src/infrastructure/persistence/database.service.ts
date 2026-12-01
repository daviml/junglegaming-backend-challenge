import { Injectable, OnApplicationShutdown, OnModuleInit } from "@nestjs/common";
import { MikroORM } from "@mikro-orm/core";
import { Migrator } from "@mikro-orm/migrations";
import { PostgreSqlDriver } from "@mikro-orm/postgresql";
import { loadAppEnv } from "../config/env.config";
import { StructuredLogger } from "../observability/structured-logger.service";
import { MIGRATIONS_LIST } from "./migrations";
import { ALL_PERSISTENCE_SCHEMAS } from "./schemas/persistence.schemas";

@Injectable()
export class DatabaseService implements OnModuleInit, OnApplicationShutdown {
  private orm?: MikroORM<PostgreSqlDriver>;

  public constructor(private readonly logger: StructuredLogger) {}

  public async onModuleInit(): Promise<void> {
    const env = loadAppEnv();
    this.orm = await MikroORM.init<PostgreSqlDriver>({
      driver: PostgreSqlDriver,
      clientUrl: env.DATABASE_URL,
      entities: ALL_PERSISTENCE_SCHEMAS,
      extensions: [Migrator],
      pool: {
        min: env.DB_POOL_MIN,
        max: env.DB_POOL_MAX,
      },
      migrations: {
        migrationsList: MIGRATIONS_LIST,
        transactional: true,
        allOrNothing: true,
      },
      allowGlobalContext: false,
      debug: false,
    });
    this.logger.info("PostgreSQL MikroORM initialized");
  }

  public getOrm(): MikroORM<PostgreSqlDriver> {
    if (!this.orm) {
      throw new Error("DatabaseService has not been initialized yet");
    }
    return this.orm;
  }

  public async ping(timeoutMs = 1500): Promise<boolean> {
    if (!this.orm) {
      return false;
    }
    try {
      const checkPromise = this.orm.em.getConnection().execute("SELECT 1 AS ok");
      const timeoutPromise = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("PostgreSQL readiness timeout")), timeoutMs),
      );
      await Promise.race([checkPromise, timeoutPromise]);
      return true;
    } catch (err: unknown) {
      this.logger.warn("PostgreSQL readiness check failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  public async onApplicationShutdown(signal?: string): Promise<void> {
    if (this.orm) {
      this.logger.info("Closing PostgreSQL connection pool", { signal });
      await this.orm.close(true);
      this.orm = undefined;
    }
  }
}
