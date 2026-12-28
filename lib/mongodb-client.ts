import { MongoClient } from 'mongodb'
import { env } from './env'
import { resolveVerifiedMongoDbName } from './mongodb-config'

if (!env.MONGODB_URI) {
  throw new Error('Invalid/Missing environment variable: "MONGODB_URI"')
}

const uri = env.MONGODB_URI
export const resolvedMongoDbName = resolveVerifiedMongoDbName({
  uri,
  configuredDbName: env.DB_NAME,
}).dbName

const options = {
  maxPoolSize: 10,
  minPoolSize: 2,
}

let client: MongoClient
let clientPromise: Promise<MongoClient>

declare global {
   
  var _mongoClientPromise: Promise<MongoClient> | undefined
}

if (env.NODE_ENV === 'development') {
  // In development mode, use a global variable so that the value
  // is preserved across module reloads caused by HMR (Hot Module Replacement).
  if (!global._mongoClientPromise) {
    client = new MongoClient(uri, options)
    global._mongoClientPromise = client.connect()
  }
  clientPromise = global._mongoClientPromise
} else {
  // In production mode, it's best to not use a global variable.
  client = new MongoClient(uri, options)
  clientPromise = client.connect()
}

// Export a module-scoped MongoClient promise. By doing this in a
// separate module, the client can be shared across functions.
export default clientPromise