# CloudVault System Architecture

This document describes CloudVault's implemented architecture and core request/background execution flows, verified directly against the codebase.

## System Topology

```mermaid
flowchart TD
    Client["Web Browser (React 19 + Vite SPA)"]
    Nginx["Frontend Nginx Edge Proxy (:8080 / :38080)"]
    API["Express 5 API Server (:8000)"]
    AuthMW["Auth & Rate-Limit Middleware"]
    Services["Domain Services & Lifecycle Locks"]
    Postgres[("PostgreSQL 16 (Prisma 7)")]
    Redis[("Redis 7 (BullMQ & Upload Admission)")]
    Worker["BullMQ Worker Process (:8001/health/ready)"]
    S3[("S3-Compatible Storage (MinIO / AWS S3)")]
    Email["Email Service (Resend API or Dev File Capture)"]

    Client -->|"HTTPS / HTTP + Bearer JWT"| Nginx
    Nginx -->|"Static SPA Assets"| Client
    Nginx -->|"/api/* (proxy_pass)"| API
    API --> AuthMW
    AuthMW --> Services
    Services -->|"ACID Transactions & Row Locks"| Postgres
    Services -->|"PutObject / GetObject / DeleteObject"| S3
    Services -->|"Enqueue Jobs & Upload Permits"| Redis
    Services -->|"Verification Emails"| Email
    Redis -->|"file-processing / maintenance-cleanup / account-deletion"| Worker
    Worker -->|"Metadata, Lease Claims, Cleanup"| Postgres
    Worker -->|"Object Reads & Batch Deletes"| S3
```

### Component Responsibilities

| Component | Implementation | Key Responsibilities |
|---|---|---|
| **Frontend SPA** | `Frontend/` (React 19, Vite, Tailwind CSS 4, Axios, TanStack React Query) | Route protection, single-flight token refresh interceptor, dashboard, file/folder actions, version history, share management, account settings |
| **Edge Proxy** | `Frontend/deploy/docker/nginx.conf` | Serves static build, proxies `/api/` to `api:8000` with proxy buffering disabled (`proxy_request_buffering off`, `proxy_buffering off`; the Express API itself buffers uploads/downloads in memory), enforces `11m` upload limit, forwards sanitized `X-Forwarded-For` and `X-Forwarded-Proto` |
| **API Server** | `Backend/src/app.ts`, `Backend/src/server.ts` | Helmet headers, strict CORS (`FRONTEND_URL`), `X-Request-ID` propagation, rate limiting, REST routes under `/api/v1`, `/health/ready` and `/api/v1/health/ready` probes, periodic account-deletion recovery scan |
| **Database** | `Backend/prisma/schema.prisma`, PostgreSQL + Prisma 7 (`@prisma/adapter-pg`) | Stores `User`, `RefreshToken`, `EmailVerificationToken`, `Folder`, `File`, `FileVersion`, `ShareLink`, `Activity`, `StorageObjectTask`, `AccountDeletionTask` |
| **Cache & Queues** | `Backend/src/config/redis.ts`, `Backend/src/jobs/queues.ts` | Optional at API startup (`REDIS_ENABLED`), powers BullMQ queues, upload concurrency/rate admission (`uploadAdmissionService.ts`), and worker coordination |
| **Background Worker** | `Backend/src/jobs/worker.ts` | Runs 3 BullMQ workers (`file-processing`, `maintenance-cleanup`, `account-deletion`), schedules recurring jobs, runs startup recovery, and serves `/health/ready` on port `8001` |
| **Object Storage** | `Backend/src/services/storageService.ts` | S3-compatible object operations (`PutObject`, `GetObject`, `DeleteObject`, `HeadBucket`, `GetBucketVersioning`) with path-style addressing and 30s upload timeout |
| **Email Service** | `Backend/src/services/emailService.ts` | Sends verification emails via Resend (`EMAIL_PROVIDER=resend`) in production or writes JSON captures (`EMAIL_CAPTURE_DIRECTORY` / in-memory test array) in non-production |

---

## 1. Authentication Flow

CloudVault uses short-lived JWT access tokens, rotating database-tracked refresh tokens, mandatory email verification before sign-in, and a `sessionVersion` epoch on `User` to immediately invalidate all active tokens on logout, email verification, or password change.

