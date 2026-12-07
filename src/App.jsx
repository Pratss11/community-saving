import { useEffect, useRef, useState } from "react";
import * as XLSX from "xlsx";
import "./App.css";
import {
  supabaseConfigured,
  subscribeToAuth,
  subscribeToCommunityData,
  saveCommunityData,
  getUserProfile,
  loginWithEmail,
  loginWithMemberId,
  registerMember,
  createMemberInvite,
  createCommunityMember,
  createExternalBorrower,
  createMemberPasswordResetCode,
  submitMemberPasswordReset,
  resetPassword,
  logoutSupabase
} from "./supabase";
import {
  calculateLoanFundAllocation,
  getLoanFundAllocation
} from "./fund-utilization";
import {
  calculateFundLedgers,
  calculateLoanCashAllocations,
  getLoanPosition,
  MONTHS,
  monthIndex
} from "./loan-engine";

const YEAR = 2027;
const STORAGE_KEY = "community-saving-complete-v2";
const PENDING_SYNC_KEY = "community-saving-pending-cloud-sync-v1";

const NAMES = [
  "Prathamesh sutar", "Ashok sutar", "Ashwini sutar", "Archana Sutar",
  "Suraj desai", "Pallavi", "Niranjan", "Pratik", "Pranali", "Pallavi",
  "Pallavi", "Pallavi", "Pallavi", "Pallavi", "Komal 1", "Komal 2",
  "Kavita parab", "Sagar giri", "Sindhu giri", "Sakshi porkar", "Arzavi",
  "Sapana", "Dalavi 1", "Aarati 1", "Julie 1", "Julie 2", "Poonam",
  "Anil Mokal 1", "Anil Mokal 2", "Anil Mokal 3", "Sundar", "Maqsood 1",
  "Maqsood 2", "Nilesh", "Meena", "Pramod mokal", "Suchita",
  "Sapana surve", "Shobha", "Yogita U 10"
];

const money = (n) =>
  new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    maximumFractionDigits: 2
  }).format(Number(n || 0));

const createUUID = () => {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((value) => value.toString(16).padStart(2, "0"));
  return `${hex.slice(0, 4).join("")}-${hex.slice(4, 6).join("")}-${hex.slice(6, 8).join("")}-${hex.slice(8, 10).join("")}-${hex.slice(10).join("")}`;
};
const getMonthFromDate = (date) => MONTHS[Number(date.split("-")[1]) - 1];

function emptyData() {
  return {
    members: NAMES.map((name, i) => ({
      id: `CS${String(i + 1).padStart(3, "0")}`,
      name,
      phone: "",
      photo: ""
    })),
    externalBorrowers: [],
    loans: [],
    transactions: [],
    monthlySavings: [],
    ledgerHistory: []
  };
}

function loadData() {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (!saved) return emptyData();

    const parsed = JSON.parse(saved);
    return {
      members: Array.isArray(parsed.members) ? parsed.members : emptyData().members,
      externalBorrowers: Array.isArray(parsed.externalBorrowers)
        ? parsed.externalBorrowers
        : [],
      loans: Array.isArray(parsed.loans) ? parsed.loans : [],
      transactions: Array.isArray(parsed.transactions) ? parsed.transactions : [],
      monthlySavings: Array.isArray(parsed.monthlySavings) ? parsed.monthlySavings : [],
      ledgerHistory: Array.isArray(parsed.ledgerHistory) ? parsed.ledgerHistory : []
    };
  } catch {
    return emptyData();
  }
}

function ledgerLinesForTransaction(transaction, data) {
  if (transaction.type === "regular") {
    return [{
      key: "saving",
      transactionType: "saving",
      fund: "general",
      fundDirection: 1,
      amount: Number(transaction.amount)
    }];
  }

  const loan = data.loans.find((item) => item.id === transaction.loanId);
  if (!loan) {
    throw new Error(`Payment ${transaction.id} refers to a missing loan.`);
  }

  const calculationData = transaction.status === "cancelled"
    ? {
        ...data,
        transactions: data.transactions.map((item) =>
          item.id === transaction.id ? { ...item, status: "active" } : item
        )
      }
    : data;
  const allocation = calculateLoanCashAllocations(
    calculationData,
    transaction.month
  )[transaction.id] || { interest: 0, principal: 0 };
  const principalType = loan.kind === "small"
    ? "small_principal_repayment"
    : "normal_principal_repayment";
  const lines = [];

  if (transaction.type === "interest") {
    lines.push({
      key: "interest",
      transactionType: "interest_payment",
      fund: "interest",
      fundDirection: 1,
      amount: Number(transaction.amount)
    });
  } else if (transaction.type === "principal") {
    const principalAllocation = allocation || {};
    if (principalAllocation.generalPrincipal > 0) {
      lines.push({
        key: "principal-general",
        transactionType: principalType,
        fund: "general",
        fundDirection: 1,
        amount: principalAllocation.generalPrincipal
      });
    }
    if (principalAllocation.interestPrincipal > 0) {
      lines.push({
        key: "principal-interest",
        transactionType: principalType,
        fund: "interest",
        fundDirection: 1,
        amount: principalAllocation.interestPrincipal
      });
    }
  } else if (transaction.type === "loan-payment") {
    if (allocation.interest > 0) {
      lines.push({
        key: "interest",
        transactionType: "interest_payment",
        fund: "interest",
        fundDirection: 1,
        amount: allocation.interest
      });
    }
    if (allocation.generalPrincipal > 0) {
      lines.push({
        key: "principal-general",
        transactionType: principalType,
        fund: "general",
        fundDirection: 1,
        amount: allocation.generalPrincipal
      });
    }
    if (allocation.interestPrincipal > 0) {
      lines.push({
        key: "principal-interest",
        transactionType: principalType,
        fund: "interest",
        fundDirection: 1,
        amount: allocation.interestPrincipal
      });
    }
  } else {
    throw new Error(`Unsupported payment type: ${transaction.type}`);
  }

  if (!lines.length) {
    throw new Error(`Payment ${transaction.id} has no payable loan balance.`);
  }
  return lines;
}

function persistenceData(data) {
  return {
    ...data,
    transactions: data.transactions.map((transaction) => ({
      ...transaction,
      ledgerLines: transaction.ledgerLines ||
        ledgerLinesForTransaction(transaction, data)
    }))
  };
}

function mergePendingChanges(localData, baselineData, remoteData) {
  const mergeRows = (key) => {
    const baseline = new Map(
      baselineData[key].map((record) => [record.id, record])
    );
    const localChanges = new Map(
      localData[key]
        .filter((record) =>
          !baseline.has(record.id) ||
          JSON.stringify(record) !== JSON.stringify(baseline.get(record.id))
        )
        .map((record) => [record.id, record])
    );
    const remoteIds = new Set(remoteData[key].map((record) => record.id));
    const merged = remoteData[key].map(
      (record) => localChanges.get(record.id) || record
    );

    localChanges.forEach((record, id) => {
      if (!remoteIds.has(id)) merged.push(record);
    });
    return merged;
  };

  return {
    members: mergeRows("members"),
    externalBorrowers: mergeRows("externalBorrowers"),
    loans: mergeRows("loans"),
    transactions: mergeRows("transactions")
  };
}

function AppStatusScreen({ title, message, error, onRetry }) {
  return (
    <div className="auth-screen" role={error ? "alert" : "status"} aria-live="polite">
      <div className="auth-card">
        <strong>{title}</strong>
        {message && <span>{message}</span>}
        {error && <div className="auth-message">{error}</div>}
        {onRetry && (
          <button className="btn btn-primary" type="button" onClick={onRetry}>
            Retry
          </button>
        )}
      </div>
    </div>
  );
}

