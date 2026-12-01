import { describe, expect, it } from "bun:test";
import {
  CurrencyMismatchError,
  InvalidMoneyError,
  Money,
} from "../../src/domain";

describe("Money Value Object (§6.1)", () => {
  it("performs exact decimal arithmetic without IEEE-754 floating-point drift", () => {
    const a = Money.from({ amount: "0.10", currency: "BRL" });
    const b = Money.from({ amount: "0.20", currency: "BRL" });
    const sum = a.add(b);

    expect(sum.toJSON()).toEqual({ amount: "0.30", currency: "BRL" });
    expect(a.toJSON().amount).toBe("0.10"); // immutable
  });

  it("supports subtraction, zero, negate and comparisons accurately", () => {
    const hundred = Money.from({ amount: "100.00", currency: "BRL" });
    const eighty = Money.from({ amount: "80.00", currency: "BRL" });
    const remaining = hundred.subtract(eighty);

    expect(remaining.equals(Money.from({ amount: "20.00", currency: "BRL" }))).toBe(true);
    expect(remaining.isPositive()).toBe(true);
    expect(remaining.isZero()).toBe(false);
    expect(remaining.isLessThan(hundred)).toBe(true);

    const neg = remaining.negate();
    expect(neg.isNegative()).toBe(true);
    expect(neg.toJSON()).toEqual({ amount: "-20.00", currency: "BRL" });

    const zeroNegated = Money.zero("BRL").negate();
    expect(zeroNegated.isZero()).toBe(true);
    expect(zeroNegated.toJSON()).toEqual({ amount: "0.00", currency: "BRL" });
  });

  it("rejects malformed, negative, scientific-notation or non-2-scale inputs", () => {
    const invalidAmounts = [
      "",
      " ",
      "NaN",
      "Infinity",
      "-Infinity",
      "-10.00",
      "-0.01",
      "25",
      "25.0",
      "25.000",
      "1e2",
      "1.50e2",
      "01.00",
      "25,00",
      "abc",
    ];

    for (const amount of invalidAmounts) {
      expect(() => Money.from({ amount, currency: "BRL" })).toThrow(InvalidMoneyError);
    }
  });

  it("rejects invalid ISO-4217 currency codes", () => {
    for (const currency of ["", "brl", "BR", "BRLX", "123", "B$L"]) {
      expect(() => Money.from({ amount: "10.00", currency })).toThrow(InvalidMoneyError);
    }
  });

  it("throws CurrencyMismatchError when operating across different currencies", () => {
    const brl = Money.from({ amount: "50.00", currency: "BRL" });
    const usd = Money.from({ amount: "50.00", currency: "USD" });

    expect(() => brl.add(usd)).toThrow(CurrencyMismatchError);
    expect(() => brl.subtract(usd)).toThrow(CurrencyMismatchError);
    expect(() => brl.isLessThan(usd)).toThrow(CurrencyMismatchError);
    expect(() => brl.equals(usd)).toThrow(CurrencyMismatchError);
  });
});
