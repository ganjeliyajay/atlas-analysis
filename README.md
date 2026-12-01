# ATLAS — Multi-Tenant Product Analytics Platform

[![CI Quality Gate](https://github.com/ganjeliyajay/atlas-analysis/actions/workflows/ci.yml/badge.svg)](https://github.com/ganjeliyajay/atlas-analysis/actions/workflows/ci.yml)
**Classification**: Enterprise Multi-Tenant Analytics & Telemetry Engine
**Runtime**: Next.js 15 (App Router, Server Components), Node.js 22 LTS
**Database**: PostgreSQL 16+ with Native Row-Level Security (RLS) & Prisma ORM

---

## 1. System Overview

ATLAS is an enterprise-grade multi-tenant product analytics platform engineered for high-throughput event ingestion, deterministic SQL-native funnel analysis, retention cohort tracking, and real-time live event streaming with strict database-enforced tenant isolation.

### Core Capabilities
- **PostgreSQL CTE Funnel Engine**: High-performance multi-step ordered event funnels powered by index-ordered `DISTINCT ON` materialization, strict per-project isolation, and configurable conversion windows (1, 7, 30 days).
- **UTC Analytic Rollups**: Automated background rollups (`event_hourly_rollups`, `event_daily_rollups`) with advisory transaction locks and UTC calendar boundary enforcement independent of tenant display timezones.
- **Defense-in-Depth Multi-Tenancy**: Zero application-level leakage risk via PostgreSQL Row-Level Security (`FORCE ROW LEVEL SECURITY`) and transaction-local session context (`app.tenant_id`, `app.user_id`).
- **Real-Time Live Event Hub**: Low-latency Server-Sent Events (SSE) streaming (`/api/analytics/live`) with in-memory ring-buffer dispatch, bounded event replay via `Last-Event-ID`, and HTTP connection heartbeats.
- **High-Throughput Ingestion**: Distributed token-bucket rate limiting ($10{,}000$ capacity, $200/\text{s}$ refill) with scrypt-hashed API key verification ($O(1)$ prefix indexing) and SHA-256 idempotency deduplication.
- **Operations & Governance Console**: Dedicated least-privilege operator role (`atlas_ops`) for platform metrics, tenant quota management, and ingestion error inspection.

---

## 2. Security Architecture & Threat Model

ATLAS enforces least-privilege separation across database roles, application boundaries, and network ingress:

```
                      +-----------------------------+
                      |   Cloud Ingress / Reverse   |
                      |   Proxy (Nginx / ALB / WAF) |
                      +--------------+--------------+
                                     |
                                     v
                      +-----------------------------+
                      |     Next.js Application     |
                      |  (Auth.js v5 / RSC / APIs)  |
                      +--------------+--------------+
                                     |
           +-------------------------+-------------------------+
           |                                                   |
           v                                                   v
+-----------------------+                           +---------------------+
|   Customer Traffic    |                           |  Ops / Background   |
|   Role: atlas_app     |                           |  Role: atlas_ops    |
|   (NOBYPASSRLS)       |                           |  (NOBYPASSRLS)      |
+-----------+-----------+                           +----------+----------+
            |                                                  |
            +------------------------+-------------------------+
                                     |
                                     v
                      +-----------------------------+
                      |   PostgreSQL 16+ Database   |
                      |   - FORCE ROW LEVEL SEC.    |
                      |   - SECURITY DEFINER Owner: |
                      |     atlas_function_owner    |
                      |   - DDL Schema Owner:       |
                      |     atlas_migrator          |
                      +-----------------------------+
```

### Database Role Isolation Matrix
| Role | Login | Superuser | BypassRLS | Allowed Operations |
|:---|:---:|:---:|:---:|:---|
| `atlas_migrator` | Yes | No | No | DDL migrations, schema owner, table owner |
| `atlas_app` | Yes | No | No | Application read/write, tenant-scoped by RLS policies |
| `atlas_ops` | Yes | No | No | Rollup computation, quota management, ops read |
| `atlas_function_owner` | No | No | Optional* | Executes 9 trusted `SECURITY DEFINER` routines |

*\* On self-hosted PostgreSQL, `atlas_function_owner` holds `BYPASSRLS` for atomic tenant authorization lookup; managed providers without `BYPASSRLS` delegation execute without it.*

---

## 3. Three-Tier Deployment Protocol

Database changes must always be executed using the three-tier progression to guarantee schema consistency and privilege isolation:

```bash
# Tier 1: Provision database roles and configure permissions (DBA connection)
node scripts/db-tier1-provision-roles.mjs

# Tier 2: Deploy Prisma schema migrations (Admin / Migrator connection)
npx prisma migrate deploy --config prisma7.config.ts

# Tier 3: Normalize table ownership and routine privileges (DBA connection)
node scripts/db-tier3-normalize-ownership.mjs
```

---

## 4. Environment Configuration

Copy `.env.example` to `.env` and configure required secrets:

```bash
cp .env.example .env
```

### Essential Variables
```env
# Database Credentials
DATABASE_URL_APP="postgresql://atlas_app:app_pw@localhost:5432/atlas_analytics"
DATABASE_URL_OPS="postgresql://atlas_ops:ops_pw@localhost:5432/atlas_analytics"
DATABASE_URL_MIGRATION="postgresql://postgres:dba_pw@localhost:5432/atlas_analytics"
DATABASE_URL="postgresql://postgres:dba_pw@localhost:5432/atlas_analytics"

# Authentication & Session Encryption
AUTH_SECRET="your-32-byte-base64-random-secret"
NEXTAUTH_SECRET="your-32-byte-base64-random-secret"
NEXTAUTH_URL="http://localhost:3000"
BASE_URL="http://localhost:3000"

# Background Job Authentication
CRON_SECRET="your-32-byte-base64-random-secret"
```

---

## 5. Development & Verification Pipeline

```bash
# Install dependencies
npm ci

# Generate Prisma Client
npx prisma generate --config prisma7.config.ts

# Validate Prisma Schema
npx prisma validate --config prisma7.config.ts

# Run TypeScript typecheck
npx tsc --noEmit

# Run ESLint linter
npm run lint

# Run all Unit & Integration tests
npx vitest run

# Execute Production Build
npm run build

# Verify Release Packaging
npm run package:release
npm run verify:release
```

---

## 6. Health & Readiness Probes

The application provides a zero-downtime health endpoint at `/api/health`:

- **Liveness probe**: `GET /api/health?ping=true` (verifies API responsiveness without query overhead)
- **Readiness probe**: `GET /api/health` (verifies database connectivity and query execution)

Expected healthy response (HTTP 200):
```json
{
  "status": "healthy",
  "services": {
    "api": { "status": "operational", "responseTime": "2ms" },
    "database": { "status": "connected" }
  },
  "metrics": { "userCount": 42 },
  "checkedAt": "2026-11-20T14:00:00.000Z"
}
```

---

## 7. Documentation Index

- [Architecture Guide](docs/ARCHITECTURE.md)
- [API Reference](docs/API.md)
- [Security Threat Model](docs/SECURITY.md)
- [Development Workflow](docs/DEVELOPMENT.md)
- [Production Deployment Checklist](PRODUCTION_DEPLOYMENT_CHECKLIST.md)
- [Release Security Checklist](RELEASE_SECURITY_CHECKLIST.md)
- [Funnel Semantics ADR-013](docs/decisions/ADR-013-funnel-semantics.md)
