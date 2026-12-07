import { describe, expect, it } from "vitest";
import {
  calculateFundLedgers,
  getLoanPosition
} from "./loan-engine";

describe("existing loan accounting engine", () => {
  it("exempts the issue month and calculates reducing-balance interest", () => {
    const loan = {
      id: "normal-1",
      amount: 5000,
      rate: 3,
      startMonth: "January",
      kind: "normal"
    };
    const transactions = [{
      id: "principal-1",
      loanId: loan.id,
      type: "principal",
      amount: 1000,
      month: "February",
      date: "2027-02-10",
      status: "active"
    }];

    const january = getLoanPosition(loan, transactions, "January");
    const march = getLoanPosition(loan, transactions, "March");

    expect(january.schedule[0].newInterest).toBe(0);
    expect(march.schedule.map((month) => month.newInterest)).toEqual([
      0, 150, 120
    ]);
    expect(march.principal).toBe(4000);
    expect(march.totalInterestCharged).toBe(270);
  });

  it("carries unpaid interest forward and counts only collected interest as paid", () => {
    const loan = {
      id: "normal-2",
      amount: 1000,
      rate: 3,
      startMonth: "January"
    };
    const transactions = [
      {
        id: "interest-1",
        loanId: loan.id,
        type: "interest",
        amount: 10,
        month: "February",
        date: "2027-02-10",
        status: "active"
      },
      {
        id: "interest-2",
        loanId: loan.id,
        type: "interest",
        amount: 20,
        month: "March",
        date: "2027-03-10",
        status: "active"
      }
    ];

    const position = getLoanPosition(loan, transactions, "April");

    expect(position.totalInterestCharged).toBe(90);
    expect(position.totalInterestPaid).toBe(30);
    expect(position.interest).toBe(60);
  });
});

describe("combined fund ledger accounting", () => {
  const loans = [
    {
      id: "normal-source",
      amount: 1000,
      rate: 3,
      startMonth: "January",
      kind: "normal",
      generalFundUsed: 1000,
      interestFundUsed: 0
    },
    {
      id: "normal-combined",
      amount: 305,
      rate: 3,
      startMonth: "March",
      kind: "normal",
      generalFundUsed: 300,
      interestFundUsed: 5
    },
    {
      id: "small-combined",
      amount: 205,
      rate: 5,
      startMonth: "March",
      kind: "small",
      generalFundUsed: 200,
      interestFundUsed: 5
    }
  ];

  const transactions = [
    {
      id: "savings",
      type: "regular",
      amount: 1500,
      month: "January",
      date: "2027-01-05",
      status: "active"
    },
    {
      id: "collected-interest-feb",
      loanId: "normal-source",
      type: "interest",
      amount: 10,
      month: "February",
      date: "2027-02-05",
      status: "active"
    },
    {
      id: "partial-small-principal",
      loanId: "small-combined",
      type: "principal",
      amount: 20.5,
      month: "April",
      date: "2027-04-05",
      status: "active"
    },
    {
      id: "collected-interest-apr",
      loanId: "normal-source",
      type: "interest",
      amount: 80,
      month: "April",
      date: "2027-04-10",
      status: "active"
    },
    {
      id: "small-foreclosure",
      loanId: "small-combined",
      type: "loan-payment",
      amount: 203.98,
      month: "May",
      date: "2027-05-05",
      status: "active"
    }
  ];

  it("combines actual balances and returns principal to its original funds", () => {
    const data = { loans, transactions };
    const february = calculateFundLedgers(data, "February");
    const march = calculateFundLedgers(data, "March");

    expect(february.generalBalance).toBe(500);
    expect(february.interestBalance).toBe(10);
    expect(
      getLoanPosition(loans[0], transactions, "February").interest
    ).toBe(20);
    expect(march.generalBalance).toBe(0);
    expect(march.interestBalance).toBe(0);
    expect(march.generalRows.find((row) => row.month === "March").disbursed)
      .toBe(500);
    expect(march.interestRows.find((row) => row.month === "March").disbursed)
      .toBe(10);

    const april = calculateFundLedgers(data, "April");
    expect(april.generalBalance).toBe(20);
    expect(april.interestBalance).toBe(80.5);
    expect(april.interestRows[april.interestRows.length - 1]).toMatchObject({
      interestCollected: 80,
      principalRecovered: 0.5
    });
  });

  it("forecloses a combined-funded small loan without treating principal as interest", () => {
    const data = { loans, transactions };
    const position = getLoanPosition(
      loans.find((loan) => loan.id === "small-combined"),
      transactions,
      "May"
    );
    const may = calculateFundLedgers(data, "May");

    expect(position).toMatchObject({
      principal: 0,
      interest: 0,
      totalInterestPaid: 19.48,
      totalPrincipalPaid: 205
    });
    expect(may.allocations["small-foreclosure"]).toEqual({
      interest: 19.48,
      principal: 184.5,
      generalPrincipal: 180,
      interestPrincipal: 4.5
    });
    expect(may.generalBalance).toBe(200);
    expect(may.interestBalance).toBe(104.48);
  });
});
