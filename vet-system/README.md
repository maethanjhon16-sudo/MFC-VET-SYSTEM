# VET SYSTEM — Authentication (desktop)

React + TypeScript implementation of the Figma frame **1 · AUTHENTICATION (Shared)**
(file `FVTtK3O7r0BBhP4NZ7AVmN`, node `250:19114`). Desktop only (1440×900 design).

## Run it

```bash
npm ci
npm run icons     # one-time: downloads the Figma icons into src/assets/icons
npm run dev
```

Authentication uses the local Node API and Neon database. Copy `.env.example` to `.env`
and set `DATABASE_URL` before using registration or sign-in. Never expose database or
bootstrap credentials through `VITE_` variables.

## Deploy to Render

The repository-root `render.yaml` configures a free Render Node web service that serves both
the Vite frontend and the API from the same origin. If you already deployed the earlier
static-site Blueprint, create the new `mfc-vet-system-fullstack` service first, verify it,
then remove the old static site if you no longer need it.
Use the URL shown for that **Web Service** after it deploys. Opening `/api/health` on that
URL must return JSON; if it shows the website HTML, you are still using the old Static Site
URL or the Web Service has not been deployed from this Blueprint.
The Render build explicitly installs development dependencies because Vite and TypeScript
are required to compile the frontend, even when `NODE_ENV=production`.

Create a free Neon Postgres project and copy its pooled connection string into
`DATABASE_URL` when Render prompts for the Blueprint secret. Keep this value on the Render
backend only; never put it in a `VITE_` variable or commit it to GitHub. The API initializes
its auth, pet, appointment, clinical-record, lab, messaging, availability, service, inventory,
and order schemas on first database use. Render health checks verify the web process;
`/api/health` reports whether a database URL is configured, not whether Neon is reachable.
The deployment uses Node 22.12 through 24 (required by the Vite build tool).

The local `.env.example` contains only a placeholder. For local full-stack development,
copy it to `.env`, replace the placeholder with your Neon pooled connection string, then run
`npm run dev`. The Vite dev server proxies `/api` to the local Node server. Do not commit
`.env`.

No email service is required. Owners can sign up and sign in immediately. Doctor accounts remain
pending until an administrator approves them; doctors must then sign in again.

Create the first administrator locally with `DATABASE_URL` and `ADMIN_BOOTSTRAP_PASSWORD`
set in the process environment, then run:

```bash
npm run db:create-admin -- admin@example.com
```

Use a unique password of at least 12 characters. The script prints no password and refuses
to overwrite an existing account. Never set the bootstrap password in frontend variables.
If the administrator already exists but its password needs changing, set
`ADMIN_BOOTSTRAP_PASSWORD` to a new unique password and run
`npm run db:reset-admin-password -- admin@example.com` instead. This updates only an existing
administrator with that email and signs out its existing sessions. Changing the
`ADMIN_BOOTSTRAP_PASSWORD` Render environment variable alone does not change a password
already stored in Neon.
To check the account, role, status, and password against the database configured in
`DATABASE_URL` without changing anything, run
`npm run db:check-admin -- admin@example.com` with `ADMIN_BOOTSTRAP_PASSWORD` set to the
password you plan to use for sign-in. The command never prints the password or its stored
hash. It prints a non-secret database target fingerprint; compare it to the fingerprint in
the Render Web Service logs to verify that both use the same Neon endpoint and database.
Rejected sign-ins are logged with only a reason (`account_not_found`, `role_mismatch`, or
`password_mismatch`), requested role, and that fingerprint. Email addresses and passwords
are never logged.

`npm run icons` is needed because the app only imports local SVG files, never the temporary
Figma asset URLs. Those URLs expire 7 days after 2026-11-03; if the script reports a failure,
re-export the icon from the **Icon Library** frame (`250:19009`) and update
`scripts/icons.manifest.json`.

## State management

Most screen state uses `useReducer`; view-local form drafts use `useState` where appropriate:

| Where | Reducer | Holds |
| --- | --- | --- |
| `features/auth/authReducer.ts` | `authReducer` | current screen, doctor submit time |
| `features/doctor/DoctorFlow.tsx` | `doctorReducer` | API-loaded appointments, patients, clinical reminders, selected view and search state |
| `features/doctor/DoctorWorkspacePages.tsx` | `workspaceReducer` | API-loaded clinical records, labs, follow-ups, inbox, clinic settings, inventory and orders |
| `hooks/useForm.ts` | `formReducer` | every form's field values + boolean toggles |
| `components/ui/PasswordField.tsx` | `visibilityReducer` | eye toggle (Figma `Visible=No/Yes`) |
| `App.tsx` | `appReducer` | active role workspace and sign-out |

## Screens → files

| Figma frame | Component |
| --- | --- |
| Role Selection | `screens/RoleSelection.tsx` |
| Owner Login / Doctor Login / Admin Login | `screens/LoginScreen.tsx` (`variant`) |
| Owner Sign-up | `screens/OwnerSignUp.tsx` (includes Province / City / Barangay) |
| Doctor Sign-up | `screens/DoctorSignUp.tsx` |
| Forgot Password | `screens/ForgotPassword.tsx` |
| Forgot Password / Request Received / Doctor Pending Approval | `screens/*.tsx` on `StatusScreen` |

