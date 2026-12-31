#!/usr/bin/env ts-node

/**
 * Strictly read-only production preflight for WB-011 authentication identity integrity.
 * Run: npm run db:preflight:auth
 *
 * Outputs ONLY aggregate integer counts, boolean index-health flags,
 * sanitized error codes, and structural database-selection status.
 * Never writes, merges, deletes, or modifies records, and never prints
 * emails, names, tokens, ObjectIds, hostnames, credentials, raw error text,
 * or connection strings.
 */

import 'dotenv/config'
import { MongoClient, ObjectId } from 'mongodb'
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

const SAFE_CODENAME_REGEX = /^[A-Za-z0-9_]{1,64}$/
const HEX_OBJECT_ID_REGEX = /^[a-f0-9]{24}$/i

export interface SanitizedDbError {
  code: number | null
  category: string
}

export function sanitizeDbError(error: unknown): SanitizedDbError {
  if (!error || typeof error !== 'object') {
    return { code: null, category: 'database_operation_failed' }
  }
  const err = error as { code?: unknown; codeName?: unknown; name?: unknown }
  const numericCode = typeof err.code === 'number' && Number.isFinite(err.code) ? err.code : null
  if (numericCode === 13 || err.codeName === 'Unauthorized') {
    return { code: 13, category: 'insufficient_permissions' }
  }
  if (numericCode === 18 || err.codeName === 'AuthenticationFailed') {
    return { code: 18, category: 'authentication_failed' }
  }
  if (typeof err.codeName === 'string' && SAFE_CODENAME_REGEX.test(err.codeName)) {
    return { code: numericCode, category: err.codeName }
  }
  if (typeof err.name === 'string' && /Timeout|Selection/i.test(err.name)) {
    return { code: numericCode, category: 'connection_timeout' }
  }
  return { code: numericCode, category: 'database_operation_failed' }
}

function isSimpleOrDefaultCollation(collation?: Record<string, unknown>): boolean {
  if (collation === undefined) return true
  if (!collation || typeof collation !== 'object') return false
  const keys = Object.keys(collation)
  return keys.length === 0 || (keys.length === 1 && collation.locale === 'simple')
}

function isValidUsersEmailUniqueIndex(idx: AccountsIndexSpec): boolean {
  return isValidEmailUniqueIndex(idx)
}

function isValidUniqueUrlIndex(idx: AccountsIndexSpec): boolean {
  if (idx.name !== 'uniqueUrl_1' || idx.unique !== true) return false
  if (idx.sparse === true || idx.hidden === true || idx.expireAfterSeconds !== undefined) return false
  if (idx.partialFilterExpression && Object.keys(idx.partialFilterExpression).length > 0) return false
  if (!isSimpleOrDefaultCollation(idx.collation)) return false
  const key = idx.key
  return Boolean(key && Object.keys(key).length === 1 && key.uniqueUrl === 1)
}

function isValidTwoKeyStringPartialUniqueIndex(
  idx: AccountsIndexSpec,
  expectedName: string,
  fieldA: string,
  fieldB: string
): boolean {
  if (idx.name !== expectedName || idx.unique !== true) return false
  if (idx.sparse === true || idx.hidden === true || idx.expireAfterSeconds !== undefined) return false
  if (!isSimpleOrDefaultCollation(idx.collation)) return false
  const key = idx.key
  if (!key || typeof key !== 'object') return false
  const names = Object.keys(key)
  if (names.length !== 2 || names[0] !== fieldA || names[1] !== fieldB || key[fieldA] !== 1 || key[fieldB] !== 1) {
    return false
  }
  const partial = idx.partialFilterExpression
  if (!partial || typeof partial !== 'object') return false
  const pKeys = Object.keys(partial)
  if (pKeys.length !== 2) return false
  const checkTypeString = (entry: unknown) =>
    Boolean(
      entry &&
        typeof entry === 'object' &&
        !Array.isArray(entry) &&
        Object.keys(entry as Record<string, unknown>).length === 1 &&
        (entry as { $type?: unknown }).$type === 'string'
    )
  return checkTypeString(partial[fieldA]) && checkTypeString(partial[fieldB])
}

function isValidTtlIndex(idx: AccountsIndexSpec, expectedName: string): boolean {
  if (idx.name !== expectedName || idx.expireAfterSeconds !== 0 || idx.hidden === true) return false
  const key = idx.key
  return Boolean(key && Object.keys(key).length === 1 && key.expiresAt === 1)
}

