# 🚀 WishBloom Deployment Guide

## Pre-Deployment Checklist

### 1. Environment Variables
Ensure all required environment variables are set in your deployment platform:

```bash
# Required
MONGODB_URI=mongodb+srv://...
DB_NAME=wishbloom
CLOUDINARY_CLOUD_NAME=your_cloud_name
CLOUDINARY_API_KEY=your_api_key
CLOUDINARY_API_SECRET=your_api_secret
BREVO_API_KEY=your_brevo_key
BREVO_SENDER_EMAIL=noreply@yourdomain.com
BREVO_SENDER_NAME=WishBloom
NEXTAUTH_SECRET=your_32_character_secret
NEXTAUTH_URL=https://yourdomain.com
NEXT_PUBLIC_BASE_URL=https://yourdomain.com
ALLOWED_ORIGINS=https://yourdomain.com
NODE_ENV=production

# Optional (for production rate limiting)
UPSTASH_REDIS_REST_URL=https://...upstash.io
UPSTASH_REDIS_REST_TOKEN=your_token

# Optional (for OAuth & Admin)
GOOGLE_CLIENT_ID=your_google_id
GOOGLE_CLIENT_SECRET=your_google_secret

# Trusted Administrators (comma-separated, fails closed when unset)
# Must use the verified Google session `user.id` (MongoDB adapter users._id -> google:<user.id>),
# NOT the Google OAuth `providerAccountId`.
ADMIN_OWNER_KEYS=google:<verified_google_session_user_id>
```

### 2. Database Setup

```bash
# Connect to MongoDB and create indexes
npm run db:indexes

# Verify indexes
npm run test:indexes
```

### 3. Pre-Deployment Tests

```bash
# Run all tests
npm test

# Run E2E tests
npm run test:e2e

# Run accessibility tests
npm run test:a11y

# Type check
npm run type-check

# Lint
npm run lint

# Build test
npm run build
```

## Vercel Deployment (Recommended)

### Initial Setup

1. **Install Vercel CLI**
   ```bash
   npm i -g vercel
   ```

2. **Login to Vercel**
   ```bash
   vercel login
   ```

3. **Deploy**
   ```bash
   vercel
   ```

### Environment Variables in Vercel

1. Go to Project Settings → Environment Variables
2. Add all variables from `.env.example`
3. Ensure `NODE_ENV=production` is set

### Custom Domain

1. Go to Project Settings → Domains
2. Add your custom domain
3. Update `NEXTAUTH_URL` and `NEXT_PUBLIC_BASE_URL`
4. Update `ALLOWED_ORIGINS` to include your domain

## Docker Deployment

### Build Docker Image

```bash
docker build -t wishbloom:latest .
```

### Run with Docker Compose

```yaml
# docker-compose.yml
version: '3.8'
services:
  wishbloom:
    image: wishbloom:latest
    ports:
      - "3000:3000"
    env_file:
      - .env.production
    restart: unless-stopped
```

```bash
docker-compose up -d
```

## Post-Deployment Verification

### 1. Health Checks

```bash
# Check API health
curl https://yourdomain.com/api/root

# Check database connection
curl https://yourdomain.com/api/wishblooms
```

### 2. Monitor Performance

- Set up monitoring with Vercel Analytics or Google Analytics
- Check Web Vitals in production
- Monitor error logs

### 3. Test Critical Paths

1. Homepage loads correctly
2. Create flow works end-to-end
3. Viewing a WishBloom works
4. Email notifications send successfully
5. Image uploads work

## Rollback Plan

### Vercel Rollback

```bash
# List deployments
vercel ls

# Rollback to previous
vercel rollback [deployment-url]
```

### Database Rollback

- Keep database backups (MongoDB Atlas automatic backups)
- Document schema changes for each deployment

## Monitoring & Alerts

### Error Tracking

- Use Vercel logs for errors
- Consider Sentry for comprehensive error tracking

### Performance Monitoring

- Vercel Analytics (consent-gated via `beforeSend` path allowlisting and query/referrer redaction)
- Google Lighthouse CI
- Custom Web Vitals endpoint at `/api/analytics/vitals` (consent-gated on public routes only)

