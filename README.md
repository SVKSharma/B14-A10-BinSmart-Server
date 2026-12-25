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
- `IMGBB_API_KEY`: server-only ImgBB API key used by `POST /api/uploads`. Never returned to clients or logged.

## Authentication and roles

Better Auth runs inside Express with the MongoDB adapter. It owns the `user`, `session`, `account` and `verification` collections. Sessions are HttpOnly, SameSite=Lax cookies (`binsmart.session_token`; `Secure` in production) valid for 7 days. JWT support is deferred to Section 30; all business APIs use the same session/role middleware in the meantime.

- `POST /api/auth/sign-up/email`: public signup requires full name, valid Bangladeshi phone, and a password of 8–128 characters containing a letter and a digit. Always creates a `customer`.
- `POST /api/auth/sign-in/email`, `POST /api/auth/sign-in/social` (Google), `POST /api/auth/sign-out`, `GET /api/auth/get-session`: Better Auth endpoints.
- `GET /api/me`: authenticated; always re-reads the current database user and returns `{ id, role, name, email, phone, image, onboardingComplete, mustChangePassword }`. No-store.
- `PATCH /api/me`: authenticated (normal auth rules: disabled accounts and temporary-password operators are blocked); updates the caller's own self-profile and returns the updated `/api/me` payload. The body is strictly validated with `z.strictObject` and accepts at most `name`, `phone` and `imageUploadId` (an owned `profile` upload id, or `null` to remove the photo); role, email, arbitrary image URLs and unknown fields are rejected with `422 VALIDATION_ERROR` without partial updates. Customers must end with a valid phone; staff may send a valid phone but are never required to. An upload must belong to the caller, have purpose `profile`, not be orphaned and not be attached elsewhere (`404 UPLOAD_NOT_FOUND`, `409 UPLOAD_ALREADY_ATTACHED`); re-sending the already-attached photo is idempotent. Replacing or clearing a photo marks the previous upload orphaned (keeps `deleteUrl` for manual cleanup). Email and role are never changed by this endpoint.
- `POST /api/me/complete-profile`: authenticated; sets a valid phone (and optional full name) for Google onboarding that starts without a phone.
- `POST /api/me/change-password`: authenticated wrapper around Better Auth. Validates the new password policy, requires the current password, revokes other sessions, and clears `mustChangePassword` only after a successful change.
- Roles: `customer` (default), `operator`, `admin`. `role`, `disabledAt` and `mustChangePassword` are never accepted from public/profile payloads.
- Middleware in `src/middleware/auth.ts`: `requireAuth` re-reads the database user and rejects disabled accounts; `requireRole(...roles)` enforces allowed roles; `requireCompleteCustomer` rejects customers without a valid phone (`403 PROFILE_INCOMPLETE`). Accounts with `mustChangePassword=true` are blocked from all API routes except `/api/me` and password change (`403 PASSWORD_CHANGE_REQUIRED`).
- No implicit account linking: a Google sign-in whose email already belongs to another sign-in method is rejected instead of being linked.

### Admin setup

There is no bootstrap route, CLI requirement, default admin, or public way to become an admin. Register a normal account, then edit that user's `role` field to `"admin"` in MongoDB Atlas. Role and disabled status changes take effect on the next request.

Operators are created later from the Admin area with a temporary password and `mustChangePassword=true`; their first login must change the password.

## Image uploads

`POST /api/uploads` accepts one multipart image in the `image` field plus a `purpose` field and stores it on ImgBB (API v1). It requires an authenticated session; the account role, onboarding and password-change rules are checked before the multipart body is parsed.

- Limits: one file per request, **4 MB** max, max 8000 px per side and 40 MP total. Mounted after `requireAuth` and a dedicated per-user rate limit (20 uploads / 10 minutes).
- Content validation: magic bytes via `file-type` (JPEG, PNG, WebP only — SVG, GIF, HTML, PDF and disguised files are rejected), dimensions via `image-size`. Filename and client MIME are ignored.
- Purposes and allowed roles:
  - `category` — admin (waste category image; required when creating a category and optionally replaced when editing one, see Admin categories)
  - `operator-profile` — admin (operator profile image)
  - `profile` — customer, operator, admin (own profile image)
  - `waste` — customer with completed phone onboarding (`403 PROFILE_INCOMPLETE` otherwise)
  - `collection-proof` — operator (collection proof image)
