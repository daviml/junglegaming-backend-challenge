import { Injectable, LoggerService } from "@nestjs/common";
import pino, { Logger as PinoLogger } from "pino";
import { loadAppEnv } from "../config/env.config";
import { CorrelationContext } from "./correlation.context";

/**
 * Logger estruturado JSON com propagação automática de contexto (`correlationId`,
 * `messageId`, `transactionId`, `walletId`, `providerId`) e redação defensiva de
 * credenciais e payloads financeiros completos (§12).
 */
@Injectable()
export class StructuredLogger implements LoggerService {
  private readonly logger: PinoLogger;

  public constructor() {
    const env = loadAppEnv();
    this.logger = pino({
      level: env.LOG_LEVEL,
      base: {
        service: "wagering-processor",
        instanceId: env.INSTANCE_ID,
      },
      timestamp: pino.stdTimeFunctions.isoTime,
      redact: {
        paths: [
          "authorization",
          "headers.authorization",
          "req.headers.authorization",
          "password",
          "secret",
          "token",
          "money",
          "balance",
          "initialBalance",
          "payload.money",
          "data.money",
        ],
        censor: "[REDACTED]",
      },
      mixin() {
        const ctx = CorrelationContext.get();
        if (!ctx) {
          return {};
        }
        return {
          correlationId: ctx.correlationId,
          ...(ctx.causationId ? { causationId: ctx.causationId } : {}),
          ...(ctx.messageId ? { messageId: ctx.messageId } : {}),
          ...(ctx.transactionId ? { transactionId: ctx.transactionId } : {}),
          ...(ctx.walletId ? { walletId: ctx.walletId } : {}),
          ...(ctx.providerId ? { providerId: ctx.providerId } : {}),
          ...(ctx.channel ? { channel: ctx.channel } : {}),
        };
      },
    });
  }

  public info(msg: string, bindings: Record<string, unknown> = {}): void {
    this.logger.info(bindings, msg);
  }

  public warn(msg: string, bindings: Record<string, unknown> = {}): void {
    this.logger.warn(bindings, msg);
  }

  public error(message: string, traceOrBindings?: unknown, context?: string): void {
    if (typeof traceOrBindings === "object" && traceOrBindings !== null) {
      this.logger.error({ ...traceOrBindings, ...(context ? { context } : {}) }, message);
      return;
    }
    this.logger.error(
      {
        ...(typeof traceOrBindings === "string" ? { trace: traceOrBindings } : {}),
        ...(context ? { context } : {}),
      },
      message,
    );
  }

  public log(message: string, context?: string): void {
    this.logger.info(context ? { context } : {}, message);
  }

  public debug(message: string, context?: string): void {
    this.logger.debug(context ? { context } : {}, message);
  }

  public verbose(message: string, context?: string): void {
    this.logger.trace(context ? { context } : {}, message);
  }
}