#### Known Measurement & Telemetry Track Limitations (Deferred)
- **Missing INP metric collection:** `app/web-vitals.tsx` uses legacy `getFID` from `web-vitals` rather than `INP` (`onINP`/`getINP`), so `THRESHOLDS.INP` in `lib/performance.ts` is not actively measured.
- **`CLS` rounding loss:** `lib/performance.ts` (`reportWebVitals`) applies `Math.round(value)` to all metrics, truncating decimal `CLS` scores (e.g. `0.12`) to `0`.
- **Telemetry endpoint input validation:** `app/api/analytics/vitals/route.ts` forwards destructured JSON fields (`name`, `value`, `rating`, `id`, `timestamp`) to `logger.info` without Zod schema/allowlist validation.

### Uptime Monitoring

- Use UptimeRobot or similar
- Monitor key endpoints:
  - `/` (homepage)
  - `/api/root` (API health)
  - `/create` (create flow)

## Security Checklist

- [ ] HTTPS enabled
- [ ] Security headers configured (check next.config.js)
- [ ] Rate limiting enabled
- [ ] CORS properly configured
- [ ] Environment secrets never committed
- [ ] Database has strong password
- [ ] NextAuth secret is secure (32+ characters)
- [ ] API routes have proper authentication
- [ ] Input validation enabled (Zod schemas)
- [ ] `ADMIN_OWNER_KEYS` configured with `google:<verified_google_session_user_id>` (matching `session.user.id` / adapter `users._id`, **not** `providerAccountId`) for admin Blog/GSC access

### Administrator Identity Runbook (`ADMIN_OWNER_KEYS`)

1. Administrative endpoints (`/api/blog`, `/api/blog/[slug]`, `/api/admin/gsc`) and admin dashboard views fail closed unless `ADMIN_OWNER_KEYS` is explicitly set.
2. Each entry must use the format `google:<verified_google_session_user_id>`, matching `session.user.id` as resolved by NextAuth `MongoDBAdapter` (`users._id` string linked to `provider: 'google'` in `accounts.userId`) in `lib/auth.ts` / `lib/ownership.ts` — **not** an assumed Google `providerAccountId`.
3. Never configure credentials-based accounts or raw email addresses in `ADMIN_OWNER_KEYS`; unverified credentials identities sharing the admin email remain rejected (`403`).

### Server-Enforced Session Lifecycle & Revocation (Stage 1B)

1. **Collection (`authsessions` / `models/AuthSession.ts`):**
   - Stores only minimal non-PII session metadata: `_id` (`sid_<random>` issued strictly at sign-in), `ownerKey` (`<provider>:<accountId>`), `provider`, `accountId`, `status` (`active` | `revoked`), `issuedAt`, `expiresAt`, and optional `revokedAt`.
   - Raw JWTs, session cookies, passwords, emails, IP addresses, and User-Agents are **never** stored.
2. **Expiration, Renewal & Retention Policy (Deliberate Tightening):**
   - Sessions follow the existing 7-day (`604800s`) lifetime policy **as a fixed server-enforced ceiling from `issuedAt`** (`expiresAt = issuedAt + 7 days`). Unlike NextAuth's default sliding JWT `exp`, `/api/auth/session` refreshes never extend `AuthSession.expiresAt` past 7 days and never recreate or reactivate a revoked/unknown/expired session.
   - Explicit sign-out (`POST /api/auth/signout`) atomically transitions `status` from `active` to `revoked` before NextAuth acknowledges logout (returning `503` fail-closed if revocation persistence fails), and sets tombstone `expiresAt = max(existing.expiresAt, revokedAt + 7 days)` so even a JWT refreshed immediately prior to logout cannot outlive its revocation record before natural JWT expiry.
   - **Legacy pre-Stage 1B cookies:** Tokens issued before server `sid` tracking lack `token.sid` and fail closed with `401 SESSION_RENEWAL_REQUIRED` (on APIs) or redirect to `/auth/signin?error=SessionRenewalRequired` (on SSR) rather than falling back to anonymous access; users must re-authenticate cleanly once after deployment.