- Response: `201 { data: { id, purpose, url, publicId, width, height, bytes, format, createdAt } }`. `url` is the direct ImgBB CDN URL on `https://i.ibb.co`; `deleteUrl` and owner are never returned.
- Errors: `401 UNAUTHENTICATED`, `403 FORBIDDEN | PROFILE_INCOMPLETE | PASSWORD_CHANGE_REQUIRED | ACCOUNT_DISABLED`, `413 FILE_TOO_LARGE`, `422 VALIDATION_ERROR | INVALID_IMAGE_TYPE | INVALID_IMAGE_DIMENSIONS`, `429 RATE_LIMITED`, `502 UPLOAD_FAILED`, `504 UPLOAD_TIMEOUT`.
- Persistence: one `uploads` document per upload (`owner`, `purpose`, `url`, `publicId`, `deleteUrl`, `bytes`, `format`, `width`, `height`, `attachedTo`, `orphanedAt`, timestamps). ImgBB API v1 has no documented server-side delete endpoint, so replacing an image calls `markUploadOrphaned` (keeps `deleteUrl` for manual cleanup) instead of deleting remotely; abandoned uploads are logged for best-effort cleanup.
- Business services in later sections must validate owned uploads with `findOwnedUpload` / `attachUpload` (`src/services/uploads.ts`) before saving an image reference. Section 7's profile service (`src/services/profile.ts`) does this for `profile` uploads and calls `markUploadOrphaned` when a photo is replaced or removed.

## Public catalog

Public, unauthenticated reads of active catalog data (used by the public website and future customer forms). Unknown query parameters are rejected with `422 VALIDATION_ERROR`. Successful reads send `Cache-Control: public, max-age=30, stale-while-revalidate=60`; errors are `no-store`.

| Method & path | Purpose | Response |
|---|---|---|
| `GET /api/public/categories` | Active, non-deleted waste categories in stable creation order. | `{ data: PublicCategory[] }` |
| `GET /api/public/categories/:slug` | One active category by slug. Inactive, soft-deleted, unknown and malformed slugs all return `404 CATEGORY_NOT_FOUND`. | `{ data: PublicCategory }` |
| `GET /api/public/areas` | Active, non-deleted service areas, sorted by city then name. | `{ data: PublicArea[] }` |

- `PublicCategory`: `{ id, name, slug, description, image: { url, publicId }, acceptedExamples, pricePerKgPoisha }` (prices are integer poisha per kg; internal flags and timestamps are never serialized).
- `PublicArea`: `{ id, name, city, description }`.
- Collections: `wastecategories` (`name`, unique live `slug`, `description`, `image { url, publicId }`, `acceptedExamples` 1–8, `pricePerKgPoisha` integer > 0, `active`, `deletedAt`, timestamps), `serviceareas` (`name`, `city`, `description`, `active`, `deletedAt`, timestamps; unique live `name + city`), `recyclingcenters` (`name`, unique live `name`, `address`, `description`, `active`, `deletedAt`, timestamps). Models live in `src/models/`; public reads and DTOs in `src/services/catalog.ts`.
- Soft-delete uses `deletedAt`; uniqueness uses partial indexes over live rows (`deletedAt: null`) so deleting releases the slug/name for reuse. No public centers endpoint yet.
- Deterministic demo seed: `npm run seed:catalog` (idempotent; creates/converges 6 active categories + 1 inactive, 7 active Dhaka areas + 1 inactive, 4 active recycling centers + 1 inactive). Local category illustrations live in the client at `/images/catalog/categories/*.svg`; `NODE_ENV=test` targets `MONGODB_URI_TEST`.

## Admin categories

Admin-only CRUD for waste categories (`/api/admin/categories`). Every route runs `requireAuth()` then `requireRole("admin")` (role is re-read from the database on each request) and returns `Cache-Control: no-store`. Customers/operators get `403 FORBIDDEN`; disabled accounts and temporary-password operators are blocked like every other protected route.

