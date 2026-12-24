# Bin Smart Server

Express 5 + TypeScript API for **Bin Smart**, the Smart Waste Collection & Recycling Platform.

## Requirements

- Node.js 22+
- npm
- MongoDB Atlas database for development (`binsmart_dev`) and tests (`binsmart_test`)

## Setup

```bash
npm install
cp .env.example .env   # then fill in real values (never commit .env)
npm run dev
```

`GET http://localhost:4000/api/health` returns service and database status.

## Environment variables

See `.env.example`. The server refuses to start when required values are missing or invalid. In test mode the database name in `MONGODB_URI_TEST` must end in `_test`; non-test environments refuse `*_test` databases. `BETTER_AUTH_URL` must share the client origin (`CLIENT_URL`) so auth cookies and OAuth callbacks are first-party.

- `BETTER_AUTH_SECRET`: at least 32 random characters. Never expose or log it.
- `BETTER_AUTH_URL`: the public app origin (Next.js), e.g. `http://localhost:3000`. Auth routes are served by Express at `/api/auth/*` and reached through the app proxy.
- `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`: Google OAuth credentials. Authorized redirect URI: `${BETTER_AUTH_URL}/api/auth/callback/google` (dev: `http://localhost:3000/api/auth/callback/google`).

## Authentication and roles

Better Auth runs inside Express with the MongoDB adapter. It owns the `user`, `session`, `account` and `verification` collections. Sessions are HttpOnly, SameSite=Lax cookies (`binsmart.session_token`; `Secure` in production) valid for 7 days. JWT support is deferred to Section 30; all business APIs use the same session/role middleware in the meantime.

- `POST /api/auth/sign-up/email`: public signup requires full name, valid Bangladeshi phone, and a password of 8–128 characters containing a letter and a digit. Always creates a `customer`.
- `POST /api/auth/sign-in/email`, `POST /api/auth/sign-in/social` (Google), `POST /api/auth/sign-out`, `GET /api/auth/get-session`: Better Auth endpoints.
- `GET /api/me`: authenticated; always re-reads the current database user and returns `{ id, role, name, email, phone, image, onboardingComplete, mustChangePassword }`. No-store.
- `POST /api/me/complete-profile`: authenticated; sets a valid phone (and optional full name) for Google onboarding that starts without a phone.
- `POST /api/me/change-password`: authenticated wrapper around Better Auth. Validates the new password policy, requires the current password, revokes other sessions, and clears `mustChangePassword` only after a successful change.
- Roles: `customer` (default), `operator`, `admin`. `role`, `disabledAt` and `mustChangePassword` are never accepted from public/profile payloads.
- Middleware in `src/middleware/auth.ts`: `requireAuth` re-reads the database user and rejects disabled accounts; `requireRole(...roles)` enforces allowed roles; `requireCompleteCustomer` rejects customers without a valid phone (`403 PROFILE_INCOMPLETE`). Accounts with `mustChangePassword=true` are blocked from all API routes except `/api/me` and password change (`403 PASSWORD_CHANGE_REQUIRED`).
- No implicit account linking: a Google sign-in whose email already belongs to another sign-in method is rejected instead of being linked.

### Admin setup

There is no bootstrap route, CLI requirement, default admin, or public way to become an admin. Register a normal account, then edit that user's `role` field to `"admin"` in MongoDB Atlas. Role and disabled status changes take effect on the next request.

Operators are created later from the Admin area with a temporary password and `mustChangePassword=true`; their first login must change the password.

## Scripts

| Command | Purpose |
|---|---|
| `npm run dev` | Start with watch mode |
| `npm run build` | Compile to `dist/` |
| `npm start` | Run compiled server |
| `npm run lint` | ESLint |
| `npm run typecheck` | TypeScript check |
| `npm test` | Vitest unit + integration tests (uses `MONGODB_URI_TEST`) |

## Behavior notes

- `GET /api/me` and `/api/me/*` return the standard JSON error shape with `Cache-Control: no-store`. Better Auth's own `/api/auth/*` endpoints return Better Auth's JSON shape (`{ code, message }`).
- Better Auth's origin checks remain enabled in every environment, including tests.
- `/api/me/change-password` clears `mustChangePassword` only after a successful password change; failed attempts leave the flag set.
- Logs redact cookies, authorization headers, passwords and tokens. Never log `.env` values.

## Response conventions

- Success: `{ "data": ... }`; lists add `meta`.
- Error: `{ "error": { "code", "message", "fields"? } }`.
- Every response carries `x-request-id`.