export default function App() {
  const [data, setData] = useState(() =>
    supabaseConfigured ? emptyData() : loadData()
  );
  const [page, setPage] = useState("Dashboard");
  const [month, setMonth] = useState("January");
  const [year, setYear] = useState(YEAR);
  const [search, setSearch] = useState("");
  const [modal, setModal] = useState(null);
  const [toast, setToast] = useState("");
  const backendConfigured = supabaseConfigured;
  const [providerState, setProviderState] = useState({
    authStatus: backendConfigured ? "loading" : "unconfigured",
    currentUser: backendConfigured ? undefined : null,
    userProfile: { role: "viewer" },
    profileStatus: "idle",
    profileError: null,
    cloudStatus: "idle",
    cloudError: null
  });
  const {
    authStatus,
    currentUser,
    userProfile,
    profileStatus,
    profileError,
    cloudStatus,
    cloudError
  } = providerState;
  const cloudHydrated = cloudStatus === "ready";
  const [loginEmail, setLoginEmail] = useState("");
  const [loginPassword, setLoginPassword] = useState("");
  const [memberCode, setMemberCode] = useState("");
  const [inviteCode, setInviteCode] = useState("");
  const [memberPassword, setMemberPassword] = useState("");
  const [confirmMemberPassword, setConfirmMemberPassword] = useState("");
  const [memberResetCode, setMemberResetCode] = useState("");
  const [memberResetPassword, setMemberResetPassword] = useState("");
  const [confirmMemberResetPassword, setConfirmMemberResetPassword] = useState("");
  const [authMode, setAuthMode] = useState("email");
  const [authError, setAuthError] = useState("");
  const [credentialDisclosure, setCredentialDisclosure] = useState(null);
  const [authRetryTick, setAuthRetryTick] = useState(0);
  const [profileRetryTick, setProfileRetryTick] = useState(0);
  const [cloudRetryTick, setCloudRetryTick] = useState(0);
  const [syncRetryTick, setSyncRetryTick] = useState(0);
  const dataRef = useRef(data);
  const lastCloudDataRef = useRef(null);
  const lastSavedDataRef = useRef(null);
  const cloudRevisionRef = useRef(null);
  const lastAuthUserIdRef = useRef(null);

  useEffect(() => {
    dataRef.current = data;
  }, [data]);

  useEffect(() => {
    if (
      backendConfigured &&
      (profileStatus !== "ready" ||
        !["admin", "treasurer"].includes(userProfile.role))
    ) {
      return;
    }

    const currentJson = JSON.stringify(data);
    try {
      localStorage.setItem(STORAGE_KEY, currentJson);

      if (
        backendConfigured &&
        cloudHydrated &&
        currentJson !== lastCloudDataRef.current
      ) {
        localStorage.setItem(PENDING_SYNC_KEY, "true");
      }
    } catch (error) {
      notify(`Local save failed: ${error.message}. Export a backup immediately.`);
    }
  }, [data, backendConfigured, cloudHydrated, profileStatus, userProfile.role]);

  useEffect(() => {
    if (!backendConfigured) return undefined;

    try {
      return subscribeToAuth(
        (user) => {
          const nextUser = user ?? null;
          if (lastAuthUserIdRef.current !== nextUser?.id) {
            lastAuthUserIdRef.current = nextUser?.id ?? null;
            lastCloudDataRef.current = null;
            lastSavedDataRef.current = null;
            cloudRevisionRef.current = null;
          }
          setAuthError("");
          setProviderState((previous) => {
            if (
              previous.authStatus === "ready" &&
              previous.currentUser?.id === nextUser?.id
            ) {
              return { ...previous, currentUser: nextUser };
            }
            return {
              authStatus: "ready",
              currentUser: nextUser,
              userProfile: nextUser
                ? { role: "viewer", email: nextUser.email }
                : { role: "viewer" },
              profileStatus: nextUser ? "loading" : "idle",
              profileError: null,
              cloudStatus: nextUser ? "loading" : "idle",
              cloudError: null
            };
          });
        },
        (error) => {
          setAuthError(`Could not restore the Supabase session: ${error.message}`);
          setProviderState((previous) => ({
            ...previous,
            authStatus: "error",
            currentUser: null,
            profileStatus: "idle",
            profileError: null,
            cloudStatus: "idle",
            cloudError: null
          }));
        }
      );
    } catch (error) {
      setAuthError(`Could not initialize Supabase authentication: ${error.message}`);
      setProviderState((previous) => ({
        ...previous,
        authStatus: "error",
        currentUser: null
      }));
      return undefined;
    }
  }, [backendConfigured, authRetryTick]);

  useEffect(() => {
    if (
      !backendConfigured ||
      authStatus !== "ready" ||
      !currentUser ||
      profileStatus !== "loading"
    ) {
      return undefined;
    }

    let active = true;
    const userId = currentUser.id;

    Promise.resolve()
      .then(() => getUserProfile(currentUser))
      .then((profile) => {
        if (!active) return;
        setProviderState((previous) =>
          previous.currentUser?.id === userId
            ? {
                ...previous,
                userProfile: profile,
                profileStatus: "ready",
                profileError: null
              }
            : previous
        );
      })
      .catch((error) => {
        if (!active) return;
        setProviderState((previous) =>
          previous.currentUser?.id === userId
            ? { ...previous, profileStatus: "error", profileError: error }
            : previous
        );
        notify(`Could not load user permissions: ${error.message}`);
      });

    return () => {
      active = false;
    };
  }, [backendConfigured, authStatus, currentUser, profileStatus, profileRetryTick]);

  useEffect(() => {
    if (
      !backendConfigured ||
      authStatus !== "ready" ||
      !currentUser ||
      profileStatus !== "ready"
    ) {
      return undefined;
    }

    let active = true;
    const userId = currentUser.id;
    setProviderState((previous) =>
      previous.currentUser?.id === userId
        ? { ...previous, cloudStatus: "loading", cloudError: null }
        : previous
    );

    try {
      const unsubscribe = subscribeToCommunityData(
        (remoteData) => {
          if (!active) return;
          if (remoteData) {
            cloudRevisionRef.current = Number(remoteData.syncRevision);
            const cloudData = {
              members: Array.isArray(remoteData.members)
                ? remoteData.members
                : emptyData().members,
              externalBorrowers: Array.isArray(remoteData.externalBorrowers)
                ? remoteData.externalBorrowers
                : [],
              loans: Array.isArray(remoteData.loans) ? remoteData.loans : [],
              transactions: Array.isArray(remoteData.transactions)
                ? remoteData.transactions
                : [],
              monthlySavings: Array.isArray(remoteData.monthlySavings)
                ? remoteData.monthlySavings
                : [],
              ledgerHistory: Array.isArray(remoteData.ledgerHistory)
                ? remoteData.ledgerHistory
                : []
            };
            const remoteJson = JSON.stringify(cloudData);
            let nextData = cloudData;
            let hasPendingChanges = false;
            const canUseLocalCache = ["admin", "treasurer"].includes(userProfile.role);
            if (canUseLocalCache) {
              try {
                hasPendingChanges =
                  localStorage.getItem(PENDING_SYNC_KEY) === "true";
              } catch (error) {
                notify(`Could not read pending cloud state: ${error.message}`);
              }
              if (hasPendingChanges && lastCloudDataRef.current) {
                try {
                  const baselineData = JSON.parse(lastCloudDataRef.current);
                  nextData = {
                    ...cloudData,
                    ...mergePendingChanges(loadData(), baselineData, cloudData),
                    monthlySavings: cloudData.monthlySavings,
                    ledgerHistory: cloudData.ledgerHistory
                  };
                } catch (error) {
                  notify(`Could not merge pending cloud changes: ${error.message}`);
                  nextData = cloudData;
                }
              } else if (hasPendingChanges) {
                nextData = {
                  ...cloudData,
                  ...mergePendingChanges(loadData(), emptyData(), cloudData),
                  monthlySavings: cloudData.monthlySavings,
                  ledgerHistory: cloudData.ledgerHistory
                };
              }
            }
            lastCloudDataRef.current = remoteJson;
            if (JSON.stringify(dataRef.current) !== JSON.stringify(nextData)) {
              dataRef.current = nextData;
              setData(nextData);
            }
            if (canUseLocalCache) {
              try {
                if (JSON.stringify(nextData) === remoteJson) {
                  localStorage.removeItem(PENDING_SYNC_KEY);
                } else {
                  localStorage.setItem(PENDING_SYNC_KEY, "true");
                }
              } catch (error) {
                notify(`Could not update pending cloud state: ${error.message}`);
              }
            }
          } else {
            lastCloudDataRef.current = JSON.stringify(dataRef.current);
            cloudRevisionRef.current = 0;
            if (["admin", "treasurer"].includes(userProfile.role)) {
              try {
                localStorage.removeItem(PENDING_SYNC_KEY);
              } catch (error) {
                notify(`Could not clear pending sync state: ${error.message}`);
              }
            }
          }
          setProviderState((previous) =>
            previous.currentUser?.id === userId
              ? { ...previous, cloudStatus: "ready", cloudError: null }
              : previous
          );
        },
        (error, context) => {
          if (!active) return;
          if (context?.source === "initial") {
            setProviderState((previous) =>
              previous.currentUser?.id === userId
                ? { ...previous, cloudStatus: "error", cloudError: error }
                : previous
            );
            return;
          }
          notify(`Realtime sync error: ${error.message}`);
        }
      );

      return () => {
        active = false;
        unsubscribe();
      };
    } catch (error) {
      setProviderState((previous) =>
        previous.currentUser?.id === userId
          ? { ...previous, cloudStatus: "error", cloudError: error }
          : previous
      );
      return () => {
        active = false;
      };
    }
  }, [
    backendConfigured,
    authStatus,
    currentUser,
    profileStatus,
    userProfile.role,
    cloudRetryTick
  ]);

  useEffect(() => {
    if (!backendConfigured || !currentUser || !cloudHydrated) return;
    if (!["admin", "treasurer"].includes(userProfile.role)) return;

    let hasPendingChanges;
    try {
      hasPendingChanges = localStorage.getItem(PENDING_SYNC_KEY) === "true";
    } catch (error) {
      notify(`Could not read pending cloud state: ${error.message}`);
      return undefined;
    }

    if (!hasPendingChanges) return;

    const currentJson = JSON.stringify(data);

    if (currentJson === lastCloudDataRef.current) {
      try {
        localStorage.removeItem(PENDING_SYNC_KEY);
      } catch (error) {
        notify(`Could not clear pending sync state: ${error.message}`);
      }
      return;
    }

    if (currentJson === lastSavedDataRef.current) return;

    const expectedRevision = cloudRevisionRef.current;
    if (!Number.isInteger(expectedRevision)) {
      notify("Cloud revision is unavailable. Retry loading Supabase before saving.");
      return;
    }

    let cancelled = false;

    saveCommunityData(persistenceData(data), expectedRevision)
      .then((result) => {
        if (cancelled) return;

        const nextRevision = Number(result?.revision);
        if (!Number.isInteger(nextRevision)) {
          notify("Cloud sync returned no valid revision. Refreshing before retry.");
          setCloudRetryTick((value) => value + 1);
          return;
        }

        cloudRevisionRef.current = nextRevision;
        lastSavedDataRef.current = currentJson;
        lastCloudDataRef.current = currentJson;
        try {
          localStorage.removeItem(PENDING_SYNC_KEY);
        } catch (error) {
          notify(`Cloud synced, but pending state could not be cleared: ${error.message}`);
        }
        notify("Saved on this PC and synced to cloud.");
      })
      .catch((error) => {
        if (!cancelled) {
          if (
            error.code === "40001" ||
            error.message?.includes("STALE_COMMUNITY_REVISION")
          ) {
            notify("Cloud data changed in another session. Refreshing before retry.");
            setCloudRetryTick((value) => value + 1);
          } else {
            notify(`Saved on this PC. Cloud sync pending: ${error.message}`);
          }
        }
      });

    return () => {
      cancelled = true;
    };
  }, [data, backendConfigured, currentUser, cloudHydrated, userProfile.role, syncRetryTick]);

  useEffect(() => {
    if (!backendConfigured) return;

    const retry = () => setSyncRetryTick((value) => value + 1);
    window.addEventListener("online", retry);
    window.addEventListener("focus", retry);
    const interval = window.setInterval(retry, 6 * 60 * 60 * 1000);

    return () => {
      window.removeEventListener("online", retry);
      window.removeEventListener("focus", retry);
      window.clearInterval(interval);
    };
  }, [backendConfigured]);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(""), 2500);
    return () => clearTimeout(timer);
  }, [toast]);

  const activeTransactions = data.transactions.filter(
    (t) => t.status !== "cancelled"
  );

  const memberName = (id) =>
    data.members.find((m) => m.id === id)?.name ||
    data.externalBorrowers.find((borrower) => borrower.id === id)?.name ||
    "Unknown member";

    const memberLoans = (memberId) =>
    data.loans.filter(
      (l) => l.memberId === memberId && l.status === "active"
    );

  const loanPosition = (loan, targetMonth = month) =>
    getLoanPosition(loan, data.transactions, targetMonth);

  const regularTransactions = (memberId, targetMonth = month) =>
    activeTransactions.filter(
      (t) =>
        t.memberId === memberId &&
        t.month === targetMonth &&
        t.type === "regular"
    );

  const regularTotal = (memberId, targetMonth = month) =>
    regularTransactions(memberId, targetMonth).reduce(
      (sum, t) => sum + Number(t.amount || 0),
      0
    );

  const isRegularPaid = (memberId, targetMonth = month) =>
    regularTotal(memberId, targetMonth) > 0;

  const monthTransactions = activeTransactions.filter(
    (t) => t.month === month
  );
