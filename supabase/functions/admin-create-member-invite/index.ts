import {
  handleOptions,
  randomCode,
  requireAdministrator,
  response,
  sha256Hex,
  validMemberCode
} from "../_shared/member-auth.ts";

Deno.serve(async (request) => {
  const earlyResponse = handleOptions(request);
  if (earlyResponse) return earlyResponse;

  try {
    const admin = await requireAdministrator(request);
    if (!admin) return response({ error: "Administrator access is required." }, 403);

    const body = await request.json();
    if (!validMemberCode(body?.memberCode)) {
      return response({ error: "Member is unavailable for registration." }, 400);
    }

    const code = randomCode(20);
    const { error } = await admin.service.rpc("issue_member_registration_invite", {
      p_member_code: body.memberCode.trim().toUpperCase(),
      p_token_hash: await sha256Hex(code),
      p_admin_user_id: admin.user.id
    });

    if (error) {
      console.error("Could not issue member registration invitation:", error.message);
      return response({ error: "Member is unavailable for registration." }, 400);
    }

    return response({ inviteCode: code, expiresInHours: 24 });
  } catch (error) {
    console.error("Member registration invitation failed:", error);
    return response({ error: "Could not create the registration invitation." }, 500);
  }
});