| Method & path | Purpose | Response |
|---|---|---|
| `GET /api/admin/categories` | Live (non-deleted) categories with server-side search, status filter, sorting and pagination. | `{ data: AdminCategory[], meta: { page, limit, total, pages, counts: { all, active, inactive } } }` |
| `POST /api/admin/categories` | Create a category from an owned `category` upload. | `201 { data: AdminCategory }` |
| `GET /api/admin/categories/:id` | One live category (active or inactive) with fresh `inUse`. Malformed, unknown and deleted ids all return `404 CATEGORY_NOT_FOUND`. | `{ data: AdminCategory }` |
| `PATCH /api/admin/categories/:id` | Partial edit (name, description, image replacement, accepted examples, price, active). At least one field is required. | `{ data: AdminCategory }` |
| `DELETE /api/admin/categories/:id` | Soft-delete an unused category (`deletedAt` set, slug released, attached upload orphaned). Any `collectionrequests.items.category` reference → `409 CATEGORY_IN_USE`; deactivate those instead. | `{ data: { id, deleted: true } }` |

- List query (`z.strictObject`, so unknown/repeated params → `422 VALIDATION_ERROR`): `page` 1–10000 (default 1), `limit` 1–50 (default 10), `q` ≤100 characters (case-insensitive literal search over name, slug and description), `active` `"true" | "false"`, `sortBy` `name | pricePerKgPoisha | active | createdAt | updatedAt` (default `createdAt`), `sortOrder` `asc | desc` (default `desc`). `meta.pages` is at least 1; `meta.counts` always reflects the whole live catalog and ignores the current search/status filter.
- Create body (`z.strictObject`): `name` (1–80, trimmed/whitespace-collapsed), `description` (1–1000), `imageUploadId` (owned, non-orphaned `category` upload), `acceptedExamples` (1–8 unique non-empty strings, each ≤120), `pricePerKg` (BDT string or number from 0.01 to 100000.00 with at most 2 decimals, stored as integer poisha), optional `active` (default `true`). Update accepts the same fields all optional, plus `active`; sending other fields is rejected. See `src/services/admin-categories.ts` (`adminCategoryCreateSchema`, `adminCategoryUpdateSchema`, `adminCategoryListQuerySchema`).
- Slugs are derived from `name` on create (`slugifyCategoryName`), retried with a numeric suffix (`food-scraps-2`) if a live slug collides, and **never change on rename** so public links stay stable. Soft-deleted slugs become available again. `slug` and `pricePerKgPoisha` are server-derived and never accepted from clients.
- Images: `imageUploadId` must belong to the requesting admin, have purpose `category`, not be orphaned and not be attached elsewhere. Missing, wrong-purpose, orphaned or another user's uploads are indistinguishable (`404 UPLOAD_NOT_FOUND`); an owned upload already attached to another record is `409 UPLOAD_ALREADY_ATTACHED`; re-sending the upload already attached to the same category is idempotent. Creating attaches the upload to the new category id before insert and marks it orphaned (`category-create-failed`) if the insert fails. Replacing an image attaches the new upload and marks the previous upload orphaned (`category-image-replaced`, keeping `deleteUrl` for manual cleanup). Deleting marks attached uploads orphaned (`category-deleted`).
- Deletion guard reads the raw `collectionrequests` collection (`distinct`/`findOne` on `items.category`) so it already works once Section 14 creates request data; before then the collection is simply absent and nothing is in use. The guard is enforced server-side even if a client sends `DELETE` directly; `409 CATEGORY_IN_USE` tells the admin to deactivate instead. `inUse` is included on every `AdminCategory` DTO so the UI can disable delete with guidance.
- `AdminCategory` DTO: `{ id, name, slug, description, image: { url, publicId }, acceptedExamples, pricePerKgPoisha, pricePerKg, active, inUse, createdAt, updatedAt }` (`pricePerKg` is the canonical BDT string with two decimals, e.g. `"25.00"`). Deleted rows, raw owner ids and upload internals are never serialized.
- Errors: `401 UNAUTHENTICATED`, `403 FORBIDDEN | PASSWORD_CHANGE_REQUIRED | ACCOUNT_DISABLED`, `404 CATEGORY_NOT_FOUND | UPLOAD_NOT_FOUND`, `409 UPLOAD_ALREADY_ATTACHED | CATEGORY_IN_USE | CONFLICT`, `422 VALIDATION_ERROR` (with `fields: [{ path, message }]`).

## Admin areas & recycling centers

