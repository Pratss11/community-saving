import {
  getLoanFundAllocation,
  splitPrincipalRepayment
} from "./fund-utilization";

export const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December"
];

export const monthIndex = (month) => MONTHS.indexOf(month);

export function calculateLoanCashAllocations(data, throughMonth) {
  const end = monthIndex(throughMonth);
  const activeTx = (data.transactions || [])
    .filter((transaction) => transaction.status !== "cancelled")
    .slice()
    .sort((a, b) =>
      String(a.date).localeCompare(String(b.date)) ||
      (data.transactions || []).findIndex((item) => item.id === a.id) -
      (data.transactions || []).findIndex((item) => item.id === b.id)
    );
  const loans = (data.loans || []).filter(
    (loan) => loan.status !== "cancelled"
  );
  const allocations = {};

  for (const loan of loans) {
    let principal = Number(loan.amount || 0);
    const loanFunds = getLoanFundAllocation(loan);
    let generalPrincipal = loanFunds.generalFundUsed;
    let interestPrincipal = loanFunds.interestFundUsed;
    let unpaidInterest = 0;
    const start = monthIndex(loan.startMonth);
    if (start < 0 || end < start) continue;

    for (let i = start; i <= end; i++) {
      const month = MONTHS[i];
      if (i > start) {
        unpaidInterest +=
          Math.round(principal * Number(loan.rate || 0)) / 100;
      }

      const monthTx = activeTx.filter(
        (transaction) =>
          transaction.loanId === loan.id && transaction.month === month
      );

      for (const transaction of monthTx) {
        const amount = Math.max(0, Number(transaction.amount || 0));
        let interestPart = 0;
        let principalPart = 0;
        let generalPrincipalPart = 0;
        let interestPrincipalPart = 0;

        if (transaction.type === "interest") {
          interestPart = Math.min(amount, unpaidInterest);
          unpaidInterest -= interestPart;
        } else if (transaction.type === "principal") {
          const split = splitPrincipalRepayment(
            amount,
            principal,
            generalPrincipal,
            interestPrincipal
          );
          principalPart = split.principal;
          generalPrincipalPart = split.generalPrincipal;
          interestPrincipalPart = split.interestPrincipal;
          principal -= principalPart;
          generalPrincipal -= generalPrincipalPart;
          interestPrincipal -= interestPrincipalPart;
        } else if (transaction.type === "loan-payment") {
          interestPart = Math.min(amount, unpaidInterest);
          unpaidInterest -= interestPart;
          const split = splitPrincipalRepayment(
            amount - interestPart,
            principal,
            generalPrincipal,
            interestPrincipal
          );
          principalPart = split.principal;
          generalPrincipalPart = split.generalPrincipal;
          interestPrincipalPart = split.interestPrincipal;
          principal -= principalPart;
          generalPrincipal -= generalPrincipalPart;
          interestPrincipal -= interestPrincipalPart;
        } else if (transaction.type === "regular") {
          const split = splitPrincipalRepayment(
            amount,
            principal,
            generalPrincipal,
            interestPrincipal
          );
          principalPart = split.principal;
          generalPrincipalPart = split.generalPrincipal;
          interestPrincipalPart = split.interestPrincipal;
          principal -= principalPart;
          generalPrincipal -= generalPrincipalPart;
          interestPrincipal -= interestPrincipalPart;
        }

        allocations[transaction.id] = {
          interest: interestPart,
          principal: principalPart,
          generalPrincipal: generalPrincipalPart,
          interestPrincipal: interestPrincipalPart
        };
      }
    }
  }
  return allocations;
}

