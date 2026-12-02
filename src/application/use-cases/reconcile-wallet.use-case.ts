import { LedgerDirection, Money, MoneyProps } from "../../domain";
import { ResourceNotFoundError } from "../errors/application.errors";
import { ObservabilityPort, UnitOfWorkPort } from "../ports/ports";

export interface ReconcileWalletOutput {
  walletId: string;
  storedBalance: MoneyProps;
  calculatedBalance: MoneyProps;
  difference: MoneyProps;
  consistent: boolean;
  checkedEntries: number;
}

/**
 * Executa auditoria contábil e reconciliação de uma carteira (`POST /wallets/:walletId/reconciliation`, §9).
 * Confronta o saldo materializado com o somatório reprocessado do ledger imutável e a continuidade
 * da cadeia `balanceBefore -> balanceAfter`. Nunca corrige divergências silenciosamente.
 */
export class ReconcileWalletUseCase {
  public constructor(
    private readonly unitOfWork: UnitOfWorkPort,
    private readonly observability: ObservabilityPort,
  ) {}

  public async execute(walletId: string): Promise<ReconcileWalletOutput> {
    // Snapshot único (REPEATABLE READ READ ONLY): wallet e ledger são lidos no mesmo
    // instante lógico, evitando falso positivo quando uma aposta comita entre as queries.
    return this.unitOfWork.runInTransaction(
      async (ctx) => {
        const wallet = await ctx.wallets.findById(walletId);
        if (!wallet) {
          throw new ResourceNotFoundError(
            "WALLET_NOT_FOUND",
            `Wallet '${walletId}' was not found`,
          );
        }

        const entries = await ctx.ledger.listAllByWalletOrdered(wallet.id);

        let calculated = Money.zero(wallet.currency);
        let chainConsistent = true;
        let prevVersion: number | undefined;

        for (const entry of entries) {
          if (!entry.balanceBefore.equals(calculated) || !entry.isBalanced()) {
            chainConsistent = false;
          }

          if (prevVersion !== undefined && entry.walletVersion !== prevVersion + 1) {
            chainConsistent = false;
          }
          prevVersion = entry.walletVersion;

          calculated =
            entry.direction === LedgerDirection.Credit
              ? calculated.add(entry.money)
              : calculated.subtract(entry.money);

          if (!entry.balanceAfter.equals(calculated)) {
            chainConsistent = false;
          }
        }

        const expectedVersionConsistent =
          entries.length === 0 ? wallet.version === 1 : wallet.version === prevVersion;

        const diff = wallet.balance.subtract(calculated);
        const consistent = diff.isZero() && chainConsistent && expectedVersionConsistent;

        if (!consistent) {
          this.observability.recordReconciliationDivergence({
            walletId: wallet.id,
            storedBalance: wallet.balance.toString(),
            calculatedBalance: calculated.toString(),
            difference: diff.toString(),
          });
        }

        return {
          walletId: wallet.id,
          storedBalance: wallet.balance.toJSON(),
          calculatedBalance: calculated.toJSON(),
          difference: diff.toJSON(),
          consistent,
          checkedEntries: entries.length,
        };
      },
      { isolationLevel: "REPEATABLE READ", readOnly: true },
    );
  }
}
