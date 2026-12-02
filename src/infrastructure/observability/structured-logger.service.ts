import { Injectable, LoggerService } from "@nestjs/common";
import pino, { DestinationStream, Logger as PinoLogger, LoggerOptions } from "pino";
import { loadAppEnv } from "../config/env.config";
import { CorrelationContext } from "./correlation.context";

export const STRUCTURED_LOGGER_REDACT_PATHS: readonly string[] = [
  "authorization",
  "headers.authorization",
  "req.headers.authorization",
  "cookie",
  "headers.cookie",
  "req.headers.cookie",
  "password",
  "secret",
  "token",
  "money",
  "balance",
  "initialBalance",
  "observedBalance",
  "balanceBefore",
  "balanceAfter",
  "storedBalance",
  "calculatedBalance",
  "difference",
  "payload.money",
  "data.money",
];

function buildPinoOptions(levelOverride?: string): LoggerOptions {
  const env = loadAppEnv();
  return {
    level: levelOverride ?? env.LOG_LEVEL,
    base: {
      service: "wagering-processor",
      instanceId: env.INSTANCE_ID,
    },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: {
      paths: [...STRUCTURED_LOGGER_REDACT_PATHS],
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
  };
}

/**
 * Logger estruturado JSON com propagação automática de contexto (`correlationId`,
 * `messageId`, `transactionId`, `walletId`, `providerId`) e redação defensiva de
 * credenciais e payloads financeiros completos (§12).
 */
@Injectable()
export class StructuredLogger implements LoggerService {
  private readonly logger: PinoLogger;

  public constructor() {
    this.logger = pino(buildPinoOptions());
  }

  public static withDestination(
    destination: DestinationStream,
    levelOverride?: string,
  ): StructuredLogger {
    const instance = Object.create(StructuredLogger.prototype) as StructuredLogger;
    (instance as unknown as { logger: PinoLogger }).logger = pino(
      buildPinoOptions(levelOverride),
      destination,
    );
    return instance;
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