3. **Rollback Behavior:**
   - Rolling back to a build without `AuthSession` leaves existing active/revoked cookies valid under stateless JWT signature rules until natural expiry unless `NEXTAUTH_SECRET` is rotated; before rolling back across Stage 1B, plan cookie/secret rotation if strict immediate invalidation of prior sessions is required.

### Index Migration Runbook (Isolated Verification Prerequisite — Do NOT Run Blindly in Production)

`AuthSessionSchema` and `EmailQuotaSchema` use `autoIndex: false` so application instances never issue background index DDL at runtime. Provision these indexes explicitly in MongoDB during an approved maintenance window (verified against isolated local MongoDB via `npm run db:indexes`, not yet executed in production):

```javascript
// Run in mongosh against the target database, OR run `npm run db:indexes`
db.authsessions.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0, name: "auth_session_expires_ttl" });
db.authsessions.createIndex({ ownerKey: 1, status: 1 }, { name: "auth_session_owner_status" });
db.emailquotas.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0, name: "email_quota_expires_ttl" });
db.wishblooms.createIndex({ "ownership.ownerKey": 1 });
db.wishblooms.createIndex(
  { "idempotency.ownerScope": 1, "idempotency.creationId": 1 },
  {
    unique: true,
    partialFilterExpression: {
      "idempotency.ownerScope": { $type: "string" },
      "idempotency.creationId": { $type: "string" }
    },
    name: "wishbloom_idempotency_owner_creation_unique"
  }
);
db.wishblooms.createIndex(
  { "ownership.ownerKey": 1, "idempotency.sourceDraftId": 1 },
  {
    partialFilterExpression: {
      "ownership.ownerKey": { $type: "string" },
      "idempotency.sourceDraftId": { $type: "string" }
    },
    name: "wishbloom_owner_source_draft"
  }
);
```

### Atomic Publication Idempotency & Draft Recovery (Stage 1C / 1C-R1 / 1C-R2)

1. **Shared mandatory publication identity (`lib/publication-service.ts`):**
   - Both `POST /api/wishblooms` (direct) and `POST /api/drafts/[id]/publish` (draft-based) require idempotent publication via `publishWishBloomIdempotently`; the legacy non-idempotent write fallback has been removed (historical records without `idempotency` remain readable).
   - `createDraftCreationId()` uses 192-bit CSPRNG entropy (`cr_<48hex>`), `createAnonymousPublishCapability()` uses 256-bit CSPRNG entropy (`ap_<64hex>`), and `createDraftPresentationSalt()` uses 96-bit CSPRNG entropy with **no** `Date.now()` / `Math.random()` fallbacks. If Web Crypto CSPRNG is unavailable, `useWishBloomStore` records a session-only `cryptoError`, preserves draft content, keeps `resetStore()` non-throwing so auth cleanup completes, and surfaces recoverable UI banners/alerts.
   - **Owner scope derivation:** Authenticated scopes use `auth:<verified ownerKey>` (survives `NEXTAUTH_SECRET` rotation). Anonymous scopes require a validated 256-bit CSPRNG `creationCapability` stored only in `anonymous` browser storage and hashed as `anon:<sha256('wishbloom:pub-anon-cap:v1\0' + cap)>` (never IP, email, or client-supplied owner IDs).
2. **Live strict index guard & maintenance constraints (`autoIndex: false`):**
   - `WishBloomSchema` sets `autoIndex: false` so runtime application instances never execute background index DDL against production `wishblooms`.
   - Every publication write queries MongoDB `indexes()` live (zero stale success cache) and strictly requires BOTH:
     - `wishbloom_idempotency_owner_creation_unique`: `unique: true`, non-sparse, non-hidden, non-TTL, default/`simple` collation, exact ordered keys `{ "idempotency.ownerScope": 1, "idempotency.creationId": 1 }`, and exact 2-key `partialFilterExpression` (`{ $type: "string" }` on both fields; no restrictive predicates such as `isArchived: false`).
     - `uniqueUrl_1`: `unique: true`, non-sparse, non-hidden, non-TTL, default/`simple` collation, no `partialFilterExpression`, exact key `{ "uniqueUrl": 1 }`.
   - **Maintenance constraints:** Provision both indexes before routing traffic to Stage 1C-R2. Never drop, rename, narrow `partialFilterExpression`, or recreate with non-`simple` collation while live traffic flows — build replacement indexes out-of-band during an approved maintenance window or blue/green cutover.