Admin-only CRUD for service areas (`/api/admin/areas`) and recycling centers (`/api/admin/recycling-centers`). Both routers sit behind `requireAuth()` + `requireRole("admin")`, always send `Cache-Control: no-store`, and share the same contract as admin categories (strict Zod bodies, server-side list state, 404 on malformed/unknown/deleted ids).

| Route | Purpose | Response |
|---|---|---|
| `GET /api/admin/areas` | Live areas with `q` (name/city/description), `active=true\|false`, `sortBy` (`name`, `city`, `active`, `createdAt`, `updatedAt`), `sortOrder`, `page`, `limit` (default 10, max 50). | `{ data: AdminArea[], meta: { page, limit, total, pages, counts: { all, active, inactive } } }` |
| `POST /api/admin/areas` | Create an area: `{ name, city, description, active? }` (active defaults to `true`). | `201 { data: AdminArea }` |
| `GET /api/admin/areas/:id` | One live area with fresh `inUse`. | `{ data: AdminArea }` |
| `PATCH /api/admin/areas/:id` | Partial edit of `name`, `city`, `description`, `active` (at least one field). | `{ data: AdminArea }` |
| `DELETE /api/admin/areas/:id` | Soft delete unused areas (`deletedAt`, `active:false`) and release the name/city; referenced areas return `409 AREA_IN_USE`. | `{ data: { id, deleted: true } }` |
| `GET /api/admin/recycling-centers` | Live centers with `q` (name/address/description), `active`, `sortBy` (`name`, `address`, `active`, `createdAt`, `updatedAt`), `sortOrder`, `page`, `limit`. | `{ data: AdminCenter[], meta: { page, limit, total, pages, counts } }` |
| `POST /api/admin/recycling-centers` | Create a center: `{ name, address, description, active? }`. | `201 { data: AdminCenter }` |
| `GET /api/admin/recycling-centers/:id` | One live center with fresh `inUse`. | `{ data: AdminCenter }` |
| `PATCH /api/admin/recycling-centers/:id` | Partial edit of `name`, `address`, `description`, `active` (at least one field). | `{ data: AdminCenter }` |
| `DELETE /api/admin/recycling-centers/:id` | Soft delete unused centers; referenced centers return `409 CENTER_IN_USE`. | `{ data: { id, deleted: true } }` |

Rules:
- Live uniqueness: area `name` + `city` (case-insensitive) and center `name` (case-insensitive) must be unique among non-deleted rows; duplicates return `409 CONFLICT`. Soft-deleted rows release their names.
- `inUse` is computed from raw `collectionrequests`: `serviceArea.id` for areas and `items.recyclingCenter.id` for centers. Referenced rows cannot be deleted but can be deactivated.
- Errors: `AREA_NOT_FOUND` / `CENTER_NOT_FOUND` 404, `AREA_IN_USE` / `CENTER_IN_USE` 409, `CONFLICT` 409, `VALIDATION_ERROR` 422, `UNAUTHENTICATED` 401, `FORBIDDEN` 403.

## Notifications

In-app notifications are stored in the MongoDB `notifications` collection and scoped to the signed-in recipient. Every route requires an authenticated session (any role; disabled accounts and temporary-password operators are blocked) and returns `Cache-Control: no-store`.

| Method & path | Purpose | Response |
|---|---|---|
| `GET /api/notifications` | Caller's notifications, newest first. Query: `page` (default 1, 1–10000), `limit` (default 10, 1–50), `unread` (`true` filters to unread; `false`/omitted returns all). Unknown, repeated or out-of-range params → `422 VALIDATION_ERROR`. | `{ data: Notification[], meta: { page, limit, total, pages } }` (`pages` is at least 1) |
| `GET /api/notifications/unread-count` | Caller's unread count for the bell badge. | `{ data: { unreadCount } }` |
| `POST /api/notifications/:id/read` | Marks one owned notification read. Idempotent: re-reading keeps the original `readAt`. Malformed, unknown and other users' ids all return `404 NOTIFICATION_NOT_FOUND` without revealing whether the row exists. | `{ data: Notification }` |
| `POST /api/notifications/read-all` | Marks every unread notification for the caller read in one update; other users are untouched. | `{ data: { updated, unreadCount } }` |

`Notification` DTO: `{ id, type, title, body, link, readAt, createdAt }`. Internal fields (`user`, `dedupeKey`) are never serialized. `link` is an internal app path or `null`; the client validates it against the current user's role routes before rendering it as a link.