export interface CollectionAudit {
  databaseLabel: 'URI_PATH_DB' | 'DB_NAME' | 'DRIVER_DEFAULT_TEST'
  inspectionError: SanitizedDbError | null
  usersCount: number
  oauthUsersCount: number
  accountsCount: number
  sessionsCount: number
  duplicateAccountGroups: number
  excessDuplicateAccountDocs: number
  stringHexAccountUserIds: number
  malformedAccountUserIds: number
  orphanAccountDocs: number
  missingProviderOrAccountIdDocs: number
  duplicateUserEmailGroups: number
  duplicateOauthUserEmailGroups: number
  crossCollectionEmailOverlapGroups: number
  crossCollectionObjectIdCollisions: number
  accountsCollectionCollationBinary: boolean | null
  accountsUniqueIndexPresent: boolean
  accountsUniqueIndexValid: boolean
  usersEmailUniqueIndexValid: boolean
  oauthUsersEmailUniqueIndexValid: boolean
  wishbloomIdempotencyIndexValid: boolean
  wishbloomUniqueUrlIndexValid: boolean
  draftCreationIdIndexValid: boolean
  authSessionTtlIndexValid: boolean
  emailQuotaTtlIndexValid: boolean
}

export interface LegacyReconciliationSummary {
  legacyUsersTotal: number
  legacyUsersMatchedInTarget: number
  legacyUsersUnresolved: number
  legacyAccountsTotal: number
  legacyAccountsMatchedInTarget: number
  legacyAccountsUnresolved: number
  unexpectedTargetOauthUsers: number
  unexpectedTargetAccounts: number
  allLegacyRecordsVerifiedInTarget: boolean
}

export function evaluatePreflightReadiness(params: {
  databaseSelectionResolved: boolean
  configuredDbNameIsTest: boolean
  audits: CollectionAudit[]
  legacyReconciliation?: LegacyReconciliationSummary | null
}): {
  safeToProvisionAccountsUniqueIndex: boolean
  legacyTestDbHasAuthRecords: boolean
  legacyRetainedRecordsVerified: boolean
  legacyUnresolvedRecordsPresent: boolean
  legacyTestDbRetainedForRollback: boolean
  readyForDeployment: boolean
} {
  const targetAudits = params.audits.filter((a) => a.databaseLabel !== 'DRIVER_DEFAULT_TEST')
  const legacyTestAudit = params.audits.find((a) => a.databaseLabel === 'DRIVER_DEFAULT_TEST')
  const legacyTestDbHasAuthRecords = Boolean(
    !params.configuredDbNameIsTest &&
      legacyTestAudit &&
      (legacyTestAudit.inspectionError !== null ||
        legacyTestAudit.usersCount > 0 ||
        legacyTestAudit.oauthUsersCount > 0 ||
        legacyTestAudit.accountsCount > 0 ||
        legacyTestAudit.sessionsCount > 0)
  )

  const legacyRetainedRecordsVerified = Boolean(
    legacyTestDbHasAuthRecords &&
      legacyTestAudit?.inspectionError === null &&
      params.legacyReconciliation?.allLegacyRecordsVerifiedInTarget === true
  )

  const legacyUnresolvedRecordsPresent = Boolean(
    legacyTestDbHasAuthRecords && !legacyRetainedRecordsVerified
  )

  const legacyTestDbRetainedForRollback = Boolean(
    legacyTestDbHasAuthRecords && legacyRetainedRecordsVerified
  )

  const hasInspectionErrors = params.audits.some((a) => a.inspectionError !== null)
  const safeToProvisionAccountsUniqueIndex =
    params.databaseSelectionResolved &&
    !hasInspectionErrors &&
    targetAudits.length > 0 &&
    targetAudits.every(
      (a) =>
        a.duplicateAccountGroups === 0 &&
        a.stringHexAccountUserIds === 0 &&
        a.malformedAccountUserIds === 0 &&
        a.orphanAccountDocs === 0 &&
        a.missingProviderOrAccountIdDocs === 0 &&
        a.duplicateOauthUserEmailGroups === 0 &&
        a.crossCollectionObjectIdCollisions === 0
    )

  const readyForDeployment =
    params.databaseSelectionResolved &&
    !legacyUnresolvedRecordsPresent &&
    safeToProvisionAccountsUniqueIndex &&
    targetAudits.every(
      (a) =>
        a.accountsUniqueIndexValid &&
        a.usersEmailUniqueIndexValid &&
        a.oauthUsersEmailUniqueIndexValid &&
        a.duplicateUserEmailGroups === 0 &&
        a.duplicateOauthUserEmailGroups === 0 &&
        a.crossCollectionObjectIdCollisions === 0 &&
        a.wishbloomIdempotencyIndexValid &&
        a.wishbloomUniqueUrlIndexValid &&
        a.draftCreationIdIndexValid &&
        a.authSessionTtlIndexValid &&
        a.emailQuotaTtlIndexValid
    )

  return {
    safeToProvisionAccountsUniqueIndex,
    legacyTestDbHasAuthRecords,
    legacyRetainedRecordsVerified,
    legacyUnresolvedRecordsPresent,
    legacyTestDbRetainedForRollback,
    readyForDeployment,
  }
}

