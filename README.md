# CloudVault

CloudVault is a full-stack cloud file storage and collaboration platform built for uploading, organizing, versioning, and securely sharing files.

**Project Status:** Feature-complete for portfolio evaluation and local Docker execution. All core application workflows, unit tests, production config unit tests, and frontend/backend builds pass locally. Public production deployment is intentionally deferred and requires provisioning external managed infrastructure (custom domain/HTTPS origin, verified sending domain, managed PostgreSQL, TLS-enabled Redis, and S3-compatible storage).

## Problem & Purpose

Personal and team file storage requires more than basic CRUD uploads: object storage writes and relational metadata commits are non-atomic, share links can suffer from time-of-check-to-time-of-use (TOCTOU) permission races, and account deletion must reliably clean up both database rows and external storage objects across failures. CloudVault demonstrates practical engineering solutions to these problems using Express 5, Prisma 7, PostgreSQL, Redis, BullMQ, S3-compatible object storage, and React 19.

## Implemented Features

- **Authentication & Session Security:** Registration with email verification links, bcrypt password hashing (12 rounds, 72-byte ceiling), short-lived JWT access tokens (`15m`), rotating SHA-256-hashed refresh tokens (`7d`), and a `sessionVersion` epoch that invalidates active sessions on logout, password change, or verification.
- **File & Folder Management:** Multipart file uploads (up to 10 MB) with magic-byte/UTF-8 signature validation, authenticated API downloads (the API reads the S3 object into memory and returns a Buffer response without exposing direct S3 URLs), nested folders, rename, move, paginated search with sorting/filtering, and soft-delete Trash with restore and permanent deletion.
- **Application-Level File Versioning:** Immutable `userId/uuid` object keys per revision, version history listing, historical version downloads, and non-destructive version restoration.
- **Sharing & Collaboration:**
  - **Direct User Shares:** Share files with verified active users using `VIEW` or `EDIT` permissions; recipients with `EDIT` can rename files and upload new versions with transactional permission revalidation.
  - **Public Share Links:** Generate revocable, optionally expiring public download URLs backed by SHA-256-hashed 32-byte tokens.
- **Activity Logging:** Records file uploads, downloads, renames, moves, trash/restore/permanent deletes, version creations, and share events.
- **Background Jobs & Durable Recovery:** Three BullMQ queues (`file-processing`, `maintenance-cleanup`, `account-deletion`) with exponential backoff retries on file processing and account deletion, fixed backoff on maintenance cleanup, 3-second enqueue timeouts, optional `REDIS_ENABLED=false` fallback, and PostgreSQL lease-based recovery (`StorageObjectTask` and `AccountDeletionTask`).
- **Account Deletion Lifecycle:** Password-confirmed account deletion (`DELETE /api/v1/auth/me`) transitions the account to `PENDING_DELETION`, revokes tokens and outgoing shares, deletes incoming shares, removes all owned S3 objects/versions in batches, and removes the user record.
- **Operational Tooling:** API (`/api/v1/health`, `/health/ready`, `/api/v1/health/ready`) and worker (`:8001/health/ready`) readiness probes, request ID tracking, rate limiting, CORS/Helmet controls, backup/integrity verification/recovery scripts, and fail-closed production config validation.

## Technology Stack

| Layer | Technologies |
|---|---|
| **Frontend** | React 19, TypeScript, Vite, Tailwind CSS 4, React Router, Axios, TanStack React Query, Lucide React |
| **Backend** | Node.js 24, Express 5, TypeScript, Multer, `jose` (JWT), `bcrypt` |
| **Database & ORM** | PostgreSQL 16, Prisma 7 (`@prisma/adapter-pg`) |
| **Cache & Queues** | Redis 7, `ioredis`, BullMQ |
| **Object Storage** | AWS SDK v3 (`@aws-sdk/client-s3`) with MinIO (local) or S3-compatible storage |
| **Deployment & Proxy** | Docker, Docker Compose, unprivileged Nginx (`nginxinc/nginx-unprivileged`) |
| **Testing** | Vitest, Supertest, Playwright, Python `unittest` |

## Architecture Overview

```mermaid
flowchart LR
    Browser["React 19 SPA"] -->|"HTTPS / HTTP + JWT"| Proxy["Nginx Proxy (:38080)"]
    Proxy -->|"/api/*"| API["Express 5 API (:8000)"]
    API --> PG[("PostgreSQL 16 (Prisma 7)")]
    API --> S3[("S3 / MinIO")]
    API --> Redis[("Redis 7 (BullMQ)")]
    API --> Mail["Resend / Local Capture"]
    Redis --> Worker["BullMQ Worker (:8001)"]
    Worker --> PG
    Worker --> S3
```

For detailed sequence diagrams and design documentation covering authentication, file uploads/downloads, sharing authorization, background job timeouts, and account deletion recovery, see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). For engineering trade-offs and interview talking points, see [docs/INTERVIEW_GUIDE.md](docs/INTERVIEW_GUIDE.md).

### Key Domain Workflows

