#!/usr/bin/env ts-node

/**
 * Database Index Creation Script
 * Run: npm run db:indexes
 * 
 * This script creates all necessary indexes for optimal query performance
 */

import 'dotenv/config'
import mongoose from 'mongoose'
import dbConnect from '../lib/mongodb'
import WishBloom from '../models/WishBloom'
import User from '../models/User'
import Draft from '../models/Draft'
import AuthSession from '../models/AuthSession'
import EmailQuota from '../models/EmailQuota'
import {
  ACCOUNTS_PROVIDER_UNIQUE_INDEX_NAME,
  BINARY_COLLATION,
  OAUTH_USERS_COLLECTION,
  OAUTH_USERS_EMAIL_UNIQUE_INDEX_NAME,
  WISHBLOOM_AUTH_COLLECTIONS,
} from '../lib/auth-mongodb-adapter'

mongoose.set('strictQuery', false)
async function createIndexes() {
  try {
    console.log('🔌 Connecting to MongoDB...')
    await dbConnect()

    console.log('📊 Creating WishBloom indexes...')
    
    // WishBloom indexes
    await WishBloom.collection.createIndex({ uniqueUrl: 1 }, { unique: true })
    await WishBloom.collection.createIndex({ 'ownership.ownerKey': 1 })
    await WishBloom.collection.createIndex({ createdDate: -1 })
    await WishBloom.collection.createIndex({ 'createdBy.id': 1 })
    await WishBloom.collection.createIndex({ viewCount: -1 })
    await WishBloom.collection.createIndex({ isArchived: 1 })
    
    // Compound index for common queries
    await WishBloom.collection.createIndex(
      { isArchived: 1, createdDate: -1 },
      { name: 'active_wishblooms' }
    )

    // Stage 1C: Atomic publication idempotency partial unique index
    await WishBloom.collection.createIndex(
      { 'idempotency.ownerScope': 1, 'idempotency.creationId': 1 },
      {
        unique: true,
        partialFilterExpression: {
          'idempotency.ownerScope': { $type: 'string' },
          'idempotency.creationId': { $type: 'string' },
        },
        name: 'wishbloom_idempotency_owner_creation_unique',
      }
    )
    await WishBloom.collection.createIndex(
      { 'ownership.ownerKey': 1, 'idempotency.sourceDraftId': 1 },
      {
        partialFilterExpression: {
          'ownership.ownerKey': { $type: 'string' },
          'idempotency.sourceDraftId': { $type: 'string' },
        },
        name: 'wishbloom_owner_source_draft',
      }
    )

    console.log('✅ WishBloom indexes created')

    // User indexes (if User model exists)
    if (User) {
      console.log('📊 Creating User indexes...')
      await User.collection.createIndex({ email: 1 }, { unique: true })
      await User.collection.createIndex({ createdAt: -1 })
      await User.collection.createIndex({ role: 1 })
      console.log('✅ User indexes created')
    }

    if (Draft) {
      console.log('📊 Creating Draft indexes...')
      await Draft.collection.createIndex({ userId: 1, updatedAt: -1 })
      await Draft.collection.createIndex({ 'ownership.ownerKey': 1, updatedAt: -1 })
      await Draft.collection.createIndex({ expiresAt: 1 })
      await Draft.collection.createIndex(
        { 'ownership.ownerKey': 1, creationId: 1 },
        {
          unique: true,
          partialFilterExpression: {
            'ownership.ownerKey': { $type: 'string' },
            creationId: { $type: 'string' },
          },
          name: 'draft_owner_creation_id_unique',
        }
      )
      console.log('✅ Draft indexes created')
    }

    if (AuthSession) {
      console.log('📊 Creating AuthSession indexes...')
      await AuthSession.collection.createIndex(
        { expiresAt: 1 },
        { expireAfterSeconds: 0, name: 'auth_session_expires_ttl' }
      )
      await AuthSession.collection.createIndex(
        { ownerKey: 1, status: 1 },
        { name: 'auth_session_owner_status' }
      )
      console.log('✅ AuthSession indexes created')
    }

    if (EmailQuota) {
      console.log('📊 Creating EmailQuota indexes...')
      await EmailQuota.collection.createIndex(
        { expiresAt: 1 },
        { expireAfterSeconds: 0, name: 'email_quota_expires_ttl' }
      )
      console.log('✅ EmailQuota indexes created')
    }

    // NextAuth adapter OAuth user & account unique indexes (explicitly provisioned only;
    // run npm run db:preflight:auth before applying to any existing database).
    const nativeDb = mongoose.connection.db
    if (!nativeDb) {
      throw new Error('MongoDB native db handle unavailable while provisioning OAuth auth indexes')
    }
    console.log(`📊 Creating NextAuth ${OAUTH_USERS_COLLECTION} unique email index...`)
    await nativeDb.collection(OAUTH_USERS_COLLECTION).createIndex(
      { email: 1 },
      {
        unique: true,
        name: OAUTH_USERS_EMAIL_UNIQUE_INDEX_NAME,
        collation: BINARY_COLLATION,
      }
    )
    console.log('✅ OAuth users unique email index created')

    console.log('📊 Creating NextAuth accounts unique compound index...')
    await nativeDb.collection(WISHBLOOM_AUTH_COLLECTIONS.Accounts).createIndex(
      { provider: 1, providerAccountId: 1 },
      {
        unique: true,
        name: ACCOUNTS_PROVIDER_UNIQUE_INDEX_NAME,
        collation: BINARY_COLLATION,
      }
    )
    console.log('✅ Accounts unique compound index created')

    // List all indexes to verify
    console.log('\n📋 Current WishBloom indexes:')
    const wishBloomIndexes = await WishBloom.collection.indexes()
    wishBloomIndexes.forEach((index) => {
      console.log(`  - ${index.name}: ${JSON.stringify(index.key)}`)
    })

    if (User) {
      console.log('\n📋 Current User indexes:')
      const userIndexes = await User.collection.indexes()
      userIndexes.forEach((index) => {
        console.log(`  - ${index.name}: ${JSON.stringify(index.key)}`)
      })
    }

    console.log('\n✨ All indexes created successfully!')
    process.exit(0)
  } catch (error) {
    console.error('❌ Error creating indexes:', error)
    process.exit(1)
  }
}

// Run if executed directly
if (require.main === module) {
  createIndexes()
}

export default createIndexes