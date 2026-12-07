import { createClient } from "@supabase/supabase-js";

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL;
const supabaseAnonKey =
  import.meta.env.VITE_SUPABASE_ANON_KEY ||
  import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY;

export const supabaseConfigured = Boolean(
  supabaseUrl && supabaseAnonKey
);

export const supabase = supabaseConfigured
  ? createClient(supabaseUrl, supabaseAnonKey, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true,
      },
    })
  : null;

const MEMBER_AUTH_DOMAIN = "members.community-saving.invalid";

export function memberAuthEmail(memberCode) {
  const normalizedCode = String(memberCode || "").trim().toUpperCase();
  if (!/^CS\d{3}$/.test(normalizedCode)) {
    throw new Error("Enter a valid Member ID.");
  }
  return `member-${normalizedCode.toLowerCase()}@${MEMBER_AUTH_DOMAIN}`;
}

export function subscribeToAuth(callback, onError) {
  if (!supabase) {
    callback(null);
    return () => {};
  }

  let active = true;
  let authEventSeen = false;
  const reportError = (error) => {
    if (!active) return;
    if (onError) {
      onError(error);
    } else {
      console.error("Session initialization failed", error);
    }
  };
  const emitUser = (user) => {
    if (!active) return;
    try {
      callback(user);
    } catch (error) {
      reportError(error);
    }
  };

  let subscription;
  try {
    const { data } = supabase.auth.onAuthStateChange((_event, session) => {
      authEventSeen = true;
      emitUser(session?.user ?? null);
    });
    subscription = data.subscription;
  } catch (error) {
    reportError(error);
    return () => {
      active = false;
    };
  }

  try {
    supabase.auth
      .getSession()
      .then(({ data, error }) => {
        if (!active || authEventSeen) return;
        if (error) {
          reportError(error);
          return;
        }
        emitUser(data?.session?.user ?? null);
      })
      .catch(reportError);
  } catch (error) {
    reportError(error);
  }

  return () => {
    active = false;
    subscription.unsubscribe();
  };
}

export async function loginWithEmail(email, password) {
  const { data, error } = await supabase.auth.signInWithPassword({
    email,
    password,
  });

  if (error) throw error;
  return data;
}

export async function loginWithMemberId(memberCode, password) {
  if (!supabase) throw new Error("Supabase is not configured.");
  const normalizedCode = String(memberCode || "").trim().toUpperCase();

  try {
    const { data, error } = await supabase.auth.signInWithPassword({
      email: memberAuthEmail(normalizedCode),
      password
    });

    if (error) throw error;

    const profile = await getUserProfile(data.user);
    if (profile.role !== "member" || profile.member_code !== normalizedCode) {
      await supabase.auth.signOut();
      throw new Error("Member ID or password is incorrect.");
    }

    return data;
  } catch {
    await supabase.auth.signOut();
    throw new Error("Member ID or password is incorrect.");
  }
}

async function invokeFunction(name, body) {
  if (!supabase) throw new Error("Supabase is not configured.");
  const { data, error } = await supabase.functions.invoke(name, { body });
  if (error) {
    if (error.name === "FunctionsFetchError") {
      throw new Error(
        `Could not reach the ${name} Edge Function. Deploy it and check APP_ORIGIN and the Supabase project URL.`
      );
    }
    if (error.name === "FunctionsHttpError" && error.context?.clone) {
      const response = await error.context.clone();
      const payload = await response.json();
      if (typeof payload?.error === "string") {
        throw new Error(payload.error);
      }
    }
    throw new Error(error.message);
  }
  if (data?.error) throw new Error(data.error);
  return data;
}

export function registerMember(memberCode, inviteCode, password) {
  return invokeFunction("register-member", {
    memberCode,
    inviteCode,
    password
  });
}

export function createMemberInvite(memberCode) {
  return invokeFunction("admin-create-member-invite", { memberCode });
}

export function createMemberPasswordResetCode(memberCode) {
  return invokeFunction("admin-reset-member-password", { memberCode });
}

export function submitMemberPasswordReset(memberCode, resetCode, password) {
  return invokeFunction("member-reset-password", {
    memberCode,
    resetCode,
    password
  });
}

export async function resetPassword(email) {
  const { error } = await supabase.auth.resetPasswordForEmail(email, {
    redirectTo: `${window.location.origin}/`,
  });

  if (error) throw error;
}

async function loadCommunityData() {
  if (!supabase) {
    throw new Error("Supabase is not configured.");
  }

  const { data, error } = await supabase.rpc("load_community_data");

  if (error) throw error;
  if (
    !data ||
    !Array.isArray(data.members) ||
    !Array.isArray(data.loans) ||
    !Array.isArray(data.transactions) ||
    !Array.isArray(data.monthlySavings) ||
    !Array.isArray(data.ledgerHistory) ||
    !Number.isInteger(Number(data.syncRevision))
  ) {
    throw new Error(
      "Normalized Supabase storage is not ready. Run the backup and normalized-storage SQL scripts."
    );
  }

  const externalBorrowers = data.members.filter(
    (member) => /^EXT\d{3}$/.test(member.id)
  );
  return {
    ...data,
    members: data.members.filter((member) => !/^EXT\d{3}$/.test(member.id)),
    externalBorrowers
  };
}

