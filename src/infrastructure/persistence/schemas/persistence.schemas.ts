import { EntitySchema } from "@mikro-orm/core";

/**
 * Representações relacionais planas mapeadas via `EntitySchema` fora de `src/domain` (ADR-02).
 * Valores monetários trafegam exclusivamente como `string` decimal mapeada para `NUMERIC(20,2)`
 * (nunca `number`, respeitando a restrição inviolável #1 e o guardrail `check:money`).
 */

export interface WalletRecord {
  id: string;
  playerId: string;
  currency: string;
  balanceValue: string;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export const WalletEntitySchema = new EntitySchema<WalletRecord>({
  name: "WalletRecord",
  tableName: "wallets",
  properties: {
    id: { type: "uuid", primary: true, fieldName: "id" },
    playerId: { type: "string", length: 128, fieldName: "player_id" },
    currency: { type: "string", length: 3, fieldName: "currency" },
    balanceValue: {
      type: "decimal",
      precision: 20,
      scale: 2,
      fieldName: "balance",
    },
    version: { type: "integer", fieldName: "version" },
    createdAt: { type: "datetime", fieldName: "created_at" },
    updatedAt: { type: "datetime", fieldName: "updated_at" },
  },
});

export interface WagerTransactionRecord {
  id: string;
  providerId: string;
  externalTransactionId: string;
  idempotencyKey: string;
  payloadHash: string;
  walletId: string;
  playerId: string;
  roundId: string;
  gameId: string;
  kind: string;
  status: string;
  amountValue: string;
  currency: string;
  referenceExternalTransactionId?: string | null;
  referenceTransactionId?: string | null;
  failureCode?: string | null;
  observedBalanceValue?: string | null;
  observedCurrency?: string | null;
  retryAttempts: number;
  nextAttemptAt?: Date | null;
  leaseUntil?: Date | null;
  createdAt: Date;
  processedAt?: Date | null;
}

export const WagerTransactionEntitySchema = new EntitySchema<WagerTransactionRecord>({
  name: "WagerTransactionRecord",
  tableName: "wager_transactions",
  properties: {
    id: { type: "uuid", primary: true, fieldName: "id" },
    providerId: { type: "string", length: 128, fieldName: "provider_id" },
    externalTransactionId: {
      type: "string",
      length: 255,
      fieldName: "external_transaction_id",
    },
    idempotencyKey: { type: "string", length: 255, fieldName: "idempotency_key" },
    payloadHash: { type: "string", length: 128, fieldName: "payload_hash" },
    walletId: { type: "uuid", fieldName: "wallet_id" },
    playerId: { type: "string", length: 128, fieldName: "player_id" },
    roundId: { type: "string", length: 255, fieldName: "round_id" },
    gameId: { type: "string", length: 255, fieldName: "game_id" },
    kind: { type: "string", length: 32, fieldName: "kind" },
    status: { type: "string", length: 32, fieldName: "status" },
    amountValue: {
      type: "decimal",
      precision: 20,
      scale: 2,
      fieldName: "amount",
    },
    currency: { type: "string", length: 3, fieldName: "currency" },
    referenceExternalTransactionId: {
      type: "string",
      length: 255,
      nullable: true,
      fieldName: "reference_external_transaction_id",
    },
    referenceTransactionId: {
      type: "uuid",
      nullable: true,
      fieldName: "reference_transaction_id",
    },
    failureCode: {
      type: "string",
      length: 64,
      nullable: true,
      fieldName: "failure_code",
    },
    observedBalanceValue: {
      type: "decimal",
      precision: 20,
      scale: 2,
      nullable: true,
      fieldName: "observed_balance",
    },
    observedCurrency: {
      type: "string",
      length: 3,
      nullable: true,
      fieldName: "observed_currency",
    },
    retryAttempts: { type: "integer", default: 0, fieldName: "retry_attempts" },
    nextAttemptAt: { type: "datetime", nullable: true, fieldName: "next_attempt_at" },
    leaseUntil: { type: "datetime", nullable: true, fieldName: "lease_until" },
    createdAt: { type: "datetime", fieldName: "created_at" },
    processedAt: { type: "datetime", nullable: true, fieldName: "processed_at" },
  },
});

export interface WalletLedgerEntryRecord {
  id: string;
  seq?: string;
  walletId: string;
  walletVersion: number;
  transactionId: string;
  direction: string;
  currency: string;
  amountValue: string;
  balanceBeforeValue: string;
  balanceAfterValue: string;
  createdAt: Date;
}

export const WalletLedgerEntryEntitySchema = new EntitySchema<WalletLedgerEntryRecord>({
  name: "WalletLedgerEntryRecord",
  tableName: "wallet_ledger_entries",
  properties: {
    id: { type: "uuid", primary: true, fieldName: "id" },
    seq: { type: "bigint", persist: false, fieldName: "seq" },
    walletId: { type: "uuid", fieldName: "wallet_id" },
    walletVersion: { type: "integer", fieldName: "wallet_version" },
    transactionId: { type: "uuid", fieldName: "transaction_id" },
    direction: { type: "string", length: 16, fieldName: "direction" },
    currency: { type: "string", length: 3, fieldName: "currency" },
    amountValue: {
      type: "decimal",
      precision: 20,
      scale: 2,
      fieldName: "amount",
    },
    balanceBeforeValue: {
      type: "decimal",
      precision: 20,
      scale: 2,
      fieldName: "balance_before",
    },
    balanceAfterValue: {
      type: "decimal",
      precision: 20,
      scale: 2,
      fieldName: "balance_after",
    },
    createdAt: { type: "datetime", fieldName: "created_at" },
  },
});

export interface InboxMessageRecord {
  consumerName: string;
  messageId: string;
  payloadHash: string;
  receivedAt: Date;
  processedAt?: Date | null;
}

export const InboxMessageEntitySchema = new EntitySchema<InboxMessageRecord>({
  name: "InboxMessageRecord",
  tableName: "inbox_messages",
  properties: {
    consumerName: {
      type: "string",
      length: 128,
      primary: true,
      fieldName: "consumer_name",
    },
    messageId: {
      type: "string",
      length: 255,
      primary: true,
      fieldName: "message_id",
    },
    payloadHash: { type: "string", length: 128, fieldName: "payload_hash" },
    receivedAt: { type: "datetime", fieldName: "received_at" },
    processedAt: { type: "datetime", nullable: true, fieldName: "processed_at" },
  },
});

export interface OutboxMessageRecord {
  id: string;
  seq?: string;
  aggregateId: string;
  eventType: string;
  payload: Record<string, unknown>;
  occurredAt: Date;
  attempts: number;
  nextAttemptAt?: Date | null;
  leaseUntil?: Date | null;
  publishedAt?: Date | null;
}

export const OutboxMessageEntitySchema = new EntitySchema<OutboxMessageRecord>({
  name: "OutboxMessageRecord",
  tableName: "outbox_messages",
  properties: {
    id: { type: "uuid", primary: true, fieldName: "id" },
    seq: { type: "bigint", persist: false, fieldName: "seq" },
    aggregateId: { type: "uuid", fieldName: "aggregate_id" },
    eventType: { type: "string", length: 128, fieldName: "event_type" },
    payload: { type: "json", fieldName: "payload" },
    occurredAt: { type: "datetime", fieldName: "occurred_at" },
    attempts: { type: "integer", default: 0, fieldName: "attempts" },
    nextAttemptAt: { type: "datetime", nullable: true, fieldName: "next_attempt_at" },
    leaseUntil: { type: "datetime", nullable: true, fieldName: "lease_until" },
    publishedAt: { type: "datetime", nullable: true, fieldName: "published_at" },
  },
});

export const ALL_PERSISTENCE_SCHEMAS = [
  WalletEntitySchema,
  WagerTransactionEntitySchema,
  WalletLedgerEntryEntitySchema,
  InboxMessageEntitySchema,
  OutboxMessageEntitySchema,
];