- **Authentication:** `refreshUserTokens` executes inside a PostgreSQL row lock (`withActiveAccountLock`) and atomically revokes the presented refresh token (`updateMany`) before persisting its replacement. Changing a password, verifying an email, or logging out increments `User.sessionVersion` and revokes active refresh tokens. On the frontend, `Frontend/src/lib/api.ts` coordinates concurrent `401` responses behind a single `refreshPromise`.
- **File Uploads & Versioning:** Before uploading to S3, the API writes a `StorageObjectTask` (`UPLOADING` lease with heartbeat). Only after `PutObject` succeeds does the API commit the `File` (or `FileVersion`) row and remove the reservation inside `withActiveAccountLock`. Failed uploads transition the reservation to `PENDING_CLEANUP` for background cleanup.
- **Sharing:** Public tokens are validated by SHA-256 hash lookup and return a generic `404` when invalid, expired, revoked, trashed, or owned by a `PENDING_DELETION` user. Restricted `EDIT` shares revalidate active `EDIT` permission inside `withActiveAccountLock(ownerId)` before committing renames or new versions.
- **Background Processing & Account Deletion:** Workers execute file metadata extraction, hourly cleanup of expired share links, and leased account deletion cleanup (`5m` lease with `60s` heartbeat, escalating to `FAILED` after 10 attempts). An explicit 3-second enqueue timeout avoids blocking HTTP handlers while preventing duplicate inline execution if Redis accepted the job before timing out.

### Security Controls

- **Ownership & Lifecycle Locks:** Every file, folder, version, activity, and share-management operation enforces authenticated ownership and `accountStatus === "ACTIVE"`.
- **Input & Content Validation:** Validates filenames (path traversal, null bytes, length), upload sizes (`10 MB` Multer limit, `11 MB` Content-Length cap), and magic-byte/UTF-8 file signatures (`PNG`, `JPEG`, `GIF`, `WEBP`, `PDF`, `text/*`).
- **Network & Proxy Hardening:** Helmet security headers, explicit origin allowlist (`FRONTEND_URL`), auth and API rate limiters (`TRUST_PROXY_HOPS`), and strict rejection of `ALLOW_TEST_CLIENT_ISOLATION` in production.

## Project Structure

```text
CloudVault/
├── Backend/
│   ├── prisma/
│   │   ├── migrations/          # 14 incremental PostgreSQL migrations
│   │   └── schema.prisma        # Prisma 7 data model
│   ├── src/
│   │   ├── config/              # PostgreSQL and Redis clients
│   │   ├── controllers/         # HTTP request validation & response formatting
│   │   ├── integration/         # Isolated DB/Redis/S3 integration & E2E runners
│   │   ├── jobs/                # BullMQ queues, worker lifecycle, processors, recovery
│   │   ├── middleware/          # Auth, rate limiting, upload admission, error handling
│   │   ├── routes/v1/           # Versioned REST endpoints
│   │   ├── scripts/             # Storage preflight & failed-deletion operator scripts
│   │   ├── services/            # Domain logic, S3 storage, locks, email delivery
│   │   ├── utils/               # AppError, JWT helpers, token hashing, email check
│   │   ├── app.ts               # Express app configuration
│   │   └── server.ts            # API server entrypoint & graceful shutdown
│   ├── Dockerfile
│   ├── package.json
│   └── vitest.*.config.ts
├── Frontend/
│   ├── deploy/docker/nginx.conf # Edge proxy & SPA caching/security headers
│   ├── e2e/                     # Playwright end-to-end test suite
│   ├── src/
│   │   ├── components/          # ProtectedRoute, accessible FileActionMenu
│   │   ├── lib/                 # Axios client + refresh coordinator, auth & file APIs
│   │   └── pages/               # Dashboard, Login, Register, VerifyEmail, Settings
│   ├── Dockerfile
│   └── package.json
├── deploy/docker/               # Local, recovery, and production Compose & scripts
├── docs/
│   ├── ARCHITECTURE.md          # Mermaid diagrams & end-to-end system flows
│   └── INTERVIEW_GUIDE.md       # Technical explanations & trade-offs
├── AGENTS.md
└── README.md
```

## Local Setup

### Prerequisites

- **Node.js 24+** (`.nvmrc` specifies `24`) and **npm 10+**
- **Docker and Docker Compose** (recommended for running the full isolated stack)
- Or local instances of **PostgreSQL 16+**, **Redis 7+**, and **MinIO / S3-compatible storage** if running services manually

### Option A: Isolated Docker Stack (Recommended)

1. Clone the repository and generate local Docker credentials:
   ```bash
   git clone https://github.com/MSuhail7860/CloudVault.git
   cd CloudVault
   ./deploy/docker/setup.sh
   ```
   `setup.sh` generates `deploy/docker/.env` with random local credentials and creates `deploy/docker/mail-capture/` for local email verification links.

2. Build and start PostgreSQL, Redis, MinIO, database migrations, API, worker, and frontend:
   ```bash
   ./deploy/docker/up.sh
   ```

