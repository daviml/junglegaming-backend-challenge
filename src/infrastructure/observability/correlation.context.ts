import { AsyncLocalStorage } from "node:async_hooks";

export interface CorrelationStore {
  correlationId: string;
  causationId?: string;
  messageId?: string;
  transactionId?: string;
  walletId?: string;
  providerId?: string;
  channel?: "http" | "sqs" | "worker";
}

const storage = new AsyncLocalStorage<CorrelationStore>();

export const CorrelationContext = {
  run<T>(store: CorrelationStore, fn: () => T): T {
    return storage.run({ ...store }, fn);
  },

  get(): CorrelationStore | undefined {
    return storage.getStore();
  },

  enrich(partial: Partial<Omit<CorrelationStore, "correlationId">>): void {
    const current = storage.getStore();
    if (current) {
      Object.assign(current, partial);
    }
  },
};
