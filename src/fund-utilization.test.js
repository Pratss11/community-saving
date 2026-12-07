import { describe, expect, it } from "vitest";
import {
  calculateLoanFundAllocation,
  getLoanFundAllocation,
  splitPrincipalRepayment
} from "./fund-utilization";

describe("combined fund allocation", () => {
  it("uses the General Fund first and then the Interest Fund", () => {
    expect(calculateLoanFundAllocation(80, 50, 60)).toEqual({
      availableTotal: 110,
      generalFundUsed: 50,
      interestFundUsed: 30,
      unfundedAmount: 0
    });
  });

  it("does not allocate more than the combined available balance", () => {
    expect(calculateLoanFundAllocation(80, 50, 10)).toEqual({
      availableTotal: 60,
      generalFundUsed: 50,
      interestFundUsed: 10,
      unfundedAmount: 20
    });
  });

  it("treats a negative ledger balance as unavailable rather than lendable", () => {
    expect(calculateLoanFundAllocation(80, -20, 100)).toEqual({
      availableTotal: 80,
      generalFundUsed: 0,
      interestFundUsed: 80,
      unfundedAmount: 0
    });
  });

  it("keeps historical loans assigned to their original fund", () => {
    expect(getLoanFundAllocation({ amount: 25, kind: "normal" })).toEqual({
      generalFundUsed: 25,
      interestFundUsed: 0
    });
    expect(getLoanFundAllocation({ amount: 25, kind: "small" })).toEqual({
      generalFundUsed: 0,
      interestFundUsed: 25
    });
  });

  it("returns partial principal proportionally and the final balance exactly", () => {
    const partial = splitPrincipalRepayment(20, 100, 75, 25);
    expect(partial).toEqual({
      principal: 20,
      generalPrincipal: 15,
      interestPrincipal: 5
    });

    expect(
      splitPrincipalRepayment(
        80,
        80,
        75 - partial.generalPrincipal,
        25 - partial.interestPrincipal
      )
    ).toEqual({
      principal: 80,
      generalPrincipal: 60,
      interestPrincipal: 20
    });
  });
});