- Types: `REQUEST_CREATED`, `REQUEST_APPROVED`, `REQUEST_REJECTED`, `REQUEST_CANCELLED`, `REQUEST_ASSIGNED`, `REQUEST_REASSIGNED`, `PICKUP_SCHEDULED`, `PICKUP_RESCHEDULED`, `WASTE_COLLECTED`, `PAYMENT_COMPLETED`, `RECYCLING_COMPLETED`, `REQUEST_COMPLETED`, `SYSTEM`.
- Data model (`src/models/notification.ts`): `user` (required, indexed with `createdAt` and `readAt`), `type` enum, `title` (≤140), `body` (≤500), `link` (internal path or null, ≤2048), `readAt` (null until read), unique `dedupeKey` (≤200), timestamps. Notifications are never deleted in Phase 1.
- Creation goes through `src/services/notifications.ts`:
  - `notify(input)` / `notifyMany(inputs)` — one helper used by every business service. It validates the payload, inserts unless the `dedupeKey` already exists (concurrent duplicates converge on the stored row via the unique index), and **never throws**: a failure is logged with type, recipient and dedupe key for retry, so notification trouble can never roll back a business change. Call it after the business state change commits.
  - `notificationDedupeKey({ type, requestId, userId })` → `${type}:${requestId}:${userId}` (event + request + recipient).
  - `buildRequestNotifications(type, context)` / `notifyRequestEvent(type, context)` — lifecycle-event planner for later sections (requests, review, scheduling, collection, payments, recycling). It applies the recipient matrix (new request → all admins; approved → customer + operator; rejected → customer; cancelled → customer + assigned operator with admins never included; assigned → operator; reassigned → customer + new + previous operator; scheduled/rescheduled/collected/payment/recycling/request completed → customer), excludes the actor, picks role-specific links (`/dashboard/requests/:id`, `/operator/requests/:id`, `/admin/requests/:id`), writes the copy (reason/schedule/amount optional and clipped to limits) and delivers through `notifyMany`. It resolves to `[]` instead of throwing on planning errors.
- Manual verification seed (no open test endpoint): after signing in or registering the account you want to demo, run `npm run demo:notification -- you@example.com`. It inserts one idempotent `SYSTEM` welcome notification linked to that account's role landing page; re-running it reports “Already present”. Use `NODE_ENV=test` to target `MONGODB_URI_TEST`.

## Scripts

| Command | Purpose |
|---|---|
| `npm run dev` | Start with watch mode |
| `npm run build` | Compile to `dist/` |
| `npm start` | Run compiled server |
| `npm run lint` | ESLint |
| `npm run typecheck` | TypeScript check |
| `npm test` | Vitest unit + integration tests (uses `MONGODB_URI_TEST`) |
| `npm run demo:notification -- <email>` | Seed one demo notification for an existing account (idempotent; uses `MONGODB_URI`, or `MONGODB_URI_TEST` when `NODE_ENV=test`) |
| `npm run seed:catalog` | Seed/converge demo waste categories, service areas and recycling centers (idempotent; uses `MONGODB_URI`, or `MONGODB_URI_TEST` when `NODE_ENV=test`) |

## Behavior notes

- `GET /api/me` and `/api/me/*` return the standard JSON error shape with `Cache-Control: no-store`. Better Auth's own `/api/auth/*` endpoints return Better Auth's JSON shape (`{ code, message }`).
- `GET/POST /api/notifications*` return `Cache-Control: no-store`, require auth for any role, and always scope queries/updates to the session user. Recipient ids are never read from the query string, params or body.
- `/api/admin/categories*` return `Cache-Control: no-store`, require the admin role, reject unknown payload/query fields, and never accept slugs, poisha integers or image URLs directly. DELETE only soft-deletes unused categories and orphans their uploads.
- `/api/public/*` reads require no session and ignore auth headers; only active, non-deleted rows are returned.
- Better Auth's origin checks remain enabled in every environment, including tests.
- `/api/me/change-password` clears `mustChangePassword` only after a successful password change; failed attempts leave the flag set.
- Logs redact cookies, authorization headers, passwords and tokens. Never log `.env` values.

## Response conventions

- Success: `{ "data": ... }`; lists add `meta`.
- Error: `{ "error": { "code", "message", "fields"? } }`.
- Every response carries `x-request-id`.