/**
 * Strictly read-only record-level comparison distinguishing verified retained
 * legacy records (exact `_id`, normalized email, `provider`, `providerAccountId`,
 * and `userId` ObjectId present in target `DB_NAME`) from unresolved migration records.
 */
export async function compareLegacyAndTargetAuthRecords(
  client: MongoClient,
  legacyDbName: string,
  targetDbName: string
): Promise<LegacyReconciliationSummary> {
  const normEmail = (v: unknown): string | null =>
    typeof v === 'string' && v.trim() ? v.trim().toLowerCase() : null

  const legDb = client.db(legacyDbName)
  const tgtDb = client.db(targetDbName)

  const legCols = new Set(
    (await legDb.listCollections({}, { nameOnly: true, readPreference: 'primary' }).toArray()).map(
      (c) => c.name
    )
  )
  const tgtCols = new Set(
    (await tgtDb.listCollections({}, { nameOnly: true, readPreference: 'primary' }).toArray()).map(
      (c) => c.name
    )
  )

  const legUsers = legCols.has(DEFAULT_AUTH_COLLECTIONS.Users)
    ? await legDb
        .collection(DEFAULT_AUTH_COLLECTIONS.Users)
        .find({}, { projection: { _id: 1, email: 1 }, readPreference: 'primary' })
        .toArray()
    : []
  const legAccounts = legCols.has(DEFAULT_AUTH_COLLECTIONS.Accounts)
    ? await legDb
        .collection(DEFAULT_AUTH_COLLECTIONS.Accounts)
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

  const tgtOauthUsers = tgtCols.has(OAUTH_USERS_COLLECTION)
    ? await tgtDb
        .collection(OAUTH_USERS_COLLECTION)
        .find({}, { projection: { _id: 1, email: 1 }, readPreference: 'primary' })
        .toArray()
    : []
  const tgtAccounts = tgtCols.has(DEFAULT_AUTH_COLLECTIONS.Accounts)
    ? await tgtDb
        .collection(DEFAULT_AUTH_COLLECTIONS.Accounts)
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

  const tgtUserById = new Map(tgtOauthUsers.map((u) => [String(u._id), u]))
  const tgtAccountByPair = new Map(
    tgtAccounts.map((a) => [`${String(a.provider)}\0${String(a.providerAccountId)}`, a])
  )
  const legUserIds = new Set(legUsers.map((u) => String(u._id)))
  const legPairs = new Set(
    legAccounts.map((a) => `${String(a.provider)}\0${String(a.providerAccountId)}`)
  )

  let legacyUsersMatchedInTarget = 0
  for (const lu of legUsers) {
    const tu = tgtUserById.get(String(lu._id))
    if (
      tu &&
      tu._id instanceof ObjectId &&
      lu._id instanceof ObjectId &&
      tu._id.equals(lu._id) &&
      normEmail(tu.email) === normEmail(lu.email)
    ) {
      legacyUsersMatchedInTarget += 1
    }
  }
  const legacyUsersUnresolved = legUsers.length - legacyUsersMatchedInTarget

  let legacyAccountsMatchedInTarget = 0
  for (const la of legAccounts) {
    const ta = tgtAccountByPair.get(`${String(la.provider)}\0${String(la.providerAccountId)}`)
    if (
      ta &&
      ta._id instanceof ObjectId &&
      la._id instanceof ObjectId &&
      ta._id.equals(la._id) &&
      ta.userId instanceof ObjectId &&
      la.userId instanceof ObjectId &&
      ta.userId.equals(la.userId)
    ) {
      legacyAccountsMatchedInTarget += 1
    }
  }
  const legacyAccountsUnresolved = legAccounts.length - legacyAccountsMatchedInTarget

  const unexpectedTargetOauthUsers = tgtOauthUsers.filter(
    (tu) => !legUserIds.has(String(tu._id))
  ).length
  const unexpectedTargetAccounts = tgtAccounts.filter(
    (ta) => !legPairs.has(`${String(ta.provider)}\0${String(ta.providerAccountId)}`)
  ).length

  return {
    legacyUsersTotal: legUsers.length,
    legacyUsersMatchedInTarget,
    legacyUsersUnresolved,
    legacyAccountsTotal: legAccounts.length,
    legacyAccountsMatchedInTarget,
    legacyAccountsUnresolved,
    unexpectedTargetOauthUsers,
    unexpectedTargetAccounts,
    allLegacyRecordsVerifiedInTarget:
      legUsers.length > 0 &&
      legAccounts.length > 0 &&
      legacyUsersUnresolved === 0 &&
      legacyAccountsUnresolved === 0,
  }
}

