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
- `PAYMENT_PROVIDER`: `sslcommerz` (default and only supported provider).
- `PAYMENT_SANDBOX`: must be `true` (default). Live payments are refused; the server only starts sandbox checkouts.
- `SSLCOMMERZ_STORE_ID` / `SSLCOMMERZ_STORE_PASSWORD`: server-only SSLCommerz sandbox store credentials. Optional at startup (tests and non-payment features run without them); `POST …/pay` returns `503 PAYMENT_NOT_CONFIGURED` when they are missing or the provider is not in sandbox mode. Never returned to clients or logged (redacted in logger config).
- `SERVER_PUBLIC_URL`: public HTTPS origin of this server; provider callback URLs are `${SERVER_PUBLIC_URL}/api/payments/sslcommerz/{success,fail,cancel,ipn}`. For real sandbox payments it must be reachable by SSLCommerz (use an HTTPS tunnel in local dev).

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

## Admin operators

Admin-only operator management at `/api/admin/operators`. Every route sends `Cache-Control: no-store` and runs `requireAuth()` + `requireRole("admin")`; the admin role and account status are read from the database on each request. Only accounts with `role: "operator"` are listed or manageable — malformed, unknown and non-operator ids (including customers and admins) all return `404 OPERATOR_NOT_FOUND`.

| Method & path | Purpose | Response |
|---|---|---|
| `GET /api/admin/operators` | Operator list. Query (`z.strictObject`): `page` 1–10000 (default 1), `limit` 1–50 (default 10), `q` ≤100 characters (trimmed, literal case-insensitive search on name/email/phone), `active=true\|false` (optional), `sortBy` `name\|email\|active\|createdAt\|updatedAt` (default `createdAt`), `sortOrder` `asc\|desc` (default `desc`). | `{ data: AdminOperator[], meta: { page, limit, total, pages, counts: { all, active, inactive } } }` |
| `POST /api/admin/operators` | Create an operator account. Strict body `{ name, email, phone, temporaryPassword, imageUploadId? }`. | `201 { data: AdminOperatorDetail }` |
| `GET /api/admin/operators/:id` | One operator with statistics and recent assigned requests. | `{ data: AdminOperatorDetail }` |
| `PATCH /api/admin/operators/:id` | Partial edit of `name`, `phone`, `imageUploadId` (`null` clears the photo; at least one field required). Email, role, password, flags and status fields are rejected. | `{ data: AdminOperatorDetail }` |
| `POST /api/admin/operators/:id/deactivate` | Deactivate an operator unless any assigned request is still non-terminal; revokes all sessions. Idempotent. | `{ data: AdminOperatorDetail }` |
| `POST /api/admin/operators/:id/activate` | Reactivate a deactivated operator by clearing `disabledAt` (old sessions are not restored). Idempotent. | `{ data: AdminOperatorDetail }` |
| `DELETE /api/admin/operators/:id` | Permanently delete an operator who has **never** been assigned a request; removes the credential/session rows and orphans attached profile uploads. | `{ data: { id, deleted: true } }` |