// The two cash ledgers remain separate even though both fund loan disbursements.
  const fundLedgers = calculateFundLedgers(data, month);
  const monthlyFundRows = fundLedgers.generalRows;
  const interestFundRows = fundLedgers.interestRows;
  const currentAvailableFund = fundLedgers.generalBalance;
  const smallLoanInterestFund = fundLedgers.interestBalance;
  const availableLoanFund = Math.max(
    0,
    currentAvailableFund + smallLoanInterestFund
  );

  const totalRegular = monthTransactions
    .filter((t) => t.type === "regular")
    .reduce((sum, t) => sum + Number(t.amount || 0), 0);

  const totalInterestCollected = monthTransactions.reduce(
    (sum, t) => sum + Number(fundLedgers.allocations[t.id]?.interest || 0),
    0
  );

  const activeLoans = data.loans.filter((l) => l.status === "active");

  const principalOutstanding = activeLoans.reduce(
    (sum, l) => sum + loanPosition(l).principal,
    0
  );

  const interestOutstanding = activeLoans.reduce(
    (sum, l) => sum + loanPosition(l).interest,
    0
  );

  const paidMembers = data.members.filter(
    (m) => isRegularPaid(m.id)
  ).length;

  const borrowerSummary = [...data.members, ...data.externalBorrowers].map((member) => {
    const loans = memberLoans(member.id);
    const positions = loans.map((loan) => ({
      loan,
      position: loanPosition(loan)
    }));

    const totalBorrowed = loans.reduce(
      (sum, l) => sum + Number(l.amount || 0),
      0
    );

    const principalRemaining = positions.reduce(
      (sum, p) => sum + p.position.principal,
      0
    );

    const interestRemaining = positions.reduce(
      (sum, p) => sum + p.position.interest,
      0
    );

    return {
      member,
      loans,
      totalBorrowed,
      principalRemaining,
      principalRepaid: Math.max(0, totalBorrowed - principalRemaining),
      interestRemaining
    };
  });

  const memberSummary = borrowerSummary.filter(
    (item) => !item.member.id.startsWith("EXT")
  );
  const pendingInterestMembers = borrowerSummary
    .filter((m) => m.interestRemaining > 0)
    .sort((a, b) => b.interestRemaining - a.interestRemaining);
  const canEdit = ["admin", "treasurer"].includes(userProfile.role);
  const isAdmin = userProfile.role === "admin";

  async function handleLogin(event) {
    event.preventDefault();
    setAuthError("");
    try {
      await loginWithEmail(loginEmail, loginPassword);
    } catch (error) {
      setAuthError(error.message);
    }
  }

  async function handleMemberLogin(event) {
    event.preventDefault();
    setAuthError("");
    try {
      await loginWithMemberId(memberCode, memberPassword);
    } catch (error) {
      setAuthError(error.message);
    }
  }

  async function handleMemberRegistration(event) {
    event.preventDefault();
    setAuthError("");
    if (memberPassword.length < 8) {
      setAuthError("Create a password with at least 8 characters.");
      return;
    }
    if (memberPassword !== confirmMemberPassword) {
      setAuthError("The passwords do not match.");
      return;
    }

    try {
      await registerMember(memberCode, inviteCode, memberPassword);
      setMemberPassword("");
      setConfirmMemberPassword("");
      setInviteCode("");
      setAuthMode("member");
      setAuthError("Registration complete. Sign in with your Member ID and password.");
    } catch (error) {
      setAuthError(error.message);
    }
  }

  async function handlePasswordReset() {
    if (!loginEmail) {
      setAuthError("Enter your email address first.");
      return;
    }
    try {
      await resetPassword(loginEmail);
      setAuthError("Password reset email sent.");
    } catch (error) {
      setAuthError(error.message);
    }
  }

  async function handleCreateMemberInvite(code) {
    try {
      const result = await createMemberInvite(code);
      setCredentialDisclosure({
        title: `Registration invite for ${code}`,
        description: "Share this one-time code privately. It expires in 24 hours and is shown only once.",
        value: result.inviteCode,
        label: "Invitation code"
      });
    } catch (error) {
      notify(error.message);
    }
  }

  async function handleCreateMemberPasswordResetCode(code) {
    try {
      const result = await createMemberPasswordResetCode(code);
      setCredentialDisclosure({
        title: `Password reset code for ${code}`,
        description: "Share this one-time code privately. The member will use it to choose a new password. It expires in 24 hours.",
        value: result.resetCode,
        label: "Reset code"
      });
    } catch (error) {
      notify(error.message);
    }
  }

  async function handleMemberPasswordResetSubmit(event) {
    event.preventDefault();
    setAuthError("");
    if (memberResetPassword.length < 8) {
      setAuthError("Create a password with at least 8 characters.");
      return;
    }
    if (memberResetPassword !== confirmMemberResetPassword) {
      setAuthError("The passwords do not match.");
      return;
    }

    try {
      const result = await submitMemberPasswordReset(
        memberCode,
        memberResetCode,
        memberResetPassword
      );
      setMemberResetCode("");
      setMemberResetPassword("");
      setConfirmMemberResetPassword("");
      setMemberPassword("");
      setAuthMode("member");
      setAuthError(result.auditWarning
        ? "Password updated, but the audit status could not be finalized. Contact your Admin."
        : "Password updated. Sign in with your new password.");
    } catch (error) {
      setAuthError(error.message);
    }
  }

  async function copyCredential() {
    try {
      await navigator.clipboard.writeText(credentialDisclosure.value);
      notify("Copied. Share it privately and close this dialog.");
    } catch (error) {
      notify(`Could not copy the code: ${error.message}`);
    }
  }

  function notify(message) {
    setToast(message);
  }

  function updateData(updater) {
    const nextData = updater(dataRef.current);
    dataRef.current = nextData;
    setData(nextData);
  }

  function addTransaction(transaction) {
    if (!canEdit) {
      notify("Viewer accounts cannot record transactions.");
      return false;
    }
    if (
      transaction.type === "regular" &&
      dataRef.current.externalBorrowers.some(
        (borrower) => borrower.id === transaction.memberId
      )
    ) {
      notify("External borrowers cannot record regular savings.");
      return false;
    }
    const idempotencyKey = transaction.idempotencyKey || createUUID();
    if (dataRef.current.transactions.some(
      (item) => item.idempotencyKey === idempotencyKey
    )) {
      notify("This payment was already submitted.");
      return false;
    }

    const record = {
      id: transaction.id || createUUID(),
      date: transaction.date,
      status: "active",
      idempotencyKey,
      ...transaction
    };

    const nextData = {
      ...dataRef.current,
      transactions: [...dataRef.current.transactions, record]
    };
    record.ledgerLines = ledgerLinesForTransaction(record, nextData);
    updateData(() => nextData);

    setModal(null);
    notify("Payment recorded. Syncing to Supabase.");
    return true;
  }

  function cancelTransaction(transaction) {
    if (!canEdit) {
      notify("Viewer accounts cannot cancel transactions.");
      return false;
    }
    if (!window.confirm(
      `Cancel payment of ${money(transaction.amount)}? This will reverse the transaction.`
    )) return false;

    updateData((prev) => ({
      ...prev,
      transactions: prev.transactions.map((t) =>
        t.id === transaction.id && t.status !== "cancelled"
          ? { ...t, status: "cancelled", cancelledAt: new Date().toISOString() }
          : t
      )
    }));

    notify("Payment cancelled. Reversal syncing to Supabase.");
    return true;
  }

  function undoTransactionCancellation(transaction) {
    if (!canEdit) {
      notify("Viewer accounts cannot restore transactions.");
      return false;
    }
    if (transaction.status !== "cancelled") return false;
    if (!window.confirm(
      `Restore payment of ${money(transaction.amount)}? This will add a compensating ledger entry.`
    )) return false;

    updateData((prev) => ({
      ...prev,
      transactions: prev.transactions.map((t) =>
        t.id === transaction.id
          ? { ...t, status: "active", cancelledAt: null }
          : t
      )
    }));
    notify("Payment restored. Compensating entry syncing to Supabase.");
    return true;
  }

  function createLoan(values) {
    if (!canEdit) {
      notify("Viewer accounts cannot create loans.");
      return;
    }
    const amount = Number(values.amount);

    const borrowerType = values.borrowerType === "external"
      ? "external"
      : "member";
    const borrowerOptions = borrowerType === "external"
      ? data.externalBorrowers
      : data.members;
    if (
      !borrowerOptions.some((borrower) => borrower.id === values.memberId) ||
      !Number.isFinite(amount) ||
      amount <= 0
    ) {
      alert("Select a borrower and enter a valid loan amount.");
      return;
    }

    const fundsAtIssue = calculateFundLedgers(data, values.startMonth);
    const allocation = calculateLoanFundAllocation(
      amount,
      fundsAtIssue.generalBalance,
      fundsAtIssue.interestBalance
    );
    if (allocation.unfundedAmount > 0) {
      alert(
        `Only ${money(allocation.availableTotal)} is available across both funds for ${values.startMonth}. Loan cannot be disbursed.`
      );
      return;
    }

    const allocationConfirmed = window.confirm(
      `Confirm ${values.kind === "small" ? "Small Amount" : "Normal"} Loan of ${money(amount)}?\n\n` +
      `General Fund used: ${money(allocation.generalFundUsed)}\n` +
      `Interest Fund used: ${money(allocation.interestFundUsed)}\n` +
      `Available combined fund: ${money(allocation.availableTotal)}`
    );
    if (!allocationConfirmed) {
      return;
    }

    const loan = {
      id: `LN-${Date.now().toString().slice(-7)}`,
      memberId: values.memberId,
      borrowerType,
      amount,
      generalFundUsed: allocation.generalFundUsed,
      interestFundUsed: allocation.interestFundUsed,
      loanDate: `${year}-${String(monthIndex(values.startMonth) + 1).padStart(2, "0")}-01`,
      startYear: year,
      rate: Number(values.rate),
      startMonth: values.startMonth,
      kind: values.kind,
      status: "active",
      createdAt: new Date().toISOString(),
      note: values.note || "",
      guarantor: values.guarantor || "",
      purpose: values.purpose || "",
      dueDate: values.dueDate || ""
    };

    updateData((prev) => ({
      ...prev,
      loans: [...prev.loans, loan]
    }));

    setModal(null);
    notify("Loan created successfully.");
  }

  function cancelLoan(loan) {
    if (!canEdit) {
      notify("Viewer accounts cannot cancel loans.");
      return;
    }
    const hasPayments = dataRef.current.transactions.some(
      (t) => t.loanId === loan.id && t.status !== "cancelled"
    );

    if (hasPayments) {
      alert("Cancel or reverse this loan's active payments before cancelling the loan.");
      return;
    }

    if (!window.confirm(`Cancel loan ${loan.id}?`)) return;

    updateData((prev) => ({
      ...prev,
      loans: prev.loans.map((l) =>
        l.id === loan.id
? { ...l, status: "cancelled" }
: l
      )
    }));

    notify("Loan cancelled.");
  }

  function forecloseLoan(loan) {
    if (!canEdit) {
      notify("Viewer accounts cannot foreclose loans.");
      return;
    }
    const position = loanPosition(loan);
    const payoff = position.principal + position.interest;

    if (payoff <= 0) {
      updateData((prev) => ({
        ...prev,
        loans: prev.loans.map((l) =>
          l.id === loan.id ? { ...l, status: "closed" } : l
        )
      }));
      notify("Loan closed.");
      return;
    }

    if (!window.confirm(
`Foreclose ${loan.id} for ${money(payoff)}?`
)) return;

    const date = `${year}-${String(monthIndex(month) + 1).padStart(2, "0")}-01`;

    const record = {
      id: createUUID(),
      memberId: loan.memberId,
      loanId: loan.id,
      type: "loan-payment",
      amount: payoff,
      date,
      month,
      note: "Loan foreclosure payoff",
      status: "active",
      idempotencyKey: createUUID()
    };

    const nextData = {
      ...dataRef.current,
      transactions: [...dataRef.current.transactions, record],
      loans: dataRef.current.loans.map((l) =>
        l.id === loan.id ? { ...l, status: "closed" } : l
      )
    };
    record.ledgerLines = ledgerLinesForTransaction(record, nextData);
    updateData(() => nextData);

    notify("Loan foreclosed successfully.");
  }

    function toggleRegular(memberId, checked) {
    if (!canEdit) {
      notify("Viewer accounts cannot change monthly savings.");
      return;
    }
    if (checked) {
      const date = `${year}-${String(monthIndex(month) + 1).padStart(2, "0")}-01`;
      if (dataRef.current.transactions.some((transaction) =>
        transaction.memberId === memberId &&
        transaction.month === month &&
        transaction.type === "regular" &&
        transaction.status !== "cancelled" &&
        transaction.note === "Monthly regular savings"
      )) return;

      addTransaction({
        memberId,
        loanId: null,
        type: "regular",
        amount: 1000,
        date,
        month,
        note: "Monthly regular savings",
        idempotencyKey: createUUID()
      });
      return;
    }

    const transactions = regularTransactions(memberId);

    if (!transactions.length) return;

    if (!window.confirm(
      `Cancel all regular savings payments for ${memberName(memberId)} in ${month}?`
    )) return;

    updateData((prev) => ({
      ...prev,
      transactions: prev.transactions.map((t) =>
        t.memberId === memberId &&
        t.month === month &&
        t.type === "regular" &&
        t.status !== "cancelled"
          ? {               ...t,               status: "cancelled",               cancelledAt: new Date().toISOString()             }
          : t
      )
    }));

    notify("Regular savings reversed.");
  }

  function saveMember(values) {
    if (!canEdit) {
      notify("Viewer accounts cannot edit members.");
      return;
    }
    updateData((prev) => ({
      ...prev,
      members: prev.members.map((m) =>
        m.id === values.id ? { ...m, ...values } : m
      )
    }));

    setModal(null);
    notify("Member updated.");
  }

  async function addMember(values) {
    if (!isAdmin) {
      throw new Error("Only administrators can add members.");
    }

    const result = await createCommunityMember(values);
    cloudRevisionRef.current = result.revision;
    updateData((prev) => ({
      ...prev,
      members: prev.members.some((member) => member.id === result.member.id)
        ? prev.members
        : [...prev.members, result.member]
    }));
    setModal(null);
    notify(`Member ${result.member.id} added.`);
  }

  async function addExternalBorrower(values) {
    if (!isAdmin) {
      throw new Error("Only administrators can add external borrowers.");
    }

    const result = await createExternalBorrower(values);
    cloudRevisionRef.current = result.revision;
    updateData((prev) => ({
      ...prev,
      externalBorrowers: prev.externalBorrowers.some(
        (borrower) => borrower.id === result.borrower.id
      )
        ? prev.externalBorrowers
        : [...prev.externalBorrowers, result.borrower]
    }));
    setModal(null);
    notify(`External borrower ${result.borrower.id} added.`);
  }

  function resetAllData() {
    if (!isAdmin) {
      notify("Only administrators can reset all data.");
      return;
    }
    const firstConfirm = window.confirm(
      "WARNING: This will cancel active loans and payments. No member or financial record will be deleted. Continue?"
    );

    if (!firstConfirm) return;

    const secondConfirm = window.confirm(
      "Are you sure? Cancelled payments can be restored from Transactions. Export a backup before proceeding."
    );

    if (!secondConfirm) return;

    const now = new Date().toISOString();
    updateData((prev) => ({
      ...prev,
      loans: prev.loans.map((loan) =>
        loan.status === "cancelled" ? loan : { ...loan, status: "cancelled" }
      ),
      transactions: prev.transactions.map((transaction) =>
        transaction.status === "cancelled"
          ? transaction
          : { ...transaction, status: "cancelled", cancelledAt: now }
      )
    }));
    setPage("Dashboard");
    setMonth("January");
    setSearch("");
    setModal(null);

    notify("Active records were cancelled. All member and financial records were retained.");
  }

  function exportExcel() {
    const wb = XLSX.utils.book_new();

    const memberRows = memberSummary.map((item) => ({
      "Member ID": item.member.id,
      Name: item.member.name,
      Phone: item.member.phone || "",
      "Loan Taken": item.totalBorrowed,
      "Principal Repaid": item.principalRepaid,
      "Principal Remaining": item.principalRemaining,
      "Interest Pending": item.interestRemaining,
      "Regular Savings This Month": regularTotal(item.member.id)
    }));

    const externalBorrowerRows = borrowerSummary
      .filter((item) => item.member.id.startsWith("EXT"))
      .map((item) => ({
        "Borrower ID": item.member.id,
        Name: item.member.name,
        Phone: item.member.phone || "",
        "Loan Taken": item.totalBorrowed,
        "Principal Repaid": item.principalRepaid,
        "Principal Remaining": item.principalRemaining,
        "Interest Pending": item.interestRemaining
      }));

    const loanRows = data.loans.map((loan) => {
      const pos = loanPosition(loan);
      return {
        "Loan ID": loan.id,
        Borrower: memberName(loan.memberId),
        Type: loan.kind,
        "Original Loan": loan.amount,
        "General Fund Used": getLoanFundAllocation(loan).generalFundUsed,
        "Interest Fund Used": getLoanFundAllocation(loan).interestFundUsed,
        "Interest Rate": loan.rate,
        "Issue Month": loan.startMonth,
        "Principal Remaining": pos.principal,
        "Interest Pending": pos.interest,
        Status: loan.status
      };
    });

    const transactionRows = data.transactions.map((t) => ({
      Date: t.date,
      Month: t.month,
      "Transaction ID": t.id,
      Borrower: memberName(t.memberId),
      Type: t.type,
      Amount: t.amount,
      "Loan ID": t.loanId || "",
      Status: t.status,
      Note: t.note || ""
    }));

    const generalFundRows = monthlyFundRows.map(row => ({
      Month: row.month,       "Opening Balance": row.opening,       "Savings Received": row.savings,
      "Principal Repaid to General Fund": row.repayments,       "Total Cash Received": row.totalReceived,
      "Loans Disbursed from General Fund": row.disbursed,       "Closing Balance": row.closing
    }));
    const interestFundExportRows = interestFundRows.map(row => ({
      Month: row.month,       "Opening Interest Fund": row.opening,
      "Interest Actually Collected": row.interestCollected,
      "Principal Repaid to Interest Fund": row.principalRecovered,
      "Total Cash Added": row.receipts,
      "Loans Disbursed from Interest Fund": row.disbursed,       "Closing Interest Fund": row.closing
    }));

    XLSX.utils.book_append_sheet(      wb, XLSX.utils.json_to_sheet(memberRows), "Members"    );
    if (externalBorrowerRows.length) {
      XLSX.utils.book_append_sheet(
        wb,
        XLSX.utils.json_to_sheet(externalBorrowerRows),
        "External Borrowers"
      );
    }
    XLSX.utils.book_append_sheet(      wb, XLSX.utils.json_to_sheet(loanRows), "Loans"    );
    XLSX.utils.book_append_sheet(      wb, XLSX.utils.json_to_sheet(transactionRows), "Transactions"    );
    XLSX.utils.book_append_sheet(      wb, XLSX.utils.json_to_sheet(generalFundRows), "General Fund"    );
    XLSX.utils.book_append_sheet(      wb, XLSX.utils.json_to_sheet(interestFundExportRows), "Interest Fund"    );

    XLSX.writeFile(wb, `Community-Saving-${year}-${month}.xlsx`);
  }

  function exportJsonBackup() {
    const backup = {
      format: "community-saving-backup",
      version: 1,
      exportedAt: new Date().toISOString(),
      data
    };
    const blob = new Blob([JSON.stringify(backup, null, 2)], {
      type: "application/json"
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `Community-Saving-Backup-${new Date().toISOString().slice(0, 10)}.json`;
    link.click();
    URL.revokeObjectURL(url);
  }

  function importJsonBackup(event) {
    if (!isAdmin) {
      notify("Only administrators can restore backups.");
      event.target.value = "";
      return;
    }
    const file = event.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const backup = JSON.parse(String(reader.result));
        if (          backup.format !== "community-saving-backup" ||           !backup.data        ) {
          throw new Error("This is not a Community Saving backup file.");
        }
        if (          !Array.isArray(backup.data.members) ||
          !Array.isArray(backup.data.loans) ||
          !Array.isArray(backup.data.transactions)        ) {
          throw new Error("The backup contains invalid data.");
        }
        if (!window.confirm(
          "Merge this backup with current records? Existing records will not be deleted."
        )) return;
        const mergeById = (current, restored) => {
          const records = new Map(current.map((record) => [record.id, record]));
          restored.forEach((record) => records.set(record.id, record));
          return [...records.values()];
        };
        updateData((current) => ({
          members: mergeById(current.members, backup.data.members),
          externalBorrowers: mergeById(
            current.externalBorrowers,
            backup.data.externalBorrowers || []
          ),
          loans: mergeById(current.loans, backup.data.loans),
          transactions: mergeById(current.transactions, backup.data.transactions)
        }));
        notify("Backup merged. Existing records were retained.");
      } catch (error) {
        notify(error.message);
      } finally {
        event.target.value = "";
      }
    };
    reader.readAsText(file);
  }

  const filteredMembers = data.members.filter((m) =>
    `${m.name} ${m.id} ${m.phone || ""}`
      .toLowerCase()
      .includes(search.toLowerCase())
  );
  const authMessageSuccess =
    authError.startsWith("Registration complete") ||
    authError.startsWith("Password updated");

    if (!backendConfigured) {
      return (
        <div className="auth-screen">
          <div className="auth-card">
            <strong>Supabase is not configured.</strong>
            <span>Set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY in .env.local, then restart the app.</span>
          </div>
        </div>
      );
    }

    if (authStatus === "loading") {
      return (
        <AppStatusScreen
          title="Checking secure session..."
          message="Connecting to Supabase authentication."
        />
      );
    }

    if (authStatus === "error") {
      return (
        <AppStatusScreen
          title="Could not restore your session"
          message="Check your connection, then retry."
          error={authError}
          onRetry={() => {
            setAuthError("");
            setProviderState((previous) => ({
              ...previous,
              authStatus: "loading"
            }));
            setAuthRetryTick((value) => value + 1);
          }}
        />
      );
  }

  if (!currentUser) {
    return (
      <div className="auth-screen">
        <div className="auth-card">
          <div className="brand auth-brand">
            <div className="brand-icon">CS</div>
            <div>
              <strong>Community Saving</strong>
              <span>
                {authMode === "email"
                  ? "Admin and Treasurer sign in"
                  : authMode === "member"
                    ? "Member sign in"
                    : authMode === "register"
                      ? "Member registration"
                      : "Set a new password"}
              </span>
            </div>
          </div>

          {authMode === "email" && (
            <form className="auth-form" onSubmit={handleLogin}>
              <label className="field">
                <span>Email</span>
                <input
                  type="email"
                  autoComplete="username"
                  required
                  value={loginEmail}
                  onChange={(event) => setLoginEmail(event.target.value)}
                />
              </label>
              <label className="field">
                <span>Password</span>
                <input
                  type="password"
                  autoComplete="current-password"
                  required
                  value={loginPassword}
                  onChange={(event) => setLoginPassword(event.target.value)}
                />
              </label>
              {authError && (
                <div className={`auth-message ${authMessageSuccess ? "success" : ""}`}>
                  {authError}
                </div>
              )}
              <button className="btn btn-primary" type="submit">Sign in</button>
              <button className="text-button" type="button" onClick={handlePasswordReset}>
                Forgot password?
              </button>
              <button className="text-button" type="button" onClick={() => {
                setAuthError("");
                setAuthMode("member");
              }}>
                Member sign in
              </button>
              <button className="text-button" type="button" onClick={() => {
                setAuthError("");
                setAuthMode("register");
              }}>
                Register an existing member
              </button>
            </form>
          )}

          {authMode === "member" && (
            <form className="auth-form" onSubmit={handleMemberLogin}>
              <label className="field">
                <span>Member ID</span>
                <input
                  autoComplete="username"
                  required
                  value={memberCode}
                  onChange={(event) => setMemberCode(event.target.value.toUpperCase())}
                  placeholder="CS001"
                />
              </label>
              <label className="field">
                <span>Password</span>
                <input
                  type="password"
                  autoComplete="current-password"
                  required
                  value={memberPassword}
                  onChange={(event) => setMemberPassword(event.target.value)}
                />
              </label>
              <p className="auth-help">Please contact your Admin to reset your password.</p>
              {authError && (
                <div className={`auth-message ${authMessageSuccess ? "success" : ""}`}>
                  {authError}
                </div>
              )}
              <button className="btn btn-primary" type="submit">Sign in</button>
              <button className="text-button" type="button" onClick={() => {
                setAuthError("");
                setAuthMode("member-reset");
              }}>
                I have a password reset code
              </button>
              <button className="text-button" type="button" onClick={() => {
                setAuthError("");
                setAuthMode("register");
              }}>
                Register with an invitation code
              </button>
              <button className="text-button" type="button" onClick={() => {
                setAuthError("");
                setAuthMode("email");
              }}>
                Admin / Treasurer sign in
              </button>
            </form>
          )}

          {authMode === "member-reset" && (
            <form className="auth-form" onSubmit={handleMemberPasswordResetSubmit}>
              <label className="field">
                <span>Member ID</span>
                <input
                  required
                  value={memberCode}
                  onChange={(event) => setMemberCode(event.target.value.toUpperCase())}
                  placeholder="CS001"
                />
              </label>
              <label className="field">
                <span>Admin reset code</span>
                <input
                  required
                  autoComplete="one-time-code"
                  value={memberResetCode}
                  onChange={(event) => setMemberResetCode(event.target.value.toUpperCase())}
                />
              </label>
              <label className="field">
                <span>New password</span>
                <input
                  type="password"
                  autoComplete="new-password"
                  minLength={8}
                  required
                  value={memberResetPassword}
                  onChange={(event) => setMemberResetPassword(event.target.value)}
                />
              </label>
              <label className="field">
                <span>Confirm new password</span>
                <input
                  type="password"
                  autoComplete="new-password"
                  minLength={8}
                  required
                  value={confirmMemberResetPassword}
                  onChange={(event) => setConfirmMemberResetPassword(event.target.value)}
                />
              </label>
              {authError && (
                <div className={`auth-message ${authMessageSuccess ? "success" : ""}`}>
                  {authError}
                </div>
              )}
              <button className="btn btn-primary" type="submit">Set new password</button>
              <button className="text-button" type="button" onClick={() => {
                setAuthError("");
                setAuthMode("member");
              }}>
                Back to member sign in
              </button>
            </form>
          )}

          {authMode === "register" && (
            <form className="auth-form" onSubmit={handleMemberRegistration}>
              <label className="field">
                <span>Existing Member ID</span>
                <input
                  required
                  value={memberCode}
                  onChange={(event) => setMemberCode(event.target.value.toUpperCase())}
                  placeholder="CS001"
                />
              </label>
              <label className="field">
                <span>Admin invitation code</span>
                <input
                  required
                  autoComplete="one-time-code"
                  value={inviteCode}
                  onChange={(event) => setInviteCode(event.target.value.toUpperCase())}
                />
              </label>
              <label className="field">
                <span>Create password</span>
                <input
                  type="password"
                  autoComplete="new-password"
                  minLength={8}
                  required
                  value={memberPassword}
                  onChange={(event) => setMemberPassword(event.target.value)}
                />
              </label>
              <label className="field">
                <span>Confirm password</span>
                <input
                  type="password"
                  autoComplete="new-password"
                  minLength={8}
                  required
                  value={confirmMemberPassword}
                  onChange={(event) => setConfirmMemberPassword(event.target.value)}
                />
              </label>
              {authError && (
                <div className={`auth-message ${authMessageSuccess ? "success" : ""}`}>
                  {authError}
                </div>
              )}
              <button className="btn btn-primary" type="submit">Create account</button>
              <button className="text-button" type="button" onClick={() => {
                setAuthError("");
                setAuthMode("member");
              }}>
                Back to member sign in
              </button>
            </form>
          )}
        </div>
      </div>
    );
  }

  if (profileStatus === "loading" || profileStatus === "idle") {
    return (
      <AppStatusScreen
        title="Loading your account..."
        message="Checking your Community Saving permissions."
      />
    );
  }

  if (profileStatus === "error") {
    return (
      <AppStatusScreen
        title="Could not load your account permissions"
        message="Your records are safe. Retry after checking your Supabase profile and permissions."
        error={profileError?.message}
        onRetry={() => {
          setAuthError("");
          setProviderState((previous) => ({
            ...previous,
            profileStatus: "loading"
          }));
          setProfileRetryTick((value) => value + 1);
        }}
      />
    );
  }

  if (cloudStatus === "loading" || cloudStatus === "idle") {
    return (
      <AppStatusScreen
        title="Loading community records..."
        message="Fetching the latest members, loans, and transactions from Supabase."
      />
    );
  }

  if (cloudStatus === "error") {
    return (
      <AppStatusScreen
        title="Could not load community records"
        message="The dashboard is paused so it won't show incomplete or stale financial data."
        error={cloudError?.message}
        onRetry={() => setCloudRetryTick((value) => value + 1)}
      />
    );
  }

  if (userProfile.role === "member") {
    return (
      <MemberDashboard
        member={data.members[0]}
        data={data}
        month={month}
        year={year}
        onMonthChange={setMonth}
        onYearChange={setYear}
        onSignOut={() => {
          logoutSupabase().catch((error) =>
            notify(`Sign out failed: ${error.message}`)
          );
        }}
      />
    );
  }

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-icon">CS</div>
          <div>
            <strong>Community Saving</strong>
            <span>Management system</span>
          </div>
        </div>

        <div className="cycle-label">FINANCIAL CYCLE</div>
