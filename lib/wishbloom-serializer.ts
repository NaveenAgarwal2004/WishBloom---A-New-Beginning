import type { IContributor, IMemory, IMessage, IOwnership } from '@/models/WishBloom'

export interface PublicContributorDTO {
  id: string
  name: string
  contributionCount: number
}

export interface PublicMemoryDTO {
  id: string
  title: string
  description: string
  date: string
  contributor: PublicContributorDTO
  imageUrl?: string
  type: 'standard' | 'featured' | 'quote'
  tags: string[]
  rotation: number
  createdAt: Date | string
}

export interface PublicMessageDTO {
  id: string
  type: 'letter' | 'poem'
  greeting?: string
  content: string
  closing?: string
  signature: string
  title?: string
  postscript?: string
  audioUrl?: string
  contributor: PublicContributorDTO
  date: string
  createdAt: Date | string
}

export interface PublicWishBloomDTO {
  recipientName: string
  age?: number
  creativeAgeDescription?: string
  introMessage: string
  uniqueUrl: string
  createdBy: PublicContributorDTO
  contributors: PublicContributorDTO[]
  memories: PublicMemoryDTO[]
  messages: PublicMessageDTO[]
  celebrationWishPhrases: string[]
  createdDate: string
}

export interface DashboardWishBloomDTO {
  _id: string
  recipientName: string
  uniqueUrl: string
  createdDate: string
  viewCount: number
  isArchived: boolean
  memories: Array<{ imageUrl?: string }>
  messages: Array<{ type: string }>
  ownershipStatus: 'verified' | 'legacy-unverified'
}

export interface RawWishBloomLike {
  _id?: unknown
  recipientName?: string
  age?: number
  creativeAgeDescription?: string
  introMessage?: string
  uniqueUrl?: string
  createdBy?: Partial<IContributor> | null
  contributors?: Array<Partial<IContributor>>
  memories?: Array<Partial<IMemory>>
  messages?: Array<Partial<IMessage>>
  celebrationWishPhrases?: string[]
  createdDate?: Date | string
  viewCount?: number
  isArchived?: boolean
  ownership?: Partial<IOwnership> | null
}

/**
 * Serialize a WishBloom document into a strictly allowlisted public DTO.
 * Strips ownership metadata, MongoDB internal _id values, view/archive internal
 * state, and all contributor/creator emails & account IDs while preserving
 * consistent per-book contributor grouping keys for frontend display.
 */