Rules:
- **Create:** `email` is trimmed/lowercased and must be unused across every role; duplicates return `409 EMAIL_TAKEN` (with field `email`). Existing customers are never promoted or merged. The credential account is written server-side directly as Better Auth-compatible `user` + `account` rows (`role: "operator"`, `mustChangePassword: true`, `disabledAt: null`, `emailVerified: false`, credential `accountId` = user id, password hashed with Better Auth's hasher). No session is created and no cookie is set; the operator must sign in with the temporary password and complete the forced password change before any other protected route responds. `phone` is normalized to local 11-digit form.
- **Profile image:** `imageUploadId` must be an admin-owned, non-orphaned `operator-profile` upload. Missing, foreign, wrong-purpose or orphaned uploads → `404 UPLOAD_NOT_FOUND`; an upload already attached to another record → `409 UPLOAD_ALREADY_ATTACHED`. Claiming attaches the upload as `{ kind: "user", id: operatorId }`. On create, a failed claim/update rolls back the new user/account rows and orphans a newly attached upload. On edit, replacing or clearing the image marks previously attached `operator-profile`/`profile` uploads for that user orphaned (`operator-image-replaced` / `operator-image-removed`); re-sending the currently attached upload is idempotent.
- **Deactivation:** refused with `409 OPERATOR_ACTIVE_ASSIGNMENTS` while any request assigned to the operator is in `APPROVED`, `SCHEDULED`, `COLLECTED`, `AWAITING_PAYMENT` or `PAID`. Terminal/historical requests (`COMPLETED`, `REJECTED`, `CANCELLED`) do not block. On success `disabledAt` is set, all sessions are revoked, and future sign-ins are rejected by the Better Auth session hook.
- **Deletion:** refused with `409 OPERATOR_IN_USE` if any request (even completed, rejected or cancelled) references the operator; deactivate instead. Unused operators' `user`, `account` and `session` rows are removed and attached profile uploads orphaned (`operator-deleted`). The email becomes reusable after deletion.
- **DTOs:** `AdminOperator` is `{ id, name, email, phone, image, active, mustChangePassword, disabledAt, assignedRequests, activeAssignments, createdAt, updatedAt }` where `assignedRequests` is the lifetime assigned count and `activeAssignments` counts the five blocking statuses. `AdminOperatorDetail` adds `stats: { totalAssigned, activeAssignments, completedRequests, collectedRequests, collectedGrams, recyclableGrams, nonRecyclableGrams }`, `recentAssignedRequests` (up to 50 most recent summaries, newest assignment first) and `hasMoreAssignedRequests`. A request summary is `{ id, requestNumber, status, paymentStatus, customerName, preferredDate, preferredTimeSlot, estimatedFeePoisha, finalFeePoisha, itemCount, totalEstimatedGrams, collectedGrams, assignedAt, createdAt, updatedAt }`. `collectedRequests` counts requests with `collection.collectedAt`; `completedRequests` counts `status: "COMPLETED"`; gram totals sum item `actualGrams` / `recyclableGrams` / `nonRecyclableGrams` (missing values count as 0). All figures come from live `collectionrequests` aggregation.
- **Sorting:** `sortBy=active&sortOrder=desc` puts active operators first; `sortBy=active&sortOrder=asc` puts inactive operators first. Every sort has `_id` as a tie-breaker; text sorts use English collation.
- **Errors:** `401 UNAUTHENTICATED`, `403 FORBIDDEN | PASSWORD_CHANGE_REQUIRED | ACCOUNT_DISABLED`, `404 OPERATOR_NOT_FOUND | UPLOAD_NOT_FOUND`, `409 EMAIL_TAKEN | UPLOAD_ALREADY_ATTACHED | OPERATOR_ACTIVE_ASSIGNMENTS | OPERATOR_IN_USE`, `422 VALIDATION_ERROR` (with `fields: [{ path, message }]`).

## Admin requests

Admin-only request review and lifecycle actions at `/api/admin/requests`. Every route sends `Cache-Control: no-store` and runs `requireAuth()` + `requireRole("admin")`; the admin role and account status are read from the database on each request. Guests get `401 UNAUTHENTICATED` and customers/operators `403 FORBIDDEN`. Client bodies never supply prices, fees, totals, statuses, payment status or request snapshots, and every action rejects unknown fields.

| Method & path | Purpose | Response |
|---|---|---|
| `GET /api/admin/requests` | All customers' requests as summary rows. Query (`z.strictObject`): `page` 1–10000 (default 1), `limit` 1–50 (default 10), `q` ≤100 characters (trimmed, literal case-insensitive search on `requestNumber` **or** `customerSnapshot.name`), `status` (one of the nine statuses), `paymentStatus` (`UNPAID\|PENDING\|PAID\|FAILED`), `serviceAreaId` (24-hex), `sortBy` `createdAt\|preferredDate\|updatedAt` (default `createdAt`), `sortOrder` `asc\|desc` (default `desc`). `_id` is the tie-breaker; `preferredDate` sorts `pickup.preferredDate`. Unknown, repeated or out-of-range params → `422 VALIDATION_ERROR`. | `{ data: AdminRequestSummary[], meta: { page, limit, total, pages } }` (`pages` ≥ 1; pages past the end return `[]`) |
| `GET /api/admin/requests/:id` | Full request detail for review. Malformed and unknown ids both return `404 REQUEST_NOT_FOUND`. | `{ data: AdminRequestDetail }` |
| `POST /api/admin/requests/:id/approve` | Approve a `REQUESTED` request and assign an active operator in one conditional update. Body `{ operatorId }` (24-hex). | `{ data: AdminRequestDetail }` |
| `POST /api/admin/requests/:id/reassign` | Replace the assigned operator on an `APPROVED` or `SCHEDULED` request without changing its status. Body `{ operatorId }` must differ from the current operator. | `{ data: AdminRequestDetail }` |
| `POST /api/admin/requests/:id/reject` | Reject a `REQUESTED` request. Body `{ reason }` (required text 1–1000 after trim). | `{ data: AdminRequestDetail }` |
| `POST /api/admin/requests/:id/cancel` | Cancel a request in `REQUESTED`, `APPROVED` or `SCHEDULED`. Body `{ reason }` (required text 1–500 after trim). | `{ data: AdminRequestDetail }` |

Rules:
- **Active operators:** `operatorId` must reference an existing `role: "operator"` account with `disabledAt: null`. Malformed ids → `422 VALIDATION_ERROR` field `operatorId`; unknown, customer, admin or deactivated accounts → `422 VALIDATION_ERROR` field `operatorId` with the same “Select an active operator.” message (existence is not revealed).
- **Approve:** conditional single-document update guarded by `_id` + `status: "REQUESTED"`. Sets `status: "APPROVED"`, `operator`, `assignedAt`, `assignedBy` and appends an `APPROVED` timeline entry naming the operator in the same update. Any other status (including repeated approval) → `409 REQUEST_NOT_APPROVABLE` with no side effects. After commit, `notifyRequestEvent("REQUEST_APPROVED", …)` notifies the customer (`/dashboard/requests/<id>`) and the assigned operator (`/operator/requests/<id>`); the acting admin is excluded.
- **Reassign:** allowed only while `APPROVED` or `SCHEDULED` and an operator is assigned; keeps `status` unchanged, updates `operator`, `assignedAt`, `assignedBy` and appends a `REASSIGNED` timeline entry naming both operators. The update pins the operator observed before the write (`operator: previousOperatorId`), so concurrent reassignments cannot overwrite each other; losers re-read and return `409 REQUEST_NOT_REASSIGNABLE`. Selecting the same operator → `422 VALIDATION_ERROR` field `operatorId`. After commit, `notifyRequestEvent("REQUEST_REASSIGNED", …)` notifies the customer, the new operator (“now assigned to you”) and the previous operator (“no longer assigned to you”).
- **Reject:** only `REQUESTED` → `REJECTED`; sets `rejectionReason`, `rejectedAt` and appends a `REJECTED` timeline entry atomically. Other statuses → `409 REQUEST_NOT_REJECTABLE`. Notifies the customer only (`REQUEST_REJECTED`); reason is included in the copy.
- **Cancel:** allowed from `REQUESTED`, `APPROVED` or `SCHEDULED` only. Stores `cancellation { byRole: "admin", byUser: adminId, reason, at }` (actor id never serialized), sets `status: "CANCELLED"` and appends a `CANCELLED` timeline entry atomically. Post-collection and terminal statuses (`REJECTED`, `COLLECTED`, `AWAITING_PAYMENT`, `PAID`, `COMPLETED`, `CANCELLED`) → `409 REQUEST_NOT_CANCELLABLE`. Notifies the customer and the assigned operator (if any) (`REQUEST_CANCELLED`); the acting admin is never notified.
- **Concurrency:** every transition is one conditional `updateOne` checked with `modifiedCount === 1`; on failure the service re-reads only to distinguish `404 REQUEST_NOT_FOUND` from the 409 state-conflict code. There are no multi-document transactions. Notifications run after commit through `notifyRequestEvent`, which never throws (deterministic dedupe key `${type}:${requestId}:${userId}` prevents duplicates on replay).
- **Snapshots and fees:** admin actions never modify `customerSnapshot`, `serviceArea`, `pickup`, `items`, saved unit prices, `estimatedFeePoisha`, `finalFeePoisha` or `paymentStatus`; items/customer/area snapshots stay frozen from submission.

### DTOs (admin)

- `AdminRequestSummary`: `{ id, requestNumber, status, paymentStatus, customer: { id, name, email, phone }, serviceArea: { id, name, city }, operator: { id, name } | null, estimatedFeePoisha, finalFeePoisha, itemCount, totalEstimatedGrams, preferredDate, preferredTimeSlot, createdAt, updatedAt }`. Operator names are resolved from the `user` collection for each page.
- `AdminRequestDetail`: `{ id, requestNumber, status, paymentStatus, customer, serviceArea, pickup: { addressLine, preferredDate, preferredTimeSlot, instructions }, items: AdminRequestItem[], estimatedFeePoisha, finalFeePoisha, operator: { id, name, email, phone, image, active } | null, assignedAt, schedule: { pickupDate, timeSlot, scheduledAt, updatedAt } | null, collection: { proofImage, notes, collectedAt } | null, rejectionReason, rejectedAt, cancellation: { byRole, reason, at } | null, paidAt, completedAt, timeline: [{ type, at, byRole, message }], createdAt, updatedAt }`.
- `AdminRequestItem` matches the customer item shape: `{ id, category: { id, name, slug, image: { url, publicId } }, unitPricePoishaPerKg, estimatedGrams, estimatedLineFeePoisha, description, wasteImage, actualGrams, recyclableGrams, nonRecyclableGrams, processingStatus, recyclingCenter: { name, address } | null, processingNotes, processedAt }` (`estimatedLineFeePoisha` derived from saved values).
- Serializer omissions match customer safety plus no actor ids or storage internals: raw refs (`assignedBy`, `processedBy`, `collectedBy`, `cancellation.byUser`, `timeline.byUser`, `timeline.meta`), upload internals (`deleteUrl`, `attachedTo`, `orphanedAt`) and Mongo internals (`_id`, `__v`).
- Errors: `401 UNAUTHENTICATED`, `403 FORBIDDEN | PASSWORD_CHANGE_REQUIRED | ACCOUNT_DISABLED`, `404 REQUEST_NOT_FOUND`, `409 REQUEST_NOT_APPROVABLE | REQUEST_NOT_REASSIGNABLE | REQUEST_NOT_REJECTABLE | REQUEST_NOT_CANCELLABLE`, `422 VALIDATION_ERROR` (with `fields: [{ path, message }]`).

## Operator assigned requests & scheduling

Operator-only workspace at `/api/operator/requests`. Every route sends `Cache-Control: no-store` and runs `requireAuth()` + `requireRole("operator")`; the operator role and account status are read from the database on each request. Guests get `401 UNAUTHENTICATED`, customers/admins `403 FORBIDDEN`, disabled accounts `403 ACCOUNT_DISABLED` and temporary-password operators `403 PASSWORD_CHANGE_REQUIRED`. Every query is pinned to `operator: sessionOperatorId`, so operators only ever see and schedule their own assigned requests.

| Method & path | Purpose | Response |
|---|---|---|
| `GET /api/operator/requests` | The signed-in operator's assigned requests as summary rows. Query (`z.strictObject`): `page` 1–10000 (default 1), `limit` 1–50 (default 10), `q` ≤100 characters (trimmed, literal case-insensitive search on `requestNumber` **or** `customerSnapshot.name` **or** `pickup.addressLine`), `status` (one of the nine statuses), `sortBy` `createdAt\|preferredDate\|updatedAt` (default `createdAt`), `sortOrder` `asc\|desc` (default `desc`); `_id` is the tie-breaker. Unknown/repeated/out-of-range params → `422 VALIDATION_ERROR`. | `{ data: OperatorRequestSummary[], meta: { page, limit, total, pages } }` (`pages` ≥ 1; pages past the end return `[]`) |
| `GET /api/operator/requests/:id` | Full detail for one assigned request. Malformed, unknown, unassigned and other operators' ids all return `404 REQUEST_NOT_FOUND`. | `{ data: OperatorRequestDetail }` |
| `POST /api/operator/requests/:id/schedule` | Confirm the pickup schedule for an assigned `APPROVED` request (→ `SCHEDULED`) or reschedule an already `SCHEDULED` request (stays `SCHEDULED`). Body (`z.strictObject`): `{ pickupDate, timeSlot }`. | `{ data: OperatorRequestDetail }` |
| `POST /api/operator/requests/:id/collection` | Record actual collected weights for an assigned `SCHEDULED` request (first save → `COLLECTED`) or correct an already `COLLECTED` request (stays `COLLECTED`). Body (`z.strictObject`): `{ items: [{ itemId, actualGrams }], collectedDate, notes?, proofImageUploadId? }`. | `{ data: OperatorRequestDetail }` |
| `POST /api/operator/requests/:id/confirm-fee` | Confirm the server-calculated final fee while `COLLECTED` (→ `AWAITING_PAYMENT`). Body (`z.strictObject`): `{}` — any key is rejected. | `{ data: OperatorRequestDetail }` |

Rules:
- **Body validation:** `pickupDate` is required `YYYY-MM-DD`, must be a real calendar date and today or later in `Asia/Dhaka` (`422 VALIDATION_ERROR` field `pickupDate` for malformed, impossible or past dates). `timeSlot` is `MORNING` (08:00–12:00), `AFTERNOON` (12:00–16:00) or `EVENING` (16:00–20:00). Unknown/injected fields (status, fees, payment status, operator, etc.) → `422 VALIDATION_ERROR` and no change.
- **State machine:** scheduling is allowed only while the request is `APPROVED` or `SCHEDULED` and assigned to the caller. Any other status (`REQUESTED`, `REJECTED`, `COLLECTED`, `AWAITING_PAYMENT`, `PAID`, `COMPLETED`, `CANCELLED`) → `409 REQUEST_NOT_SCHEDULABLE` with no side effects.
- **First confirmation (`APPROVED` → `SCHEDULED`):** one conditional `updateOne` guarded by `_id` + `operator: sessionOperatorId` + `status: "APPROVED"` sets `status: "SCHEDULED"` and stores `schedule { pickupDate, timeSlot, scheduledAt, scheduledBy, updatedAt, updatedBy }`, and appends a `SCHEDULED` timeline entry (`byRole: "operator"`, message `Pickup scheduled for <label>.`). Losing a concurrent race returns `409 REQUEST_NOT_SCHEDULABLE` unless a same-payload retry sees the new `SCHEDULED` state, which is rejected as an unchanged reschedule (`422 pickupDate`). After commit `notifyRequestEvent("PICKUP_SCHEDULED", …)` notifies the customer only at `/dashboard/requests/<id>` with the formatted schedule label.
- **Reschedule (`SCHEDULED` → `SCHEDULED`):** the conditional update pins `schedule.updatedAt` observed before the write so concurrent reschedules cannot overwrite each other. Saving the same `pickupDate` + `timeSlot` → `422 VALIDATION_ERROR` field `pickupDate` (“Choose a different pickup date or time slot to reschedule.”). Keeps `scheduledAt`/`scheduledBy`, updates `pickupDate`, `timeSlot`, `updatedAt`, `updatedBy`, keeps `status: "SCHEDULED"`, and appends a `RESCHEDULED` timeline entry (message `Pickup rescheduled from <old label> to <new label>.`). After commit `notifyRequestEvent("PICKUP_RESCHEDULED", …)` notifies the customer only; its dedupe key includes the schedule-change timestamp + new slot (`PICKUP_RESCHEDULED:<requestId>:<userId>:<ms>:<date>:<slot>`) so every genuine reschedule notifies while a retry of the same change converges.
- **Schedule labels:** `src/lib/pickup-schedule.ts` formats `YYYY-MM-DD` + slot as e.g. `28 Dec 2026, Morning (08:00–12:00)` (same text in timeline entries and notification bodies).
- **Reassignment interaction:** an admin reassigning a `SCHEDULED` request keeps the existing `schedule`; the previous operator immediately gets `404 REQUEST_NOT_FOUND` for detail/schedule and the new operator gains access and may reschedule.
- **Fees and snapshots:** scheduling never changes `items`, weights, unit prices, fees, payment status, customer snapshot or pickup preferences.

Collection & final fee rules (Section 20):
- **Strict payload:** `items` must list every stored item id exactly once with integer `actualGrams` 1..10,000,000 (missing/extra/duplicate → `422 VALIDATION_ERROR`; duplicate/unknown ids report `items.<index>.itemId`, missing items report `items`). `collectedDate` is required `YYYY-MM-DD`, must be a real calendar date and today or earlier in `Asia/Dhaka` (future dates → `422 collectedDate`). `notes` is trimmed, ≤1000 characters (blank becomes `null`); `proofImageUploadId` must be a 24-hex upload id or `null`. Arbitrary unit prices, line fees, totals, `finalFeePoisha`, statuses or other unknown keys → `422 VALIDATION_ERROR` and no change.
- **State machine:** collection is allowed only for an assigned `SCHEDULED` or `COLLECTED` request; any other status → `409 REQUEST_NOT_COLLECTABLE`. Confirm-fee is allowed only for `COLLECTED`; other statuses → `409 REQUEST_NOT_CONFIRMABLE` (an `AWAITING_PAYMENT`/paid request reports the fee was already confirmed). Unknown, malformed, unassigned and other operators' ids return `404 REQUEST_NOT_FOUND` for both routes.
- **Server-authored final fee:** every collection save recalculates `finalFeePoisha = Σ floor((actualGrams × saved unitPricePoishaPerKg + 500) / 1000)` (`src/lib/request-pricing.ts` `calculateFinalFeePoisha`) from stored actual grams and the unit price saved at submission; catalog price changes never affect it, and confirm-fee recomputes it again before moving to `AWAITING_PAYMENT`. The anchor `collection.collectedAt` stores the chosen date at 12:00 Asia/Dhaka so the calendar day renders correctly (`dhakaDateAnchor`).
- **Timeline & notifications:** first collection appends `COLLECTED` (`byRole: "operator"`, total grams/category count/fee) and sends the customer-only `WASTE_COLLECTED` notification; corrections append `COLLECTION_UPDATED` and do not resend collection notifications; confirm-fee appends `FEE_CONFIRMED` and sends the customer-only `FINAL_FEE_CONFIRMED` notification (amount label `৳ 1,234.56`, link `/dashboard/requests/<id>`).
- **Concurrency:** every write is one conditional `updateOne` on `_id` + `operator` + observed `status` + observed `updatedAt`. A first-save race or simultaneous correction/confirmation has exactly one winner; the loser gets `409` (`REQUEST_NOT_COLLECTABLE` / `REQUEST_NOT_CONFIRMABLE`) and no stale write, timeline entry or notification. After `AWAITING_PAYMENT` actual weights and the final fee are immutable (collection saves return `409 REQUEST_NOT_COLLECTABLE`).
- **Proof image:** uploads use purpose `collection-proof` (operator-owned). A supplied `proofImageUploadId` must be the operator's orphaned-or-this-request upload with that purpose (`404 UPLOAD_NOT_FOUND`, field `proofImageUploadId`) and not attached elsewhere (`409 UPLOAD_ALREADY_ATTACHED`, field `proofImageUploadId`); it is attached to `{ kind: "collection-proof", id: requestId }` and rolled back/orphaned if the conditional save fails. On correction, omitted keeps the saved proof, `null` removes it, and replacing/removing marks the previous asset `orphanedAt` for manual cleanup. Responses only expose `{ url, publicId }`.

### DTOs (operator)

- `OperatorRequestSummary`: `{ id, requestNumber, status, paymentStatus, customer: { id, name, email, phone }, serviceArea: { id, name, city }, pickup: { addressLine, preferredDate, preferredTimeSlot }, categories: [{ name, slug, estimatedGrams }], itemCount, totalEstimatedGrams, estimatedFeePoisha, finalFeePoisha, schedule: { pickupDate, timeSlot, scheduledAt, updatedAt } | null, assignedAt, createdAt, updatedAt }` — covers request number, customer name, pickup address, preferred date, waste categories, estimated weight and current status.
- `OperatorRequestDetail`: `{ id, requestNumber, status, paymentStatus, customer, serviceArea, pickup: { addressLine, preferredDate, preferredTimeSlot, instructions }, items: OperatorRequestItem[], estimatedFeePoisha, finalFeePoisha, schedule, assignedAt, collection: { proofImage, notes, collectedAt } | null, cancellation: { byRole, reason, at } | null, paidAt, completedAt, timeline: [{ type, at, byRole, message }], createdAt, updatedAt }`. `OperatorRequestItem` has the same customer/admin item shape plus the additive `actualLineFeePoisha` (server-calculated actual grams × saved unit price, `null` before collection; customer/admin item shapes are unchanged).
- Customer (`CustomerRequestDetail`) and admin (`AdminRequestDetail`) details also expose the same `schedule`, `collection` (including `collectedAt` anchored at Dhaka noon) and `finalFeePoisha` fields additively. Raw actor ids (`scheduledBy`, `updatedBy`, `assignedBy`, `collectedBy`, `timeline.byUser`, `timeline.meta`), upload internals and Mongo internals are never serialized.
- Errors: `401 UNAUTHENTICATED`, `403 FORBIDDEN | PASSWORD_CHANGE_REQUIRED | ACCOUNT_DISABLED`, `404 REQUEST_NOT_FOUND | UPLOAD_NOT_FOUND`, `409 REQUEST_NOT_SCHEDULABLE | REQUEST_NOT_COLLECTABLE | REQUEST_NOT_CONFIRMABLE | UPLOAD_ALREADY_ATTACHED`, `422 VALIDATION_ERROR` (with `fields: [{ path, message }]`).

## Customer request API & pricing

Customer-owned pickup requests live under `/api/customer/requests`. Every route returns `Cache-Control: no-store` and runs `requireAuth()` then `requireCompleteCustomer`: guests get `401 UNAUTHENTICATED`, staff roles `403 FORBIDDEN`, incomplete customers `403 PROFILE_INCOMPLETE`. Queries are always scoped to the session customer; client bodies never supply customer identity, prices, totals, request numbers, statuses, payment status or operator assignment.

| Method & path | Purpose | Response |
|---|---|---|
| `GET /api/customer/requests` | Own requests as summary rows, newest first by default. Query (`z.strictObject`): `page` 1–10000 (default 1), `limit` 1–50 (default 10), `q` ≤100 characters (case-insensitive literal search on `requestNumber`), `status` (one of the nine request statuses), `sortBy` `createdAt | preferredDate` (default `createdAt`; `preferredDate` sorts `pickup.preferredDate`), `sortOrder` `asc | desc` (default `desc`). Unknown, repeated or out-of-range params → `422 VALIDATION_ERROR`. | `{ data: CustomerRequestSummary[], meta: { page, limit, total, pages } }` (`pages` ≥ 1; pages past the end return `[]`) |
| `POST /api/customer/requests` | Submit a request; server prices it and assigns the next request number. | `201 { data: CustomerRequestDetail }` |
| `GET /api/customer/requests/:id` | One own request (full detail below). Malformed, unknown and other-customer ids all return `404 REQUEST_NOT_FOUND`. | `{ data: CustomerRequestDetail }` |
| `POST /api/customer/requests/:id/cancel` | Cancel an own request only while `REQUESTED`, `APPROVED` or `SCHEDULED`. Body `{ reason }` (required text 1–500 after trim; unknown fields rejected). Anything else is `409 REQUEST_NOT_CANCELLABLE` (including `COLLECTED`, `AWAITING_PAYMENT`, `PAID`, `COMPLETED`, `REJECTED`, `CANCELLED`). Malformed/unknown/other-customer ids → `404 REQUEST_NOT_FOUND`. | `{ data: CustomerRequestDetail }` |

### Create body (`z.strictObject`)

`{ items: [{ categoryId, estimatedGrams, description?, wasteImageUploadId? }], serviceAreaId, addressLine, preferredDate, preferredTimeSlot, instructions? }`

- `items`: 1–20 entries; each `categoryId` is a 24-hex ObjectId. Duplicate categories (case-insensitive ids) and duplicate `wasteImageUploadId` values within one request are rejected. `estimatedGrams` is an integer from `1` to `10,000,000` grams (numbers only — numeric strings rejected).
- `description` and `instructions` are optional (≤1000 characters after trim); omitted, `null`, empty or whitespace-only values are stored as absent. `wasteImageUploadId` is optional; `null` means absent.
- `serviceAreaId` is a 24-hex ObjectId. `addressLine` is 5–300 characters after trim.
- `preferredDate` is `YYYY-MM-DD`, must be a real calendar date, and must be today or later in `Asia/Dhaka`. `preferredTimeSlot` is `MORNING` (08:00–12:00), `AFTERNOON` (12:00–16:00) or `EVENING` (16:00–20:00).
- Category and area checks run against live rows (`active: true`, `deletedAt: null`). Unknown, inactive and soft-deleted ids all produce `422 VALIDATION_ERROR` with field paths (`items.<i>.categoryId`, `serviceAreaId`) and the same “not available” message, without revealing whether the row exists.
- Any client-supplied price, fee, status, payment status, request number, customer snapshot, operator or other unknown field → `422 VALIDATION_ERROR` (Zod lists the unrecognized key).

### Server pricing, numbering and snapshots

- Pricing (`src/lib/request-pricing.ts`): integer grams × integer poisha per kg; **each line** is `round-half-up(grams × unitPricePoishaPerKg / 1000)` = `Math.floor((grams × price + 500) / 1000)`, then line fees are summed (`estimatedFeePoisha`). Client-estimated totals are never trusted or stored. Saved categories with different prices can sum differently than rounding the aggregate, and tests pin that behavior.
- Request numbers (`src/lib/request-number.ts`, `src/models/counter.ts`, collection `counters`): `BS-YYYY-000001` using the Dhaka calendar year. Each year has one counter document `_id: "request:<year>"` incremented atomically with `$inc` upsert; the sequence is at least six digits and keeps growing past `999999`. Numbers are unique and consumed in order even under concurrent submissions (gaps are allowed if an insert fails).
- Create saves immutable snapshots: `customerSnapshot { name, email, phone }`, `serviceArea { id, name, city }`, per-item `category` ref **plus** `categorySnapshot { name, slug, image { url, publicId } }`, saved `unitPricePoishaPerKg`, optional `description`/`wasteImage`, and `estimatedFeePoisha`. Later category/area edits or price changes do not rewrite existing requests or their fees.
- Initial state: `status: "REQUESTED"`, `paymentStatus: "UNPAID"`, `processingStatus: "PENDING"` per item, timeline `[{ type: "CREATED", at, byRole: "customer", byUser, message: "Request submitted." }]`. Each item gets its own ObjectId `_id`.
- Optional item images: `wasteImageUploadId` must be an owned upload with purpose `waste`, not orphaned and not attached elsewhere. Foreign, wrong-purpose, orphaned or missing uploads → `404 UPLOAD_NOT_FOUND` with field path `items.<i>.wasteImageUploadId`; an already attached upload → `409 UPLOAD_ALREADY_ATTACHED` with the same field path. All images are validated before any is claimed; each claimed upload is attached as `{ kind: "request-item", id: <item _id> }`. If request creation fails after attaching, uploads attached in that attempt are marked orphaned (`request-create-failed`). Malformed upload ids → `422 VALIDATION_ERROR`.
- After the request is inserted, `notifyRequestEvent("REQUEST_CREATED", …)` notifies every active (`role: "admin"`, not disabled) admin with link `/admin/requests/<id>` and dedupe key `REQUEST_CREATED:<id>:<userId>`; the customer, operator and disabled admins are not notified. Notification delivery never rolls back the request.

### DTOs (customer-safe; internal fields omitted)

- `CustomerRequestSummary`: `{ id, requestNumber, status, paymentStatus, estimatedFeePoisha, finalFeePoisha (null until set), itemCount, totalEstimatedGrams, preferredDate, preferredTimeSlot, createdAt, updatedAt }`.
- `CustomerRequestDetail`: `{ id, requestNumber, status, paymentStatus, customerSnapshot: { name, email, phone }, serviceArea: { name, city }, pickup: { addressLine, preferredDate, preferredTimeSlot, instructions }, items: CustomerRequestItem[], estimatedFeePoisha, finalFeePoisha, operator: { name, phone, image } | null, schedule: { pickupDate, timeSlot, scheduledAt, updatedAt } | null, collection: { proofImage, notes, collectedAt } | null, rejectionReason, rejectedAt, cancellation: { byRole, reason, at } | null, paidAt, completedAt, timeline: [{ type, at, byRole, message }], createdAt, updatedAt }`.
- `CustomerRequestItem`: `{ id, category: { id, name, slug, image: { url, publicId } }, unitPricePoishaPerKg, estimatedGrams, estimatedLineFeePoisha, description, wasteImage: { url, publicId } | null, actualGrams, recyclableGrams, nonRecyclableGrams, processingStatus, recyclingCenter: { name, address } | null, processingNotes, processedAt }` (nullable fields are `null` until later workflow steps fill them).
- Serializer omissions: raw refs/actor ids (`assignedBy`, `processedBy`, `collectedBy`, `cancellation.byUser`, `timeline.byUser`, `timeline.meta`), upload internals (`deleteUrl`, `attachedTo`, `orphanedAt`), Mongo internals (`_id`, `__v`). Operator display info is looked up from the `user` collection on each detail read; `image` is the approved profile photo URL or `null` and phone is normalized.
- Cancellation writes one conditional single-document update (`_id` + `customer` + `status ∈ [REQUESTED, APPROVED, SCHEDULED]`) that sets `status: "CANCELLED"`, stores `cancellation { byRole: "customer", byUser, reason, at }` and pushes the `CANCELLED` timeline entry atomically; `paymentStatus` stays unchanged. `modifiedCount !== 1` re-reads only to distinguish `404 REQUEST_NOT_FOUND` from `409 REQUEST_NOT_CANCELLABLE`, and a lost race has no side effects. After success, `notifyRequestEvent("REQUEST_CANCELLED", …)` notifies the assigned operator (if any) at `/operator/requests/<id>`; the customer actor is excluded and admins are never included for cancellations.
- Data model `src/models/collection-request.ts` (`collectionrequests`): embedded `items`, `schedule` (`pickupDate`, `timeSlot`, `scheduledAt`, `scheduledBy`, `updatedAt`, `updatedBy`) and `timeline`, all nine statuses, four payment statuses, `operator/assignedAt/assignedBy`, `finalFeePoisha`, `collection`, `rejectionReason/rejectedAt`, `cancellation`, `paidAt`, `completedAt` for later sections. Indexes: unique `requestNumber`; `{ customer, createdAt desc, _id desc }`; `{ customer, status, "pickup.preferredDate" }`; `{ operator, status, createdAt desc }`; `{ operator, createdAt desc, _id desc }`; `{ operator, "pickup.preferredDate", _id desc }`; `{ status, createdAt desc }`; `{ paymentStatus, createdAt desc }`; `{ "serviceArea.id", createdAt desc }`. `items.category`, `serviceArea.id` and `items.recyclingCenter.id` use the exact paths Section 12/13 in-use guards read, and a request referencing a category or area makes its admin delete return `409 CATEGORY_IN_USE` / `409 AREA_IN_USE`.
- Errors: `401 UNAUTHENTICATED`, `403 FORBIDDEN | PROFILE_INCOMPLETE`, `404 REQUEST_NOT_FOUND | UPLOAD_NOT_FOUND`, `409 REQUEST_NOT_CANCELLABLE | UPLOAD_ALREADY_ATTACHED`, `422 VALIDATION_ERROR` (with `fields: [{ path, message }]`). There is no open test endpoint and no payment or status-transition endpoint in this section.

## Payments (SSLCommerz sandbox)

Online payment uses SSLCommerz hosted checkout through a provider-neutral adapter (`src/services/payment-provider.ts`). Provider HTTP calls live only in `src/services/sslcommerz.ts`; business logic in `src/services/payments.ts` only sees canonical outcomes (`SUCCESS`, `FAILED`, `CANCELLED`, `PENDING`, `UNVERIFIED`). Tests inject a fake provider via `createApp({ paymentProvider })` and never call the real gateway.

### Data model (`src/models/payment.ts`, collection `payments`)

- One document per checkout attempt: `request`, `customer`, immutable `requestNumber`, `provider` (`sslcommerz`), our unique `tranId` (sent as `tran_id`), `providerSessionId`/`checkoutUrl` (private; only returned by Pay Now), `amountPoisha` (integer, copied from the request's saved `finalFeePoisha`), `currency: "BDT"`, `status` (`PENDING | SUCCESS | FAILED | CANCELLED | NEEDS_REVIEW`), `activeKey` (request id only while `PENDING`; unset on every terminal state), `verifiedAt`, allowlisted provider fields (`providerStatus`, `providerValidationId`, `providerBankTranId`, `providerMethod`), `failureCode`, `reviewReason`, attempt `timeline`, timestamps.
- Indexes: unique `tranId`; **partial unique** `{ activeKey }` where `status: "PENDING"` (at most one open attempt per request); **partial unique** `{ request }` where `status: "SUCCESS"` (at most one successful payment per request); `{ customer, createdAt desc, _id desc }`, `{ request, createdAt desc, _id desc }`, `{ status, createdAt desc }`.
- Raw gateway payloads, card data, checkout URLs and provider sessions are never stored or logged as raw blobs; only the allowlisted fields above are read from callbacks. The client's own payment history never includes `checkoutUrl` or `providerSessionId`.

### State rules

- `POST /api/customer/requests/:id/pay` requires an own request in `AWAITING_PAYMENT` with `paymentStatus` not `PAID` and an integer `finalFeePoisha > 0`. The body must be empty (`z.strictObject({})`): any client amount, fee, currency, status or transaction field → `422 VALIDATION_ERROR`. The server fixes `amountPoisha` from `finalFeePoisha` and `currency: "BDT"`.
- Request `paymentStatus`: `UNPAID` at creation; opening/reusing an attempt sets `PENDING`; a verified failure/cancellation leaves the request `AWAITING_PAYMENT` and sets `paymentStatus: "FAILED"` only when no attempt is still `PENDING`; a verified success atomically sets request `status: "PAID"`, `paymentStatus: "PAID"`, `paidAt`, and appends one `PAYMENT_COMPLETED` timeline entry (meta: `paymentId`, `tranId`, `provider`, `amountPoisha`). Retrying after failure creates a new attempt and sets `PENDING` again.
- Repeated Pay Now reuses the existing open checkout (same attempt, `reused: true`) without calling the gateway again. A just-reserved attempt without a checkout URL returns `409 PAYMENT_IN_PROGRESS` for 2 minutes, then is closed stale (`CHECKOUT_CREATE_STALE`). An open checkout older than 30 minutes is reconciled with the gateway (`queryAttempt`): `PENDING`/unverified keeps the existing checkout, verified `FAILED`/`CANCELLED` closes it (`PAYMENT_EXPIRED` etc.) and opens a new attempt, verified `SUCCESS` applies the payment and returns `409 PAYMENT_ALREADY_PAID`. While any attempt is `NEEDS_REVIEW`, Pay Now returns `409 PAYMENT_UNDER_REVIEW`. Concurrent Pay Now requests are serialized by the unique `activeKey` index (one attempt; others reuse it or get `409 PAYMENT_IN_PROGRESS`).
- Callback/IPN/return bodies and query strings are **never trusted**. The adapter verifies server-to-server with SSLCommerz (`validationserverAPI.php` by `val_id`, else `merchantTransIDvalidationAPI.php` by `tran_id`). A success counts only when the verified outcome's `tranId`, `amountPoisha` and `currency` exactly match the attempt; then a conditional update moves `PENDING → SUCCESS` (unique indexes make success win once). Duplicate, parallel and late deliveries converge without error or a second success.
- Verified success with mismatched amount/currency/transaction, after the attempt was already closed (`FAILED`/`CANCELLED`), for a request no longer `AWAITING_PAYMENT`, or when another `SUCCESS` already exists → attempt `NEEDS_REVIEW` with a `reviewReason` (`AMOUNT_MISMATCH`, `CURRENCY_MISMATCH`, `TRANSACTION_MISMATCH`, `LATE_SUCCESS_AFTER_<STATUS>`, `REQUEST_NOT_PAYABLE`, `DUPLICATE_SUCCESS_PAYMENT`, `REQUEST_NOT_FOUND`), never marks the request paid, never notifies and is not silently refunded. Verified `FAILED`/`CANCELLED` closes a `PENDING` attempt with `failureCode`; details that do not match our transaction are ignored.
- Verified success sends exactly one `PAYMENT_COMPLETED` notification to the customer (`amountLabel: "৳ …"`, link `/dashboard/requests/:id`, dedupe key `PAYMENT_COMPLETED:<requestId>:<customerId>`), retried idempotently; staff are not notified.

### API

| Method & path | Purpose | Response |
|---|---|---|
| `POST /api/customer/requests/:id/pay` | Start or resume hosted checkout for an own payable request. Requires customer session + complete profile, `no-store`. Malformed/unknown/foreign ids → `404 REQUEST_NOT_FOUND`; not awaiting payment or no fee → `409 REQUEST_NOT_PAYABLE`; already paid → `409 PAYMENT_ALREADY_PAID`; under review → `409 PAYMENT_UNDER_REVIEW`; gateway in flight → `409 PAYMENT_IN_PROGRESS`; missing sandbox credentials → `503 PAYMENT_NOT_CONFIGURED`; gateway error → `502 PAYMENT_PROVIDER_ERROR` (attempt closed `FAILED`, request `paymentStatus: "FAILED"`) or `504 PAYMENT_GATEWAY_TIMEOUT`. | `{ data: { id, requestId, requestNumber, tranId, amountPoisha, currency, provider, providerLabel, status: "PENDING", checkoutUrl, reused, createdAt } }` — the only response that ever contains `checkoutUrl` |
| `GET /api/customer/payments` | Own attempts, newest first. Query (`z.strictObject`): `page` 1–10000 (default 1), `limit` 1–50 (default 10), `q` ≤100 (case-insensitive literal search on `requestNumber` or `tranId`), `status` (attempt status), `sortBy` `createdAt | amountPoisha` (default `createdAt`), `sortOrder` `asc | desc` (default `desc`). Validates strictly → `422 VALIDATION_ERROR`. | `{ data: CustomerPaymentSummary[], meta: { page, limit, total, pages } }` |
| `GET /api/customer/payments/:id` | One own attempt with attempt timeline and review reason (for the result page and details). Malformed/unknown/foreign ids → `404 PAYMENT_NOT_FOUND`. | `{ data: CustomerPaymentDetail }` |
| `POST /api/payments/sslcommerz/ipn` | Public SSLCommerz IPN (form or JSON). Looks up our attempt by `tran_id`, reads only allowlisted fields, verifies server-side and applies the canonical outcome. Unknown/missing `tran_id` → `200 OK` (ignored). Verification unavailable → `503 RETRY` so the gateway retries; otherwise `200 OK`. | Plain text `OK` / `RETRY` |
| `ALL /api/payments/sslcommerz/{success,fail,cancel}` | Public browser return endpoints. Never change state from request parameters directly: they verify server-side when possible (failures are logged and deferred) and always `302` redirect to `${CLIENT_URL}/dashboard/payments/result?paymentId=<our attempt id>` (or the result page without an id when unknown). | `302` redirect, `no-store`, `Referrer-Policy: no-referrer` |

`CustomerPaymentSummary`: `{ id, requestId, requestNumber, tranId, amountPoisha, currency, provider, providerLabel, method, status, failureCode, verifiedAt, createdAt, updatedAt }`. `CustomerPaymentDetail` adds `{ reviewReason, timeline: [{ type, at, message }] }` (`type`: `CREATED | CHECKOUT_OPENED | SUCCESS | FAILED | CANCELLED | NEEDS_REVIEW`). Both are `Cache-Control: no-store`, require a customer session with a complete profile, and are scoped to the session customer.

- The result page must poll the authenticated `GET /api/customer/payments/:id`; it must show `PAID` only when the server reports request/payment success, never from redirect query parameters. Client UI is Section 22.
- Provider endpoints (sandbox): checkout `https://sandbox.sslcommerz.com/gwprocess/v4/api.php`, validation `https://sandbox.sslcommerz.com/validator/api/validationserverAPI.php`, transaction lookup `https://sandbox.sslcommerz.com/validator/api/merchantTransIDvalidationAPI.php`. Live mode is intentionally unreachable while `PAYMENT_SANDBOX=true`.
- Errors: `401 UNAUTHENTICATED`, `403 FORBIDDEN | PROFILE_INCOMPLETE`, `404 REQUEST_NOT_FOUND | PAYMENT_NOT_FOUND`, `409 REQUEST_NOT_PAYABLE | PAYMENT_ALREADY_PAID | PAYMENT_UNDER_REVIEW | PAYMENT_IN_PROGRESS`, `422 VALIDATION_ERROR`, `502 PAYMENT_PROVIDER_ERROR | PAYMENT_VERIFICATION_UNAVAILABLE`, `503 PAYMENT_NOT_CONFIGURED`, `504 PAYMENT_GATEWAY_TIMEOUT`.

## Operator recycling & completion (Section 23)

Operator-only workspace routes mounted under `/api/operator` (router `src/routes/operator-recycling.ts`, service `src/services/operator-recycling.ts`). Every route sends `Cache-Control: no-store` and runs `requireAuth()` + `requireRole("operator")`; the operator role/account status is read from the database on each request. Guests get `401 UNAUTHENTICATED`, customers/admins `403 FORBIDDEN`, disabled accounts `403 ACCOUNT_DISABLED`, temporary-password operators `403 PASSWORD_CHANGE_REQUIRED`. Every query and mutation is pinned to `operator: sessionOperatorId`.

| Method & path | Purpose | Response |
|---|---|---|
| `GET /api/operator/recycling` | Own paid/completed requests with per-item recycling progress. Query (`z.strictObject`): `page` 1–10000 (default 1), `limit` 1–50 (default 10), `q` ≤100 chars (trimmed literal case-insensitive on `requestNumber` **or** `customerSnapshot.name` **or** `pickup.addressLine`), `status` `PAID\|COMPLETED` (omitted = both), `sortBy` `paidAt\|createdAt\|updatedAt` (default `paidAt`), `sortOrder` `asc\|desc` (default `desc`); `_id` tie-breaker. Unknown/repeated/invalid params → `422 VALIDATION_ERROR`. | `{ data: OperatorRecyclingSummary[], meta: { page, limit, total, pages } }` (`pages` ≥ 1; pages past the end return `[]`) |
| `GET /api/operator/recycling-centers` | Active, non-deleted recycling centres for the record dialog's select (id, name, address, description), sorted by name. | `{ data: OperatorRecyclingCenter[] }` |
| `GET /api/operator/requests/:id/recycling` | Recycling workspace detail for one own `PAID`/`COMPLETED` request (same `OperatorRequestDetail` shape as `GET /api/operator/requests/:id`). Foreign/malformed/unknown → `404 REQUEST_NOT_FOUND`; own unpaid statuses → `409 REQUEST_NOT_RECYCLABLE`. | `{ data: OperatorRequestDetail }` |
| `PUT /api/operator/requests/:id/items/:itemId/recycling` | Record recycling for one item of an own `PAID` request, or correct an already `PROCESSED` item before completion. Body (`z.strictObject`): `{ recyclableGrams, nonRecyclableGrams, recyclingCenterId?, processingNotes }`. | `{ data: OperatorRequestDetail }` |
| `POST /api/operator/requests/:id/complete` | Mark an own `PAID` request `COMPLETED` once every item is `PROCESSED`. Body (`z.strictObject`): `{}` — any key rejected. | `{ data: OperatorRequestDetail }` |

Rules:
- **Actual weight is read-only here:** the server takes each item's `actualGrams` from the saved collection record and never accepts it from the client (`actualGrams`, fees, totals, statuses or any other unknown key → `422 VALIDATION_ERROR` and no change). `recyclableGrams` and `nonRecyclableGrams` are integers ≥ 0 and must sum **exactly** to the item's `actualGrams` (mismatch → `422 VALIDATION_ERROR` field `recyclableGrams` naming the expected collected weight). `processingNotes` is required, trimmed, 1–1000 chars (blank/short → field `processingNotes`). `recyclingCenterId` is optional or `null`; if supplied it must be an **active, non-deleted** recycling centre (malformed/unknown/inactive → field `recyclingCenterId`).
- **Item state machine:** save is allowed only for an own request with `status: "PAID"` and `paymentStatus: "PAID"`; unpaid/awaiting-payment requests → `409 REQUEST_NOT_RECYCLABLE`; already `COMPLETED` → `409 RECYCLING_LOCKED` (read-only after completion). Malformed/unknown item ids → `404 ITEM_NOT_FOUND`; foreign/unassigned/malformed request ids → `404 REQUEST_NOT_FOUND`. As in Section 20, a request only counts as recyclable when both `status` and `paymentStatus` are `PAID` (server invariant; tests seed both).
- **Record save:** one conditional `updateOne` guarded by `_id` + `operator` + `status: "PAID"` + `paymentStatus: "PAID"` + observed `updatedAt` + `items._id` sets `recyclableGrams`, `nonRecyclableGrams`, `recyclingCenter` snapshot `{ id, name, address }` (or `null`), `processingNotes`, `processingStatus: "PROCESSED"`, `processedAt` (first save only; preserved on correction) and `processedBy`, and appends a `RECYCLING_COMPLETED` timeline entry (`byRole: "operator"`, message `Recycling recorded|corrected for <category>: <x> kg recyclable, <y> kg non-recyclable[ at <centre>].`, meta `{ itemId, categoryName, recyclableGrams, nonRecyclableGrams, recyclingCenterId, correction }`). A lost concurrent write returns `409 RECYCLING_CONFLICT` with no partial write. `processingStatus` is only ever `PENDING` or `PROCESSED`.
- **Correcting:** an operator may re-save a processed item any time before completion; the same validation applies (sum must equal `actualGrams`, centre active, notes required) and `processedAt` is kept while `processedBy` and notes/weights/centre update. `RECYCLING_COMPLETED` notifications are not re-sent on corrections.
- **Recycling notification:** when a save leaves every item `PROCESSED`, the customer-only `RECYCLING_COMPLETED` notification is delivered through `notifyRequestEvent` (link `/dashboard/requests/<id>`, deduped by type+request+recipient so it is sent once even across corrections).
- **Completion:** `POST /complete` requires own request `status: "PAID"` + `paymentStatus: "PAID"` (unpaid → `409 REQUEST_NOT_RECYCLABLE`), every item `PROCESSED` with valid stored weights (otherwise `409 RECYCLING_INCOMPLETE`), and `{}` body. One conditional `updateOne` guarded by `_id` + `operator` + `status: "PAID"` + `paymentStatus: "PAID"` + observed `updatedAt` + no `PROCESSED`-not-matching item sets `status: "COMPLETED"`, `completedAt`, and appends a `COMPLETED` timeline entry (`byRole: "operator"`). Already completed → `409 REQUEST_ALREADY_COMPLETED`. After commit `notifyRequestEvent("REQUEST_COMPLETED", …)` notifies the customer only (`/dashboard/requests/<id>`). Payment fields (`paymentStatus: "PAID"`, `paidAt`, final fee) are untouched.
- **Visibility:** customer and admin request details already serialize each item's `recyclableGrams`, `nonRecyclableGrams`, `processingStatus`, `recyclingCenter { name, address }`, `processingNotes` and `processedAt` plus `completedAt` and timeline entries (`RECYCLING_COMPLETED`, `COMPLETED`); internal actor ids and timeline `meta` are never serialized.
- **Errors:** `401 UNAUTHENTICATED`, `403 FORBIDDEN | PASSWORD_CHANGE_REQUIRED | ACCOUNT_DISABLED`, `404 REQUEST_NOT_FOUND | ITEM_NOT_FOUND`, `409 REQUEST_NOT_RECYCLABLE | RECYCLING_LOCKED | RECYCLING_CONFLICT | RECYCLING_INCOMPLETE | REQUEST_ALREADY_COMPLETED`, `422 VALIDATION_ERROR` (with `fields`).
- **Tests:** `tests/recycling.test.ts` (8 integration tests: access control/no-store, own-only list + filters + progress sums, active centres, detail 404/409, strict payload validation incl. sum mismatch/inactive centre/unknown item/foreign operator, record + correct + notifications, completion flow + lock + notifications).

## Notifications

In-app notifications are stored in the MongoDB `notifications` collection and scoped to the signed-in recipient. Every route requires an authenticated session (any role; disabled accounts and temporary-password operators are blocked) and returns `Cache-Control: no-store`.

| Method & path | Purpose | Response |
|---|---|---|
| `GET /api/notifications` | Caller's notifications, newest first. Query: `page` (default 1, 1–10000), `limit` (default 10, 1–50), `unread` (`true` filters to unread; `false`/omitted returns all). Unknown, repeated or out-of-range params → `422 VALIDATION_ERROR`. | `{ data: Notification[], meta: { page, limit, total, pages } }` (`pages` is at least 1) |
| `GET /api/notifications/unread-count` | Caller's unread count for the bell badge. | `{ data: { unreadCount } }` |
| `POST /api/notifications/:id/read` | Marks one owned notification read. Idempotent: re-reading keeps the original `readAt`. Malformed, unknown and other users' ids all return `404 NOTIFICATION_NOT_FOUND` without revealing whether the row exists. | `{ data: Notification }` |
| `POST /api/notifications/read-all` | Marks every unread notification for the caller read in one update; other users are untouched. | `{ data: { updated, unreadCount } }` |

`Notification` DTO: `{ id, type, title, body, link, readAt, createdAt }`. Internal fields (`user`, `dedupeKey`) are never serialized. `link` is an internal app path or `null`; the client validates it against the current user's role routes before rendering it as a link.

- Types: `REQUEST_CREATED`, `REQUEST_APPROVED`, `REQUEST_REJECTED`, `REQUEST_CANCELLED`, `REQUEST_ASSIGNED`, `REQUEST_REASSIGNED`, `PICKUP_SCHEDULED`, `PICKUP_RESCHEDULED`, `WASTE_COLLECTED`, `FINAL_FEE_CONFIRMED`, `PAYMENT_COMPLETED`, `RECYCLING_COMPLETED`, `REQUEST_COMPLETED`, `SYSTEM`.
- Data model (`src/models/notification.ts`): `user` (required, indexed with `createdAt` and `readAt`), `type` enum, `title` (≤140), `body` (≤500), `link` (internal path or null, ≤2048), `readAt` (null until read), unique `dedupeKey` (≤200), timestamps. Notifications are never deleted in Phase 1.
- Creation goes through `src/services/notifications.ts`:
  - `notify(input)` / `notifyMany(inputs)` — one helper used by every business service. It validates the payload, inserts unless the `dedupeKey` already exists (concurrent duplicates converge on the stored row via the unique index), and **never throws**: a failure is logged with type, recipient and dedupe key for retry, so notification trouble can never roll back a business change. Call it after the business state change commits.
  - `notificationDedupeKey({ type, requestId, userId })` → `${type}:${requestId}:${userId}` (event + request + recipient). `buildRequestNotifications` appends an optional `context.dedupeDiscriminator` (clipped to 40 chars) when a repeatable event such as `PICKUP_RESCHEDULED` must notify per occurrence while retries of the same occurrence converge on one row.
  - `buildRequestNotifications(type, context)` / `notifyRequestEvent(type, context)` — lifecycle-event planner for later sections (requests, review, scheduling, collection, payments, recycling). It applies the recipient matrix (new request → all admins; approved → customer + operator; rejected → customer; cancelled → customer + assigned operator with admins never included; assigned → operator; reassigned → customer + new + previous operator; scheduled/rescheduled/collected/final fee confirmed/payment/recycling/request completed → customer), excludes the actor, picks role-specific links (`/dashboard/requests/:id`, `/operator/requests/:id`, `/admin/requests/:id`), writes the copy (reason/schedule/amount optional and clipped to limits) and delivers through `notifyMany`. It resolves to `[]` instead of throwing on planning errors.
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
- `/api/admin/operators*` return `Cache-Control: no-store`, require the admin role, only expose `role: "operator"` accounts, never accept roles/passwords/status flips through edit, and never create a session for a newly created operator.
- `/api/customer/requests*` return `Cache-Control: no-store`, require the customer role with a complete phone profile, reject client-supplied prices/totals/statuses/operators, scope every read and write to the session customer, and never cache or expose internal actor ids or upload internals.
- `/api/customer/payments*` and `POST /api/customer/requests/:id/pay` return `Cache-Control: no-store`, require the customer role with a complete phone profile, scope every payment read/write to the session customer, and never expose checkout URLs, provider sessions or raw gateway data in history/detail.
- `/api/payments/sslcommerz/*` are public provider callbacks: return endpoints only redirect to the client result page, the IPN endpoint answers plain `OK`/`RETRY`, and all outcomes are decided by server-side verification against the stored attempt (amount, currency, our `tran_id`) with unique indexes guaranteeing at most one `SUCCESS` per request.
- `/api/operator/requests*` return `Cache-Control: no-store`, require the operator role, scope every read and write to the session operator's own assignments, reject client-supplied statuses/fees/operators, enforce the `APPROVED`/`SCHEDULED` schedule and `SCHEDULED`/`COLLECTED`/`AWAITING_PAYMENT` collection state machines with conditional single-document updates, and compute the final fee only on the server from actual grams × saved unit prices.
- `/api/public/*` reads require no session and ignore auth headers; only active, non-deleted rows are returned.
- Better Auth's origin checks remain enabled in every environment, including tests.
- `/api/me/change-password` clears `mustChangePassword` only after a successful password change; failed attempts leave the flag set.
- Logs redact cookies, authorization headers, passwords, tokens, ImgBB keys and SSLCommerz store credentials. Never log `.env` values or raw payment callback payloads.

## Response conventions

- Success: `{ "data": ... }`; lists add `meta`.
- Error: `{ "error": { "code", "message", "fields"? } }`.
- Every response carries `x-request-id`.

## Dashboard APIs & aggregations (Section 24)

Role-scoped overview endpoints backed entirely by MongoDB aggregation pipelines over real `collectionrequests` and `payments` records. All three routes send `Cache-Control: no-store`, require a verified session (`requireAuth()`), and pin the scope from the session — no request parameter can select another user, operator or global scope.

| Method & path | Guard | Response |
|---|---|---|
| `GET /api/customer/dashboard` | `requireAuth()` + `requireCompleteCustomer` (own `customer` id only) | `{ data: CustomerDashboard }` |
| `GET /api/operator/dashboard` | `requireAuth()` + `requireRole("operator")` (own `operator` id only) | `{ data: OperatorDashboard }` |
| `GET /api/admin/dashboard` | `requireAuth()` + `requireRole("admin")` (platform-wide) | `{ data: AdminDashboard }` |

**Shared metric definitions (`src/services/analytics.ts`):**
- Weights are integer grams; money is integer poisha. Item totals are computed per request with `$reduce` before grouping. Collected waste = sum of `items.actualGrams` on requests with `collection.collectedAt` set. Recycled = sum of `recyclableGrams` on `PROCESSED` items; non-recyclable = sum of `nonRecyclableGrams` on `PROCESSED` items; collected-but-unprocessed weight is a separate `awaitingProcessingGrams` bucket (never counted as non-recyclable). Revenue = sum of `amountPoisha` on `payments` with `status: "SUCCESS"`.
- Monthly series are zero-filled for the last 12 `Asia/Dhaka` calendar months including the current month (`YYYY-MM`, oldest first, `$dateToString` with `timezone: "Asia/Dhaka"`); buckets before the 12-month window are excluded from monthly arrays but still count in all-time cards/tables. Monthly requests bucket `createdAt`; monthly collections/waste bucket `collection.collectedAt`; monthly revenue buckets successful payments' `verifiedAt`.
- Status overview/distribution is zero-filled for all nine request statuses. Category distribution groups collected requests' items by saved category snapshot (`category`, name, slug) with actual grams and distinct request count, sorted by actual grams descending.
- Recycling center performance unwinds `PROCESSED` items and groups by saved centre snapshot (`recyclingCenter.id/name/address`), reporting processed items, distinct requests, processed grams, recyclable/non-recyclable grams and `recyclableRate` (`recyclableGrams / processedGrams`, 0–1 rounded to 4 decimals, 0 when processed is 0); items without a centre snapshot form an explicit `{ centerId: null, name: "Unassigned", address: null }` bucket.
- Area-wise stats group by saved `serviceArea` snapshot; revenue comes from successful payments joined to their request's saved area snapshot, so deleted areas remain representable. Areas are ordered by request count, then revenue, then name.

**Customer dashboard (`CustomerDashboardDto`):** `cards { totalRequests, pendingRequests (REQUESTED + APPROVED), scheduledPickups, completedRequests, totalWasteCollectedGrams, totalAmountPaidPoisha }`; zero-filled `statusOverview`; `monthlyRequests`; and `recentRequests` (latest 5 own requests as `CustomerRequestSummaryDto`: id, request number, statuses, fees, item count, estimated grams, preferred date/slot, timestamps). All queries match `customer: sessionCustomerId`.

**Operator dashboard (`OperatorDashboardDto`):** `cards { totalAssignedRequests, newAssignedRequests (APPROVED), scheduledPickups, collectedRequests (collectedAt set), completedRequests, totalCollectedGrams }`; zero-filled `statusOverview`; `monthlyCollections` (`month, collectedRequests, collectedGrams`); and `categoryDistribution`. All queries match `operator: sessionOperatorId` (current assignments only).

**Admin dashboard (`AdminDashboardDto`):** `cards { totalCustomers, totalOperators, activeOperators (approvedAt not disabled), totalRequests, pendingRequests (REQUESTED), scheduledPickups, completedRequests, totalWasteCollectedGrams, totalRecycledGrams, totalRevenuePoisha }`; `recyclingBreakdown { processedGrams, recyclableGrams, nonRecyclableGrams, awaitingProcessingGrams }`; `statusDistribution`; `monthlyRequests`; `monthlyRevenue` (`month, amountPoisha, paymentCount`); `monthlyWaste` (`month, collectedRequests, collectedGrams, recyclableGrams, nonRecyclableGrams`); `categoryDistribution`; `areaWise` (`serviceAreaId, name, city, requestCount, collectedRequests, collectedGrams, revenuePoisha`); `centerPerformance`. Users are counted from Better Auth's `user` collection (`role: "customer"`, `role: "operator"`, plus `role: "operator", disabledAt: null` for active operators); deleted operator accounts are already removed from the collection. Every response includes `generatedAt`.
- **Errors:** `401 UNAUTHENTICATED`, `403 FORBIDDEN | PASSWORD_CHANGE_REQUIRED | ACCOUNT_DISABLED | PROFILE_INCOMPLETE` (customer onboarding), `503 SERVICE_UNAVAILABLE` if the database is unavailable.
- **Tests:** deferred to the final testing/audit pass (Sections 32/33) per the build-first directive — planned integration coverage for 401/403/no-store guards, all-zero empty dashboards, role isolation (other customer/operator records never counted), 12-month zero-filled Dhaka buckets and out-of-window exclusion, revenue from successful payments only, recycling/awaiting-processing buckets, category/area/center snapshots including Unassigned and recyclable rate.
