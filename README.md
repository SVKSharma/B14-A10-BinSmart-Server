<div align="center">

<h1 style="font-size: 3rem; font-weight: 800;">
	<img src="https://binsmart-svk.vercel.app/icon.svg" width="48" height="48" alt="Bin Smart icon" style="vertical-align: middle; margin-right: 0.3em;" /> Bin Smart Server / <font color="#155E43">The engine behind the loop</font>
</h1>

<h3 style="font-size: 1.1rem; font-weight: 700;"><font color="#155E43">B14-A10 · Bin Smart · Smart Waste Collection & Recycling</font></h3>

<h2 style="font-size: 1.8rem; font-weight: 800;">One secure API for every pickup, payment and recycling record.</h2>

Authentication, pricing, scheduling, collections, sandbox payments, recycling, notifications and analytics — all enforced on the server and built for the Bin Smart platform.

**Live API:** <a href="https://binsmart-server.vercel.app/" target="_blank" rel="noopener noreferrer">Open Bin Smart API</a>

[![Live API](https://img.shields.io/badge/Live%20API-Bin%20Smart%20Server-155E43?style=for-the-badge)](https://binsmart-server.vercel.app/)
[![Client App](https://img.shields.io/badge/Client%20App-Open%20Bin%20Smart-E56B4A?style=for-the-badge)](https://binsmart-svk.vercel.app/)

</div>

---

## 🔗 Project Links

| Resource | Link |
| --- | --- |
| ⚙️ **Live API** | [binsmart-server.vercel.app](https://binsmart-server.vercel.app/) · [Health check](https://binsmart-server.vercel.app/api/health) |
| 🌐 **Live website** | [binsmart-svk.vercel.app](https://binsmart-svk.vercel.app/) |
| 🗄️ **Server repository** | [SVKSharma/B14-A10-BinSmart-Server](https://github.com/SVKSharma/B14-A10-BinSmart-Server) |
| 💻 **Client repository** | [SVKSharma/B14-A10-BinSmart-Client](https://github.com/SVKSharma/B14-A10-BinSmart-Client) |

> **This is the backend repository.** The Next.js App Router interface that customers, operators, and admins use lives in the [client repository](https://github.com/SVKSharma/B14-A10-BinSmart-Client). Run both projects locally for the full experience.

---

<h2 style="font-size: 1.5rem; font-weight: 800;"><font color="#155E43">About Bin Smart Server</font></h2>

Bin Smart Server is the Express 5 + TypeScript REST API behind Bin Smart, a smart waste collection and recycling platform. It is built with MongoDB and Mongoose, Better Auth, Zod, JOSE, Pino, the Gemini API, and an SSLCommerz sandbox adapter. It serves the public catalog, role-based workspaces, pickup lifecycle, hosted checkout verification, recycling completion, notifications, and dashboard analytics.

The server is the single source of truth for identity, permissions, pricing, state transitions, and payment outcomes. Public clients can read only active catalog data; signed-in customers act only on their own requests; operators act only on their assigned collections; and admins manage the platform through guarded workflows. Everything important is enforced here, not in the browser.

> **Every price, permission and state change is decided on the server.**

<h2 style="font-size: 1.5rem; font-weight: 800;"><font color="#155E43">♻️ How the Loop Works</font></h2>

| Role | Server-side responsibilities |
| --- | --- |
| **Customer** | Owns pickup requests, cancellation while eligible, and payment attempts. Reads only their own requests, payments, notifications, and dashboard. |
| **Operator** | Sees only assigned requests. Schedules pickups, records collected weights and proof, confirms the server-calculated final fee, and records per-item recycling. |
| **Admin** | Reviews all requests, assigns or reassigns operators, rejects or cancels eligible requests, manages catalog/locations/operators, and reads platform analytics. |

1. **Public catalog:** unauthenticated clients read active waste categories, single categories by slug, and active service areas.
2. **Request creation:** a customer submits categories, estimated grams, service area, pickup address, preferred date and slot, and optional images. The server prices every line, assigns the next request number, and saves immutable snapshots.
3. **Review and scheduling:** an admin approves and assigns an active operator. The operator confirms or reschedules the pickup with Dhaka calendar rules.
4. **Collection and payment:** the operator records actual grams per item, notes, and an optional proof photo; confirms the final fee; and the customer pays through SSLCommerz sandbox checkout. Payment state changes only after server-to-server verification.
5. **Recycling and completion:** once paid, the operator splits each item into recyclable and non-recyclable grams that equal the collected weight, chooses an active recycling centre, adds notes, and completes the request when every item is processed.

<h2 style="font-size: 1.5rem; font-weight: 800;"><font color="#155E43">🌟 Key Features</font></h2>

- **Customer-only registration:** Email/password signup creates a `customer` account with full name, valid Bangladeshi mobile number, and a strong password. Google OAuth is supported without implicit account linking. There is no admin or operator signup route.
- **Better Auth sessions:** The MongoDB adapter stores users, sessions, accounts, verification rows, and JWKS keys. Sessions use HttpOnly, SameSite=Lax cookies, and every auth response is marked `no-store`.
- **15-minute JWT access tokens:** Better Auth's JWT plugin issues EdDSA tokens from `/api/auth/token` with only `sub` and `sid` claims. JWKS keys rotate weekly with a grace period. Business routes accept Bearer tokens only and never accept session cookies.
- **Strict RBAC and ownership:** Role and account status are re-read from MongoDB on every request. Customers, operators, and admins are isolated with dedicated route guards; operators only see their own assignments; customers only see their own requests and payments.
- **Forced password and onboarding flows:** Operators created by Admin receive a temporary password and must change it before any workspace API works. Google-created customers must add a phone number before customer features unlock. Disabled accounts are blocked immediately and their sessions are revoked.
- **Admin-created operator accounts:** Create operators with a temporary password, edit profile details and photos, activate or deactivate accounts, and delete only operators with no request history. Deactivation is refused while blocking assignments exist.
- **Public catalog API:** Unauthenticated reads expose active waste categories, single categories by slug, and active service areas. Successful reads allow short public caching while errors stay `no-store`.
- **Catalog and location administration:** Full CRUD for waste categories, service areas, and recycling centres with strict validation, soft delete, slug stability, image ownership checks, in-use delete guards, and server-side search, filters, sorting, and pagination.
- **Pickup request workflow:** Customers submit requests with 1–20 categories, estimated grams, service area, pickup address, preferred date and slot, optional instructions, and optional waste photos. The server generates `BS-YYYY-000001` request numbers and calculates all prices.
- **Server-authored pricing and snapshots:** Per-line pricing uses integer grams and integer poisha with half-up rounding. Customer, category, area, unit-price, and image snapshots are saved at submission so later catalog edits never rewrite old requests or fees.
- **Request review and assignment:** Admins approve and assign an active operator, reassign approved or scheduled requests, reject requested jobs with a reason, and cancel eligible requests. Every transition is a single conditional database update.
- **Operator scheduling and collection:** Operators confirm or reschedule pickups, record actual collected weights for every item, add notes and proof photos, and confirm the server-calculated final fee. Final fees are immutable once payment opens.
- **SSLCommerz sandbox payments:** Pay Now creates or resumes hosted checkout. Return, IPN, and lookup callbacks are verified server-to-server against the stored attempt, checking transaction id, amount, and currency before changing state. Duplicate, parallel, and late callbacks converge safely.
- **Recycling and completion:** Operators split each collected item into recyclable and non-recyclable grams that must sum exactly to the collected weight, choose an active recycling centre, add required notes, and mark the request completed once every item is processed. Completed records are read-only.
- **Event-driven notifications:** Request, collection, payment, recycling, and completion events create deduplicated in-app notifications for the right recipients. Notifications never roll back a business change and are always scoped to the signed-in user.
- **Role dashboard analytics:** MongoDB aggregation pipelines feed customer, operator, and admin overviews: live cards, zero-filled status distributions, 12-month Dhaka series, waste categories, recycling breakdowns, service-area statistics, and recycling-centre performance.
- **AI recycling assistant:** A customer-only Gemini endpoint answers sorting and recycling questions using active catalog reference data, strict history limits, prompt-isolation rules, primary/fallback model support, a 15-second timeout, and a per-user rate limit.
- **Safe image uploads:** Uploads pass through authentication, role and purpose checks, size limits, magic-byte type validation, and dimension checks before being stored through ImgBB. Database records track ownership, attachment, and orphan status.
- **Production hardening:** Helmet headers, API and per-user rate limits, strict `z.strictObject` payloads, Pino redaction, request ids, structured errors, no-store guards, and no permissive CORS (the client proxies `/api/*` through its own origin).

<h2 style="font-size: 1.5rem; font-weight: 800;"><font color="#155E43">🔐 Authentication & Security</font></h2>

Bin Smart Server uses **Better Auth** with the **MongoDB adapter** for account storage and sessions, and the **Better Auth JWT plugin** for stateless API access tokens.

1. A customer registers with name, email, Bangladeshi phone, and password, or signs in with Google. Public signup always creates a `customer`; Google signups without a phone complete onboarding later.
2. Better Auth stores users, sessions, accounts, verification rows, and JWKS keys in MongoDB. The session cookie is HttpOnly, SameSite=Lax, Secure in production, and valid for seven days.
3. `GET /api/auth/token` requires that session cookie and returns a 15-minute EdDSA access JWT. The token contains `sub` (user id) and `sid` (session id), plus issuer, audience, and timestamps — never role, email, phone, or profile claims.
4. Every business route requires `Authorization: Bearer <token>` and ignores session cookies. Missing, malformed, expired, wrong-key, wrong-issuer, revoked-session, or wrong-audience tokens return `401 UNAUTHENTICATED`.
5. The auth middleware verifies the JWT signature against the server's cached JWKS with `jose`, refreshes the JWKS once on an unknown key id, checks the session is still active, re-reads the user from MongoDB, and blocks disabled accounts and forced-password operators. Customer routes additionally require a complete phone profile.
6. Authorization is enforced per route and per record: `requireRole(...)`, session-pinned ownership queries, validated strict payloads, and server-authored prices, fees, statuses, payment outcomes, and attachment ownership.
7. Admin accounts are promoted manually in MongoDB Atlas. Operators are created by an Admin with a temporary password and `mustChangePassword: true`; no route accepts self-promotion or arbitrary role changes.

Better Auth's origin and CSRF checks stay enabled, disabled accounts cannot mint tokens, and a Google sign-in whose email already belongs to another login method is rejected instead of being implicitly linked. The API never trusts a browser-supplied user id, role, price, total, payment status, or file URL.

<h2 style="font-size: 1.5rem; font-weight: 800;"><font color="#155E43">🛠️ Technologies Used</font></h2>

- **Runtime:** Node.js 22+, Express 5, TypeScript 6 (strict mode)
- **Database:** MongoDB Atlas, Mongoose 9, native MongoDB driver for the Better Auth adapter
- **Authentication:** Better Auth, `better-auth/adapters/mongodb`, Better Auth JWT plugin, `jose` (EdDSA/JWKS)
- **Validation:** Zod 4 strict object schemas, shared auth policy helpers
- **Security & Operations:** Helmet, express-rate-limit, Pino and pino-http with redaction, request ids, structured error handling
- **File Uploads:** Multer, `file-type`, `image-size`, ImgBB API v1
- **Payments:** Provider-neutral adapter, SSLCommerz sandbox hosted checkout, validation API and transaction lookup API
- **AI:** `@google/genai` with primary and fallback Gemini models
- **Domain Utilities:** Asia/Dhaka calendar helpers, integer poisha pricing, integer gram weights, request numbering
- **Testing:** Vitest, Supertest, injected fakes for external providers
- **Tooling:** tsx, ESLint, TypeScript, cross-env

<h2 style="font-size: 1.5rem; font-weight: 800;"><font color="#155E43">🧭 API Overview</font></h2>

`GET /` is a public status endpoint that confirms the server is running. All application API routes live under `/api`; protected routes return `Cache-Control: no-store` and require a Bearer access token.

| Area | Base endpoint | Access | Highlights |
| --- | --- | --- | --- |
| Root status | `GET /` | Public | Returns `{ success: true, message: "Bin Smart Server is running" }` |
| Health | `GET /api/health` | Public | Service and database status |
| Authentication | `ALL /api/auth/*` | Cookie or public | Better Auth signup, login, Google OAuth, sign-out, session, token, JWKS |
| Public catalog | `/api/public/categories`, `/api/public/areas` | Public | Active categories, category by slug, active areas |
| Profile | `/api/me`, `/api/me/complete-profile`, `/api/me/change-password` | Bearer JWT | Identity, self-profile, onboarding, password change |
| Uploads | `POST /api/uploads` | Bearer JWT | Validated ImgBB uploads by purpose and role |
| Notifications | `/api/notifications*` | Bearer JWT | List, unread count, mark one read, mark all read |
| Customer | `/api/customer/requests*`, `/api/customer/payments*`, `/api/customer/dashboard` | Customer Bearer JWT | Create, track, cancel, pay, review history, dashboard |
| AI assistant | `POST /api/ai/chat` | Customer Bearer JWT | Recycling questions with rate limit and timeout |
| Operator | `/api/operator/requests*`, `/api/operator/recycling*`, `/api/operator/dashboard` | Operator Bearer JWT | Schedule, collect, confirm fee, process recycling, complete |
| Admin | `/api/admin/requests*`, `/api/admin/categories*`, `/api/admin/areas*`, `/api/admin/recycling-centers*`, `/api/admin/operators*`, `/api/admin/dashboard` | Admin Bearer JWT | Requests, catalog, locations, operators, analytics |
| Payment callbacks | `/api/payments/sslcommerz/*` | Public, verified | IPN processing and browser return redirects |

**Request lifecycle:**

```text
REQUESTED → APPROVED → SCHEDULED → COLLECTED → AWAITING_PAYMENT → PAID → COMPLETED
     │            │          │
     └─ REJECTED  └──────────┴─ CANCELLED
```

- Request statuses: `REQUESTED`, `APPROVED`, `SCHEDULED`, `COLLECTED`, `AWAITING_PAYMENT`, `PAID`, `COMPLETED`, `REJECTED`, `CANCELLED`.
- Payment statuses: `UNPAID`, `PENDING`, `PAID`, `FAILED`.
- Payment attempts: `PENDING`, `SUCCESS`, `FAILED`, `CANCELLED`, `NEEDS_REVIEW`.
- Scheduling and collection use conditional single-document updates with observed status and timestamp guards, so concurrent actions cannot produce stale writes or duplicate timeline entries.
- A payment attempt reserves checkout with a unique `activeKey` index. A partial unique index allows at most one `SUCCESS` payment per request. Late or mismatched confirmed outcomes move to `NEEDS_REVIEW` instead of marking requests paid.

**Response conventions:**

- Success: `{ "data": ... }`; list responses add `meta`.
- Error: `{ "error": { "code", "message", "fields"? } }`.
- Every response includes `x-request-id`.
- Protected and auth responses use `Cache-Control: no-store`.

<h2 style="font-size: 1.5rem; font-weight: 800;"><font color="#155E43">🗃️ Data Model</font></h2>

| Collection | Purpose |
| --- | --- |
| `user`, `session`, `account`, `verification`, `jwks` | Better Auth identity, session, credential, and signing-key storage |
| `wastecategories` | Live and soft-deleted waste categories with slug, image, accepted examples, integer poisha rate, and active flag |
| `serviceareas` | Pickup service areas with name, city, description, active flag, and soft delete |
| `recyclingcenters` | Recycling facilities with name, address, description, active flag, and soft delete |
| `collectionrequests` | Requests with embedded items, snapshots, schedule, collection, recycling fields, timeline, and lifecycle statuses |
| `payments` | Checkout attempts with transaction id, amount in poisha, provider fields, status, timeline, and review reason |
| `uploads` | Uploaded image metadata, owner, purpose, attachment, and orphan status |
| `notifications` | Per-user notification rows with type, title, body, link, read timestamp, and dedupe key |
| `counters` | Atomic yearly request-number counters |

- Money is stored as integer poisha; weights are stored as integer grams.
- Snapshots of the customer, categories, service area, prices, and images inside requests stay immutable after submission or processing.
- Live uniqueness uses partial indexes over non-deleted rows so soft-deleted slugs and names can be reused.
- Request-number counters use `BS-YYYY-000001` with the Dhaka calendar year and atomic `$inc`.

<h2 style="font-size: 1.5rem; font-weight: 800;"><font color="#155E43">📂 Project Structure</font></h2>

```text
bin-smart-server/
├── src/
│   ├── app.ts                  # Express app factory and default app export
│   ├── server.ts               # Local process entry point
│   ├── config/
│   │   ├── auth.ts             # Better Auth + JWT plugin
│   │   ├── database.ts         # MongoDB connection and deduplication
│   │   ├── env.ts              # Validated environment access
│   │   ├── env-schema.ts       # Required/optional env rules
│   │   ├── gemini.ts           # Gemini client and model fallback
│   │   ├── jwt.ts              # JWKS fetch and token verification
│   │   └── logger.ts           # Pino logger with redaction
│   ├── lib/                    # Pricing, request numbers, Dhaka dates, errors
│   ├── middleware/             # Bearer auth, error handling, uploads, rate limits
│   ├── models/                 # Request, payment, catalog, upload, notification models
│   ├── routes/                 # Public, customer, operator, admin, auth, AI routers
│   ├── services/               # Business logic, payments, analytics, AI, seeds
│   ├── scripts/                # Catalog seed, demo seed, notification seed
│   └── types/                  # Shared TypeScript types
├── tests/
│   ├── unit/                   # Pricing, env, auth policy, AI, ImgBB, SSLCommerz
│   ├── helpers/                # Test auth/session helpers
│   └── *.test.ts               # API and integration suites
├── .env.example
├── eslint.config.js
├── package.json
├── tsconfig.json
└── vitest.config.ts
```

<h2 style="font-size: 1.5rem; font-weight: 800;"><font color="#155E43">🚀 Getting Started</font></h2>

Follow these steps to run the Bin Smart server locally.

### 1. Requirements

- Node.js 22+
- npm
- MongoDB Atlas database for development (`binsmart_dev`) and tests (`binsmart_test`)

### 2. Clone the repository

Using HTTPS:

```bash
git clone https://github.com/SVKSharma/B14-A10-BinSmart-Server.git
cd B14-A10-BinSmart-Server
```

Using SSH:

```bash
git clone git@github.com:SVKSharma/B14-A10-BinSmart-Server.git
cd B14-A10-BinSmart-Server
```

### 3. Install dependencies

```bash
npm install
```

### 4. Create the environment file

Copy `.env.example` to `.env` and fill in real values. Never commit `.env` or `.env.local`.

```bash
cp .env.example .env
```

```bash
NODE_ENV=development
PORT=4000
CLIENT_URL=http://localhost:3000
SERVER_PUBLIC_URL=http://localhost:4000
MONGODB_URI=mongodb+srv://USER:PASSWORD@CLUSTER_HOST/binsmart_dev
MONGODB_URI_TEST=mongodb+srv://USER:PASSWORD@CLUSTER_HOST/binsmart_test
BETTER_AUTH_SECRET=REPLACE_WITH_AT_LEAST_32_RANDOM_CHARACTERS
BETTER_AUTH_URL=http://localhost:3000
GOOGLE_CLIENT_ID=REPLACE_WITH_GOOGLE_CLIENT_ID
GOOGLE_CLIENT_SECRET=REPLACE_WITH_GOOGLE_CLIENT_SECRET
IMGBB_API_KEY=REPLACE_WITH_IMGBB_API_KEY
GEMINI_API_KEY=
PAYMENT_PROVIDER=sslcommerz
PAYMENT_SANDBOX=true
SSLCOMMERZ_STORE_ID=
SSLCOMMERZ_STORE_PASSWORD=
```

| Variable | Required | Description |
| --- | --- | --- |
| `NODE_ENV` | No | `development` by default; `test` switches to `MONGODB_URI_TEST`; `production` enables HTTPS validation for public URLs |
| `PORT` | No | Local listening port; defaults to `4000` |
| `CLIENT_URL` | Yes | Public client origin used for trusted origins and payment return redirects; must use HTTPS when `NODE_ENV=production` |
| `SERVER_PUBLIC_URL` | Yes | Public API origin used to build SSLCommerz callback URLs; must use HTTPS when `NODE_ENV=production` |
| `MONGODB_URI` | Yes outside tests | Application database connection string with the database name in the path; names ending in `_test` are refused |
| `MONGODB_URI_TEST` | Tests only | Test database connection string; database name must end in `_test` |
| `BETTER_AUTH_SECRET` | Yes | At least 32 random characters; never expose or log it |
| `BETTER_AUTH_URL` | Yes | Public app origin (Next.js), which must share the same origin as `CLIENT_URL`; used for auth callbacks and as the default JWT issuer |
| `JWT_ISSUER` | No | JWT issuer; defaults to `BETTER_AUTH_URL`; must use HTTPS when explicitly set in production |
| `JWT_AUDIENCE` | No | JWT audience; defaults to `binsmart-api` |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Yes | Google OAuth credentials; authorized redirect URI is `${BETTER_AUTH_URL}/api/auth/callback/google` |
| `IMGBB_API_KEY` | Yes | Server-only ImgBB API key used by `POST /api/uploads` |
| `GEMINI_API_KEY` | No | Enables the AI recycling assistant; when missing, `/api/ai/chat` returns `503 AI_UNAVAILABLE` |
| `GEMINI_MODEL`, `GEMINI_FALLBACK_MODEL` | No | Primary and fallback Gemini models; default to `gemini-3.5-flash-lite` and `gemma-4-31b` |
| `PAYMENT_PROVIDER` | No | `sslcommerz` — the default and only supported provider |
| `PAYMENT_SANDBOX` | No | Must be `true`; live payment mode is refused |
| `SSLCOMMERZ_STORE_ID`, `SSLCOMMERZ_STORE_PASSWORD` | No | Sandbox store credentials; when missing, Pay Now returns `503 PAYMENT_NOT_CONFIGURED` |
| `LOG_LEVEL` | No | Pino log level; defaults to `info` |

### 5. Configure Google OAuth

Add this authorized redirect URI in the Google Cloud console for local development:

```text
http://localhost:3000/api/auth/callback/google
```

### 6. Set up an admin account manually

There is no bootstrap route, default admin, or public way to become an admin.

1. Register a normal account through the client.
2. Open that user in MongoDB Atlas.
3. Change the `role` field to `"admin"`.
4. Sign in again. The new role takes effect on the next request.
5. Create Operator accounts from the Admin workspace. Each operator receives a temporary password and must change it at first login.

### 7. Optional demo data

Run these only in development:

```bash
npm run seed:catalog
npm run seed:demo
```

- `seed:catalog` converges deterministic active and inactive waste categories, service areas, and recycling centres.
- `seed:demo` creates catalog data, demo accounts, and 27 requests across all nine lifecycle statuses using the real services. It is idempotent and uses the marker `dashboard-demo-v1`.
- New demo accounts use the password `Demo1234`; existing accounts are not modified. The seed command prints the accounts it created.
- `npm run demo:notification -- <email>` adds one idempotent welcome notification to an existing account.

### 8. Start the development server

```bash
npm run dev
```

The API starts at [http://localhost:4000](http://localhost:4000). Check its running status and database health:

```text
GET http://localhost:4000/
GET http://localhost:4000/api/health
```

Start the [Bin Smart client](https://github.com/SVKSharma/B14-A10-BinSmart-Client) on `http://localhost:3000` and set its `API_URL` to `http://localhost:4000`.

### 9. Run the tests

Create a separate test database and set `MONGODB_URI_TEST`; its database name must end in `_test`.

```bash
npm test
```

The tests use injected fakes for ImgBB, SSLCommerz, and Gemini, so they do not call external providers. Never point `MONGODB_URI_TEST` at your development database.

<h2 style="font-size: 1.5rem; font-weight: 800;"><font color="#155E43">🧪 Available Scripts</font></h2>

| Command | Purpose |
| --- | --- |
| `npm run dev` | Start the TypeScript server in watch mode with `tsx` |
| `npm run build` | Compile to `dist/` |
| `npm start` | Run the compiled server |
| `npm run lint` | Run ESLint |
| `npm run typecheck` | Run the TypeScript checker |
| `npm test` | Run Vitest unit and integration tests against `MONGODB_URI_TEST` |
| `npm run test:watch` | Run Vitest in watch mode |
| `npm run seed:catalog` | Seed or converge catalog data |
| `npm run seed:demo` | Seed development-only dashboard demo data |
| `npm run demo:notification -- <email>` | Add one demo notification to an existing account |

<h2 style="font-size: 1.5rem; font-weight: 800;"><font color="#155E43">🩺 Troubleshooting</font></h2>

- **The server exits with `Invalid environment configuration`:** a required environment value is missing or invalid. The error names the fields without printing secret values. Check `.env` against the table above.
- **Protected routes return `401 UNAUTHENTICATED`:** business routes require a current `Authorization: Bearer <token>` access JWT from `/api/auth/token`; session cookies alone are not accepted there.
- **Google sign-in fails or cookies are not retained:** `BETTER_AUTH_URL` must use the same origin as `CLIENT_URL`, and the Google OAuth client must include `${BETTER_AUTH_URL}/api/auth/callback/google`.
- **Pay Now returns `503 PAYMENT_NOT_CONFIGURED`:** set `SSLCOMMERZ_STORE_ID` and `SSLCOMMERZ_STORE_PASSWORD` to valid sandbox credentials and keep `PAYMENT_SANDBOX=true`.
- **`/api/ai/chat` returns `503 AI_UNAVAILABLE`:** set a valid `GEMINI_API_KEY`; the assistant is optional and returns this error when unconfigured or unavailable.
- **Tests cannot connect to MongoDB:** set `MONGODB_URI_TEST` to a dedicated test database whose name ends in `_test`.

<h2 style="font-size: 1.5rem; font-weight: 800;"><font color="#155E43">✅ Project Notes</font></h2>

- Public registration creates **Customer** accounts only. There is no public admin or operator signup, no role field accepted from clients, and no implicit Google account linking. Admins are promoted manually in Atlas; operators are created by Admin with a temporary password.
- Business routes authenticate only with Bearer access JWTs. Session cookies are used for `/api/auth/*` and as part of the password-change confirmation, and disabled accounts cannot mint tokens.
- `GET /` is a public status endpoint returning `{ "success": true, "message": "Bin Smart Server is running" }`; `GET /api/health` verifies database connectivity. Public routes are limited to root status, health, authentication, public catalog, and verified payment callbacks; every customer, operator, admin, profile, upload, notification, and AI route requires a Bearer JWT.
- Prices, line fees, final fees, request numbers, statuses, payment states, and recycling totals are server-authored. Money is stored in integer poisha and weights in integer grams.
- Every request saves immutable snapshots of the customer, service area, categories, prices, and images. Later catalog edits never rewrite historical requests.
- SSLCommerz runs in sandbox mode only while `PAYMENT_SANDBOX=true`. Callback request parameters are never trusted; outcomes come from server-to-server verification. A confirmed mismatch or late success moves to `NEEDS_REVIEW` instead of marking the request paid.
- Notifications are deduplicated and never roll back completed business changes. Dashboard analytics count revenue only from verified successful payments.
- The AI assistant can read only a compact snapshot of active catalog names, descriptions, and accepted examples. It never receives account, request, payment, or fee records, and chat history is not persisted.
- Automated tests inject fakes for ImgBB, SSLCommerz, and Gemini, so tests do not call external providers. Test runs require a separate database whose name ends in `_test`.
- Demo seeding refuses to run when `NODE_ENV` is not `development`.

Thank you for exploring Bin Smart Server. This project was built for the **B14-A10** assignment while extending the baseline with role-based access, secure JWT API authentication, strict server-side pricing, verified sandbox payments, recycling completion, live analytics, and production-focused hardening.

---

<div align="center">

Built with 💚 by <a href="https://github.com/SVKSharma">Showvik</a>

</div>