export function serializePublicWishBloom(rawDoc: RawWishBloomLike): PublicWishBloomDTO {
  const contributorIdMap = new Map<string, string>()

  const getOpaqueContributorId = (rawId: unknown, fallbackName?: string): string => {
    const key =
      typeof rawId === 'string' && rawId.trim()
        ? `id:${rawId.trim()}`
        : `name:${fallbackName || 'anon'}:${contributorIdMap.size}`

    const existing = contributorIdMap.get(key)
    if (existing) return existing

    const opaqueId = `contributor-${contributorIdMap.size + 1}`
    contributorIdMap.set(key, opaqueId)
    return opaqueId
  }

  const sanitizeContributor = (raw?: Partial<IContributor> | null): PublicContributorDTO => {
    const name = typeof raw?.name === 'string' && raw.name.trim() ? raw.name.trim() : 'Anonymous'
    return {
      id: getOpaqueContributorId(raw?.id, name),
      name,
      contributionCount: typeof raw?.contributionCount === 'number' ? raw.contributionCount : 1,
    }
  }

  const createdBy = sanitizeContributor(rawDoc.createdBy)

  const memories: PublicMemoryDTO[] = Array.isArray(rawDoc.memories)
    ? rawDoc.memories.map((mem: Partial<IMemory>, idx: number) => ({
        id: typeof mem.id === 'string' && mem.id ? mem.id : `memory-${idx + 1}`,
        title: mem.title || '',
        description: mem.description || '',
        date: mem.date || '',
        contributor: sanitizeContributor(mem.contributor),
        ...(mem.imageUrl ? { imageUrl: mem.imageUrl } : {}),
        type: mem.type || 'standard',
        tags: Array.isArray(mem.tags) ? [...mem.tags] : [],
        rotation: typeof mem.rotation === 'number' ? mem.rotation : 0,
        createdAt:
          mem.createdAt instanceof Date
            ? mem.createdAt.toISOString()
            : typeof mem.createdAt === 'string'
              ? mem.createdAt
              : new Date(0).toISOString(),
      }))
    : []

  const messages: PublicMessageDTO[] = Array.isArray(rawDoc.messages)
    ? rawDoc.messages.map((msg: Partial<IMessage>, idx: number) => ({
        id: typeof msg.id === 'string' && msg.id ? msg.id : `message-${idx + 1}`,
        type: msg.type === 'poem' ? 'poem' : 'letter',
        ...(msg.greeting ? { greeting: msg.greeting } : {}),
        content: msg.content || '',
        ...(msg.closing ? { closing: msg.closing } : {}),
        signature: msg.signature || sanitizeContributor(msg.contributor).name,
        ...(msg.title ? { title: msg.title } : {}),
        ...(msg.postscript ? { postscript: msg.postscript } : {}),
        ...(msg.audioUrl ? { audioUrl: msg.audioUrl } : {}),
        contributor: sanitizeContributor(msg.contributor),
        date: msg.date || '',
        createdAt:
          msg.createdAt instanceof Date
            ? msg.createdAt.toISOString()
            : typeof msg.createdAt === 'string'
              ? msg.createdAt
              : new Date(0).toISOString(),
      }))
    : []

  const contributors: PublicContributorDTO[] = Array.isArray(rawDoc.contributors)
    ? rawDoc.contributors.map((c) => sanitizeContributor(c))
    : [createdBy]

  const createdDateIso =
    rawDoc.createdDate instanceof Date
      ? rawDoc.createdDate.toISOString()
      : typeof rawDoc.createdDate === 'string'
        ? rawDoc.createdDate
        : new Date(0).toISOString()

  return {
    recipientName: rawDoc.recipientName || 'Friend',
    ...(typeof rawDoc.age === 'number' ? { age: rawDoc.age } : {}),
    ...(rawDoc.creativeAgeDescription
      ? { creativeAgeDescription: rawDoc.creativeAgeDescription }
      : {}),
    introMessage: rawDoc.introMessage || '',
    uniqueUrl: rawDoc.uniqueUrl || '',
    createdBy,
    contributors,
    memories,
    messages,
    celebrationWishPhrases: Array.isArray(rawDoc.celebrationWishPhrases)
      ? [...rawDoc.celebrationWishPhrases]
      : [],
    createdDate: createdDateIso,
  }
}

/**
 * Serialize a WishBloom document for the authenticated owner's dashboard without
 * exposing internal ownership keys, OAuth IDs, or contributor emails.
 */
export function serializeDashboardWishBloom(
  rawDoc: RawWishBloomLike,
  verifiedOwnerKey?: string
): DashboardWishBloomDTO {
  const isVerifiedOwner =
    Boolean(verifiedOwnerKey) &&
    rawDoc.ownership?.type === 'authenticated' &&
    rawDoc.ownership?.ownerKey === verifiedOwnerKey

  const createdDateIso =
    rawDoc.createdDate instanceof Date
      ? rawDoc.createdDate.toISOString()
      : typeof rawDoc.createdDate === 'string'
        ? rawDoc.createdDate
        : new Date().toISOString()

  return {
    _id: String(rawDoc._id || ''),
    recipientName: rawDoc.recipientName || 'Friend',
    uniqueUrl: rawDoc.uniqueUrl || '',
    createdDate: createdDateIso,
    viewCount: typeof rawDoc.viewCount === 'number' ? rawDoc.viewCount : 0,
    isArchived: Boolean(rawDoc.isArchived),
    memories: Array.isArray(rawDoc.memories)
      ? rawDoc.memories.map((m) => ({ imageUrl: m?.imageUrl }))
      : [],
    messages: Array.isArray(rawDoc.messages)
      ? rawDoc.messages.map((m) => ({ type: m?.type || 'letter' }))
      : [],
    ownershipStatus: isVerifiedOwner ? 'verified' : 'legacy-unverified',
  }
}
