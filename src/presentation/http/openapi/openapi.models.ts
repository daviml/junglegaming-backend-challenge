import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import {
  FailureCode,
  LedgerDirection,
  WagerTransactionKind,
  WagerTransactionStatus,
} from "../../../domain";

/**
 * Modelos exclusivamente documentais do contrato HTTP (OpenAPI 3).
 * A validação real continua nos schemas Zod de `../schemas/http.schemas.ts`; estas classes
 * existem apenas para o `@nestjs/swagger` descrever requests/responses e ficam na camada
 * `presentation` para não contaminar `domain`/`application` com decorators de framework.
 */

const MONEY_AMOUNT_PATTERN = "^(?:0|[1-9]\\d{0,17})\\.\\d{2}$";

const EXTERNAL_WAGER_KINDS = [
  WagerTransactionKind.Bet,
  WagerTransactionKind.Win,
  WagerTransactionKind.Loss,
  WagerTransactionKind.Refund,
  WagerTransactionKind.Rollback,
];

export class MoneyModel {
  @ApiProperty({
    type: String,
    description:
      "Valor decimal como string com exatamente 2 casas (nunca número JSON). Até 18 dígitos inteiros (NUMERIC(20,2)).",
    pattern: MONEY_AMOUNT_PATTERN,
    example: "25.00",
  })
  public amount!: string;

  @ApiProperty({
    type: String,
    description: "Código ISO-4217 suportado (ver SUPPORTED_CURRENCIES).",
    minLength: 3,
    maxLength: 3,
    example: "BRL",
  })
  public currency!: string;
}

export class OpenWalletRequestModel {
  @ApiProperty({ type: String, minLength: 1, maxLength: 128, example: "player-123" })
  public playerId!: string;

  @ApiPropertyOptional({
    type: () => MoneyModel,
    description: "Saldo de abertura (default: 0.00 BRL). Gera uma transação interna OPENING no ledger.",
  })
  public initialBalance?: MoneyModel;
}

export class OpenWalletResponseModel {
  @ApiProperty({ type: String, example: "0b7f3c1e-6a1d-4d7e-9a35-1f0c5b2f4e11" })
  public id!: string;

  @ApiProperty({ type: String, example: "player-123" })
  public playerId!: string;

  @ApiProperty({ type: () => MoneyModel })
  public balance!: MoneyModel;

  @ApiProperty({ type: Number, description: "Versão otimista da carteira.", example: 1 })
  public version!: number;
}

export class WalletDetailsModel extends OpenWalletResponseModel {
  @ApiProperty({ type: String, format: "date-time" })
  public createdAt!: string;

  @ApiProperty({ type: String, format: "date-time" })
  public updatedAt!: string;
}

export class LedgerEntryModel {
  @ApiProperty({ type: String })
  public id!: string;

  @ApiProperty({ type: String })
  public walletId!: string;

  @ApiProperty({ type: String })
  public transactionId!: string;

  @ApiProperty({ enum: LedgerDirection, enumName: "LedgerDirection" })
  public direction!: LedgerDirection;

  @ApiProperty({ type: () => MoneyModel })
  public money!: MoneyModel;

  @ApiProperty({ type: () => MoneyModel })
  public balanceBefore!: MoneyModel;

  @ApiProperty({ type: () => MoneyModel })
  public balanceAfter!: MoneyModel;

  @ApiProperty({ type: String, format: "date-time" })
  public createdAt!: string;
}

export class PaginatedLedgerModel {
  @ApiProperty({ type: String })
  public walletId!: string;

  @ApiProperty({ type: () => [LedgerEntryModel] })
  public items!: LedgerEntryModel[];

  @ApiProperty({
    type: String,
    nullable: true,
    description: "Cursor opaco para a próxima página; null quando não há mais itens.",
  })
  public nextCursor!: string | null;
}

export class ReconcileWalletResponseModel {
  @ApiProperty({ type: String })
  public walletId!: string;

  @ApiProperty({ type: () => MoneyModel, description: "Saldo materializado em `wallets`." })
  public storedBalance!: MoneyModel;

  @ApiProperty({ type: () => MoneyModel, description: "Saldo recalculado a partir do ledger imutável." })
  public calculatedBalance!: MoneyModel;

  @ApiProperty({ type: () => MoneyModel })
  public difference!: MoneyModel;

  @ApiProperty({ type: Boolean })
  public consistent!: boolean;

  @ApiProperty({ type: Number })
  public checkedEntries!: number;
}

export class SubmitWagerTransactionRequestModel {
  @ApiProperty({
    type: String,
    minLength: 1,
    maxLength: 128,
    description: "Identificador do provedor. O valor 'internal' é reservado e recusado com 400.",
    example: "provider-a",
  })
  public providerId!: string;

  @ApiProperty({ type: String, minLength: 1, maxLength: 255, example: "bet-0001" })
  public externalTransactionId!: string;

  @ApiProperty({ type: String, minLength: 1, maxLength: 128, example: "player-123" })
  public playerId!: string;

  @ApiProperty({ type: String, minLength: 1, maxLength: 64 })
  public walletId!: string;

  @ApiProperty({ type: String, minLength: 1, maxLength: 255, example: "round-42" })
  public roundId!: string;

  @ApiProperty({ type: String, minLength: 1, maxLength: 255, example: "slot-fruits" })
  public gameId!: string;

