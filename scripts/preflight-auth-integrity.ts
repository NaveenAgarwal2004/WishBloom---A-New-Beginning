#!/usr/bin/env ts-node

/**
 * Strictly read-only production preflight for WB-011 authentication identity integrity.
 * Run: npm run db:preflight:auth
 *
 * Outputs ONLY aggregate integer counts, boolean index-health flags, and
 * structural database-selection status. Never writes, merges, deletes, or
 * modifies records, and never prints emails, names, tokens, ObjectIds,
 * hostnames, credentials, or connection strings.
 */

import 'dotenv/config'
import { MongoClient, ObjectId } from 'mongodb'
import { parseMongoConnectionString } from '../lib/mongodb-config'
import {
  DEFAULT_AUTH_COLLECTIONS,
  isValidAccountsProviderUniqueIndex,
  type AccountsIndexSpec,
} from '../lib/auth-mongodb-adapter'

interface CollectionAudit {
  databaseLabel: 'URI_PATH_DB' | 'DB_NAME' | 'DRIVER_DEFAULT_TEST'
  usersCount: number
  accountsCount: number
  sessionsCount: number
  duplicateAccountGroups: number
  excessDuplicateAccountDocs: number
  malformedAccountUserIds: number
  orphanAccountDocs: number
  missingProviderOrAccountIdDocs: number
  duplicateUserEmailGroups: number
  accountsUniqueIndexPresent: boolean
  accountsUniqueIndexValid: boolean
}

async function inspectDatabase(
  client: MongoClient,
  dbName: string,
  databaseLabel: CollectionAudit['databaseLabel']
): Promise<CollectionAudit> {
  const db = client.db(dbName)
  const existingCols = new Set(
    (await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name)
  )

  const usersCol = db.collection(DEFAULT_AUTH_COLLECTIONS.Users)
  const accountsCol = db.collection(DEFAULT_AUTH_COLLECTIONS.Accounts)
  const sessionsCol = db.collection(DEFAULT_AUTH_COLLECTIONS.Sessions)

  const usersCount = existingCols.has(DEFAULT_AUTH_COLLECTIONS.Users)
    ? await usersCol.countDocuments({})
    : 0
  const accountsCount = existingCols.has(DEFAULT_AUTH_COLLECTIONS.Accounts)
    ? await accountsCol.countDocuments({})
    : 0
  const sessionsCount = existingCols.has(DEFAULT_AUTH_COLLECTIONS.Sessions)
    ? await sessionsCol.countDocuments({})
    : 0

  let duplicateAccountGroups = 0
  let excessDuplicateAccountDocs = 0
  let malformedAccountUserIds = 0
  let orphanAccountDocs = 0
  let missingProviderOrAccountIdDocs = 0
  let accountsUniqueIndexPresent = false
  let accountsUniqueIndexValid = false

  if (existingCols.has(DEFAULT_AUTH_COLLECTIONS.Accounts)) {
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

    const dupAgg = await accountsCol
      .aggregate<{ count: number }>([
        {
          $group: {
            _id: { provider: '$provider', providerAccountId: '$providerAccountId' },
            count: { $sum: 1 },
          },
        },
        { $match: { count: { $gt: 1 } } },
        { $project: { _id: 0, count: 1 } },
      ])
      .toArray()

    duplicateAccountGroups = dupAgg.length
    excessDuplicateAccountDocs = dupAgg.reduce((sum, g) => sum + (g.count - 1), 0)

    const cursor = accountsCol.find(
      {},
      { projection: { _id: 0, provider: 1, providerAccountId: 1, userId: 1 } }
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
      const isValidOid =
        rawUserId instanceof ObjectId ||
        (typeof rawUserId === 'string' && /^[a-f0-9]{24}$/i.test(rawUserId))

      if (!isValidOid) {
        malformedAccountUserIds += 1
        continue
      }

      const oid = rawUserId instanceof ObjectId ? rawUserId : new ObjectId(rawUserId)
      const hex = oid.toHexString()
      let exists = userIdExistsCache.get(hex)
      if (exists === undefined) {
        exists = existingCols.has(DEFAULT_AUTH_COLLECTIONS.Users)
          ? Boolean(await usersCol.findOne({ _id: oid }, { projection: { _id: 1 } }))
          : false
        userIdExistsCache.set(hex, exists)
      }
      if (!exists) {
        orphanAccountDocs += 1
      }
    }
  }

  let duplicateUserEmailGroups = 0
  if (existingCols.has(DEFAULT_AUTH_COLLECTIONS.Users)) {
    const emailDupAgg = await usersCol
      .aggregate<{ count: number }>([
        { $group: { _id: { $toLower: '$email' }, count: { $sum: 1 } } },
        { $match: { count: { $gt: 1 } } },
        { $count: 'count' },
      ])
      .toArray()
    duplicateUserEmailGroups = emailDupAgg[0]?.count ?? 0
  }

  return {
    databaseLabel,
    usersCount,
    accountsCount,
    sessionsCount,
    duplicateAccountGroups,
    excessDuplicateAccountDocs,
    malformedAccountUserIds,
    orphanAccountDocs,
    missingProviderOrAccountIdDocs,
    duplicateUserEmailGroups,
    accountsUniqueIndexPresent,
    accountsUniqueIndexValid,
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
  if (!uriDbName && !seen.has('test')) {
    seen.add('test')
    targets.push({ dbName: 'test', label: 'DRIVER_DEFAULT_TEST' })
  }

  const client = new MongoClient(rawUri, {
    maxPoolSize: 2,
    serverSelectionTimeoutMS: 10000,
    readPreference: 'secondaryPreferred',
  })

  try {
    await client.connect()
    const audits: CollectionAudit[] = []
    for (const target of targets) {
      audits.push(await inspectDatabase(client, target.dbName, target.label))
    }

    const report = {
      readOnly: true,
      uriScheme: parsed.isSRV ? 'mongodb+srv://' : 'mongodb://',
      uriHasDatabasePath: Boolean(uriDbName),
      uriPathMatchesDbName: Boolean(uriDbName && configuredDbName && uriDbName === configuredDbName),
      databasesInspected: audits,
      safeToProvisionAccountsUniqueIndex: audits.every(
        (a) =>
          a.duplicateAccountGroups === 0 &&
          a.malformedAccountUserIds === 0 &&
          a.orphanAccountDocs === 0 &&
          a.missingProviderOrAccountIdDocs === 0
      ),
    }

    console.log(JSON.stringify(report, null, 2))
  } finally {
    await client.close().catch(() => {})
  }
}

if (require.main === module) {
  runPreflight().catch((err) => {
    console.error('Auth integrity preflight failed:', err instanceof Error ? err.message : 'Unknown error')
    process.exit(1)
  })
}

export { runPreflight }