export async function logoutSupabase() {
  const { error } = await supabase.auth.signOut();
  if (error) throw error;
}

export async function getUserProfile(user) {
  if (!supabase || !user) return { role: "viewer" };

  const { data, error } = await supabase
    .from("user_profiles")
    .select("id, full_name, role, member_id")
    .eq("id", user.id)
    .single();

  if (error) {
    if (error.code === "42501") {
      throw new Error(
        "Supabase denied access to user_profiles. Run the GRANT repair SQL in the project README."
      );
    }
    throw new Error(`Profile/role not found: ${error.message}`);
  }

  if (data.role === "member") {
    const { data: identity, error: identityError } = await supabase.rpc(
      "get_current_member_identity"
    );
    if (identityError) {
      throw new Error(`Member assignment could not be verified: ${identityError.message}`);
    }
    if (!identity?.member_id || !identity?.member_code) {
      throw new Error("This account does not have a valid member assignment.");
    }

    return {
      ...data,
      member_id: identity.member_id,
      member_code: identity.member_code,
      full_name: identity.full_name,
      role: "member",
      email: user.email
    };
  }

  return {
    ...data,
    email: user.email
  };
}

export function subscribeToCommunityData(onData, onError) {
  if (!supabase) return () => {};

  let alive = true;
  let initialLoadComplete = false;
  let loading = false;
  let reloadRequested = false;

  const channel = supabase
    .channel("community-normalized-data")
    .on(
      "postgres_changes",
      {
        event: "*",
        schema: "public",
        table: "community_sync_state",
        filter: "id=eq.1",
      },
      () => {
        if (!alive) return;
        if (!initialLoadComplete) {
          reloadRequested = true;
          return;
        }
        void refresh("realtime");
      }
    )
    .subscribe((status) => {
      if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
        onError?.(new Error(`Realtime status: ${status}`), { source: "realtime" });
      }
    });

  async function refresh(source) {
    if (loading) {
      reloadRequested = true;
      return;
    }

    loading = true;
    let loadSource = source;

    do {
      reloadRequested = false;
      try {
        const data = await loadCommunityData();
        if (!alive) return;
        if (reloadRequested) {
          loadSource = "realtime";
          continue;
        }
        initialLoadComplete = true;
        onData(data);
      } catch (error) {
        if (!alive) return;
        onError?.(error, { source: loadSource });
      }
      loadSource = "realtime";
    } while (alive && reloadRequested);

    loading = false;
  }

  void refresh("initial");

  return () => {
    alive = false;
    supabase.removeChannel(channel);
  };
}

export async function saveCommunityData(data, expectedRevision) {
  if (!supabase) {
    throw new Error("Supabase is not configured.");
  }

  const { data: result, error } = await supabase.rpc(
    "sync_community_app_data",
    {
      p_data: data,
      p_expected_revision: expectedRevision
    }
  );

  if (error) throw error;
  return result;
}

export async function createCommunityMember({ name, phone, photo }) {
  if (!supabase) {
    throw new Error("Supabase is not configured.");
  }

  const { data, error } = await supabase.rpc("admin_add_community_member", {
    p_full_name: name,
    p_phone: phone,
    p_photo_url: photo || null
  });

  if (error) throw error;
  const member = data?.member;
  const revision = Number(data?.revision);
  if (
    !member ||
    !/^CS\d{3}$/.test(member.id) ||
    typeof member.name !== "string" ||
    typeof member.phone !== "string" ||
    typeof member.photo !== "string" ||
    !Number.isInteger(revision) ||
    revision < 1
  ) {
    throw new Error("Supabase returned an invalid new member record.");
  }

  return { member, revision };
}

export async function createExternalBorrower({ name, phone, photo }) {
  if (!supabase) {
    throw new Error("Supabase is not configured.");
  }

  const { data, error } = await supabase.rpc("admin_add_external_borrower", {
    p_full_name: name,
    p_phone: phone,
    p_photo_url: photo || null
  });

  if (error) throw error;
  const borrower = data?.borrower;
  const revision = Number(data?.revision);
  if (
    !borrower ||
    !/^EXT\d{3}$/.test(borrower.id) ||
    typeof borrower.name !== "string" ||
    typeof borrower.phone !== "string" ||
    typeof borrower.photo !== "string" ||
    !Number.isInteger(revision) ||
    revision < 1
  ) {
    throw new Error("Supabase returned an invalid external borrower record.");
  }

  return { borrower, revision };
}