  @ApiProperty({ enum: EXTERNAL_WAGER_KINDS, enumName: "ExternalWagerTransactionKind", example: "BET" })
  public kind!: WagerTransactionKind;

  @ApiProperty({ type: () => MoneyModel })
  public money!: MoneyModel;

  @ApiPropertyOptional({
    type: String,
    minLength: 1,
    maxLength: 255,
    description:
      "externalTransactionId da transação referenciada. Obrigatório para REFUND (referencia BET) e ROLLBACK " +
      "(referencia BET, WIN ou REFUND); opcional para WIN e LOSS (referenciam BET); proibido para BET.",
    example: "bet-0001",
  })
  public referenceExternalTransactionId?: string;
}

export class WagerTransactionOutcomeModel {
  @ApiProperty({ type: String })
  public transactionId!: string;

  @ApiProperty({ enum: WagerTransactionStatus, enumName: "WagerTransactionStatus" })
  public status!: WagerTransactionStatus;

  @ApiProperty({ type: () => MoneyModel, description: "Saldo da carteira após o processamento." })
  public balance!: MoneyModel;

  @ApiPropertyOptional({ enum: FailureCode, enumName: "FailureCode" })
  public failureCode?: FailureCode;

  @ApiProperty({
    type: Boolean,
    description: "true quando a resposta é o replay de uma submissão idempotente anterior.",
  })
  public idempotentReplay!: boolean;
}

export class WagerTransactionDetailsModel {
  @ApiProperty({ type: String })
  public id!: string;

  @ApiProperty({ type: String })
  public providerId!: string;

  @ApiProperty({ type: String })
  public externalTransactionId!: string;

  @ApiProperty({ type: String })
  public idempotencyKey!: string;

  @ApiProperty({ type: String })
  public walletId!: string;

  @ApiProperty({ type: String })
  public playerId!: string;

  @ApiProperty({ type: String })
  public roundId!: string;

  @ApiProperty({ type: String })
  public gameId!: string;

  @ApiProperty({ enum: WagerTransactionKind, enumName: "WagerTransactionKind" })
  public kind!: WagerTransactionKind;

  @ApiProperty({ enum: WagerTransactionStatus, enumName: "WagerTransactionStatus" })
  public status!: WagerTransactionStatus;

  @ApiProperty({ type: () => MoneyModel })
  public money!: MoneyModel;

  @ApiPropertyOptional({ type: String })
  public referenceExternalTransactionId?: string;

  @ApiPropertyOptional({ type: String })
  public referenceTransactionId?: string;

  @ApiPropertyOptional({ enum: FailureCode, enumName: "FailureCode" })
  public failureCode?: FailureCode;

  @ApiPropertyOptional({
    type: () => MoneyModel,
    description: "Saldo da carteira observado ao avaliar a transação, gravado em PROCESSED, PENDING_REFERENCE e REJECTED " +
      "(auditoria e replay fiel da resposta original).",
  })
  public observedBalance?: MoneyModel;

  @ApiProperty({ type: String, format: "date-time" })
  public createdAt!: string;

  @ApiPropertyOptional({ type: String, format: "date-time" })
  public processedAt?: string;
}

export class ValidationIssueModel {
  @ApiProperty({ type: String, example: "money.amount" })
  public path!: string;

  @ApiProperty({ type: String })
  public message!: string;
}

export class ErrorResponseModel {
  @ApiProperty({ type: String, description: "Código estável do erro.", example: "INVALID_PAYLOAD" })
  public code!: string;

  @ApiProperty({ type: String })
  public message!: string;

  @ApiPropertyOptional({
    type: String,
    description: "Mesmo valor do header X-Correlation-Id da resposta.",
  })
  public correlationId?: string;

  @ApiPropertyOptional({
    type: () => [ValidationIssueModel],
    description: "Presente apenas em erros de validação (INVALID_PAYLOAD).",
  })
  public details?: ValidationIssueModel[];
}

export class HealthLiveModel {
  @ApiProperty({ type: String, example: "ok" })
  public status!: string;

  @ApiProperty({ type: String, format: "date-time" })
  public timestamp!: string;
}

export class HealthChecksModel {
  @ApiProperty({ enum: ["up", "unavailable"] })
  public postgres!: string;

  @ApiProperty({ enum: ["up", "unavailable"] })
  public sqs!: string;
}

export class HealthReadyModel {
  @ApiProperty({ enum: ["ready", "degraded"] })
  public status!: string;

  @ApiProperty({ type: () => HealthChecksModel })
  public checks!: HealthChecksModel;

  @ApiProperty({ type: String, format: "date-time" })
  public timestamp!: string;
}

export class CheckupItemModel {
  @ApiProperty({ type: String, example: "WALLET_LEDGER_PARITY" })
  public name!: string;

  @ApiProperty({ enum: ["pass", "warn", "fail"] })
  public status!: string;

  @ApiProperty({ type: "object", additionalProperties: true })
  public details!: Record<string, unknown>;
}

export class SystemCheckupReportModel {
  @ApiProperty({ enum: ["healthy", "degraded", "critical"] })
  public overallStatus!: string;

  @ApiProperty({ type: String, format: "date-time" })
  public checkedAt!: string;

  @ApiProperty({ type: Number })
  public durationMs!: number;

  @ApiProperty({ type: () => [CheckupItemModel] })
  public checks!: CheckupItemModel[];
}
