#!/usr/bin/env ts-node

/**
 * Dedicated, guarded migration utility moving legacy NextAuth Google OAuth records
 * from the legacy source database (`test.{users,accounts}`) into the isolated
 * `oauth_users` and `accounts` collections inside `DB_NAME`, leaving credential
 * users in `DB_NAME.users` and leaving the legacy source database 100% untouched.
 *
 * SAFETY DEFAULTS:
 * - Strictly READ-ONLY dry-run by default.
 * - Writes require ALL of:
 *     1) `--apply` CLI flag
 *     2) `CONFIRM_LEGACY_OAUTH_MIGRATION=MIGRATE_TEST_TO_DB_NAME`
 *     3) `--expected-target-db=<DB_NAME>` matching configured target database
 *     4) Validated unique indexes already provisioned on target `oauth_users` and `accounts`
 * - Outputs ONLY sanitized aggregate counts and a manifest checksum (never PII, emails,
 *   names, slugs, ObjectIds, tokens, password hashes, hostnames, or connection strings).
 * - Never auto-merges or links accounts by email across `users` and `oauth_users`.
 * - Never modifies or deletes legacy source records or target `blogposts`.
 *
 * Usage (dry-run default):
 *   npm run db:migrate:oauth
 *
 * Usage (explicitly approved cutover):
 *   CONFIRM_LEGACY_OAUTH_MIGRATION=MIGRATE_TEST_TO_DB_NAME \
 *   npm run db:migrate:oauth -- --apply --expected-target-db=wishbloom --manifest-out=./reconciliation-manifest.json
 */

import 'dotenv/config'
import crypto from 'node:crypto'
import fs from 'node:fs'
import { MongoClient, ObjectId, type Document } from 'mongodb'
import { parseMongoConnectionString } from '../lib/mongodb-config'
import {
  BINARY_COLLATION,
  DEFAULT_AUTH_COLLECTIONS,
  OAUTH_USERS_COLLECTION,
  OAUTH_USERS_EMAIL_UNIQUE_INDEX_NAME,
  isValidAccountsProviderUniqueIndex,
  isValidEmailUniqueIndex,
  type AccountsIndexSpec,
} from '../lib/auth-mongodb-adapter'

const APPLY_CONFIRM_VALUE = 'MIGRATE_TEST_TO_DB_NAME'
const HEX24_REGEX = /^[a-f0-9]{24}$/i

export interface LegacyOAuthMigrationOptions {
  client: MongoClient
  sourceDbName: string
  targetDbName: string
  apply: boolean
  expectedTargetDb?: string
  /** Internal test hook used strictly by isolated rehearsal suites to simulate mid-run crashes. */
  interruptAfterInserts?: number
}

export interface MigrationManifest {
  mode: 'dry-run' | 'apply'
  sourceDbReadOnly: true
  legacyDbUntouched: true
  sourceUsersTotal: number
  sourceAccountsTotal: number
  sourceBlogpostsTotal: number
  sourceMultiAccountUsers: number
  validationErrors: {
    sourceDuplicateUserEmails: number
    sourceDuplicateAccountPairs: number
    sourceStringHexAccountUserIds: number
    sourceMalformedAccountUserIds: number
    sourceOrphanAccountDocs: number
    sourceMissingProviderFields: number
    targetOauthUsersIndexMissingOrInvalid: boolean
    targetAccountsIndexMissingOrInvalid: boolean
    crossCollectionObjectIdCollisions: number
  }
  isolatedCrossCollectionEmailOverlaps: number
  usersPlannedOrInserted: number
  usersAlreadyPresentIdempotent: number
  usersConflicted: number
  accountsPlannedOrInserted: number
  accountsAlreadyPresentIdempotent: number
  accountsConflicted: number
  blogpostsSkippedAuthoritative: number
  blogpostsUnmatchedNeedsReview: number
  manifestBalanced: boolean
  safeToApply: boolean
  checksumSha256: string
}

function normEmail(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim().toLowerCase()
    : null
}

function isDuplicateKeyError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const err = error as { code?: unknown; cause?: { code?: unknown } }
  return err.code === 11000 || err.cause?.code === 11000
}

function computeManifestChecksum(body: Omit<MigrationManifest, 'checksumSha256'>): string {
  return crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex')
}

