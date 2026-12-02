import Decimal from "decimal.js";
import { CurrencyMismatchError, InvalidMoneyError } from "./domain-error";

const MoneyDecimal = Decimal.clone({
  precision: 28,
  rounding: Decimal.ROUND_HALF_EVEN,
  toExpNeg: -30,
  toExpPos: 30,
});

/**
 * Teto persistível de `NUMERIC(20, 2)` no PostgreSQL: 18 dígitos inteiros + 2 decimais.
 * Valores acima disso estourariam a coluna (SQLSTATE 22003) e virariam 500.
 */
const MAX_PERSISTABLE_AMOUNT = new MoneyDecimal("999999999999999999.99");
const STRICT_UNSIGNED_AMOUNT_REGEX = /^(?:0|[1-9]\d{0,17})\.\d{2}$/;
const STRICT_SIGNED_AMOUNT_REGEX = /^-?(?:0|[1-9]\d{0,17})\.\d{2}$/;
const ISO_4217_CURRENCY_REGEX = /^[A-Z]{3}$/;

export interface MoneyProps {
  amount: string;
  currency: string;
}

/**
 * Value Object imutável de precisão monetária exata (§6.1).
 * Nunca utiliza `number`, `float` ou `double`.
 */
export class Money {
  private constructor(
    private readonly value: Decimal,
    public readonly currency: string,
  ) {}

  /**
   * Cria `Money` a partir de contrato externo: exige escala fixa de 2 casas decimais,
   * código ISO-4217 em maiúsculas e rejeita valores negativos, NaN, Infinity ou notação científica.
   */
  public static from(props: MoneyProps): Money {
    Money.assertValidCurrency(props.currency);

    if (typeof props.amount !== "string" || !STRICT_UNSIGNED_AMOUNT_REGEX.test(props.amount)) {
      throw new InvalidMoneyError(
        `Invalid monetary amount '${String(props.amount)}': expected non-negative decimal string with exact scale 2 and at most 18 integer digits (e.g. "25.00")`,
      );
    }

    const dec = new MoneyDecimal(props.amount);
    if (!dec.isFinite() || dec.isNegative()) {
      throw new InvalidMoneyError(`Amount '${props.amount}' must be finite and non-negative`);
    }

    return new Money(dec, props.currency);
  }

  /**
   * Reidratação interna (ex.: diferença na reconciliação que pode ser negativa ou persistência validada).
   * Mantém escala exata de 2 casas sem aceitar notação científica.
   */
  public static rehydrate(props: MoneyProps): Money {
    Money.assertValidCurrency(props.currency);

    if (typeof props.amount !== "string" || !STRICT_SIGNED_AMOUNT_REGEX.test(props.amount)) {
      throw new InvalidMoneyError(
        `Invalid persisted monetary amount '${String(props.amount)}': expected exact 2-decimal string`,
      );
    }

    const dec = new MoneyDecimal(props.amount);
    return new Money(dec.isZero() ? new MoneyDecimal("0.00") : dec, props.currency);
  }

  public static zero(currency: string): Money {
    Money.assertValidCurrency(currency);
    return new Money(new MoneyDecimal("0.00"), currency);
  }

  public add(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(this.value.plus(other.value), this.currency);
  }

  public subtract(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(this.value.minus(other.value), this.currency);
  }

  public negate(): Money {
    if (this.value.isZero()) {
      return Money.zero(this.currency);
    }
    return new Money(this.value.negated(), this.currency);
  }

  public isZero(): boolean {
    return this.value.isZero();
  }

  public isPositive(): boolean {
    return this.value.gt(0);
  }

  public isNegative(): boolean {
    return this.value.lt(0);
  }

  /** Indica se o valor absoluto ultrapassa o teto de `NUMERIC(20, 2)`. */
  public exceedsPersistablePrecision(): boolean {
    return this.value.abs().gt(MAX_PERSISTABLE_AMOUNT);
  }

  public isLessThan(other: Money): boolean {
    this.assertSameCurrency(other);
    return this.value.lt(other.value);
  }

  public equals(other: Money): boolean {
    this.assertSameCurrency(other);
    return this.value.eq(other.value);
  }

  public toJSON(): MoneyProps {
    return {
      amount: this.value.toFixed(2),
      currency: this.currency,
    };
  }

  public toString(): string {
    return `${this.value.toFixed(2)} ${this.currency}`;
  }

  public formatAmount(): string {
    return this.value.toFixed(2);
  }

  private assertSameCurrency(other: Money): void {
    if (this.currency !== other.currency) {
      throw new CurrencyMismatchError(this.currency, other.currency);
    }
  }

  private static assertValidCurrency(currency: string): void {
    if (typeof currency !== "string" || !ISO_4217_CURRENCY_REGEX.test(currency)) {
      throw new InvalidMoneyError(
        `Invalid ISO-4217 currency code '${String(currency)}': expected 3 uppercase ASCII letters`,
      );
    }
  }
}