```mermaid
sequenceDiagram
    actor U as User
    participant FE as React SPA (Axios)
    participant API as Express Auth Routes
    participant DB as PostgreSQL (Prisma)
    participant Mail as Email Service

    U->>FE: Submit registration (name, email, password)
    FE->>API: POST /api/v1/auth/register
    API->>DB: Create User (or reuse existing unverified User) + upsert EmailVerificationToken (SHA-256 hash)
    API->>Mail: Send verification link (/verify-email#token=...)
    API-->>FE: 202 Accepted

    U->>FE: Open verification link & confirm password
    FE->>API: POST /api/v1/auth/verification/verify
    API->>DB: Transaction: consume token, set emailVerifiedAt & passwordHash, increment sessionVersion, revoke refresh tokens
    API-->>FE: 200 OK

    U->>FE: Sign in (email, password)
    FE->>API: POST /api/v1/auth/login
    API->>DB: Verify password (bcrypt, 12 rounds), emailVerifiedAt, accountStatus === ACTIVE
    API->>DB: Store SHA-256 hash of RefreshToken (with random JTI)
    API-->>FE: 200 OK (accessToken + refreshToken)
    FE->>FE: Store tokens in sessionStorage

    Note over FE,API: On 401 from protected endpoint
    FE->>API: POST /api/v1/auth/refresh (single-flight refreshPromise)
    API->>DB: withActiveAccountLock: verify sessionVersion, atomically revoke old token (updateMany), create replacement RefreshToken
    API-->>FE: 200 OK (new accessToken + refreshToken)
```

Key security properties:
- **Generic auth errors:** Login returns `"Invalid email or password"` (`401`) for unknown emails, wrong passwords, unverified emails, or `PENDING_DELETION` accounts.
- **Session epoch (`sessionVersion`):** Checked in both `authenticate` middleware (on every protected request) and `refreshUserTokens`. Password changes, email verification, and logout increment `sessionVersion` and revoke active refresh tokens inside a transaction.
- **Single-flight refresh on client:** `Frontend/src/lib/api.ts` shares one `refreshPromise` across concurrent `401` responses and excludes `/auth/*` endpoints from recursive refresh retries.

---

## 2. File Upload Flow

Uploads use an admission gate, a durable storage reservation (`StorageObjectTask`), object upload **before** database commit, and post-commit job enqueueing so orphaned S3 objects and premature worker jobs are both avoided.

```mermaid
sequenceDiagram
    actor U as User
    participant API as Upload Controller & Middleware
    participant Redis as Redis (Upload Admission / BullMQ)
    participant DB as PostgreSQL
    participant S3 as S3 / MinIO

    U->>API: POST /api/v1/files/upload (multipart/form-data, <= 10 MB)
    API->>API: uploadAdmission (check Content-Length <= 11 MB, acquire permit, 2m abort timeout)
    API->>API: Multer memoryStorage + validateUploadedContent (name, size, PNG/JPEG/GIF/WEBP/PDF/UTF-8 signature)
    API->>DB: withActiveAccountLock: create StorageObjectTask (status=UPLOADING, 30m lease)
    API->>S3: PutObject (key = userId/uuid, 30s + request abortSignal)
    alt Upload succeeds
        API->>DB: withActiveAccountLock: create File record & delete StorageObjectTask reservation
        API->>Redis: enqueueFileProcessingJob(file.id) (3s timeout)
        API-->>U: 201 Created (File metadata, size as string)
    else S3 upload or DB commit fails
        API->>DB: Update StorageObjectTask -> PENDING_CLEANUP (or expire by lease)
        API-->>U: Error response (408/409/500)
    end
```

- If `File` DB creation fails after `PutObject`, `StorageObjectTask` transitions to `PENDING_CLEANUP` so background recovery deletes the orphaned object without masking the original error.
- If BullMQ enqueueing fails after DB commit, the error is logged (or runs inline on enqueue rejection, except on timeout) without deleting the committed file.

---

## 3. File Download Flow

CloudVault never exposes storage keys or direct S3 presigned URLs to the browser. All downloads are served through the API after authorization checks, with controllers materializing the S3 object body via `transformToByteArray()` into memory and sending a `Buffer` response:

1. **Owner active file (`GET /api/v1/files/:id/download`):** Verifies `id`, `ownerId`, and `deletedAt: null` in PostgreSQL, fetches the object from S3 via `downloadObject(storageKey)`, reads it into a `Buffer`, sets `Content-Type`, `Content-Length`, and `Content-Disposition` (via `res.attachment(...)`), sends the `Buffer` response, and logs `FILE_DOWNLOADED`.
2. **Historical version (`GET /api/v1/files/:id/versions/:versionId/download`):** Verifies active file ownership, looks up `FileVersion` scoped to `fileId`, reads `version.storageKey` into memory, and sends it as a `Buffer` response.
3. **Direct recipient share (`GET /api/v1/shares/with-me/:shareId/download`):** Verifies `sharedWithId === userId`, `revokedAt: null`, unexpired `expiresAt`, verified active recipient, active owner, and non-trashed file.
4. **Public share link (`GET /api/v1/shared/:token`):** Validates token format (`/^[A-Za-z0-9_-]{40,50}$/`), hashes token with SHA-256, ensures `sharedWithId` and `sharedWithEmail` are null (public link), `revokedAt` is null, not expired, file is not trashed, and owner is `ACTIVE`. Returns generic `404` (`"Share link is invalid or unavailable"`) for any failure.

---

## 4. Sharing Authorization Flow