The hero panel is identical on all 10 frames, so it is one component (`HeroPanel.tsx`).

## Authentication and account data

Email/password registration and login are handled by the Node API and Neon, with scrypt
password hashes and server-side sessions in HttpOnly, SameSite cookies. Owner registration
creates a session immediately. Doctor sign-ups remain pending until an administrator approves
them. Admin accounts cannot self-register. Email verification and Resend have been removed;
legacy verification columns/tables from earlier deployments are left unused rather than dropped.

### Password recovery

Password recovery is reviewed by an administrator and completed locally with the CLI:

1. The account holder submits **Forgot password**. The API gives a generic response and, if the
   active owner/doctor account exists, creates a request and an administrator activity notification.
2. In **Account recovery**, an administrator verifies the person's identity out of band and
   approves or declines the request. Approved requests remain visible until the CLI completes them.
3. From a trusted local project checkout connected to the clinic database, use PowerShell to
   enter the new password without echoing it or putting it in shell history:

   ```powershell
   $secure = Read-Host "New password" -AsSecureString
   $env:USER_RESET_PASSWORD = [System.Net.NetworkCredential]::new("", $secure).Password
   npm run db:reset-user-password -- user@example.com
   Remove-Item Env:USER_RESET_PASSWORD
   Remove-Variable secure
   ```

   Set `DATABASE_URL` in the local `.env` file to the clinic's Neon connection string first.
   The command requires an approved request, accepts passwords from 12 to 128 bytes, stores only
   the scrypt hash, revokes all of that user's sessions, and marks the request completed. Give the
   new password only to the verified account holder through a trusted channel, and ask them to
   change it after signing in. Never put the password in the command arguments, a committed file,
   or frontend environment variables. Do not commit `.env`.

Declining closes the request without changing the account. Administrator passwords remain a
separate flow: `npm run db:reset-admin-password -- admin@example.com` with
`ADMIN_BOOTSTRAP_PASSWORD` set securely in the process environment. Legacy emailed reset tokens
are invalidated and no longer have a confirmation endpoint. The `password_reset_tokens` table is
retained for compatibility with existing databases; the application no longer issues links.

### Unreliable connections

The browser API client times out requests after 10 seconds. Safe `GET` requests retry network
failures, HTTP 408, and server errors up to two times with increasing short delays; identical
in-flight reads share one request. Writes are never automatically retried because the server may
have completed an action even if its response was lost. In that case, check the action's status
before submitting it again. The app shows an offline banner when the browser reports a lost
connection and a brief recovery notice when it returns. Background refreshes pause while the
browser tab is hidden.

### Neon backup and recovery

The Free Neon plan currently provides a six-hour point-in-time restore history (up to 1 GB of
history), one manual snapshot, and no scheduled snapshots. Snapshot storage may incur a charge.
For an independent backup, use `npm run db:backup-neon`; test restoring it only into a new,
isolated Neon branch/database with `npm run db:restore-neon -- <archive filename>`. The scripts
require direct (unpooled) Neon URLs in local `.env`, verify custom-format archives/checksums,
and keep backups out of Git. Read the [Neon backup and recovery runbook](./docs/neon-backup-recovery.md)
before creating snapshots or restoring data.

## Pet owner and doctor workspaces (desktop)

Home, Services, Service Details, Shop, Product Details, Schedule, appointment booking, and
appointment history live in `src/features/owner/` (state in `ownerReducer.ts`, shell/nav in
`src/components/owner/`). After login as Pet Owner you land on Owner Home. Cart and Messages
remain "coming soon" pages.

Owners can request appointments from the Schedule page or service screens. Requests are stored in
Neon and start pending; active doctors and administrators can confirm or decline them from their
workspace. The API validates the allowlisted services, future date range, clinic hours
(Asia/Manila, Monday–Saturday, 8 AM–6 PM), and service duration. Confirmations are serialized per
doctor and rejected when they overlap an existing confirmed appointment. Owners can cancel their
own pending requests. For future confirmed visits, owners can request cancellation or choose an
available new time with the same veterinarian. The original visit remains confirmed until an
assigned veterinarian or administrator approves the change; requested reschedule slots are checked
again at approval and are not held while pending. Doctors can mark confirmed visits complete after the scheduled start time;
the completed status is saved and visible in the owner's appointment history and notifications.

The doctor workspace (`src/features/doctor/DoctorFlow.tsx`) loads appointments, patient profiles,
clinical records, labs, follow-ups, inbox conversations, clinic services, inventory, orders, doctor
profile, availability, and preferences through authenticated staff APIs backed by Neon. Dashboard
totals and reminders are derived from those responses. Search, selected items, filters, and unsaved
form drafts remain transient in the browser.

The admin activity feed prioritizes unread updates and loads older entries in pages. Its role, event
type, and read-status filters apply to the activity entries currently loaded.

`npm run test` runs the server rule, request-resilience, and Neon backup safety checks.
`npm run icons` skips icons that already exist; use `npm run icons -- --force` to re-download all.
Owner icon URLs were generated 2026-11-10 and expire 2026-11-17.