async function inspectDatabase(
  client: MongoClient,
  dbName: string,
  databaseLabel: CollectionAudit['databaseLabel']
): Promise<CollectionAudit> {
  const emptyAudit: CollectionAudit = {
    databaseLabel,
    inspectionError: null,
    usersCount: 0,
    oauthUsersCount: 0,
    accountsCount: 0,
    sessionsCount: 0,
    duplicateAccountGroups: 0,
    excessDuplicateAccountDocs: 0,
    stringHexAccountUserIds: 0,
    malformedAccountUserIds: 0,
    orphanAccountDocs: 0,
    missingProviderOrAccountIdDocs: 0,
    duplicateUserEmailGroups: 0,
    duplicateOauthUserEmailGroups: 0,
    crossCollectionEmailOverlapGroups: 0,
    crossCollectionObjectIdCollisions: 0,
    accountsCollectionCollationBinary: null,
    accountsUniqueIndexPresent: false,
    accountsUniqueIndexValid: false,
    usersEmailUniqueIndexValid: false,
    oauthUsersEmailUniqueIndexValid: false,
    wishbloomIdempotencyIndexValid: false,
    wishbloomUniqueUrlIndexValid: false,
    draftCreationIdIndexValid: false,
    authSessionTtlIndexValid: false,
    emailQuotaTtlIndexValid: false,
  }

  try {
    const db = client.db(dbName)
    const colInfos = await db
      .listCollections({}, { nameOnly: false, readPreference: 'primary' })
      .toArray()
    const existingCols = new Set(colInfos.map((c) => c.name))

    const usersCol = db.collection(DEFAULT_AUTH_COLLECTIONS.Users)
    const oauthUsersCol = db.collection(OAUTH_USERS_COLLECTION)
    const accountsCol = db.collection(DEFAULT_AUTH_COLLECTIONS.Accounts)
    const sessionsCol = db.collection(DEFAULT_AUTH_COLLECTIONS.Sessions)
    // In target DB, accounts resolve to `oauth_users`; in legacy `test` DB, accounts resolve to `users`.
    const accountOwnerColName =
      databaseLabel === 'DRIVER_DEFAULT_TEST'
        ? DEFAULT_AUTH_COLLECTIONS.Users
        : OAUTH_USERS_COLLECTION
    const accountOwnerCol =
      databaseLabel === 'DRIVER_DEFAULT_TEST' ? usersCol : oauthUsersCol

    const usersCount = existingCols.has(DEFAULT_AUTH_COLLECTIONS.Users)
      ? await usersCol.countDocuments({}, { readPreference: 'primary' })
      : 0
    const oauthUsersCount = existingCols.has(OAUTH_USERS_COLLECTION)
      ? await oauthUsersCol.countDocuments({}, { readPreference: 'primary' })
      : 0
    const accountsCount = existingCols.has(DEFAULT_AUTH_COLLECTIONS.Accounts)
      ? await accountsCol.countDocuments({}, { readPreference: 'primary' })
      : 0
    const sessionsCount = existingCols.has(DEFAULT_AUTH_COLLECTIONS.Sessions)
      ? await sessionsCol.countDocuments({}, { readPreference: 'primary' })
      : 0

    let duplicateAccountGroups = 0
    let excessDuplicateAccountDocs = 0
    let stringHexAccountUserIds = 0
    let malformedAccountUserIds = 0
    let orphanAccountDocs = 0
    let missingProviderOrAccountIdDocs = 0
    let accountsCollectionCollationBinary: boolean | null = null
    let accountsUniqueIndexPresent = false
    let accountsUniqueIndexValid = false

    if (existingCols.has(DEFAULT_AUTH_COLLECTIONS.Accounts)) {
      const accountInfo = colInfos.find((c) => c.name === DEFAULT_AUTH_COLLECTIONS.Accounts) as
        | { options?: { collation?: Record<string, unknown> } }
        | undefined
      accountsCollectionCollationBinary = isSimpleOrDefaultCollation(
        accountInfo?.options?.collation
      )

      const indexes = (await accountsCol.indexes()) as AccountsIndexSpec[]
      accountsUniqueIndexPresent = indexes.some(
        (idx) =>
          idx.key &&
          Object.keys(idx.key).length === 2 &&
          idx.key.provider === 1 &&
          idx.key.providerAccountId === 1 &&
          idx.unique === true
      )
      accountsUniqueIndexValid = indexes.some((idx) =>
        isValidAccountsProviderUniqueIndex(idx)
      )

      // Match the unique index's explicit binary collation during duplicate detection
      const dupAgg = await accountsCol
        .aggregate<{ count: number }>(
          [
            {
              $group: {
                _id: { provider: '$provider', providerAccountId: '$providerAccountId' },
                count: { $sum: 1 },
              },
            },
            { $match: { count: { $gt: 1 } } },
            { $project: { _id: 0, count: 1 } },
          ],
          { collation: BINARY_COLLATION, readPreference: 'primary' }
        )
        .toArray()

      duplicateAccountGroups = dupAgg.length
      excessDuplicateAccountDocs = dupAgg.reduce((sum, g) => sum + (g.count - 1), 0)

      const cursor = accountsCol.find(
        {},
        {
          projection: { _id: 0, provider: 1, providerAccountId: 1, userId: 1 },
          readPreference: 'primary',
        }
      )
      const userIdExistsCache = new Map<string, boolean>()

      for await (const doc of cursor) {
        if (
          typeof doc.provider !== 'string' ||
          doc.provider.trim().length === 0 ||
          typeof doc.providerAccountId !== 'string' ||
          doc.providerAccountId.trim().length === 0
        ) {
          missingProviderOrAccountIdDocs += 1
        }

        const rawUserId = doc.userId
        // Strict parity with WishBloomMongoDBAdapter: only BSON ObjectId is valid;
        // 24-hex strings are counted separately as incompatible legacy bindings.
        if (typeof rawUserId === 'string' && HEX_OBJECT_ID_REGEX.test(rawUserId)) {
          stringHexAccountUserIds += 1
          continue
        }
        if (!(rawUserId instanceof ObjectId)) {
          malformedAccountUserIds += 1
          continue
        }

        const hex = rawUserId.toHexString()
        let exists = userIdExistsCache.get(hex)
        if (exists === undefined) {
          exists = existingCols.has(accountOwnerColName)
            ? Boolean(
                await accountOwnerCol.findOne(
                  { _id: rawUserId },
                  { projection: { _id: 1 }, readPreference: 'primary' }
                )
              )
            : false
          userIdExistsCache.set(hex, exists)
        }
        if (!exists) {
          orphanAccountDocs += 1
        }
      }
    }

    let duplicateUserEmailGroups = 0
    let usersEmailUniqueIndexValid = false
    if (existingCols.has(DEFAULT_AUTH_COLLECTIONS.Users)) {
      const userIndexes = (await usersCol.indexes()) as AccountsIndexSpec[]
      usersEmailUniqueIndexValid = userIndexes.some((idx) =>
        isValidUsersEmailUniqueIndex(idx)
      )
      const emailDupAgg = await usersCol
        .aggregate<{ count: number }>(
          [
            { $group: { _id: { $toLower: '$email' }, count: { $sum: 1 } } },
            { $match: { count: { $gt: 1 } } },
            { $count: 'count' },
          ],
          { collation: BINARY_COLLATION, readPreference: 'primary' }
        )
        .toArray()
      duplicateUserEmailGroups = emailDupAgg[0]?.count ?? 0
    }

    let duplicateOauthUserEmailGroups = 0
    let oauthUsersEmailUniqueIndexValid = false
    if (existingCols.has(OAUTH_USERS_COLLECTION)) {
      const oauthIndexes = (await oauthUsersCol.indexes()) as AccountsIndexSpec[]
      oauthUsersEmailUniqueIndexValid = oauthIndexes.some((idx) =>
        isValidEmailUniqueIndex(idx, OAUTH_USERS_EMAIL_UNIQUE_INDEX_NAME)
      )
      const oauthDupAgg = await oauthUsersCol
        .aggregate<{ count: number }>(
          [
            { $group: { _id: { $toLower: '$email' }, count: { $sum: 1 } } },
            { $match: { count: { $gt: 1 } } },
            { $count: 'count' },
          ],
          { collation: BINARY_COLLATION, readPreference: 'primary' }
        )
        .toArray()
      duplicateOauthUserEmailGroups = oauthDupAgg[0]?.count ?? 0
    }

    let crossCollectionEmailOverlapGroups = 0
    let crossCollectionObjectIdCollisions = 0
    if (existingCols.has(DEFAULT_AUTH_COLLECTIONS.Users) && existingCols.has(OAUTH_USERS_COLLECTION)) {
      const credRows = await usersCol
        .find({}, { projection: { _id: 1, email: 1 }, readPreference: 'primary' })
        .toArray()
      const credIds = new Set(credRows.map((u) => String(u._id)))
      const credEmails = new Set(
        credRows
          .map((u) => (typeof u.email === 'string' ? u.email.trim().toLowerCase() : ''))
          .filter(Boolean)
      )
      const oauthRows = await oauthUsersCol
        .find({}, { projection: { _id: 1, email: 1 }, readPreference: 'primary' })
        .toArray()
      for (const ou of oauthRows) {
        if (credIds.has(String(ou._id))) crossCollectionObjectIdCollisions += 1
        const em = typeof ou.email === 'string' ? ou.email.trim().toLowerCase() : ''
        if (em && credEmails.has(em)) crossCollectionEmailOverlapGroups += 1
      }
    }

    let wishbloomIdempotencyIndexValid = false
    let wishbloomUniqueUrlIndexValid = false
    if (existingCols.has('wishblooms')) {
      const wbIndexes = (await db.collection('wishblooms').indexes()) as AccountsIndexSpec[]
      wishbloomIdempotencyIndexValid = wbIndexes.some((idx) =>
        isValidTwoKeyStringPartialUniqueIndex(
          idx,
          'wishbloom_idempotency_owner_creation_unique',
          'idempotency.ownerScope',
          'idempotency.creationId'
        )
      )
      wishbloomUniqueUrlIndexValid = wbIndexes.some((idx) => isValidUniqueUrlIndex(idx))
    }

    let draftCreationIdIndexValid = false
    if (existingCols.has('drafts')) {
      const draftIndexes = (await db.collection('drafts').indexes()) as AccountsIndexSpec[]
      draftCreationIdIndexValid = draftIndexes.some((idx) =>
        isValidTwoKeyStringPartialUniqueIndex(
          idx,
          'draft_owner_creation_id_unique',
          'ownership.ownerKey',
          'creationId'
        )
      )
    }

    let authSessionTtlIndexValid = false
    if (existingCols.has('authsessions')) {
      const asIndexes = (await db.collection('authsessions').indexes()) as AccountsIndexSpec[]
      authSessionTtlIndexValid = asIndexes.some((idx) =>
        isValidTtlIndex(idx, 'auth_session_expires_ttl')
      )
    }

    let emailQuotaTtlIndexValid = false
    if (existingCols.has('emailquotas')) {
      const eqIndexes = (await db.collection('emailquotas').indexes()) as AccountsIndexSpec[]
      emailQuotaTtlIndexValid = eqIndexes.some((idx) =>
        isValidTtlIndex(idx, 'email_quota_expires_ttl')
      )
    }

    return {
      databaseLabel,
      inspectionError: null,
      usersCount,
      oauthUsersCount,
      accountsCount,
      sessionsCount,
      duplicateAccountGroups,
      excessDuplicateAccountDocs,
      stringHexAccountUserIds,
      malformedAccountUserIds,
      orphanAccountDocs,
      missingProviderOrAccountIdDocs,
      duplicateUserEmailGroups,
      duplicateOauthUserEmailGroups,
      crossCollectionEmailOverlapGroups,
      crossCollectionObjectIdCollisions,
      accountsCollectionCollationBinary,
      accountsUniqueIndexPresent,
      accountsUniqueIndexValid,
      usersEmailUniqueIndexValid,
      oauthUsersEmailUniqueIndexValid,
      wishbloomIdempotencyIndexValid,
      wishbloomUniqueUrlIndexValid,
      draftCreationIdIndexValid,
      authSessionTtlIndexValid,
      emailQuotaTtlIndexValid,
    }
  } catch (error) {
    return {
      ...emptyAudit,
      inspectionError: sanitizeDbError(error),
    }
  }
}