```mermaid
flowchart TD
    Req["Share Request"] --> Type{"Share Type?"}
    Type -->|"Public Link (no sharedWithEmail)"| PubCreate["Generate 32-byte base64url token; store SHA-256 hash"]
    Type -->|"Restricted User Share (sharedWithEmail)"| RecipCheck["Normalize email; reject self-share; require verified ACTIVE recipient"]
    RecipCheck --> SaveShare["Persist ShareLink with sharedWithId & permission (VIEW | EDIT)"]

    Access["Recipient Action (Download / Rename / Upload Version)"] --> CheckShare["Check shareId, sharedWithId, not revoked, not expired, file not trashed, owner ACTIVE"]
    CheckShare --> Perm{"Action Type?"}
    Perm -->|"Download"| Stream["Load S3 object into Buffer & send response"]
    Perm -->|"Rename or Upload Version"| EditCheck{"permission === EDIT?"}
    EditCheck -->|"No"| Deny["403 Forbidden"]
    EditCheck -->|"Yes"| LockReval["Inside withActiveAccountLock(ownerId): re-verify share is still active & EDIT before commit"]
    LockReval --> Commit["Apply rename or commit FileVersion + new storageKey"]
```

Revalidating the `ShareLink` inside `withActiveAccountLock(ownerId)` right before committing a rename or new file version prevents a race condition where an owner revokes or downgrades an `EDIT` share while a recipient's upload is in flight.

---

## 5. Background Job Flow

Three BullMQ queues are configured in `Backend/src/jobs/queues.ts`:

| Queue | Job Name(s) | Concurrency | Retry / Backoff | Enqueue Timeout & Fallback |
|---|---|---|---|---|
| `file-processing` | `process-file` | `5` | `3` attempts, exponential `2000ms` | 3s timeout; inline fallback (`processFileJob`) only on enqueue error or `REDIS_ENABLED=false` (never on timeout, avoiding duplicate processing) |
| `maintenance-cleanup` | `run-cleanup`, recurring `expired-share-links-cleanup` (every 60m) | `1` | `2` attempts, fixed `5000ms` | 3s timeout; inline fallback (`processCleanupJob`) only on enqueue error or `REDIS_ENABLED=false` |
| `account-deletion` | `delete-account`, recurring `recover-account-deletions` (every 5m) | `1` | `5` attempts, exponential `5000ms` | 3s timeout; durable `AccountDeletionTask` ensures recovery even when enqueue fails or times out |

- **Worker Readiness (`:8001/health/ready`):** Reports `200 {"status":"ready"}` only when `workerStartupComplete === true`, Redis status is `"ready"`, all 3 workers are in `readyWorkers` and `isRunning()`, recurring schedulers are registered, and initial `recoverPendingAccountDeletions()` has completed.

---

## 6. Account Deletion and Recovery Flow

```mermaid
sequenceDiagram
    actor U as User
    participant API as Express API
    participant DB as PostgreSQL
    participant Worker as Worker / Recovery Scan
    participant S3 as S3 / MinIO

    U->>API: DELETE /api/v1/auth/me (currentPassword)
    API->>DB: Verify password; transaction sets User.accountStatus = PENDING_DELETION
    API->>DB: Revoke all RefreshTokens, revoke outgoing ShareLinks, delete incoming ShareLinks, upsert AccountDeletionTask (PENDING)
    API->>Worker: Enqueue account-deletion job (durable DB fallback if queue unavailable)
    API-->>U: 202 Accepted

    Worker->>S3: validateStorageVersioning (must be DISABLED; rejects Enabled/Suspended)
    Worker->>DB: Claim AccountDeletionTask (status=PROCESSING, claimToken, 5m lease + 60s heartbeat)
    Worker->>DB: Expire stale UPLOADING StorageObjectTasks -> PENDING_CLEANUP
    Worker->>S3: Batch delete File keys, FileVersion keys, and StorageObjectTask keys (concurrency 5)
    Worker->>DB: withPendingAccountLock: verify 0 unresolved StorageObjectTasks, delete incoming ShareLinks, delete User (cascades remaining DB records)

    Note over Worker,DB: On failure: retry with exponential backoff up to 10 attempts; escalate to status=FAILED on 10th failure
```

- **Why bucket versioning must be disabled:** Account deletion calls `DeleteObject` without version IDs. If bucket versioning is `Enabled` or `Suspended`, S3 retains prior object versions instead of permanently removing data; `validateStorageVersioning` fails closed (`503`) if versioning is enabled or unreachable.
- **Recovery & operator tooling:** Both the API (`startAccountDeletionRecovery` every 60s) and worker (`recover-account-deletions` every 5m + startup) scan for stale `StorageObjectTask` leases and due `AccountDeletionTask` rows. Failed tasks (`status = FAILED`) can be inspected with `npm --prefix Backend run account-deletion:list-failed` and requeued with `npm --prefix Backend run account-deletion:requeue`.