export async function runLegacyOAuthMigration(
  options: LegacyOAuthMigrationOptions
): Promise<MigrationManifest> {
  const sourceDbName = (options.sourceDbName ?? '').trim()
  const targetDbName = (options.targetDbName ?? '').trim()
  if (!sourceDbName || !targetDbName) {
    throw new Error('Both sourceDbName and targetDbName are required.')
  }
  if (sourceDbName === targetDbName) {
    throw new Error('Source and target databases must be distinct.')
  }
  if (options.apply && options.expectedTargetDb !== targetDbName) {
    throw new Error('Refusing --apply without exact matching expectedTargetDb.')
  }

  const sourceDb = options.client.db(sourceDbName)
  const targetDb = options.client.db(targetDbName)

  const srcColInfos = await sourceDb
    .listCollections({}, { nameOnly: true, readPreference: 'primary' })
    .toArray()
  const srcCols = new Set(srcColInfos.map((c) => c.name))

  const tgtColInfos = await targetDb
    .listCollections({}, { nameOnly: true, readPreference: 'primary' })
    .toArray()
  const tgtCols = new Set(tgtColInfos.map((c) => c.name))

  // Read source collections (strictly primary, strictly read-only)
  const srcUsers = srcCols.has(DEFAULT_AUTH_COLLECTIONS.Users)
    ? await sourceDb
        .collection(DEFAULT_AUTH_COLLECTIONS.Users)
        .find({}, { readPreference: 'primary' })
        .toArray()
    : []
  const srcAccounts = srcCols.has(DEFAULT_AUTH_COLLECTIONS.Accounts)
    ? await sourceDb
        .collection(DEFAULT_AUTH_COLLECTIONS.Accounts)
        .find({}, { readPreference: 'primary' })
        .toArray()
    : []
  const srcBlogs = srcCols.has('blogposts')
    ? await sourceDb
        .collection('blogposts')
        .find({}, { projection: { _id: 1, slug: 1 }, readPreference: 'primary' })
        .toArray()
    : []

  // Validate source integrity
  const srcUserById = new Map<string, Document>()
  const srcUserEmailCounts = new Map<string, number>()
  for (const u of srcUsers) {
    if (u._id instanceof ObjectId) {
      srcUserById.set(u._id.toHexString(), u)
    }
    const em = normEmail(u.email)
    if (em) {
      srcUserEmailCounts.set(em, (srcUserEmailCounts.get(em) ?? 0) + 1)
    }
  }
  const sourceDuplicateUserEmails = Array.from(srcUserEmailCounts.values()).filter((c) => c > 1).length

  const pairCounts = new Map<string, number>()
  const acctCountByUserId = new Map<string, number>()
  let sourceStringHexAccountUserIds = 0
  let sourceMalformedAccountUserIds = 0
  let sourceOrphanAccountDocs = 0
  let sourceMissingProviderFields = 0

  for (const a of srcAccounts) {
    const prov = typeof a.provider === 'string' && a.provider.trim().length > 0 ? a.provider : null
    const provAcctId =
      typeof a.providerAccountId === 'string' && a.providerAccountId.trim().length > 0
        ? a.providerAccountId
        : null
    if (!prov || !provAcctId) {
      sourceMissingProviderFields += 1
    } else {
      const key = `${prov}\0${provAcctId}`
      pairCounts.set(key, (pairCounts.get(key) ?? 0) + 1)
    }

    if (typeof a.userId === 'string' && HEX24_REGEX.test(a.userId)) {
      sourceStringHexAccountUserIds += 1
    } else if (!(a.userId instanceof ObjectId)) {
      sourceMalformedAccountUserIds += 1
    } else {
      const uidHex = a.userId.toHexString()
      acctCountByUserId.set(uidHex, (acctCountByUserId.get(uidHex) ?? 0) + 1)
      if (!srcUserById.has(uidHex)) {
        sourceOrphanAccountDocs += 1
      }
    }
  }
  const sourceDuplicateAccountPairs = Array.from(pairCounts.values()).filter((c) => c > 1).length
  const sourceMultiAccountUsers = Array.from(acctCountByUserId.values()).filter((c) => c > 1).length

  // Inspect target credentials collection (READ-ONLY — never merged or overwritten)
  const credUsers = tgtCols.has(DEFAULT_AUTH_COLLECTIONS.Users)
    ? await targetDb
        .collection(DEFAULT_AUTH_COLLECTIONS.Users)
        .find({}, { projection: { _id: 1, email: 1 }, readPreference: 'primary' })
        .toArray()
    : []
  const credIds = new Set(credUsers.map((u) => String(u._id)))
  const credEmails = new Set(credUsers.map((u) => normEmail(u.email)).filter((x): x is string => Boolean(x)))

  let crossCollectionObjectIdCollisions = 0
  let isolatedCrossCollectionEmailOverlaps = 0
  for (const su of srcUsers) {
    if (credIds.has(String(su._id))) crossCollectionObjectIdCollisions += 1
    const em = normEmail(su.email)
    if (em && credEmails.has(em)) isolatedCrossCollectionEmailOverlaps += 1
  }

  // Validate target unique indexes before permitting writes
  const targetOauthUsersCol = targetDb.collection(OAUTH_USERS_COLLECTION)
  const targetAccountsCol = targetDb.collection(DEFAULT_AUTH_COLLECTIONS.Accounts)
  let targetOauthUsersIndexMissingOrInvalid = true
  let targetAccountsIndexMissingOrInvalid = true
  if (tgtCols.has(OAUTH_USERS_COLLECTION)) {
    const idxs = (await targetOauthUsersCol.indexes()) as AccountsIndexSpec[]
    targetOauthUsersIndexMissingOrInvalid = !idxs.some((i) =>
      isValidEmailUniqueIndex(i, OAUTH_USERS_EMAIL_UNIQUE_INDEX_NAME)
    )
  }
  if (tgtCols.has(DEFAULT_AUTH_COLLECTIONS.Accounts)) {
    const idxs = (await targetAccountsCol.indexes()) as AccountsIndexSpec[]
    targetAccountsIndexMissingOrInvalid = !idxs.some((i) =>
      isValidAccountsProviderUniqueIndex(i)
    )
  }

  // Evaluate target oauth_users and accounts conflicts/idempotency
  const existingOauthUsers = tgtCols.has(OAUTH_USERS_COLLECTION)
    ? await targetOauthUsersCol
        .find({}, { projection: { _id: 1, email: 1 }, readPreference: 'primary' })
        .toArray()
    : []
  const existingOauthById = new Map(existingOauthUsers.map((u) => [String(u._id), u]))
  const existingOauthByEmail = new Map<string, Document>()
  for (const eu of existingOauthUsers) {
    const em = normEmail(eu.email)
    if (em) existingOauthByEmail.set(em, eu)
  }

  const existingAccounts = tgtCols.has(DEFAULT_AUTH_COLLECTIONS.Accounts)
    ? await targetAccountsCol
        .find(
          {},
          {
            projection: { _id: 1, provider: 1, providerAccountId: 1, userId: 1 },
            collation: BINARY_COLLATION,
            readPreference: 'primary',
          }
        )
        .toArray()
    : []
  const existingAccountByPair = new Map(
    existingAccounts.map((a) => [`${String(a.provider)}\0${String(a.providerAccountId)}`, a])
  )

  const targetBlogSlugs = tgtCols.has('blogposts')
    ? new Set(
        (
          await targetDb
            .collection('blogposts')
            .find({}, { projection: { slug: 1 }, readPreference: 'primary' })
            .toArray()
        )
          .map((b) => (typeof b.slug === 'string' ? b.slug.trim() : ''))
          .filter(Boolean)
      )
    : new Set<string>()

  let usersPlannedOrInserted = 0
  let usersAlreadyPresentIdempotent = 0
  let usersConflicted = 0
  const usersToInsert: Document[] = []
  const eligibleUserIds = new Set<string>()

  for (const su of srcUsers) {
    const idStr = String(su._id)
    const em = normEmail(su.email)
    if (!(su._id instanceof ObjectId) || !em || credIds.has(idStr)) {
      usersConflicted += 1
      continue
    }
    const matchById = existingOauthById.get(idStr)
    if (matchById) {
      if (normEmail(matchById.email) === em) {
        usersAlreadyPresentIdempotent += 1
        eligibleUserIds.add(idStr)
      } else {
        usersConflicted += 1
      }
      continue
    }
    const matchByEmail = existingOauthByEmail.get(em)
    if (matchByEmail && String(matchByEmail._id) !== idStr) {
      usersConflicted += 1
      continue
    }
    usersPlannedOrInserted += 1
    usersToInsert.push(su)
    eligibleUserIds.add(idStr)
  }

  let accountsPlannedOrInserted = 0
  let accountsAlreadyPresentIdempotent = 0
  let accountsConflicted = 0
  const accountsToInsert: Document[] = []

  for (const sa of srcAccounts) {
    const prov = typeof sa.provider === 'string' ? sa.provider : ''
    const provAcctId = typeof sa.providerAccountId === 'string' ? sa.providerAccountId : ''
    const uidStr = sa.userId instanceof ObjectId ? sa.userId.toHexString() : ''
    if (!prov || !provAcctId || !uidStr || !eligibleUserIds.has(uidStr)) {
      accountsConflicted += 1
      continue
    }
    const existingAcct = existingAccountByPair.get(`${prov}\0${provAcctId}`)
    if (existingAcct) {
      const exUid = existingAcct.userId instanceof ObjectId ? existingAcct.userId.toHexString() : ''
      if (exUid === uidStr) {
        accountsAlreadyPresentIdempotent += 1
      } else {
        accountsConflicted += 1
      }
      continue
    }
    accountsPlannedOrInserted += 1
    accountsToInsert.push(sa)
  }

  let blogpostsSkippedAuthoritative = 0
  let blogpostsUnmatchedNeedsReview = 0
  for (const sb of srcBlogs) {
    const slug = typeof sb.slug === 'string' ? sb.slug.trim() : ''
    if (slug && targetBlogSlugs.has(slug)) {
      blogpostsSkippedAuthoritative += 1
    } else {
      blogpostsUnmatchedNeedsReview += 1
    }
  }

  const validationErrors = {
    sourceDuplicateUserEmails,
    sourceDuplicateAccountPairs,
    sourceStringHexAccountUserIds,
    sourceMalformedAccountUserIds,
    sourceOrphanAccountDocs,
    sourceMissingProviderFields,
    targetOauthUsersIndexMissingOrInvalid,
    targetAccountsIndexMissingOrInvalid,
    crossCollectionObjectIdCollisions,
  }

  const safeToApply =
    sourceDuplicateUserEmails === 0 &&
    sourceDuplicateAccountPairs === 0 &&
    sourceStringHexAccountUserIds === 0 &&
    sourceMalformedAccountUserIds === 0 &&
    sourceOrphanAccountDocs === 0 &&
    sourceMissingProviderFields === 0 &&
    !targetOauthUsersIndexMissingOrInvalid &&
    !targetAccountsIndexMissingOrInvalid &&
    crossCollectionObjectIdCollisions === 0 &&
    usersConflicted === 0 &&
    accountsConflicted === 0

  if (options.apply) {
    if (!safeToApply) {
      throw new Error(
        'Migration aborted before writing: pre-apply validation detected conflicts or missing target unique indexes.'
      )
    }

    let insertedCount = 0
    for (const userDoc of usersToInsert) {
      if (
        typeof options.interruptAfterInserts === 'number' &&
        insertedCount >= options.interruptAfterInserts
      ) {
        throw new Error('SIMULATED_MIGRATION_INTERRUPTION')
      }
      try {
        await targetOauthUsersCol.insertOne(userDoc)
        insertedCount += 1
      } catch (error) {
        if (!isDuplicateKeyError(error)) throw error
        const existing = await targetOauthUsersCol.findOne(
          { _id: userDoc._id },
          { readPreference: 'primary' }
        )
        if (!existing || normEmail(existing.email) !== normEmail(userDoc.email)) {
          throw new Error('Conflicting target oauth_users document detected on concurrent insert.')
        }
      }
    }

    for (const acctDoc of accountsToInsert) {
      if (
        typeof options.interruptAfterInserts === 'number' &&
        insertedCount >= options.interruptAfterInserts
      ) {
        throw new Error('SIMULATED_MIGRATION_INTERRUPTION')
      }
      try {
        await targetAccountsCol.insertOne(acctDoc)
        insertedCount += 1
      } catch (error) {
        if (!isDuplicateKeyError(error)) throw error
        const existing = await targetAccountsCol.findOne(
          { provider: acctDoc.provider, providerAccountId: acctDoc.providerAccountId },
          { collation: BINARY_COLLATION, readPreference: 'primary' }
        )
        const exUid = existing?.userId instanceof ObjectId ? existing.userId.toHexString() : ''
        const srcUid = acctDoc.userId instanceof ObjectId ? acctDoc.userId.toHexString() : ''
        if (!existing || exUid !== srcUid) {
          throw new Error('Conflicting target accounts binding detected on concurrent insert.')
        }
      }
    }
  }

  const manifestBalanced =
    srcUsers.length === usersPlannedOrInserted + usersAlreadyPresentIdempotent + usersConflicted &&
    srcAccounts.length ===
      accountsPlannedOrInserted + accountsAlreadyPresentIdempotent + accountsConflicted &&
    srcBlogs.length === blogpostsSkippedAuthoritative + blogpostsUnmatchedNeedsReview

  const body: Omit<MigrationManifest, 'checksumSha256'> = {
    mode: options.apply ? 'apply' : 'dry-run',
    sourceDbReadOnly: true,
    legacyDbUntouched: true,
    sourceUsersTotal: srcUsers.length,
    sourceAccountsTotal: srcAccounts.length,
    sourceBlogpostsTotal: srcBlogs.length,
    sourceMultiAccountUsers,
    validationErrors,
    isolatedCrossCollectionEmailOverlaps,
    usersPlannedOrInserted,
    usersAlreadyPresentIdempotent,
    usersConflicted,
    accountsPlannedOrInserted,
    accountsAlreadyPresentIdempotent,
    accountsConflicted,
    blogpostsSkippedAuthoritative,
    blogpostsUnmatchedNeedsReview,
    manifestBalanced,
    safeToApply,
  }

  return {
    ...body,
    checksumSha256: computeManifestChecksum(body),
  }
}

