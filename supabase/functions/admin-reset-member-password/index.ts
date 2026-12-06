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
      return response({ error: "Member account is unavailable." }, 404);
    }

    const resetCode = randomCode(20);
    const { error } = await admin.service.rpc("issue_member_password_reset_code", {
      p_member_code: body.memberCode.trim().toUpperCase(),
      p_token_hash: await sha256Hex(resetCode),
      p_admin_user_id: admin.user.id
    });

    if (error) {
      console.error("Could not issue member password reset code:", error.message);
      return response({ error: "Member account is unavailable for password reset." }, 400);
    }

    return response({ resetCode, expiresInHours: 24 });
  } catch (error) {
    console.error("Member password reset code creation failed:", error);
    return response({ error: "Could not create the password reset code." }, 500);
  }
});