<div className="cycle-value">{year}–{String(year + 1).slice(-2)}</div>

        <nav className="navigation">
          {[
            ["Dashboard", "▦"],
            ["Members", "♙"],
            ["Monthly Collection", "▤"],
            ["Loans", "₹"],
            ["Small Amount Loans", "+"],
            ["Transactions", "↔"],
            ["Reports", "▥"],
          ].map(([name, icon]) => (
            <button
              key={name}
              className={`nav-item ${page === name ? "active" : ""}`}
              onClick={() => {
setPage(name);
                setSearch("");
              }}
            >
              <span>{icon}</span>
              {name}
            </button>
          ))}
        </nav>

        <div className="sidebar-bottom">
          <i className="status-dot" />
          Local records saved in this browser
        </div>
      </aside>

      <main className="main-content">
        <header className="topbar">
          <div>
            <div className="eyebrow">COMMUNITY FINANCE / 2027–28</div>
            <h1>{page}</h1>
          </div>

          <div className="top-actions">
                        <select
              value={year}
              onChange={(e) => setYear(Number(e.target.value))}
              aria-label="Financial year"
            >
              {[2025, 2026, 2027, 2028, 2029].map((option) => (
                <option key={option} value={option}>{option}–{String(option + 1).slice(-2)}</option>
              ))}
            </select>