function parseCliArgs(argv: string[]): {
  apply: boolean
  sourceDb: string
  targetDb: string
  expectedTargetDb?: string
  manifestOut?: string
} {
  const args = {
    apply: false,
    sourceDb: 'test',
    targetDb: (process.env.DB_NAME ?? 'wishbloom').trim(),
    expectedTargetDb: undefined as string | undefined,
    manifestOut: undefined as string | undefined,
  }

  for (const arg of argv) {
    if (arg === '--apply') {
      args.apply = true
    } else if (arg.startsWith('--source-db=')) {
      args.sourceDb = arg.slice('--source-db='.length).trim()
    } else if (arg.startsWith('--target-db=')) {
      args.targetDb = arg.slice('--target-db='.length).trim()
    } else if (arg.startsWith('--expected-target-db=')) {
      args.expectedTargetDb = arg.slice('--expected-target-db='.length).trim()
    } else if (arg.startsWith('--manifest-out=')) {
      args.manifestOut = arg.slice('--manifest-out='.length).trim()
    } else {
      throw new Error(`Unsupported CLI argument: ${arg}`)
    }
  }
  return args
}

async function runCli(): Promise<void> {
  const rawUri = (process.env.MONGODB_URI ?? '').trim()
  if (!rawUri) {
    throw new Error('MONGODB_URI is required.')
  }

  const parsed = parseMongoConnectionString(rawUri)
  const rawPath = parsed.pathname.replace(/^\/+/, '').trim()
  const uriDbName = rawPath ? decodeURIComponent(rawPath) : null
  const cli = parseCliArgs(process.argv.slice(2))

  if (cli.apply) {
    if (process.env.CONFIRM_LEGACY_OAUTH_MIGRATION !== APPLY_CONFIRM_VALUE) {
      throw new Error(
        `Refusing --apply without CONFIRM_LEGACY_OAUTH_MIGRATION=${APPLY_CONFIRM_VALUE}.`
      )
    }
    if (!uriDbName || uriDbName !== cli.targetDb) {
      throw new Error(
        'Refusing --apply until MONGODB_URI explicitly specifies the matching target database path.'
      )
    }
    if (!cli.expectedTargetDb || cli.expectedTargetDb !== cli.targetDb) {
      throw new Error('Refusing --apply without --expected-target-db matching DB_NAME.')
    }
  }

  const client = new MongoClient(rawUri, {
    maxPoolSize: 2,
    serverSelectionTimeoutMS: 12000,
    readPreference: 'primary',
  })

  try {
    await client.connect()
    const manifest = await runLegacyOAuthMigration({
      client,
      sourceDbName: cli.sourceDb,
      targetDbName: cli.targetDb,
      apply: cli.apply,
      expectedTargetDb: cli.expectedTargetDb,
    })

    const output = JSON.stringify(manifest, null, 2)
    if (cli.manifestOut) {
      fs.writeFileSync(cli.manifestOut, output + '\n', 'utf8')
    }
    console.log(output)
  } finally {
    await client.close().catch(() => {})
  }
}

if (require.main === module) {
  runCli().catch((err) => {
    const message = err instanceof Error ? err.message : 'migration_failed'
    // Avoid printing arbitrary MongoDB connection strings or credentials
    const safeMsg = message.replace(/mongodb(?:\+srv)?:\/\/\S+/gi, '[REDACTED_URI]')
    console.error(`Legacy OAuth migration aborted: ${safeMsg}`)
    process.exit(1)
  })
}