3. **Draft publication state machine & cross-endpoint convergence (`models/Draft.ts`):**
   - `idle` → `publishing` (atomic lease fenced by `publishAttemptId`, `publishAttemptAt`, and exact `revision`; stale leases reclaim after 60s) → WishBloom insert (`201`, `replayed: false`) or atomic replay (`200`, `replayed: true`) → **durable `persistDraftAssociationOnWishBloom` (`idempotency.sourceDraftId`)** → fenced `findOneAndDelete` strictly matching `revision` and `publishAttemptId` (or non-active/stale lease on crash recovery).
   - Persisting `sourceDraftId` before deleting the draft guarantees retries after draft removal converge even when direct `POST /api/wishblooms` won a cross-endpoint race.
   - If a concurrent edit incremented `Draft.revision` or another active attempt owns the lease, deletion is skipped and metadata updates are fenced on lease ownership and monotonic `publishedRevision` so stale attempts never overwrite newer attempts or regress revision state.
   - `postRaceByDraft` passes the current draft's `payloadFingerprint`, returning `409 PUBLICATION_IDEMPOTENCY_CONFLICT` with zero slug or token disclosure if the draft changed after a prior publish.
   - Archived matches fail closed with `409 PUBLICATION_ARCHIVED` (no resurrection, no slug or token disclosure). Conflicting content reuse fails closed with `409 PUBLICATION_IDEMPOTENCY_CONFLICT`.
   - Internal `idempotency` fields are excluded from `serializePublicWishBloom`, `serializeDashboardWishBloom`, logs, and analytics.
4. **Permanent deletion & WB-002 privacy gate:**
   - Soft-archiving (`isArchived: true`) preserves the document and its `idempotency` tuple so retries fail closed without resurrecting archived gifts.
   - Permanent hard-deletion removes the document (and its `idempotency` tuple). Do **not** retain indefinite tombstone records containing personal data; keep WB-002 self-serve account deletion gated (`503`) until a privacy-compatible minimal TTL tombstone/retention policy is approved.
5. **Per-session cookie isolation, authenticated monotonic floor & cross-tab sign-out preconditions (`lib/auth-cookies.ts`):**
   - Authenticated sessions use per-session HttpOnly cookies (`wb-session.<tag>` or `__Secure-wb-session.<tag>` in secure environments, supporting `.N` chunks) paired with a server-authenticated, non-PII monotonic floor watermark cookie (`wb-floor.<tag>` / `__Secure-wb-floor.<tag>`, `Max-Age=604800`).
   - Floor values use `v1.<issuedAtMs>.<sig>` signed via Web Crypto HKDF-SHA256 + HMAC-SHA256 (purpose-separated from `NEXTAUTH_SECRET`, binding `tag` and `issuedAtMs` together) with strict `[now - (7d + 5m), now + 5m]` bounds. Unsigned, malformed, tampered, or out-of-bounds floor cookies are ignored/rejected (and legacy unsigned R3 numeric cookies are cleared cleanly on auth responses) so an unauthenticated watermark cannot override or block a legitimate active session.
   - Host-prefix evaluation: WishBloom sets no `Domain` attribute, so `__Secure-wb-session.<tag>` / `__Secure-wb-floor.<tag>` are already host-only over HTTPS while keeping `wb-session.<tag>` / `wb-floor.<tag>` compatible with local HTTP dev/CI (where `__Host-` fails without TLS) and preserving optional subdomain compatibility if ever needed.
   - `middleware.ts` selects the newest decryptable cookie at or above the browser jar's highest verified `(issuedAtMs, tag)` floor (falling back to legacy `next-auth.session-token` only when no scoped cookie exists) while keeping all `wb-session.*` and `wb-floor.*` cookies intact for `/api/auth/[...nextauth]`.
   - When a newer session signs out, expires, or is revoked, its `wb-floor.<tag>` remains so any older cookie restored by a delayed refresh or simultaneous login callback can never resurrect — while independent sessions on other devices (without that floor cookie) remain active.
   - `POST /api/auth/signout` strictly requires `expectedSessionTag` whenever a session cookie is present (missing, malformed, mismatched, superseded, or unreadable tokens fail closed with `409 SESSION_CHANGED`, zero DB revocation, and zero `Set-Cookie`). Failed CSRF checks drop all session-clearing cookies.
   - On `SESSION_CHANGED`, `Navigation.tsx` does not mark sessions revoked, broadcast sign-out, or delete drafts, and swaps **Retry Sign Out** for **Refresh Page**. Retries for transient `503`/network failures reuse the originally captured `expectedSessionTag` so retries cannot accidentally sign out a newly logged-in account.