3. Local endpoints:

| Service | URL |
|---|---|
| Frontend SPA | `http://localhost:38080` |
| API Base URL | `http://localhost:38080/api/v1` |
| API Readiness Probe | `http://localhost:38080/api/v1/health/ready` |
| MinIO Console | `http://localhost:39001` |

When registering locally without Resend configured, verification links are written as JSON files under `deploy/docker/mail-capture/`.

### Option B: Manual Local Development

1. Install dependencies:
   ```bash
   npm --prefix Backend install
   npm --prefix Frontend install
   ```

2. Configure environment files from the checked-in examples:
   ```bash
   cp Backend/.env.example Backend/.env
   cp Frontend/.env.example Frontend/.env
   ```
   Fill in `DATABASE_URL`, distinct `JWT_ACCESS_SECRET` / `JWT_REFRESH_SECRET` values, S3/MinIO settings, and Redis settings (`REDIS_ENABLED=false` is also supported for API-only startup without Redis). Never commit `.env` files.

3. Generate the Prisma client and apply migrations:
   ```bash
   npm --prefix Backend exec prisma generate
   npm --prefix Backend exec prisma migrate deploy
   ```

4. Start the API, worker (when Redis is enabled), and frontend in separate terminals:
   ```bash
   npm --prefix Backend run dev
   npm --prefix Backend run worker
   npm --prefix Frontend run dev
   ```

## Testing & Verification

### Verified Locally in Current State

The following checks were executed and passed against the current codebase:

| Check | Command | Verified Result |
|---|---|---|
| Backend unit tests | `npm --prefix Backend test` | **25/25 test files passed (394/394 tests)** |
| Backend TypeScript build | `npm --prefix Backend run build` | **Passed** (`tsc`, exit code 0) |
| Frontend ESLint check | `npm --prefix Frontend run lint` | **Passed** (`eslint .`, exit code 0) |
| Frontend production build | `npm --prefix Frontend run build` | **Passed** (`tsc -b && vite build`, exit code 0) |
| Production config validator tests | `python3 deploy/docker/test-production-config.py` | **20/20 tests passed** |
| Local Compose config check | `./deploy/docker/compose.sh config --quiet` | **Passed** (validates cleanly) |
| Production Compose YAML check | `docker compose --env-file deploy/docker/.env.production.example --file deploy/docker/compose.production.yaml config --quiet` | **Passed** (validates cleanly) |

### Suites Requiring Isolated External Services (Not Executed in Current Session)

These suites exist in the repository and enforce strict isolation checks (`127.0.0.1` test ports, dedicated test database/Redis DB/MinIO bucket), but were **not executed** in this verification pass because the isolated integration containers were not running:

- **Backend integration tests:** `npm --prefix Backend run test:integration` (requires `Backend/.env.integration` pointing to isolated PostgreSQL `:55432`, Redis `:56379/15`, and MinIO `:59000` with versioning disabled)
- **Browser E2E tests (Playwright):** `npm --prefix Backend run test:e2e` (or `npm --prefix Frontend run test:e2e` against the running Docker stack)

## Storage Versioning & Backup Tooling

CloudVault manages versions at the application level with immutable object keys and physically removes objects on permanent deletion and account deletion. **The underlying S3/MinIO bucket must have bucket-level versioning disabled** (never enabled or suspended).

Run the preflight check before deployment:
```bash
npm --prefix Backend run storage:preflight
```

Backup and isolated recovery scripts live in `deploy/docker/` (`backup.sh`, `verify-backup.sh`, `setup-recovery.sh`, `compose.recovery.sh`, `restore.sh`, `backup-integrity.py`, `restore-consistency.py`).

## Known Limitations & Disclosures

- **Integration and Playwright E2E Execution:** Not verified in the latest local pass because dedicated Docker test services were not active during verification.
- **Public Share Links:** Support expiration and revocation, not per-link passwords; access control for sensitive documents uses verified recipient-restricted shares (`VIEW` / `EDIT`).
- **Production Environment Validation:** Running `python3 deploy/docker/production-config-check.py --env-file deploy/docker/.env.production` currently fails on the local `deploy/docker/.env.production` file because `FRONTEND_URL` still contains a placeholder value (expected until a real public domain is provisioned).

## Future Production Deployment

Production Compose configuration (`deploy/docker/compose.production.yaml`), Nginx edge settings, preflight validation (`deploy/docker/production-config-check.py`), and smoke-test instructions are documented separately in:

- [deploy/docker/DEPLOYMENT.md](deploy/docker/DEPLOYMENT.md)
- [deploy/docker/PRODUCTION_SMOKE_TEST.md](deploy/docker/PRODUCTION_SMOKE_TEST.md)

Deployment requires provisioning a public HTTPS frontend domain, a verified Resend sending domain, managed PostgreSQL (separate pooled `DATABASE_URL` and unpooled `DATABASE_URL_UNPOOLED` with TLS), TLS-enabled Redis (`rediss://` with `noeviction`), and private S3-compatible storage.
