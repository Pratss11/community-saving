export function calculateLoanFundAllocation(amount, generalBalance, interestBalance) {
  const requestedAmount = Math.max(0, Number(amount) || 0);
  const general = Number(generalBalance) || 0;
  const interest = Number(interestBalance) || 0;
  const availableTotal = Math.max(0, general + interest);
  const generalAvailable = Math.max(0, general);
  const interestAvailable = Math.max(0, interest);
  const generalFundUsed = Math.min(
    requestedAmount,
    generalAvailable,
    availableTotal
  );
  const interestFundUsed = Math.min(
    Math.max(0, requestedAmount - generalFundUsed),
    interestAvailable,
    Math.max(0, availableTotal - generalFundUsed)
  );

  return {
    availableTotal,
    generalFundUsed,
    interestFundUsed,
    unfundedAmount: Math.max(
      0,
      requestedAmount - generalFundUsed - interestFundUsed
    )
  };
}

export function getLoanFundAllocation(loan) {
  const amount = Math.max(0, Number(loan.amount) || 0);
  const hasAllocation =
    loan.generalFundUsed !== undefined ||
    loan.interestFundUsed !== undefined;

  if (hasAllocation) {
    return {
      generalFundUsed: Math.max(0, Number(loan.generalFundUsed) || 0),
      interestFundUsed: Math.max(0, Number(loan.interestFundUsed) || 0)
    };
  }

  return loan.kind === "small"
    ? { generalFundUsed: 0, interestFundUsed: amount }
    : { generalFundUsed: amount, interestFundUsed: 0 };
}

export function splitPrincipalRepayment(
  amount,
  outstandingPrincipal,
  generalPrincipal,
  interestPrincipal
) {
  const principal = Math.min(
    Math.max(0, Number(amount) || 0),
    Math.max(0, Number(outstandingPrincipal) || 0)
  );
  const generalOutstanding = Math.max(0, Number(generalPrincipal) || 0);
  const interestOutstanding = Math.max(0, Number(interestPrincipal) || 0);

  if (principal <= 0) {
    return { principal: 0, generalPrincipal: 0, interestPrincipal: 0 };
  }

  if (principal >= outstandingPrincipal) {
    return {
      principal,
      generalPrincipal: generalOutstanding,
      interestPrincipal: interestOutstanding
    };
  }

  let generalPart = Math.min(
    generalOutstanding,
    Math.round(
      (principal * generalOutstanding / outstandingPrincipal + Number.EPSILON) *
        100
    ) / 100
  );
  let interestPart = principal - generalPart;

  if (interestPart > interestOutstanding) {
    interestPart = interestOutstanding;
    generalPart = principal - interestPart;
  }

  return {
    principal,
    generalPrincipal: generalPart,
    interestPrincipal: interestPart
  };
}
