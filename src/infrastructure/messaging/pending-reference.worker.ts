import {
  BeforeApplicationShutdown,
  Injectable,
  OnApplicationBootstrap,
} from "@nestjs/common";
import { ResolvePendingReferencesUseCase } from "../../application/use-cases/resolve-pending-references.use-case";
import { loadAppEnv } from "../config/env.config";
import { StructuredLogger } from "../observability/structured-logger.service";

/**
 * Worker agendado que reprocessa transações fora de ordem em estado `PENDING_REFERENCE` (§7.1).
 */
@Injectable()
export class PendingReferenceWorker
  implements OnApplicationBootstrap, BeforeApplicationShutdown
{
  private stopping = false;
  private loopPromise?: Promise<void>;

  public constructor(
    private readonly resolvePending: ResolvePendingReferencesUseCase,
    private readonly logger: StructuredLogger,
  ) {}

  public onApplicationBootstrap(): void {
    const env = loadAppEnv();
    if (env.workersAutoStart && env.rolesSet.has("pending-ref")) {
      this.start();
    }
  }

  public start(): void {
    if (this.loopPromise) {
      return;
    }
    this.stopping = false;
    this.loopPromise = this.runLoop();
    this.logger.info("Pending reference scheduled worker started");
  }

  public async beforeApplicationShutdown(signal?: string): Promise<void> {
    await this.stop(signal);
  }

  public async stop(signal?: string): Promise<void> {
    this.stopping = true;
    if (this.loopPromise) {
      this.logger.info("Draining PendingReference worker before shutdown", { signal });
      await this.loopPromise;
      this.loopPromise = undefined;
    }
  }

  public async tickOnce() {
    const env = loadAppEnv();
    return this.resolvePending.executeBatch({
      batchSize: 50,
      leaseSeconds: env.PENDING_REF_LEASE_SECONDS,
      maxAttempts: env.PENDING_REF_MAX_ATTEMPTS,
      ttlSeconds: env.PENDING_REF_TTL_SECONDS,
    });
  }

  private async runLoop(): Promise<void> {
    const env = loadAppEnv();
    while (!this.stopping) {
      try {
        const res = await this.tickOnce();
        if (res.claimed === 0) {
          await new Promise((r) => setTimeout(r, env.PENDING_REF_POLL_INTERVAL_MS));
        }
      } catch (err: unknown) {
        if (this.stopping) {
          break;
        }
        this.logger.warn("PendingReference worker loop error; backing off", {
          error: err instanceof Error ? err.message : String(err),
        });
        await new Promise((r) => setTimeout(r, env.PENDING_REF_POLL_INTERVAL_MS));
      }
    }
  }
}
