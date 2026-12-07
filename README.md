# Community Saving

Community savings and loan management app built with React and Vite. The app uses Supabase for authentication, shared records, and realtime updates.

## Setup

1. Install dependencies with `npm install`.
2. Copy `.env.example` to `.env.local`.
3. Set `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` (or `VITE_SUPABASE_PUBLISHABLE_KEY`) in `.env.local`.
4. Run `npm run dev`.

Do not put a Supabase service-role key in a Vite environment variable.

## Vercel deployment

Use the existing Vercel project and its current production branch. The project settings should be:

- Framework preset: **Vite**
- Root directory: repository root
- Install command: `npm ci`
- Build command: `npm run build`
- Output directory: `dist`
- Node.js version: **22.x** (Vite requires `^20.19.0` or `>=22.12.0`)

Keep the existing production `VITE_SUPABASE_URL` and either `VITE_SUPABASE_ANON_KEY` or `VITE_SUPABASE_PUBLISHABLE_KEY` settings; this feature adds no frontend environment variables. Do not expose `SUPABASE_SERVICE_ROLE_KEY` to the frontend. `APP_ORIGIN` in Supabase only needs changing if the production site origin changes; no Edge Function code changes or redeployment are required for combined fund utilization.

Apply the combined-fund database migration below before promoting the frontend. Then deploy through the existing Vercel Git integration by pushing the changes to its configured production branch, or use `vercel --prod` from an already-linked checkout. No `vercel.json` is required for this Vite app.

## Supabase setup

1. Enable Email/Password authentication in Supabase.
2. On a new Supabase project, run [`supabase/migrations/20261206_community_saving.sql`](./supabase/migrations/20261206_community_saving.sql) first. Do not rerun it on the already-configured project unless needed.
3. Before changing the current project’s storage, run [`supabase/backup_community_app_state.sql`](./supabase/backup_community_app_state.sql) in the Supabase SQL Editor and verify that it returns a backup row for `main`. This only snapshots the legacy `community_app_state` row; it does not back up normalized financial tables.
4. Then run [`supabase/migrations/20261207_normalized_storage.sql`](./supabase/migrations/20261207_normalized_storage.sql) in the same project. This is a Supabase schema/RPC setup, not a Firebase migration. It keeps the existing 40 normalized members and auth roles, starts with empty normalized financial tables, and does not copy, modify, or delete entries in `community_app_state` or its backup.
5. Create or invite the account that will administer the community. The current project uses `admin`, `treasurer`, and `member` roles; the app treats `member` as read-only.
6. To assign a role, replace the email in this example:

```sql
update public.user_profiles
set role = 'admin'
where id = (
  select id from auth.users where email = 'admin@example.com'
);
```

The normalized-storage script runs in a transaction. If it reports an error before `COMMIT`, correct the reported issue and rerun the full script; do not run only the remaining statements.

Do not change existing Admin or Treasurer profile roles during this cutover. Row-level security remains enabled; normalized reads/writes are performed through role-checked database functions.

To enable the Admin-only Add Member option, apply [`supabase/migrations/20261212_admin_add_member.sql`](./supabase/migrations/20261212_admin_add_member.sql) once after the existing normalized-storage and combined-fund migrations. It adds a role-checked member-creation RPC, allocates the next `CS###` ID atomically, and preserves all existing member and financial records. Do not rerun or modify earlier migrations.

To enable External Borrowers, apply [`supabase/migrations/20261213_external_borrowers.sql`](./supabase/migrations/20261213_external_borrowers.sql) once after the Add Member migration. It adds the `EXT###` identity flag and Admin-only creation RPC, while keeping external borrowers out of regular member counts and monthly savings. Existing loan, payment, fund-allocation, and interest calculations are reused unchanged.

If the app reports `Could not find the function public.load_community_data` in the schema cache, check whether the RPC was created:

```sql
select to_regprocedure('public.load_community_data()') as load_function,
       to_regprocedure('public.sync_community_app_data(jsonb,bigint)') as save_function;
```

If either result is `null`, run the backup script first (if not already backed up), then run the normalized-storage migration. If both functions exist, refresh PostgREST's schema cache instead:

```sql
notify pgrst, 'reload schema';
```

Do not rerun the full normalized-storage migration if it already completed; its preflight intentionally stops when normalized financial tables are populated.

If Supabase reports `permission denied for table user_profiles`, run:

```sql
grant usage on schema public to authenticated;
grant select on table public.user_profiles to authenticated;
grant execute on function public.can_manage_community_finances() to authenticated;
```

## Member registration and access

After normalized storage is configured, run [`supabase/migrations/20261208_member_self_service.sql`](./supabase/migrations/20261208_member_self_service.sql) once. It adds one-time registration invites, member-only identity/data RPCs, and password-reset audit records; it does not change member IDs or financial rows.

For Admin-issued password reset codes, run [`supabase/migrations/20261209_member_password_reset_codes.sql`](./supabase/migrations/20261209_member_password_reset_codes.sql) once after the member self-service migration.

Before enabling member registration, apply [`supabase/migrations/20261210_fix_member_registration_profile.sql`](./supabase/migrations/20261210_fix_member_registration_profile.sql) after the member self-service migration. It allows the auth trigger's default `viewer` profile and lets registration promote that unassigned profile to `member`. If earlier migrations were run manually, verify the existing schema before applying anything; do not blindly rerun them.

After normalized storage is active, take and verify a fresh Supabase project backup (or an authorized database dump) covering `members`, `loans`, `transactions`, `monthly_savings`, `community_app_payments`, and `community_sync_state`. The legacy backup script above is not sufficient for this step. Before applying [`supabase/migrations/20261211_combined_fund_utilization.sql`](./supabase/migrations/20261211_combined_fund_utilization.sql), verify the one-time preconditions in the SQL Editor:

```sql
select to_regprocedure('public.sync_community_app_data(jsonb,bigint)') as current_sync,
       to_regprocedure('public.sync_community_app_data_v1(jsonb,bigint)') as original_sync;

select id, revision
from public.community_sync_state
where id = 1;
```

Proceed only when `current_sync` is non-null, `original_sync` is null, and exactly one `community_sync_state` row is returned. The migration repeats these checks and aborts transactionally if they fail. Apply it once; do not rerun it or the normalized-storage migration. It keeps the existing sync RPC's revision check, records split loan funding and reversals in the existing ledgers, and rejects disbursements that exceed the locked available balances. It preserves historical transaction rows and loan amounts and does not change loan-interest calculations.

Deploy or redeploy the Edge Functions with the Supabase CLI:

```powershell
supabase functions deploy admin-create-member-invite
supabase functions deploy admin-reset-member-password
supabase functions deploy register-member
supabase functions deploy member-reset-password
```

Set `APP_ORIGIN` to the exact web-app origin so the functions allow browser requests from the deployed app. For local Vite development, the default is `http://localhost:5173`.

```powershell
supabase secrets set APP_ORIGIN=https://your-app.example
```

Supabase Edge Functions use the server-side `SUPABASE_SERVICE_ROLE_KEY`; never add it to `.env.local` or a `VITE_` variable. From the Admin account's Members page, create a registration invite and share its one-time code privately. The member registers with their existing Member ID and chooses their password.

For a forgotten password, the Admin creates a one-time reset code from the Members page and shares it privately. The member enters that code and chooses a new password. Admins cannot view or set the member's password. The reset action is audited with the Admin identity and timestamp. Admin/Treasurer email login remains unchanged.

Member accounts receive only their assigned member's records through the scoped database RPC and existing RLS rules. The member dashboard is read-only. Members who forget their password should contact their Admin to receive a one-time reset code.

## Data

- After normalized-storage setup, `members`, `loans`, `transactions`, and `monthly_savings` are the primary financial tables. `community_app_payments` stores the app-level payment identity/idempotency metadata needed to group ledger lines.
- The legacy `public.community_app_state` row `id = 'main'` is retained unchanged, and a point-in-time copy is stored in `public.community_app_state_backups`. Neither is deleted.
- `transactions` is an append-only ledger for payments, disbursements, reversals, and cancellation undo entries. `monthly_savings` stores the per-member/month aggregate, so multiple regular payments in a month do not violate its existing uniqueness constraint.
- User roles are stored in `public.user_profiles`.
- A browser-local copy is kept at `localStorage` key `community-saving-complete-v2`.
- Use **Data management → Download JSON** to create a backup before restoring or resetting records.
- When signed in, normalized Supabase data is authoritative. Restoring a JSON backup merges records; resetting marks active records cancelled instead of deleting financial history. The old JSONB snapshot is retained for reference but is not loaded into the new app.

There is no provider switch or data-migration flow in the app.
