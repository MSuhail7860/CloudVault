# CloudVault Engineering & Interview Guide

This guide summarizes the verified design decisions, trade-offs, and implementation details across CloudVault's full-stack, backend, and systems layers.

---

## 1. Full-Stack Architecture & Frontend Decisions

### React & State Management
- **Routing (`Frontend/src/App.tsx`, `ProtectedRoute.tsx`):** Public routes (`/login`, `/register`, `/verify-email`) are separated from protected routes (`/`, `/settings`). `ProtectedRoute` verifies the session via `GET /api/v1/auth/me` on mount using tokens from `sessionStorage`, clearing storage and redirecting to `/login` if verification fails.
- **Token Storage & Single-Flight Refresh (`Frontend/src/lib/api.ts`):**
  - Tokens are stored in `sessionStorage` via `tokenStorage` (scoped per browser tab rather than persisting indefinitely in `localStorage`).
  - The Axios response interceptor handles `401` responses using a module-level `refreshPromise` mutex so multiple concurrent failed API requests share **one** `POST /api/v1/auth/refresh` call instead of racing against single-use refresh-token rotation.
  - Requests that already hold a newer access token (updated by an in-flight refresh) retry immediately with the updated `Authorization` header.
  - Authentication endpoints (`/auth/login`, `/auth/register`, `/auth/refresh`, `/auth/logout`, `/auth/verification/*`) are explicitly excluded from the interceptor, and raw `axios.post` is used for refresh to avoid infinite retry loops.
- **Accessible Portal Action Menu (`Frontend/src/components/FileActionMenu.tsx`):**
  - Renders via `createPortal(..., document.body)` with `position: fixed` and viewport-clamped positioning so menus never get clipped inside `overflow-x-auto` table containers.
  - Supports `ArrowUp`, `ArrowDown`, `Home`, `End`, `Escape`, automatic close when the trigger scrolls out of the viewport, portal-safe blur transitions (`relatedTarget` checked against both menu and trigger), and duplicate async action prevention (`inFlightActionsRef` + `fileActionLoadingKeys` in `DashboardPage.tsx`).
- **Same-Origin Proxy in Docker (`Frontend/deploy/docker/nginx.conf`):**
  - Frontend builds with `VITE_API_BASE_URL=/api/v1`. Nginx proxies `/api/` to `api:8000` with `proxy_request_buffering off` and `proxy_buffering off` so Nginx does not buffer payloads on the proxy hop. Note that this proxy setting does not mean the Express API streams S3 transfers: uploads use Multer `memoryStorage` (10 MB limit) and download controllers materialize S3 objects via `transformToByteArray()` into a `Buffer` before calling `res.send()`.

---

## 2. Backend Architecture & Security Decisions

### Layered Boundaries
- **Routes (`Backend/src/routes/v1/`)** attach middleware (`authenticate`, `authRateLimiter`, `uploadAdmission`, `upload.single("file")`).
- **Controllers (`Backend/src/controllers/`)** validate inputs/query params and format `{ success, message?, data? }` responses (converting Prisma `BigInt` sizes to strings at the API boundary).
- **Services (`Backend/src/services/`)** own authorization, ownership checks, transactional boundaries, storage coordination, and business logic.

### Authentication & Session Lifecycle (`Backend/src/services/authService.ts`, `Backend/src/utils/jwt.ts`)
- **JWT + Database Refresh Tokens:** Access tokens (`15m`, HS256 via `jose`) and refresh tokens (`7d`, HS256 with unique `jti` via `randomUUID()`) use separate signing secrets (`JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`). Only SHA-256 hashes of refresh tokens are persisted in `RefreshToken`.
- **Atomic Refresh-Token Rotation:** `refreshUserTokens` runs inside `withActiveAccountLock` and executes a conditional `updateMany` (`where: { id, userId, revokedAt: null, expiresAt: { gt: now } }`), rejecting replay/concurrent races with `401` if `count !== 1`, then inserts the new hashed token.
- **Session Epoch (`sessionVersion`):** Incrementing `User.sessionVersion` on logout, password change, or email verification immediately invalidates all previously issued access and refresh tokens on the next `authenticate` or `refreshUserTokens` check—without needing a Redis token blocklist.
- **Password & Email Safeguards:** Enforces `bcrypt` (12 salt rounds) with a 72-byte UTF-8 ceiling (`MAX_PASSWORD_BYTES = 72`) so bcrypt never silently truncates long passwords. Login and registration return generic outcomes to prevent account enumeration.