### Email Identifier Privacy & Key Rotation (`lib/email-privacy.ts`)

Both Upstash Redis burst-limit keys (`app/api/email/route.ts`) and MongoDB `EmailQuota` bucket `_id` values (`lib/email-quota.ts`) store **domain-separated, secret-keyed HMAC-SHA256 digests** (`computeKeyedEmailIdentifier`, 128-bit hex) rather than raw gift slugs, creator keys, or capability token IDs.

- **Key derivation:** HKDF-SHA256 derives distinct subkeys from `NEXTAUTH_SECRET` using separate info labels for Redis (`wishbloom:email-ratelimit:hmac:v1`) and MongoDB (`wishbloom:email-quota:hmac:v1`), plus per-namespace (`pub`, `creator`, `cap`) message domain separation.
- **Fail-closed:** Missing or too-short (<16 chars) `NEXTAUTH_SECRET` causes email sending to fail closed with `503` instead of persisting raw or unkeyed identifiers.
- **Key rotation implications:** Rotating `NEXTAUTH_SECRET` invalidates active JWT sessions and email share capability tokens as expected, and maps email rate-limit/quota counters onto fresh HMAC-keyed buckets (temporarily granting a fresh quota window across the 1–48 hour TTL window; perform rotation during low traffic if strict quota continuity is desired).
- **Existing legacy quota records:** Any pre-Stage-1B-R1 `emailquotas` documents written with raw `pub:<slug>:<YYYY-MM-DD>` or unkeyed SHA-256 IDs are no longer read or written after deployment and expire automatically via the `email_quota_expires_ttl` TTL index (do not manually bulk-delete during live traffic).

### Remaining Pre-Production Release Prerequisites

- **Stage 1C:** Atomic idempotent publication enforcement across direct & draft-based `WishBloom` creation.
- **Founder-controlled ops:** Historical `.env` credential rotation (prior commit `89957f2fd7f45f012b72c5784ca941479a965145`), verified Google `ADMIN_OWNER_KEYS` configuration in production, and completion of WB-002 before lifting the self-serve account deletion gate.

## Performance Optimization

### Edge Caching

```typescript
// For static pages
export const revalidate = 3600 // 1 hour
```

### Image Optimization

- Images auto-optimized via Next.js
- Cloudinary handles transformations
- Use `next/image` component everywhere

### Database Optimization

- Indexes created via `npm run db:indexes`
- Connection pooling configured
- Queries optimized with proper indexes

## Backup Strategy

### Database Backups

- MongoDB Atlas: Automatic continuous backups
- Manual backup: `mongodump --uri="mongodb+srv://..."`

### Code Backups

- Git repository (GitHub)
- Vercel deployment history

## Troubleshooting

### Common Issues

**Build fails:**
- Check TypeScript errors: `npm run type-check`
- Check environment variables are set
- Verify all dependencies installed

**Database connection fails:**
- Verify MongoDB URI is correct
- Check IP whitelist in MongoDB Atlas
- Ensure database user has correct permissions

**Images not loading:**
- Verify Cloudinary credentials
- Check CORS settings
- Ensure domains whitelisted in next.config.js

**Rate limiting too strict:**
- Adjust rate limits in lib/rate-limit.ts
- Consider upgrading Upstash Redis plan
- Use authenticated endpoints for higher limits

## Support

For deployment issues:
1. Check Vercel deployment logs
2. Review application logs
3. Check database connection
4. Verify environment variables

---

**Last Updated:** 2025-01-15