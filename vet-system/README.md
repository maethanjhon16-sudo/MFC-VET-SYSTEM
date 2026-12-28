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

Email verification and password recovery use Resend. Set these Render environment variables:

- `RESEND_API_KEY`: the Resend API key. Keep it secret in Render, never in frontend code.
- `EMAIL_FROM`: a sender address on a domain verified in Resend, for example `MFC PET LIFE <noreply@example.com>`.
- `APP_PUBLIC_URL`: the public HTTPS origin of the Render service, such as `https://mfc-vet-system-fullstack.onrender.com`.

Verification links expire after 24 hours. Password-reset links expire after 60 minutes and remain
single-use. Raw tokens are not stored: only SHA-256 hashes are saved in Neon. Requests are rate
limited and return generic responses to avoid revealing account existence. Existing accounts are
preserved during schema migration; newly registered owners and doctors must verify their email
before signing in. If Resend is not configured, account creation still succeeds locally but email
delivery fails safely and the verification/resend endpoint should be used after configuration.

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
| `features/auth/authReducer.ts` | `authReducer` | current screen, reset-link email, doctor submit time |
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
| Choose a new password / Password updated (opened from an admin-issued link) | `screens/ResetPassword.tsx`, `screens/PasswordUpdated.tsx` |
| Registration Confirmation / Reset Link Sent / Doctor Pending Approval | `screens/*.tsx` on `StatusScreen` |

The hero panel is identical on all 10 frames, so it is one component (`HeroPanel.tsx`).

## Authentication and account data

Email/password registration and login are handled by the Node API and Neon, with scrypt
password hashes and server-side sessions in HttpOnly, SameSite cookies. Doctor sign-ups
remain pending until an administrator approves them. Admin accounts cannot self-register.

### Password recovery

There is no email provider yet, so recovery is administrator-assisted and uses expiring,
single-use links:

1. On **Forgot password**, the person enters their email. The API always replies "request
   received" (so it can't be used to discover which emails have accounts) and, for an active
   owner or doctor, adds a "Password reset requested" item to the administrators' activity feed.
2. An administrator opens **Account recovery**, finds the person, confirms who they are
   (phone, in person, etc.), and clicks **Create reset link**. The link is shown once, works
   once, expires after 60 minutes, and replaces any earlier link for that account. Only
   the SHA-256 hash of the token is stored.
3. The person opens the link (`/#reset-password=<token>`; the token is in the URL fragment, so
   it isn't sent to the server or in Referer headers, and the app removes it from the address
   bar), picks a new password, and all of their other sessions are signed out.

Administrator accounts can't be recovered this way; use `npm run db:reset-admin-password`.
Endpoints: `POST /api/auth/password-reset`, `POST /api/auth/password-reset/confirm`,
`GET /api/admin/users`, `POST /api/admin/users/:id/password-reset`. The `password_reset_tokens`
table is created automatically on startup. When an email provider is added later, the same token
flow can be reused: have `POST /api/auth/password-reset` email the link instead of notifying admins.
Do not use the prototype to collect real clinical or personal data before adding email
verification, privacy/consent policies, backups, and operational monitoring.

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

`npm run test` runs the focused appointment time-validation tests. `npm run icons` skips icons that
already exist; use `npm run icons -- --force` to re-download all.
Owner icon URLs were generated 2026-11-10 and expire 2026-11-17.
