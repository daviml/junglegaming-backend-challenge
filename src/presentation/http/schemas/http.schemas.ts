import { z } from "zod";
import { INTERNAL_PROVIDER_ID, isReservedProviderId, WagerTransactionKind } from "../../../domain";

export const ExternalProviderIdHttpSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .refine((value) => !isReservedProviderId(value), {
    message: `providerId '${INTERNAL_PROVIDER_ID}' is reserved for internal system transactions`,
  });

/**
 * Contratos HTTP estritos (`.strict()` rejeita campos desconhecidos).
 * `amount` exige `string` explícita — enviar `number` JSON falha imediatamente com 400.
 */
export const MoneyHttpSchema = z
  .object({
    amount: z.string({
      error: (issue) =>
        issue.input === undefined
          ? 'Monetary amount must be a decimal string (e.g. "25.00")'
          : "Monetary amount must be a string, never a JSON number",
    }),
    currency: z.string().trim().length(3),
  })
  .strict();

export const OpenWalletHttpSchema = z
  .object({
    playerId: z.string().trim().min(1).max(128),
    initialBalance: MoneyHttpSchema.optional(),
  })
  .strict();

export const LedgerQueryHttpSchema = z
  .object({
    cursor: z.string().trim().min(1).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
  })
  .strict();

export const SubmitWagerTransactionHttpSchema = z
  .object({
    providerId: ExternalProviderIdHttpSchema,
    externalTransactionId: z.string().trim().min(1).max(255),
    playerId: z.string().trim().min(1).max(128),
    walletId: z.string().trim().min(1).max(64),
    roundId: z.string().trim().min(1).max(255),
    gameId: z.string().trim().min(1).max(255),
    kind: z.enum([
      WagerTransactionKind.Bet,
      WagerTransactionKind.Win,
      WagerTransactionKind.Loss,
      WagerTransactionKind.Refund,
      WagerTransactionKind.Rollback,
    ]),
    money: MoneyHttpSchema,
    referenceExternalTransactionId: z.string().trim().min(1).max(255).optional(),
  })
  .strict();