export function calculateFundLedgers(data, throughMonth) {
  const end = monthIndex(throughMonth);
  const activeTx = (data.transactions || [])
    .filter((transaction) => transaction.status !== "cancelled")
    .sort((a, b) => String(a.date).localeCompare(String(b.date)));
  const activeLoans = (data.loans || []).filter(
    (loan) => loan.status !== "cancelled"
  );
  const loanById = new Map(activeLoans.map((loan) => [loan.id, loan]));
  const allocations = calculateLoanCashAllocations(data, throughMonth);

  let generalBalance = 0;
  let interestBalance = 0;
  const generalRows = [];
  const interestRows = [];

  for (let i = 0; i <= end; i++) {
    const month = MONTHS[i];
    const transactions = activeTx.filter(
      (transaction) => transaction.month === month
    );
    const savings = transactions
      .filter((transaction) => transaction.type === "regular")
      .reduce((sum, transaction) => sum + Number(transaction.amount || 0), 0);

    let generalPrincipalRecovered = 0;
    let interestPrincipalRecovered = 0;
    let interestCollected = 0;

    for (const transaction of transactions) {
      const loan = loanById.get(transaction.loanId);
      if (!loan) continue;
      const allocation = allocations[transaction.id] || {
        interest: 0,
        principal: 0
      };

      interestCollected += allocation.interest;

      if (transaction.type !== "regular") {
        generalPrincipalRecovered += allocation.generalPrincipal;
        interestPrincipalRecovered += allocation.interestPrincipal;
      }
    }

    const loansIssued = activeLoans.filter(
      (loan) => loan.startMonth === month
    );
    const generalDisbursed = loansIssued.reduce(
      (sum, loan) => sum + getLoanFundAllocation(loan).generalFundUsed,
      0
    );
    const interestDisbursed = loansIssued.reduce(
      (sum, loan) => sum + getLoanFundAllocation(loan).interestFundUsed,
      0
    );

    const generalOpening = generalBalance;
    const generalReceived = savings + generalPrincipalRecovered;
    generalBalance = generalOpening + generalReceived - generalDisbursed;

    if (
      savings > 0 ||
      generalPrincipalRecovered > 0 ||
      generalDisbursed > 0
    ) {
      generalRows.push({
        month,
        opening: generalOpening,
        savings,
        repayments: generalPrincipalRecovered,
        totalReceived: generalReceived,
        disbursed: generalDisbursed,
        closing: generalBalance
      });
    }

    const interestOpening = interestBalance;
    const interestReceipts = interestCollected + interestPrincipalRecovered;
    interestBalance = interestOpening + interestReceipts - interestDisbursed;

    if (
      interestCollected > 0 ||
      interestPrincipalRecovered > 0 ||
      interestDisbursed > 0
    ) {
      interestRows.push({
        month,
        opening: interestOpening,
        interestCollected,
        principalRecovered: interestPrincipalRecovered,
        receipts: interestReceipts,
        disbursed: interestDisbursed,
        closing: interestBalance
      });
    }
  }

  return {
    generalRows,
    interestRows,
    generalBalance,
    interestBalance,
    allocations
  };
}

export function getLoanPosition(loan, transactions, throughMonth) {
  let principal = Number(loan.amount || 0);
  let unpaidInterest = 0;
  let totalInterestCharged = 0;
  let totalInterestPaid = 0;
  let totalPrincipalPaid = 0;
  const schedule = [];

  const start = monthIndex(loan.startMonth);
  const end = monthIndex(throughMonth);

  if (start < 0 || end < start) {
    return {
      principal,
      interest: 0,
      totalInterestCharged: 0,
      totalInterestPaid: 0,
      totalPrincipalPaid: 0,
      schedule: []
    };
  }

  for (let monthNumber = start; monthNumber <= end; monthNumber++) {
    const month = MONTHS[monthNumber];
    const openingPrincipal = principal;

    const newInterest = monthNumber === start
      ? 0
      : Math.round(openingPrincipal * Number(loan.rate || 0)) / 100;

    unpaidInterest += newInterest;
    totalInterestCharged += newInterest;

    const monthTransactions = transactions
      .filter(
        (transaction) =>
          transaction.loanId === loan.id &&
          transaction.month === month &&
          transaction.status !== "cancelled"
      )
      .sort((a, b) => String(a.date).localeCompare(String(b.date)));

    let regularReduction = 0;
    let principalPaid = 0;
    let interestPaid = 0;

    for (const transaction of monthTransactions) {
      const amount = Number(transaction.amount || 0);

      if (transaction.type === "regular") {
        regularReduction += amount;
      }

      if (transaction.type === "interest") {
        const paid = Math.min(amount, unpaidInterest);
        unpaidInterest -= paid;
        interestPaid += paid;
      }

      if (transaction.type === "principal") {
        const paid = Math.min(amount, principal);
        principal -= paid;
        principalPaid += paid;
      }

      if (transaction.type === "loan-payment") {
        const interestPart = Math.min(amount, unpaidInterest);
        unpaidInterest -= interestPart;
        interestPaid += interestPart;

        const principalPart = Math.min(amount - interestPart, principal);
        principal -= principalPart;
        principalPaid += principalPart;
      }
    }

    if (regularReduction > 0) {
      const reduction = Math.min(regularReduction, principal);
      principal -= reduction;
      principalPaid += reduction;
    }

    totalInterestPaid += interestPaid;
    totalPrincipalPaid += principalPaid;

    schedule.push({
      month,
      openingPrincipal,
      newInterest,
      interestDue: unpaidInterest,
      interestPaid,
      regularReduction,
      principalPaid,
      closingPrincipal: principal
    });
  }

  return {
    principal: Math.max(0, principal),
    interest: Math.max(0, unpaidInterest),
    totalInterestCharged,
    totalInterestPaid,
    totalPrincipalPaid,
    schedule
  };
}