<select value={month} onChange={(e) => setMonth(e.target.value)}>
              {MONTHS.map((m) => <option key={m}>{m}</option>)}
            </select>

            <button
              className="btn btn-primary"
              onClick={() => setModal({ type: "payment" })}
              disabled={!canEdit}
            >
              + Record payment
            </button>
{backendConfigured && (
              <button
                className="btn btn-light"
                onClick={() => {
                  logoutSupabase().catch((error) => notify(`Sign out failed: ${error.message}`));
                }}
              >
                {userProfile.role} · Sign out
              </button>
            )}
          </div>
        </header>

                  {page === "Dashboard" && (
            <>
              <div className="page-intro">
                <div>
                  <h2>Financial overview</h2>
                  <p>Important savings and loan information for {month}.</p>
                </div>
                <button className="btn btn-light" onClick={exportExcel}>
                Export Excel
              </button>
              </div>

              <div className="stats-grid">
                <Stat label="Total members" value={data.members.length} />
  <Stat label="General Fund Balance" value={money(currentAvailableFund)} />
  <Stat label="Interest Fund Balance" value={money(smallLoanInterestFund)} />
  <Stat
    label="AVAILABLE LOAN FUND"
    value={money(availableLoanFund)}
    hint={`General ${money(currentAvailableFund)} · Interest ${money(smallLoanInterestFund)}`}
  />
  <Stat label="Savings received" value={money(totalRegular)} />
  <Stat label="Interest collected" value={money(totalInterestCollected)} />
  <Stat label="Active loans" value={activeLoans.length} />
  <Stat label="Principal outstanding" value={money(principalOutstanding)} />
  <Stat label="Interest pending" value={money(interestOutstanding)} />
                </div>

                <section className="panel">
                  <div className="panel-heading">
    <div>
      <h3>Monthly Fund Balance</h3>
                  <p>Members’ savings and principal returned to the General Fund, less lending from it</p>
                </div>
                  <strong>{money(currentAvailableFund)}</strong>
                                  </div>

                <div className="table-wrap">
                  <table>
      <thead>
        <tr>
          <th>Month</th>
          <th>Opening Balance</th>
          <th>Savings Received</th>
          <th>Principal Repaid to General Fund</th>
          <th>Total Received</th>
          <th>Loan Given</th>
          <th>Closing Balance</th>
        </tr>
      </thead>
      <tbody>
        {monthlyFundRows.map((row) => (
          <tr key={row.month}>
            <td><strong>{row.month}</strong></td>
            <td>{money(row.opening)}</td>
            <td>{money(row.savings)}</td>
            <td>{money(row.repayments)}</td>
            <td>{money(row.totalReceived)}</td>
            <td>{money(row.disbursed)}</td>
            <td><strong>{money(row.closing)}</strong></td>
          </tr>
        ))}
      </tbody>
    </table>
    {!monthlyFundRows.length && <div className="empty-state">No General Fund transactions recorded up to {month}.</div>}
                </div>
</section>

<section className="panel">
                  <div className="panel-heading">
    <div>
      <h3>Interest Fund</h3>
                  <p>Interest actually paid and principal returned to the Interest Fund, less lending from it</p>
                </div>
                  <strong>{money(smallLoanInterestFund)}</strong>
                                  </div>
<div className="table-wrap">
    <table>
      <thead><tr><th>Month</th><th>Opening</th><th>Interest Collected</th><th>Principal Repaid to Interest Fund</th><th>Loans Given</th><th>Closing</th></tr></thead>
      <tbody>
        {interestFundRows.map(row => <tr key={row.month}>
          <td><strong>{row.month}</strong></td><td>{money(row.opening)}</td>
          <td>{money(row.interestCollected)}</td><td>{money(row.principalRecovered)}</td>
          <td>{money(row.disbursed)}</td><td><strong>{money(row.closing)}</strong></td>
        </tr>)}
      </tbody>
    </table>
    {!interestFundRows.length && <div className="empty-state">No Interest Fund transactions recorded up to {month}.</div>}
              </div>
</section>

<section className="panel fund-utilization-panel">
  <div className="panel-heading">
    <div>
      <h3>Fund Utilization</h3>
      <p>Available contributions to the combined lending pool</p>
    </div>
    <strong>{money(availableLoanFund)}</strong>
  </div>
  <div className="fund-utilization-sources">
    <div><span>General Fund available</span><strong>{money(currentAvailableFund)}</strong></div>
    <div><span>Interest Fund available</span><strong>{money(smallLoanInterestFund)}</strong></div>
  </div>
</section>

              <div className="content-grid">
                <section className="panel">
                  <div className="panel-heading">
                    <div>
                      <h3>Monthly savings status</h3>
                      <p>{month} {year}</p>
                    </div>
                    <button
                      className="btn btn-light"
                      onClick={() => setPage("Monthly Collection")}
                    >
                      View collection
                    </button>
                  </div>

                <div className="progress-row">
                  <strong>{paidMembers} / {data.members.length}</strong>
                  <span>Members paid</span>
                  <span className="progress-percent">
                    {Math.round(paidMembers / Math.max(1, data.members.length) * 100)}%
                  </span>
                </div>

                  <div className="progress-track">
                    <div
                                            style={{
                        width: `${paidMembers / Math.max(1, data.members.length) * 100}%`
                      }}
                    />
                  </div>

                  <div className="mini-stats">
<div>                    <strong>{paidMembers}</strong><span>Paid</span></div>
                  <div><strong>{data.members.length - paidMembers}</strong><span>Pending</span>                        </div>
                        <div><strong>{money(totalRegular)}</strong><span>Received</span></div>
                  </div>
                </section>

                <section className="panel">
                  <div className="panel-heading">
                    <div>
                      <h3>Loan position</h3>
                      <p>Current outstanding amounts</p>
                    </div>
                  </div>
<SummaryLine label="Normal loans" value={activeLoans.filter((l) => l.kind === "normal").length} />
                <SummaryLine label="Small loans" value={activeLoans.filter((l) => l.kind === "small").length} />
                <SummaryLine label="Principal outstanding" value={money(principalOutstanding)} />
                <SummaryLine label="Interest pending" value={money(interestOutstanding)} />
                </section>
              </div>

              <section className="panel">
                <div className="panel-heading">
                  <div>
                    <h3>Pending interest collection</h3>
                    <p>Borrowers with unpaid interest, highest due first</p>
                  </div>
                  <strong>{money(interestOutstanding)}</strong>
                </div>

                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                                                <th>Member</th>
                        <th>Total loan taken</th>
                        <th>Principal left</th>
                        <th>Interest pending</th>
                      <th>Action</th>
                      </tr>
                    </thead>
                    <tbody>
                      {pendingInterestMembers.map((item) => (
                        <tr key={item.member.id}>
                          <td>
                          <strong>{item.member.name}</strong>
                          <small>{item.member.id}</small>
</td>
                          <td>{money(item.totalBorrowed)}</td>
                          <td>{money(item.principalRemaining)}</td>
                          <td><strong className="danger-text">{money(item.interestRemaining)}</strong></td>
                        <td>
                          <button
                            className="text-button"
                            onClick={() => setModal({
                              type: "payment",
                              memberId: item.member.id
                            })}
                          >
                            Collect
                          </button>
</td>
                        </tr>
                      ))}
                                          </tbody>
                  </table>

                {!pendingInterestMembers.length && (
                  <div className="empty-state">No pending interest.</div>
                )}
                </div>
              </section>
            </>
          )}

                    {page === "Members" && (
            <>
            <section className="panel">
              <div className="panel-heading">
                <div>
                  <h3>Members directory</h3>
                  <p>All registered members and their loan position</p>
                </div>
                <div className="members-actions">
                  <input
                    className="search-input"
                    placeholder="Search member..."
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                  />
                  {isAdmin && (
                    <button
                      className="btn btn-primary"
                      type="button"
                      onClick={() => setModal({ type: "add-member" })}
                    >
                      + Add Member
                    </button>
                  )}
                </div>
              </div>

              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Member ID</th>
                      <th>Name</th>
                    <th>Phone</th>
                      <th>Loan taken</th>
                      <th>Principal left</th>
                      <th>Interest due</th>
                      <th>Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredMembers.map((m) => {
                      const summary = memberSummary.find((x) => x.member.id === m.id                      );
                      return (
                        <tr key={m.id}>
                          <td>{m.id}</td>
                              <td>                                <strong>{m.name}</strong>                          </td>
                          <td>{m.phone || "—"}</td>
                          <td>{money(summary.totalBorrowed)}</td>
                          <td>{money(summary.principalRemaining)}</td>
                          <td>{money(summary.interestRemaining)}</td>
                                                    <td>
                            <button
                              className="text-button"
                              onClick={() =>                                 setModal({ type: "member-details", member: m })                              }
                            >
                              View details
                            </button>
<button
                            className="text-button"
                            onClick={() => setModal({ type: "edit-member", member: m })}
                          >
                            Edit
                          </button>
{isAdmin && (
  <>
    <button
      className="text-button"
      onClick={() => handleCreateMemberInvite(m.id)}
    >
      Create invite code
    </button>
    <button
      className="text-button"
      onClick={() => handleCreateMemberPasswordResetCode(m.id)}
    >
      Create reset code
    </button>
  </>
)}
                          {m.phone && (
                            <a
                              className="text-button"
                              href={`https://wa.me/${m.phone.replace(/\D/g, "")}?text=${encodeURIComponent(`Hello ${m.name}, this is Community Saving. Your ${month} account statement is available.`)}`}
                              target="_blank"
                              rel="noreferrer"
                            >
                              WhatsApp
                            </a>
                          )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </section>
            <section className="panel">
              <div className="panel-heading">
                <div>
                  <h3>External borrowers</h3>
                  <p>Separate from regular members and monthly savings</p>
                </div>
                {isAdmin && (
                  <button
                    className="btn btn-primary"
                    type="button"
                    onClick={() => setModal({ type: "add-external-borrower" })}
                  >
                    + Add External Borrower
                  </button>
                )}
              </div>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Borrower ID</th>
                      <th>Name</th>
                      <th>Phone</th>
                      <th>Loan taken</th>
                      <th>Principal left</th>
                      <th>Interest due</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.externalBorrowers.map((borrower) => {
                      const summary = borrowerSummary.find(
                        (item) => item.member.id === borrower.id
                      );
                      return (
                        <tr key={borrower.id}>
                          <td>{borrower.id}</td>
                          <td><strong>{borrower.name}</strong></td>
                          <td>{borrower.phone || "—"}</td>
                          <td>{money(summary?.totalBorrowed || 0)}</td>
                          <td>{money(summary?.principalRemaining || 0)}</td>
                          <td>{money(summary?.interestRemaining || 0)}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
                {!data.externalBorrowers.length && (
                  <div className="empty-state">No external borrowers added.</div>
                )}
              </div>
            </section>
            </>
          )}

          {page === "Monthly Collection" && (
            <section className="panel">
              <div className="panel-heading">
                <div>
                  <h3>Monthly savings checklist</h3>
                  <p>Tick when ₹1,000 regular savings is received. Use Record for other amounts.</p>
                </div>
                <strong>{money(totalRegular)}</strong>
              </div>

              <div className="collection-list">
              {data.members.map((m) => {
                const paid = isRegularPaid(m.id);
                const total = regularTotal(m.id);

                return (
                  <div className="check-row" key={m.id}>
                    <label className="check-member">
                      <input
                        type="checkbox"
                        checked={paid}
                        onChange={(e) => toggleRegular(m.id, e.target.checked)}
                      />
                  <span className="check-copy">
                        <strong>{m.name}</strong>
                        <small>{m.id} · {paid ? `${money(total)} received` : "Pending"}</small>
                      </span>
                    </label>

                    <span className={paid ? "status-paid" : "status-pending"}>
                      {paid ? "Paid" : "Pending"}
                    </span>

                                  <button
                                    className="text-button"
                                    onClick={() => setModal({
                        type: "manual-regular",
                        memberId: m.id
                      })}
                                  >
                                    Record
                                  </button>

                    {paid && (
                                  <button
                                    className="text-button danger-link"
                                    onClick={() => {
                          const txs = regularTransactions(m.id);
                          if (!window.confirm(`Cancel regular payments for ${m.name}?`)) return;
                          updateData((prev) => ({
                            ...prev,
                            transactions: prev.transactions.map((t) =>
                              txs.some((x) => x.id === t.id)
                                ? { ...t, status: "cancelled", cancelledAt: new Date().toISOString() }
                                : t
                            )
                          }));
                          notify("Regular savings reversed.");
                        }}
                                  >
                                    Cancel
                                  </button>
)}
                                </div>
                                                      );
                      })}
                                      </div>
              </section>
            )}

        {(page === "Loans" || page === "Small Amount Loans") && (
          <LoanSection
            title={page}
            loans={data.loans.filter((l) =>
              page === "Loans" ? l.kind === "normal" : l.kind === "small"
            )}
            memberName={memberName}
            loanPosition={loanPosition}
            onCreate={() => setModal({
              type: "new-loan",
              kind: page === "Loans" ? "normal" : "small"
            })}
            onPayment={(loan) => setModal({ type: "loan-payment", loan })}
            onCancel={cancelLoan}
            onForeclose={forecloseLoan}
/>
          )}

          {page === "Transactions" && (
            <section className="panel">
              <div className="panel-heading">
                <div>
                  <h3>All transactions</h3>
                  <p>Payment history, including cancelled records</p>
                </div>
                <button className="btn btn-light" onClick={exportExcel}>
                Export Excel
                </button>
              </div>
<TransactionTable
              transactions={data.transactions}
              memberName={memberName}
              onCancel={cancelTransaction}
              onUndo={undoTransactionCancellation}
              showCancelled
            />
            </section>
          )}

                    {page === "Reports" && (
            <>
              <div className="stats-grid">
              <Stat label="Regular savings this month" value={money(totalRegular)} />
                  <Stat label="Interest collected this month" value={money(totalInterestCollected)} />
                <Stat label="Principal outstanding" value={money(principalOutstanding)} />
              <Stat label="Interest outstanding" value={money(interestOutstanding)} />
              </div>

              <section className="panel">
                <div className="panel-heading">
                  <div>
                    <h3>Borrower loan report</h3>
                    <p>Loan and interest status for {month}</p>
                  </div>
                  <button className="btn btn-primary" onClick={exportExcel}>
                  Export Excel
                </button>
                </div>

                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>Borrower</th>
                        <th>Total loan taken</th>
                        <th>Principal repaid</th>
                      <th>Principal remaining</th>
                        <th>Interest due</th>
                      </tr>
                    </thead>
                    <tbody>
                      {borrowerSummary.map((item) => (
                        <tr key={item.member.id}>
                          <td><strong>{item.member.name}</strong><small>{item.member.id}</small></td>
                          <td>{money(item.totalBorrowed)}</td>
                        <td>{money(item.principalRepaid)}</td>
                          <td>{money(item.principalRemaining)}</td>
                          <td>{money(item.interestRemaining)}</td>
                        </tr>
                      ))}
                                          </tbody>
                  </table>
                </div>
              </section>
            </>
          )}

          
<section className="panel reset-panel">
                <div className="panel-heading">
                  <div>
                    <h3>Data management</h3>
                    <p>Download a backup before resetting all records.</p>
                  </div>
<div className="table-actions">
                  <button className="btn btn-light" onClick={exportExcel}>
                    Download backup
                  </button>
                                  <button className="btn btn-light" onClick={exportJsonBackup}>
                    Download JSON
                  </button>
                                {isAdmin && (
                                      <label className="btn btn-light">
                      Restore JSON
                      <input
                        type="file"
                        accept=".json,application/json"
                        onChange={importJsonBackup}
                        hidden
                      />
                    </label>
)}
              <button className="btn btn-danger" onClick={resetAllData}>
                Reset All Data
              </button>
                  </div>
                </div>
        </section>
      </main>

      {modal && (
                  <Modal
          key={`${modal.type}-${modal.memberId || modal.loan?.id || modal.member?.id || ""}`}
          modal={modal}
          members={data.members}
          externalBorrowers={data.externalBorrowers}
          loans={data.loans}
          transactions={data.transactions}
          month={month}
          year={year}
          getFundBalancesAtMonth={(targetMonth) =>
            calculateFundLedgers(data, targetMonth)
          }
          onClose={() => setModal(null)}
          onCreateLoan={createLoan}
          onAddTransaction={addTransaction}
          onAddMember={addMember}
          onAddExternalBorrower={addExternalBorrower}
          onSaveMember={saveMember}
          loanPosition={loanPosition}
          memberName={memberName}
          onCancelTransaction={cancelTransaction}
          onUndoTransaction={undoTransactionCancellation}
        />
      )}

      {credentialDisclosure && (
        <div className="modal-backdrop" role="presentation">
          <section className="credential-dialog" role="dialog" aria-modal="true">
            <h2>{credentialDisclosure.title}</h2>
            <p>{credentialDisclosure.description}</p>
            <label className="field">
              <span>{credentialDisclosure.label}</span>
              <input readOnly value={credentialDisclosure.value} />
            </label>
            <div className="credential-actions">
              <button className="btn btn-primary" onClick={copyCredential}>
                Copy
              </button>
              <button
                className="btn btn-light"
                onClick={() => setCredentialDisclosure(null)}
              >
                Close
              </button>
            </div>
          </section>
        </div>
      )}

      {toast && <div className="toast">{toast}</div>}
                    </div>
                    );
}

function Stat({ label, value, hint }) {
  return (
    <div className="stat-card">
      <span>{label}</span>
      <strong>{value}</strong>
      {hint && <small>{hint}</small>}
                  </div>
                );
}

function SummaryLine({ label, value }) {
  return (
    <div className="summary-line">
      <span>{label}</span>
      <strong>{value}</strong>
    </div>
  );
}

function MemberDashboard({
  member,
  data,
  month,
  year,
  onMonthChange,
  onYearChange,
  onSignOut
}) {
  const activeLoans = data.loans.filter(
    (loan) => loan.status === "active" && loan.memberId === member?.id
  );
  const positions = activeLoans.map((loan) => ({
    loan,
    position: getLoanPosition(loan, data.transactions, month)
  }));
  const outstandingPrincipal = positions.reduce(
    (total, item) => total + item.position.principal,
    0
  );
  const pendingInterest = positions.reduce(
    (total, item) => total + item.position.interest,
    0
  );
  const monthlyInterest = positions.reduce((total, item) => {
    const schedule = item.position.schedule;
    return total + (schedule[schedule.length - 1]?.newInterest || 0);
  }, 0);
  const totalSavings = data.transactions
    .filter((transaction) =>
      transaction.memberId === member?.id &&
      transaction.type === "regular" &&
      transaction.status !== "cancelled"
    )
    .reduce((total, transaction) => total + Number(transaction.amount || 0), 0);
  const monthlySavings = data.monthlySavings.filter((saving) =>
    saving.memberId === member?.id &&
    saving.monthNumber === monthIndex(month) + 1 &&
    saving.financialYear === year
  );
  const savingsHistory = data.monthlySavings
    .filter((saving) => saving.memberId === member?.id)
    .slice()
    .sort((a, b) =>
      b.financialYear - a.financialYear || b.monthNumber - a.monthNumber
    );
  const transactionHistory = data.ledgerHistory
    .filter((transaction) => transaction.memberId === member?.id)
    .slice()
    .sort((a, b) =>
      String(b.transactionDate).localeCompare(String(a.transactionDate)) ||
      String(b.id).localeCompare(String(a.id))
    );
  const loanHistory = transactionHistory.filter((transaction) =>
    transaction.loanId &&
    !transaction.transactionType?.endsWith("_loan_disbursement")
  );

  return (
    <div className="member-dashboard">
      <header className="member-dashboard-header">
        <div className="brand auth-brand">
          <div className="brand-icon">CS</div>
          <div>
            <strong>Community Saving</strong>
            <span>Member dashboard · {member?.id}</span>
          </div>
        </div>
        <div className="top-actions">
          <select
            value={year}
            onChange={(event) => onYearChange(Number(event.target.value))}
            aria-label="Financial year"
          >
            {[2025, 2026, 2027, 2028, 2029].map((option) => (
              <option key={option} value={option}>
                {option}–{String(option + 1).slice(-2)}
              </option>
            ))}
          </select>
          <select
            value={month}
            onChange={(event) => onMonthChange(event.target.value)}
            aria-label="Month"
          >
            {MONTHS.map((option) => <option key={option}>{option}</option>)}
          </select>
          <button className="btn btn-light" onClick={onSignOut}>Sign out</button>
        </div>
      </header>

      <div className="member-dashboard-heading">
        <div>
          <div className="eyebrow">PERSONAL ACCOUNT</div>
          <h1>Welcome, {member?.name || "Member"}</h1>
          <p>Read-only view of your savings and loan records.</p>
        </div>
      </div>

      <section className="panel member-profile-panel">
        <h2>Member profile</h2>
        <div className="member-profile-details">
          <SummaryLine label="Member ID" value={member?.id || "—"} />
          <SummaryLine label="Name" value={member?.name || "—"} />
          <SummaryLine label="Phone" value={member?.phone || "Not provided"} />
        </div>
      </section>

      <div className="stats-grid member-stats-grid">
        <Stat
          label={`${month} savings`}
          value={money(monthlySavings.reduce((sum, saving) => sum + Number(saving.amount || 0), 0))}
        />
        <Stat label="Total savings" value={money(totalSavings)} />
        <Stat label="Active loans" value={activeLoans.length} />
        <Stat label="Outstanding principal" value={money(outstandingPrincipal)} />
        <Stat label="Monthly interest" value={money(monthlyInterest)} />
        <Stat label="Pending interest" value={money(pendingInterest)} />
      </div>

      <section className="panel">
        <div className="panel-heading">
          <div>
            <h2>Active loans</h2>
            <p>Current principal and interest position through {month}.</p>
          </div>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Loan</th>
                <th>Issued</th>
                <th>Original amount</th>
                <th>Principal outstanding</th>
                <th>Pending interest</th>
              </tr>
            </thead>
            <tbody>
              {positions.map(({ loan, position }) => (
                <tr key={loan.id}>
                  <td>{loan.id}</td>
                  <td>{loan.startMonth}</td>
                  <td>{money(loan.amount)}</td>
                  <td>{money(position.principal)}</td>
                  <td>{money(position.interest)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {!activeLoans.length && <div className="empty-state">No active loans.</div>}
        </div>
      </section>

      <section className="panel">
        <h2>Monthly savings history</h2>
        <div className="table-wrap">
          <table>
            <thead>
              <tr><th>Month</th><th>Amount</th><th>Status</th><th>Payment date</th></tr>
            </thead>
            <tbody>
              {savingsHistory.map((saving) => (
                <tr key={`${saving.financialYear}-${saving.monthNumber}`}>
                  <td>{MONTHS[saving.monthNumber - 1]} {saving.financialYear}</td>
                  <td>{money(saving.amount)}</td>
                  <td>{saving.status}</td>
                  <td>{saving.paymentDate || "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {!savingsHistory.length && <div className="empty-state">No savings recorded.</div>}
        </div>
      </section>

      <section className="panel">
        <h2>Loan repayment history</h2>
        <MemberLedgerTable rows={loanHistory} />
      </section>

      <section className="panel">
        <h2>Complete transaction history</h2>
        <MemberLedgerTable rows={transactionHistory} />
      </section>
    </div>
  );
}

function MemberLedgerTable({ rows }) {
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Date</th><th>Type</th><th>Description</th><th>Fund</th><th>Amount</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((entry) => (
            <tr key={entry.id}>
              <td>{entry.transactionDate}</td>
              <td>{entry.transactionType}</td>
              <td>{entry.description || entry.loanId || "—"}</td>
              <td>{entry.fund}</td>
              <td>{money(Number(entry.amount) * Number(entry.fundDirection))}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {!rows.length && <div className="empty-state">No transactions recorded.</div>}
    </div>
  );
}

function LoanSection({
  title,
  loans,
  memberName,
  loanPosition,
  onCreate,
  onPayment,
  onCancel,
  onForeclose
}) {
  return (
              <section className="panel">
                                <div className="panel-heading">
                  <div>
                    <h3>{title}</h3>
                    <p>Interest starts from the month after loan issue.</p>
                  </div>
                  <button className="btn btn-primary" onClick={onCreate}>
          + New loan
        </button>
      </div>

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Loan ID / Member</th>
              <th>Loan amount</th>
              <th>Rate</th>
              <th>Principal due</th>
              <th>Interest due</th>
              <th>Status</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {loans.map((loan) => {
              const pos = loanPosition(loan);
              return (
                <tr key={loan.id}>
                  <td>
                    <strong>{loan.id}</strong>
                    <small>{memberName(loan.memberId)}</small>
                  </td>
                  <td>{money(loan.amount)}</td>
                  <td>{loan.rate}% / month</td>
                  <td>{money(pos.principal)}</td>
                  <td>{money(pos.interest)}</td>
                  <td>
                    <span className={`status-tag ${loan.status}`}>
                      {loan.status}
                  </span>
                </td>
                  <td>
                    <div className="table-actions">
                {loan.status === "active" && (
<>
                          <button onClick={() => onPayment(loan)}>Payment</button>
                          <button onClick={() => onForeclose(loan)}>Close</button>
                  <button className="danger-link" onClick={() => onCancel(loan)}>
                    Cancel
                  </button>
                            </>
          )}
</div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {!loans.length && (
            <div className="empty-state">No loans recorded yet.</div>
        )}
      </div>
    </section>
  );
}

function TransactionTable({
  transactions,
  memberName,
  onCancel,
  onUndo,
  showCancelled = false
}) {
  const rows = [...transactions].sort(
    (a, b) => String(b.date).localeCompare(String(a.date))
  );

  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Date</th>
            <th>Member</th>
            <th>Type</th>
            <th>Amount</th>
            <th>Loan ID</th>
            <th>Status</th>
            <th>Action</th>
          </tr>
        </thead>
        <tbody>
          {rows
            .filter((t) => showCancelled || t.status !== "cancelled")
            .map((t) => (
              <tr key={t.id}>
                <td>{t.date}</td>
                <td><strong>{memberName(t.memberId)}</strong></td>
                <td>{t.type}</td>
                <td>{money(t.amount)}</td>
                <td>{t.loanId || "—"}</td>
                <td>
                  <span className={`status-tag ${t.status}`}>
                    {t.status}
                  </span>
                </td>
                <td>
                  {t.status === "cancelled" && onUndo ? (
                    <button
                      className="text-button"
                      onClick={() => onUndo(t)}
                    >
                      Undo cancellation
                    </button>
                  ) : t.status !== "cancelled" && (
                    <button
                      className="text-button danger-link"
                      onClick={() => onCancel(t)}
                    >
                      Cancel payment
                    </button>
                  )}
                </td>
              </tr>
            ))}
        </tbody>
      </table>
      {!rows.length && (
<div className="empty-state">No transactions recorded.</div>
      )}
    </div>
  );
}


function Modal({
modal,
  members,
  externalBorrowers,
  loans,
  transactions,
  month,
  year,
  getFundBalancesAtMonth,
  onClose,
  onCreateLoan,
  onAddTransaction,
  onAddMember,
  onAddExternalBorrower,
  onSaveMember,
  loanPosition,
  onCancelTransaction,
  onUndoTransaction
}) {
  const [memberId, setMemberId] = useState(
    modal.memberId || modal.loan?.memberId || ""
);
  const [loanId, setLoanId] = useState(modal.loan?.id || "");
  const [borrowerType, setBorrowerType] = useState(
    modal.borrowerType ||
      (modal.memberId?.startsWith("EXT") ? "external" : "member")
  );
  const [amount, setAmount] = useState(
    modal.type === "manual-regular" ? "1000" : ""
);
  const [rate, setRate] = useState("3");
  const [startMonth, setStartMonth] = useState(month);
  const [date, setDate] = useState(
    `${year}-${String(monthIndex(month) + 1).padStart(2, "0")}-01`
  );
  const [note, setNote] = useState("");
  const [paymentType, setPaymentType] = useState(
    modal.type === "manual-regular" ? "regular" : "interest"
  );
  const [kind, setKind] = useState(modal.kind || "normal");
  const [guarantor, setGuarantor] = useState("");
  const [purpose, setPurpose] = useState("");
const [dueDate, setDueDate] = useState("");
  const [memberNameValue, setMemberNameValue] = useState(
    modal.member?.name || ""
  );
  const [phone, setPhone] = useState(modal.member?.phone || "");
  const [photo, setPhoto] = useState(modal.member?.photo || "");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const submitLockRef = useRef(false);
  const paymentIdempotencyKeyRef = useRef(createUUID());

  const paymentMonth = date
    ? getMonthFromDate(date)
    : month;

  const activeMemberLoans = loans.filter(
    (l) => l.memberId === memberId && l.status === "active"
  );

  const selectedLoan =
    activeMemberLoans.find((l) => l.id === loanId) ||
    (modal.loan?.status === "active" ? modal.loan : activeMemberLoans[0]);
  const borrowerOptions = modal.type === "new-loan"
    ? borrowerType === "external"
      ? externalBorrowers
      : members
    : modal.type === "payment"
      ? [...members, ...externalBorrowers]
      : members;

  // Calculate interest using the actual payment month.
  const position = selectedLoan
    ? loanPosition(selectedLoan, paymentMonth)
    : null;

  const pendingInterest = position?.interest || 0;
  const principalBalance = position?.principal || 0;
  const requestedLoanAmount = Number(amount) || 0;
  const fundsAtIssue = getFundBalancesAtMonth(startMonth);
  const loanFundAllocation = calculateLoanFundAllocation(
    requestedLoanAmount,
    fundsAtIssue.generalBalance,
    fundsAtIssue.interestBalance
  );

  const totalMemberInterest = activeMemberLoans.reduce(
    (sum, loan) =>
      sum + loanPosition(loan, paymentMonth).interest,
    0
  );

  const totalMemberPrincipal = activeMemberLoans.reduce(
    (sum, loan) =>
      sum + loanPosition(loan, paymentMonth).principal,
    0
  );

  async function submit() {
    if (submitLockRef.current) return;
    submitLockRef.current = true;
    setIsSubmitting(true);

    try {
      const value = Number(amount);

      if (modal.type === "edit-member") {
        if (!memberNameValue.trim()) {
          alert("Member name cannot be empty.");
          return;
        }

        await onSaveMember({
          id: modal.member.id,
          name: memberNameValue.trim(),
          phone,
          photo
        });
        return;
      }

      if (modal.type === "add-member") {
        if (!memberNameValue.trim()) {
          alert("Member name cannot be empty.");
          return;
        }
        if (!phone.trim()) {
          alert("Phone number cannot be empty.");
          return;
        }

        if (modal.type === "add-external-borrower") {
          if (!memberNameValue.trim()) {
            alert("Borrower name cannot be empty.");
            return;
          }
          if (!phone.trim()) {
            alert("Phone number cannot be empty.");
            return;
          }

          await onAddExternalBorrower({
            name: memberNameValue.trim(),
            phone: phone.trim(),
            photo: photo.trim()
          });
          return;
        }

        await onAddMember({
          name: memberNameValue.trim(),
          phone: phone.trim(),
          photo: photo.trim()
        });
        return;
      }

      if (!memberId && modal.type !== "loan-payment") {
        alert("Please select a member.");
        return;
      }

      if (modal.type === "new-loan") {
        if (!value || value <= 0) {
          alert("Enter a valid loan amount.");
          return;
        }

        await onCreateLoan({
          memberId,
          borrowerType,
          amount: value,
          rate,
          startMonth,
          kind,
          note,
          guarantor,
          purpose,
          dueDate
        });
        return;
      }

      if (!value || value <= 0) {
        alert("Enter a valid payment amount.");
        return;
      }

      if (modal.type === "manual-regular") {
        await onAddTransaction({
          memberId,
          loanId: null,
          type: "regular",
          amount: value,
          date,
          month: paymentMonth,
          note: note || "Manual regular savings",
          idempotencyKey: paymentIdempotencyKeyRef.current
        });
        return;
      }

      if (modal.type === "payment" || modal.type === "loan-payment") {
        if (paymentType !== "regular" && !selectedLoan) {
          alert("This member has no active loan.");
          return;
        }

        if (paymentType === "interest" && value > pendingInterest) {
          alert(`Interest pending is only ${money(pendingInterest)}.`);
          return;
        }

        if (paymentType === "principal" && value > principalBalance) {
          alert(`Principal remaining is only ${money(principalBalance)}.`);
          return;
        }

        if (
          paymentType === "loan-payment" &&
          value > pendingInterest + principalBalance
        ) {
          alert("Payment is greater than the outstanding loan amount.");
          return;
        }

        await onAddTransaction({
          memberId:
            modal.type === "loan-payment"
              ? modal.loan.memberId
              : memberId,
          loanId: paymentType === "regular" ? null : selectedLoan?.id,
          type: paymentType,
          amount: value,
          date,
          month: paymentMonth,
          note,
          idempotencyKey: paymentIdempotencyKeyRef.current
        });
      }
    } catch (error) {
      alert(`Could not save this record: ${error.message}`);
    } finally {
      submitLockRef.current = false;
      setIsSubmitting(false);
    }
  }

  if (modal.type === "member-details") {
    const member = modal.member;
    const memberLoanList = loans.filter(
      (l) => l.memberId === member.id
    );

  return (
    <div
className="modal-backdrop"
        onMouseDown={(e) =>
          e.target === e.currentTarget && onClose()
        }
>
      <div className="modal">
        <div className="modal-header">
          <div>
<div className="eyebrow">MEMBER PROFILE</div>
            <h2>{member.name}</h2>
                      </div>
          <button className="close-button" onClick={onClose}>×</button>
        </div>

        <p>{member.id} · {member.phone || "No phone number"}</p>

          {member.photo && (
            <img
              className="member-photo"
              src={member.photo}
              alt={member.name}
            />
          )}

          <h3>Loans and outstanding amount</h3>

          {memberLoanList.length ? (
            memberLoanList.map((loan) => {
              const pos = loanPosition(loan, month);

              return (
                <div className="loan-detail-card" key={loan.id}>
                  <strong>
                    {loan.id} — {money(loan.amount)}
                  </strong>
                  <p>{loan.rate}% monthly · {loan.startMonth}</p>
                  <p>
                    Fund allocation: General{" "}
                    {money(getLoanFundAllocation(loan).generalFundUsed)} · Interest{" "}
                    {money(getLoanFundAllocation(loan).interestFundUsed)}
                  </p>
                  <p>Principal remaining: {money(pos.principal)}</p>
                  <p>Interest charged: {money(pos.totalInterestCharged)}</p>
                  <p>Interest paid: {money(pos.totalInterestPaid)}</p>
                  {loan.guarantor && <p>Guarantor: {loan.guarantor}</p>}
                  {loan.purpose && <p>Purpose: {loan.purpose}</p>}
                  {loan.dueDate && <p>Due date: {loan.dueDate}</p>}
                  <p>
                    Interest pending:{" "}
                    <strong className="danger-text">
                      {money(pos.interest)}
                    </strong>
                  </p>
                  <p>
                    Total payable:{" "}
                    <strong>
                      {money(pos.principal + pos.interest)}
                    </strong>
                  </p>
                  <p>Status: {loan.status}</p>
          </div>
);
            })
          ) : (
            <p>No loans recorded.</p>
          )}

          <h3>Transaction history</h3>
          <TransactionTable
            transactions={transactions.filter(t => t.memberId === member.id)}
            memberName={() => member.name}
            onCancel={onCancelTransaction}
            onUndo={onUndoTransaction}
            showCancelled
          />

          <button
            className="btn btn-light full-width"
            onClick={onClose}
          >
            Close
          </button>
          <button
            className="btn btn-primary full-width"
            onClick={() => window.print()}
          >
            Print / Save statement
          </button>
        </div>
      </div>
    );
  }

  const title = {
    payment: "Record Payment",
    "manual-regular": "Manual Regular Payment",
    "new-loan": "Create New Loan",
    "loan-payment": "Record Loan Payment",
    "add-member": "Add Member",
    "add-external-borrower": "Add External Borrower",
    "edit-member": "Edit Member"
  }[modal.type];

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) =>
        e.target === e.currentTarget && onClose()
      }
    >
      <div className="modal">
        <div className="modal-header">
          <div>
            <div className="eyebrow">COMMUNITY FINANCE</div>
            <h2>{title}</h2>
          </div>
<button className="close-button" onClick={onClose}>×</button>
        </div>

        <div className="form-grid">
          {modal.type === "add-member" ||
          modal.type === "add-external-borrower" ||
          modal.type === "edit-member" ? (
            <>
              {(modal.type === "add-member" ||
                modal.type === "add-external-borrower") && (
                <p className="form-hint">
                  {modal.type === "add-external-borrower"
                    ? "A unique External Borrower ID will be assigned automatically when saved."
                    : "A unique Member ID will be assigned automatically when saved."}
                </p>
              )}

              <label className="field">
                <span>
                  {modal.type === "add-external-borrower"
                    ? "Borrower name"
                    : "Member name"}
                </span>
                <input
                  value={memberNameValue}
                  required
                  onChange={(e) => setMemberNameValue(e.target.value)}
                />
              </label>

              <label className="field">
                <span>Phone number</span>
                <input
                  type="tel"
                  value={phone}
                  required={
                    modal.type === "add-member" ||
                    modal.type === "add-external-borrower"
                  }
                  onChange={(e) => setPhone(e.target.value)}
                />
              </label>

              <label className="field">
                <span>Photo URL (optional)</span>
                <input
                  type="url"
                  value={photo}
                  onChange={(e) => setPhoto(e.target.value)}
                  placeholder="https://..."
                />
              </label>

              <button
                className="btn btn-primary full-width"
                onClick={submit}
                disabled={isSubmitting}
              >
                {isSubmitting
                  ? "Saving..."
                  : modal.type === "add-member"
                    ? "Add member"
                    : modal.type === "add-external-borrower"
                      ? "Add External Borrower"
                      : "Save member"}
              </button>
            </>
          ) : (
            <>
              {(modal.type === "new-loan" ||
                modal.type === "payment" ||
                modal.type === "manual-regular") && (
                <>
                {modal.type === "new-loan" && (
                  <label className="field">
                    <span>Borrower type</span>
                    <select
                      value={borrowerType}
                      onChange={(e) => {
                        setBorrowerType(e.target.value);
                        setMemberId("");
                        setLoanId("");
                      }}
                    >
                      <option value="member">Regular member</option>
                      <option value="external">External borrower</option>
                    </select>
                  </label>
                )}
                <label className="field">
                  <span>
                    {modal.type === "new-loan" && borrowerType === "external"
                      ? "Select external borrower"
                      : modal.type === "new-loan"
                        ? "Select member"
                        : "Select borrower"}
                  </span>
            <select
              value={memberId}
              onChange={(e) => {
const selectedId = e.target.value;
setMemberId(selectedId);
                      setLoanId("");
if (selectedId.startsWith("EXT") && paymentType === "regular") {
  setPaymentType("interest");
}
                    }}
            >
              <option value="">Select borrower</option>
              {borrowerOptions.map((borrower) => (
                <option key={borrower.id} value={borrower.id}>
                  {borrower.id} — {borrower.name}
                </option>
              ))}
            </select>
          </label>
          </>
)}

              {modal.type === "new-loan" && (
                <>
          <label className="field">
                    <span>Loan amount (₹)</span>
            <input
              type="number"
              min="1"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
                          />
          </label>

          <div className="payment-info loan-fund-preview">
            <div>
              <span>Available Combined Fund</span>
              <strong>{money(loanFundAllocation.availableTotal)}</strong>
            </div>
            <div>
              <span>General Fund Used</span>
              <strong>{money(loanFundAllocation.generalFundUsed)}</strong>
            </div>
            <div>
              <span>Interest Fund Used</span>
              <strong>{money(loanFundAllocation.interestFundUsed)}</strong>
            </div>
            <div>
              <span>Total Loan Amount</span>
              <strong>{money(requestedLoanAmount)}</strong>
            </div>
          </div>
          {loanFundAllocation.unfundedAmount > 0 && (
            <p className="form-hint danger-text">
              This loan exceeds the combined available balance by{" "}
              {money(loanFundAllocation.unfundedAmount)}.
            </p>
          )}

          <label className="field">
                    <span>            Monthly interest rate</span>
            <select
              value={rate}
              onChange={(e) => setRate(e.target.value)}
            >
              <option value="3">3%</option>
                      <option value="4">4%</option>
              <option value="5">5%</option>
            </select>
          </label>

          <label className="field">
                    <span>Issue month</span>
            <select
              value={startMonth}
              onChange={(e) => setStartMonth(e.target.value)}
            >
              {MONTHS.map((m) => (
                <option key={m}>{m}                </option>
              ))}
            </select>
          </label>

          <label className="field">
                    <span>Loan type</span>
                    <select
                      value={kind}
                      onChange={(e) => setKind(e.target.value)}
                    >
                      <option value="normal">Normal loan</option>
                      <option value="small">Small amount loan</option>
                    </select>
                  </label>

                  <label className="field">
                    <span>Note</span>
                    <input
                      value={note}
                      onChange={(e) => setNote(e.target.value)}
                    />
                  </label>

                  <label className="field">
                    <span>Guarantor</span>
                    <input
                      value={guarantor}
                      onChange={(e) => setGuarantor(e.target.value)}
                      placeholder="Member or person name"
                    />
                  </label>

                  <label className="field">
                    <span>Loan purpose</span>
                    <input
              value={purpose}
              onChange={(e) => setPurpose(e.target.value)}
              placeholder="Reason for loan"
            />
          </label>

          <label className="field">
                    <span>Due date</span>
            <input
                      type="date"
                      value={dueDate}
                      onChange={(e) => setDueDate(e.target.value)}
                    />
                  </label>

                  <p className="form-hint">
                    Interest starts in the month after loan issue.
                  </p>

                  <button
                    className="btn btn-primary full-width"
                    onClick={submit}
                    disabled={
                      isSubmitting ||
                      requestedLoanAmount <= 0 ||
                      loanFundAllocation.unfundedAmount > 0
                    }
                  >
                    {isSubmitting ? "Saving..." : "Create loan"}
                  </button>
                </>
              )}

              {(modal.type === "payment" ||
                modal.type === "loan-payment") && (
                <>
                  <label className="field">
                    <span>Payment date</span>
                    <input
                      type="date"
                      value={date}
                      onChange={(e) => setDate(e.target.value)}
                    />
                  </label>

                  {modal.type === "payment" && (
    <div className="payment-info">
          <div>
            <span>Total principal remaining</span>
            <strong>{money(totalMemberPrincipal)}</strong>
          </div>
          <div>
                        <span>Total interest pending</span>
                        <strong className="danger-text">
                          {money(totalMemberInterest)}
                        </strong>
        </div>
</div>
                  )}

                  {activeMemberLoans.length > 0 && (
                    <label className="field">
          <span>Select loan</span>
            <select
              value={selectedLoan?.id || ""}
              onChange={(e) => setLoanId(e.target.value)}
                      >
                        {activeMemberLoans.map((l) => (
                <option key={l.id} value={l.id}>
                  {l.id} — {money(l.amount)} — {l.rate}% monthly
                </option>
              ))}
            </select>
          </label>
)}

                  {selectedLoan && (
                    <div className="payment-info">
                      <div>
                        <span>Original loan</span>
                        <strong>{money(selectedLoan.amount)}</strong>
                      </div>
                      <div>
                        <span>Principal remaining</span>
                        <strong>{money(principalBalance)}</strong>
                      </div>
                      <div>
                        <span>Interest pending as of {paymentMonth}</span>
                        <strong className="danger-text">
                          {money(pendingInterest)}
                        </strong>
                      </div>
                      <div>
                        <span>Total amount payable</span>
                        <strong>
                          {money(principalBalance + pendingInterest)}
                        </strong>
                      </div>
                    </div>
                  )}

                  <label className="field">
                    <span>Payment type</span>
            <select
              value={paymentType}
              onChange={(e) => setPaymentType(e.target.value)}
            >
{modal.type === "payment" && !memberId.startsWith("EXT") && (
              <option value="regular">Regular savings</option>
)}
              <option value="interest">Interest only</option>
              <option value="principal">Principal only</option>
              <option value="loan-payment">
                Combined loan payment (interest first)
              </option>
            </select>
          </label>

                  {paymentType === "interest" && (
  <p className="form-hint">
                      Actual interest pending: {money(pendingInterest)}.
                      Enter the amount actually received.
                    </p>
                  )}

                  {paymentType === "loan-payment" && (
                    <p className="form-hint">
                      Interest will be cleared first (
                      {money(pendingInterest)}), then the remaining
                      payment will reduce principal.
                    </p>
                  )}

                  <label className="field">
                    <span>Actual amount received (₹)</span>
            <input
              type="number"
              min="1"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
                          />
          </label>

          <label className="field">
          <span>Note</span>
                    <input
              value={note}
              onChange={(e) => setNote(e.target.value)}
                          />
          </label>

          <button
                    className="btn btn-primary full-width"
                    onClick={submit}
                    disabled={isSubmitting}
                  >
                    {isSubmitting ? "Saving..." : "Save actual payment"}
            </button>
            </>
  )}

              {modal.type === "manual-regular" && (
    <>
      <label className="field">
                    <span>Regular savings amount (₹)</span>
            <input
type="number"
                      min="1"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
                          />
          </label>

          <label className="field">
                    <span>Payment date</span>
            <input
type="date"
              value={date}
              onChange={(e) => setDate(e.target.value)}
                          />
          </label>

          <label className="field">
                    <span>Note</span>
            <input
              value={note}
              onChange={(e) => setNote(e.target.value)}
                          />
          </label>

          <p className="form-hint">
                    Multiple regular payments can be recorded separately.
                  </p>

                  <button
                    className="btn btn-primary full-width"
                    onClick={submit}
                    disabled={isSubmitting}
                  >
                    {isSubmitting ? "Saving..." : "Save regular payment"}
              </button>
              </>
          )}
        </>
          )}
        </div>
      </div>
    </div>
  );
}