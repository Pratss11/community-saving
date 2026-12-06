import {
  createServiceClient,
  handleOptions,
  memberAuthEmail,
  response,
  sha256Hex,
  validMemberCode
} from "../_shared/member-auth.ts";

Deno.serve(async (request) => {
  const earlyResponse = handleOptions(request);
  if (earlyResponse) return earlyResponse;

  let createdUserId: string | null = null;
  let service: ReturnType<typeof createServiceClient> | null = null;

  try {
    const body = await request.json();
    const memberCode = typeof body?.memberCode === "string"
      ? body.memberCode.trim().toUpperCase()
      : "";
    const inviteCode = typeof body?.inviteCode === "string"
      ? body.inviteCode.trim().toUpperCase()
      : "";
    const password = typeof body?.password === "string" ? body.password : "";

    if (
      !validMemberCode(memberCode) ||
      !/^[A-HJ-NP-Z2-9]{20}$/.test(inviteCode) ||
      password.length < 8 ||
      password.length > 128
    ) {
      return response({ error: "Member ID, invitation code, or password is invalid." }, 400);
    }

    service = createServiceClient();
    const { data: created, error: createError } = await service.auth.admin.createUser({
      email: memberAuthEmail(memberCode),
      password,
      email_confirm: true
    });
    if (createError || !created.user) {
      console.error("Member Auth account creation failed:", createError?.message);
      return response({ error: "Member ID, invitation code, or password is invalid." }, 400);
    }
    createdUserId = created.user.id;

    const { error: registrationError } = await service.rpc("register_member_account", {
      p_member_code: memberCode,
      p_token_hash: await sha256Hex(inviteCode),
      p_auth_user_id: createdUserId
    });

    if (registrationError) {
      console.error("Member account assignment failed:", registrationError.message);
      const { error: deleteError } = await service.auth.admin.deleteUser(createdUserId);
      if (deleteError) {
        console.error("Unassigned Auth user cleanup failed:", deleteError.message);
      }
      return response({ error: "Member ID, invitation code, or password is invalid." }, 400);
    }

    return response({ success: true });
  } catch (error) {
    console.error("Member registration failed:", error);
    if (createdUserId && service) {
      const { error: deleteError } = await service.auth.admin.deleteUser(createdUserId);
      if (deleteError) {
        console.error("Unassigned Auth user cleanup failed:", deleteError.message);
      }
    }
    return response({ error: "Registration could not be completed." }, 500);
  }
});