### Upload & Storage Consistency (`Backend/src/services/fileService.ts`, `storageObjectTaskService.ts`)
- **Why Upload to S3 Before DB Commit (with Reservation):** Holding a PostgreSQL transaction open during an S3 network upload risks exhausting database connection pools under slow clients. Instead, CloudVault:
  1. Reserves a `StorageObjectTask` row (`status = UPLOADING`, 30-minute lease + heartbeat).
  2. Buffers the upload in Multer `memoryStorage` (<= 10 MB), validates its name, size, and magic-byte/UTF-8 signature, and uploads the in-memory `Buffer` to S3 under an immutable `userId/uuid` key.
  3. Commits the `File` row and deletes the reservation inside `withActiveAccountLock`.
  4. On failure or crash, marks the reservation `PENDING_CLEANUP` (or lets the lease expire) so background recovery deletes any orphaned S3 object.

### Sharing & Race-Condition Prevention (`Backend/src/services/shareService.ts`, `fileService.ts`)
- **Public Links vs. Restricted Shares:**
  - Public links omit `sharedWithEmail`/`sharedWithId`, use a 32-byte `randomBytes` base64url token stored only as a SHA-256 hash, and support expiration (`expiresAt`) and revocation (`revokedAt`).
  - Restricted shares require an existing verified `ACTIVE` recipient and prevent self-sharing.
- **TOCTOU Prevention on Shared Edits:** For `renameSharedFileForUser` and `uploadSharedFileVersionForUser`, `ShareLink` activity and `EDIT` permission are re-verified **inside** `withActiveAccountLock(ownerId)` right before committing the database update or new `FileVersion`. If the owner revokes the link or switches permission to `VIEW` while a shared upload is in flight, the commit aborts (`403`/`404`) and the uploaded object is scheduled for cleanup.

---

## 3. Systems & SDE Concepts

### Concurrency & Locking (`Backend/src/services/accountLifecycleService.ts`)
- **`withActiveAccountLock` / `withPendingAccountLock`:** Executes `UPDATE "User" SET "id" = "id" WHERE "id" = $userId AND "accountStatus" = ...` inside a Prisma transaction. This acquires a PostgreSQL row-level lock on the `User` row, serializing mutations against `requestAccountDeletion` (which flips `accountStatus` to `PENDING_DELETION` on the same row) without requiring distributed Redis locks.
- **Lease Tokens for Distributed Workers:** `AccountDeletionTask` and `StorageObjectTask` use a random UUID `claimToken`, `leaseUntil`, and periodic heartbeats (`60s` interval, `5m` lease) so a crashed worker's stalled task can be safely reclaimed after lease expiry without two active workers finalizing or deleting the same record simultaneously.

### Idempotency & Queue Timeout Trade-off (`Backend/src/jobs/queues.ts`)
- **Why Timeout Does Not Fall Back Inline:** When `queue.add` rejects immediately (e.g., Redis down), `enqueueFileProcessingJob` and `enqueueCleanupJob` fall back to running inline so single-node / `REDIS_ENABLED=false` setups still work. However, if `queue.add` **times out** after 3 seconds (`QueueEnqueueTimeoutError`), the API cannot know whether Redis accepted the job before the response timed out; running inline in that case could cause duplicate execution, so timeouts return without inline execution and observe any late rejection cleanly.
- **Job Deduplication:** File processing jobs use deterministic `jobId: file-${fileId}` so repeated enqueues for the same file collapse in BullMQ.

### Pagination, Cursors, and Complexity
- **Paginated Queries (`listFiles`, `searchFiles`):** Enforce bounded limits (`1 <= limit <= 100`), deterministic tie-breaker ordering (`[{ [sortBy]: sortOrder }, { id: "asc" }]`), and composite indexes (`@@index([ownerId, folderId])`, `@@index([ownerId, name])`, `@@index([ownerId, deletedAt])`) for consistent ordering. Because both queries use **offset pagination** (`skip: (page - 1) * limit`, `take: limit`) rather than cursor pagination, database work grows with the offset ($O(\text{skip} + \text{limit})$ as a simplified model), making deep pages more expensive; `searchFiles` `contains` filtering can also scan matching rows, while API response memory stays $O(\text{limit})$.
- **Cursor-Based Batch Deletion (`deleteOwnedStorageObjects`):** Iterates over `File` and `FileVersion` rows using keyset cursor pagination (`cursor: { id }, skip: 1, take: 100`) and deletes S3 objects with bounded worker concurrency (`5`) in $O(1)$ memory with respect to total user file count.
- **Why S3 Bucket Versioning Must Stay Disabled:** Application-level versioning (`FileVersion`) assigns a fresh UUID key per version so every revision is immutable and individually addressable. Because the account-deletion functions in `Backend/src/services/accountDeletionService.ts` (`deleteOwnedStorageObjects`, `processAccountDeletionJob`) use unversioned `DeleteObject` calls, enabling S3 bucket-level versioning would leave hidden delete markers/noncurrent object versions in S3 after account deletion. `validateStorageVersioning` enforces `DISABLED` status before processing account deletions.
