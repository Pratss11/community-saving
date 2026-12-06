import {
  createServiceClient,
  handleOptions,
  response,
  sha256Hex,
  validMemberCode
} from "../_shared/member-auth.ts";

Deno.serve(async (request) => {
  const earlyResponse = handleOptions(request);
  if (earlyResponse) return earlyResponse;

  try {
    const body = await request.json();
    const memberCode = typeof body?.memberCode === "string"
      ? body.memberCode.trim().toUpperCase()
      : "";
    const resetCode = typeof body?.resetCode === "string"
      ? body.resetCode.trim().toUpperCase()
      : "";
    const password = typeof body?.password === "string" ? body.password : "";

    if (
      !validMemberCode(memberCode) ||
      !/^[A-HJ-NP-Z2-9]{20}$/.test(resetCode) ||
      password.length < 8 ||
      password.length > 128
    ) {
      return response({ error: "Member ID, reset code, or password is invalid." }, 400);
    }

    const service = createServiceClient();
    const { data: claim, error: claimError } = await service.rpc(
      "claim_member_password_reset_code",
      {
        p_member_code: memberCode,
        p_token_hash: await sha256Hex(resetCode)
      }
    );
    if (claimError) {
      console.error("Could not claim member password reset code:", claimError.message);
      return response({ error: "Could not process the password reset." }, 500);
    }
    if (!claim?.code_id || !claim?.audit_id || !claim?.auth_user_id) {
      return response({ error: "Member ID or reset code is invalid or expired." }, 400);
    }

    const { error: passwordError } = await service.auth.admin.updateUserById(
      claim.auth_user_id,
      { password }
    );
    if (passwordError) {
      console.error("Member password update failed:", passwordError.message);
      const { error: auditError } = await service.rpc(
        "complete_member_password_reset",
        {
          p_code_id: claim.code_id,
          p_audit_id: claim.audit_id,
          p_succeeded: false
        }
      );
      if (auditError) {
        console.error("Failed to record unsuccessful password reset:", auditError.message);
      }
      return response({ error: "Could not update the password. Contact your Admin for a new code." }, 500);
    }

    const { error: completionError } = await service.rpc(
      "complete_member_password_reset",
      {
        p_code_id: claim.code_id,
        p_audit_id: claim.audit_id,
        p_succeeded: true
      }
    );
    if (completionError) {
      console.error("Password changed, but reset audit completion failed:", completionError.message);
      return response({ success: true, auditWarning: true });
    }

    return response({ success: true });
  } catch (error) {
    console.error("Member password reset failed:", error);
    return response({ error: "Could not complete the password reset." }, 500);
  }
});
