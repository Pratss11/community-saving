// Runtime validation coverage for first-load auth and cloud-data readiness.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const client = {
    auth: {
      onAuthStateChange: vi.fn(),
      getSession: vi.fn(),
      signInWithPassword: vi.fn(),
      resetPasswordForEmail: vi.fn(),
      signOut: vi.fn()
    },
    from: vi.fn(),
    rpc: vi.fn(),
    functions: {
      invoke: vi.fn()
    },
    channel: vi.fn(),
    removeChannel: vi.fn()
  };

  return {
    client,
    createClient: vi.fn()
  };
});

vi.mock("@supabase/supabase-js", () => ({
  createClient: mocks.createClient
}));

let App;
let supabaseAdapter;

beforeAll(async () => {
  vi.stubEnv("VITE_SUPABASE_URL", "https://unit-test.supabase.co");
  vi.stubEnv("VITE_SUPABASE_ANON_KEY", "unit-test-key");
  mocks.createClient.mockReturnValue(mocks.client);
  supabaseAdapter = await import("./supabase.js");
  App = (await import("./App.jsx")).default;
});

afterAll(() => {
  vi.unstubAllEnvs();
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.createClient.mockReturnValue(mocks.client);
});

describe("initial application readiness", () => {
  it("renders a session loading screen before auth initialization completes", () => {
    const markup = renderToStaticMarkup(createElement(App));

    expect(markup).toContain("Checking secure session...");
  });

  it("returns a synchronous cleanup function for the realtime subscription", () => {
    const channel = {
      on: vi.fn(),
      subscribe: vi.fn()
    };
    channel.on.mockReturnValue(channel);
    channel.subscribe.mockReturnValue(channel);
    mocks.client.channel.mockReturnValue(channel);

    let resolveInitialLoad;
    mocks.client.rpc.mockImplementation(() => new Promise((resolve) => {
      resolveInitialLoad = resolve;
    }));

    const unsubscribe = supabaseAdapter.subscribeToCommunityData(vi.fn(), vi.fn());

    expect(unsubscribe).toEqual(expect.any(Function));
    unsubscribe();
    expect(mocks.client.removeChannel).toHaveBeenCalledWith(channel);

    resolveInitialLoad({
      data: {
        members: [],
        loans: [],
        transactions: [],
        monthlySavings: [],
        ledgerHistory: [],
        syncRevision: 0
      },
      error: null
    });
  });

  it("uses a buffered realtime update instead of a stale initial snapshot", async () => {
    let realtimeListener;
    let resolveInitialLoad;
    let resolveRefreshLoad;
    const channel = {
      on: vi.fn(),
      subscribe: vi.fn()
    };
    channel.on.mockImplementation((_event, _filter, listener) => {
      realtimeListener = listener;
      return channel;
    });
    channel.subscribe.mockReturnValue(channel);
    mocks.client.channel.mockReturnValue(channel);

    mocks.client.rpc
      .mockImplementationOnce(() => new Promise((resolve) => {
        resolveInitialLoad = resolve;
      }))
      .mockImplementationOnce(() => new Promise((resolve) => {
        resolveRefreshLoad = resolve;
      }));

    const onData = vi.fn();
    const unsubscribe = supabaseAdapter.subscribeToCommunityData(onData, vi.fn());
    const latestData = {
      members: [{ id: "latest" }],
      externalBorrowers: [],
      loans: [],
      transactions: [],
      monthlySavings: [],
      ledgerHistory: [],
      syncRevision: 2
    };
    realtimeListener({ eventType: "UPDATE" });
    resolveInitialLoad({
      data: {
        members: [{ id: "stale" }],
        loans: [],
        transactions: [],
        monthlySavings: [],
        ledgerHistory: [],
        syncRevision: 1
      },
      error: null
    });

    await vi.waitFor(() => {
      expect(resolveRefreshLoad).toEqual(expect.any(Function));
    });
    resolveRefreshLoad({ data: latestData, error: null });

    await vi.waitFor(() => {
      expect(onData).toHaveBeenCalledWith(latestData);
    });
    expect(mocks.client.rpc).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  it("ignores a stale session result after an auth event", async () => {
    let authListener;
    let resolveSession;
    const unsubscribe = vi.fn();
    const user = { id: "signed-in-user" };
    const onUser = vi.fn();
    const onError = vi.fn();
    mocks.client.auth.onAuthStateChange.mockImplementation((callback) => {
      authListener = callback;
      return { data: { subscription: { unsubscribe } } };
    });
    mocks.client.auth.getSession.mockImplementation(
      () => new Promise((resolve) => {
        resolveSession = resolve;
      })
    );

    const stop = supabaseAdapter.subscribeToAuth(onUser, onError);
    authListener("SIGNED_IN", { user });
    resolveSession({ data: { session: null }, error: null });
    await Promise.resolve();

    expect(onUser).toHaveBeenCalledTimes(1);
    expect(onUser).toHaveBeenCalledWith(user);
    expect(onError).not.toHaveBeenCalled();
    stop();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it("reports a rejected session initialization", async () => {
    const unsubscribe = vi.fn();
    const sessionError = new Error("Session lookup failed");
    const onError = vi.fn();
    mocks.client.auth.onAuthStateChange.mockReturnValue({
      data: { subscription: { unsubscribe } }
    });
    mocks.client.auth.getSession.mockRejectedValue(sessionError);

    const stop = supabaseAdapter.subscribeToAuth(vi.fn(), onError);

    await vi.waitFor(() => {
      expect(onError).toHaveBeenCalledWith(sessionError);
    });
    stop();
  });

  it("reports initial cloud-load failures instead of leaving loading unresolved", async () => {
    const channel = {
      on: vi.fn(),
      subscribe: vi.fn()
    };
    channel.on.mockReturnValue(channel);
    channel.subscribe.mockReturnValue(channel);
    mocks.client.channel.mockReturnValue(channel);

    const loadError = new Error("Initial query failed");
    mocks.client.rpc.mockResolvedValue({ data: null, error: loadError });

    const onError = vi.fn();
    const unsubscribe = supabaseAdapter.subscribeToCommunityData(vi.fn(), onError);

    await vi.waitFor(() => {
      expect(onError).toHaveBeenCalledWith(loadError, { source: "initial" });
    });
    unsubscribe();
  });

  it("rejects normalized snapshots without a sync revision", async () => {
    const channel = {
      on: vi.fn(),
      subscribe: vi.fn()
    };
    channel.on.mockReturnValue(channel);
    channel.subscribe.mockReturnValue(channel);
    mocks.client.channel.mockReturnValue(channel);
    mocks.client.rpc.mockResolvedValue({
      data: { members: [], loans: [], transactions: [] },
      error: null
    });

    const onError = vi.fn();
    const unsubscribe = supabaseAdapter.subscribeToCommunityData(vi.fn(), onError);

    await vi.waitFor(() => {
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining("Normalized Supabase storage is not ready")
        }),
        { source: "initial" }
      );
    });
    unsubscribe();
  });

  it("writes normalized records through the atomic Supabase RPC", async () => {
    const records = {
      members: [{ id: "CS001", name: "Member", phone: "", photo: "" }],
      loans: [],
      transactions: [{
        id: "payment-1",
        idempotencyKey: "7cb8da1e-c8c1-4ad9-9535-558a9d05db8c",
        memberId: "CS001",
        type: "regular",
        amount: 1000,
        date: "2027-01-01",
        month: "January",
        status: "active",
        ledgerLines: [{
          key: "saving",
          transactionType: "saving",
          fund: "general",
          fundDirection: 1,
          amount: 1000
        }]
      }]
    };
    mocks.client.rpc.mockResolvedValue({ data: { revision: 1 }, error: null });

    await expect(supabaseAdapter.saveCommunityData(records, 3)).resolves.toEqual({
      revision: 1
    });
    expect(mocks.client.rpc).toHaveBeenCalledWith(
      "sync_community_app_data",
      { p_data: records, p_expected_revision: 3 }
    );
  });

  it("creates a member through the admin-only Supabase RPC", async () => {
    const result = {
      member: {
        id: "CS041",
        name: "New member",
        phone: "5551234567",
        photo: ""
      },
      revision: 4
    };
    mocks.client.rpc.mockResolvedValue({ data: result, error: null });

    await expect(supabaseAdapter.createCommunityMember({
      name: "New member",
      phone: "5551234567",
      photo: ""
    })).resolves.toEqual(result);
    expect(mocks.client.rpc).toHaveBeenCalledWith(
      "admin_add_community_member",
      {
        p_full_name: "New member",
        p_phone: "5551234567",
        p_photo_url: null
      }
    );
  });

  it("creates an external borrower through the admin-only Supabase RPC", async () => {
    const result = {
      borrower: {
        id: "EXT001",
        name: "External borrower",
        phone: "5551234567",
        photo: ""
      },
      revision: 5
    };
    mocks.client.rpc.mockResolvedValue({ data: result, error: null });

    await expect(supabaseAdapter.createExternalBorrower({
      name: "External borrower",
      phone: "5551234567",
      photo: ""
    })).resolves.toEqual(result);
    expect(mocks.client.rpc).toHaveBeenCalledWith(
      "admin_add_external_borrower",
      {
        p_full_name: "External borrower",
        p_phone: "5551234567",
        p_photo_url: null
      }
    );
  });

  it("loads normalized records from the Supabase RPC", async () => {
    const externalBorrower = {
      id: "EXT001",
      name: "External borrower",
      phone: "5551234567",
      photo: ""
    };
    const remoteSnapshot = {
      members: [
        { id: "CS001", name: "Member", phone: "", photo: "" },
        externalBorrower
      ],
      loans: [],
      transactions: [],
      monthlySavings: [],
      ledgerHistory: [],
      syncRevision: 3
    };
    const snapshot = {
      ...remoteSnapshot,
      members: remoteSnapshot.members.filter((member) => !member.id.startsWith("EXT")),
      externalBorrowers: [externalBorrower]
    };
    mocks.client.rpc.mockResolvedValue({ data: remoteSnapshot, error: null });
    const channel = {
      on: vi.fn(),
      subscribe: vi.fn()
    };
    channel.on.mockReturnValue(channel);
    channel.subscribe.mockReturnValue(channel);
    mocks.client.channel.mockReturnValue(channel);
    const onData = vi.fn();

    const unsubscribe = supabaseAdapter.subscribeToCommunityData(onData, vi.fn());

    await vi.waitFor(() => {
      expect(onData).toHaveBeenCalledWith(snapshot);
    });
    expect(channel.on).toHaveBeenCalledWith(
      "postgres_changes",
      expect.objectContaining({
        table: "community_sync_state",
        filter: "id=eq.1"
      }),
      expect.any(Function)
    );
    unsubscribe();
  });

  it("maps a Member ID to its internal Supabase Auth email alias", () => {
    expect(supabaseAdapter.memberAuthEmail(" cs001 ")).toBe(
      "member-cs001@members.community-saving.invalid"
    );
    expect(() => supabaseAdapter.memberAuthEmail("not-a-member")).toThrow(
      "Enter a valid Member ID."
    );
  });

  it("uses Admin-issued reset codes so members set their own password", async () => {
    mocks.client.functions.invoke.mockResolvedValue({
      data: { resetCode: "ABCDEFGHJKLMNPQRSTUV" },
      error: null
    });

    await supabaseAdapter.createMemberPasswordResetCode("CS002");
    await supabaseAdapter.submitMemberPasswordReset(
      "CS002",
      "ABCDEFGHJKLMNPQRSTUV",
      "member-chosen-password"
    );

    expect(mocks.client.functions.invoke).toHaveBeenNthCalledWith(
      1,
      "admin-reset-member-password",
      { body: { memberCode: "CS002" } }
    );
    expect(mocks.client.functions.invoke).toHaveBeenNthCalledWith(
      2,
      "member-reset-password",
      {
        body: {
          memberCode: "CS002",
          resetCode: "ABCDEFGHJKLMNPQRSTUV",
          password: "member-chosen-password"
        }
      }
    );
  });

  it("explains how to fix an unreachable Edge Function", async () => {
    mocks.client.functions.invoke.mockResolvedValue({
      data: null,
      error: {
        name: "FunctionsFetchError",
        message: "Failed to send a request to the Edge Function"
      }
    });

    await expect(supabaseAdapter.createMemberInvite("CS002")).rejects.toThrow(
      "Deploy it and check APP_ORIGIN and the Supabase project URL."
    );
  });

  it("shows a safe error returned by an Edge Function", async () => {
    mocks.client.functions.invoke.mockResolvedValue({
      data: null,
      error: {
        name: "FunctionsHttpError",
        message: "Edge Function returned a non-2xx status code",
        context: {
          clone: () => ({
            json: async () => ({ error: "Member account is unavailable for registration." })
          })
        }
      }
    });

    await expect(supabaseAdapter.createMemberInvite("CS002")).rejects.toThrow(
      "Member account is unavailable for registration."
    );
  });
});