async function runPreflight(): Promise<void> {
  const rawUri = (process.env.MONGODB_URI ?? '').trim()
  if (!rawUri) {
    throw new Error('MONGODB_URI is required to run the read-only auth preflight.')
  }

  const parsed = parseMongoConnectionString(rawUri)
  const rawPath = parsed.pathname.replace(/^\/+/, '').trim()
  const uriDbName = rawPath ? decodeURIComponent(rawPath) : null
  const configuredDbName = (process.env.DB_NAME ?? 'wishbloom').trim()
  const databaseSelectionResolved = Boolean(
    uriDbName && configuredDbName && uriDbName === configuredDbName
  )

  const targets: Array<{ dbName: string; label: CollectionAudit['databaseLabel'] }> = []
  const seen = new Set<string>()
  if (uriDbName && !seen.has(uriDbName)) {
    seen.add(uriDbName)
    targets.push({ dbName: uriDbName, label: 'URI_PATH_DB' })
  }
  if (configuredDbName && !seen.has(configuredDbName)) {
    seen.add(configuredDbName)
    targets.push({ dbName: configuredDbName, label: 'DB_NAME' })
  }
  // Always inspect legacy driver-default `test` database explicitly whenever DB_NAME !== 'test'
  // so split-database occupancy is never silently skipped.
  const shouldInspectLegacyTest = !seen.has('test')
  if (shouldInspectLegacyTest) {
    seen.add('test')
    targets.push({ dbName: 'test', label: 'DRIVER_DEFAULT_TEST' })
  }

  const client = new MongoClient(rawUri, {
    maxPoolSize: 2,
    serverSelectionTimeoutMS: 10000,
    readPreference: 'primary',
  })

  try {
    await client.connect()
    const audits: CollectionAudit[] = []
    for (const target of targets) {
      audits.push(await inspectDatabase(client, target.dbName, target.label))
    }

    let legacyReconciliation: LegacyReconciliationSummary | null = null
    if (configuredDbName !== 'test' && targets.some((t) => t.label === 'DRIVER_DEFAULT_TEST')) {
      try {
        legacyReconciliation = await compareLegacyAndTargetAuthRecords(
          client,
          'test',
          configuredDbName
        )
      } catch {
        legacyReconciliation = null
      }
    }

    const readiness = evaluatePreflightReadiness({
      databaseSelectionResolved,
      configuredDbNameIsTest: configuredDbName === 'test',
      audits,
      legacyReconciliation,
    })

    const report = {
      readOnly: true,
      readPreference: 'primary',
      uriScheme: parsed.isSRV ? 'mongodb+srv://' : 'mongodb://',
      uriHasDatabasePath: Boolean(uriDbName),
      uriPathMatchesDbName: databaseSelectionResolved,
      databaseSelectionResolved,
      databasesInspected: audits,
      legacyReconciliation,
      ...readiness,
    }

    console.log(JSON.stringify(report, null, 2))
  } finally {
    await client.close().catch(() => {})
  }
}

if (require.main === module) {
  runPreflight().catch((err) => {
    const safe = sanitizeDbError(err)
    console.error(
      `Auth integrity preflight failed (category=${safe.category}, code=${safe.code ?? 'none'})`
    )
    process.exit(1)
  })
}

export { runPreflight }
