import { notFound } from 'next/navigation'
import { Metadata } from 'next'
import WishBloomView from './WishBloomView'
import ErrorBoundary from '@/components/ErrorBoundary'
import dbConnect from '@/lib/mongodb'
import WishBloom from '@/models/WishBloom'
import { buildIdentifierFilter } from '@/lib/ownership'
import { serializePublicWishBloom } from '@/lib/wishbloom-serializer'

export const dynamic = 'force-dynamic'
export const revalidate = 0

interface WishBloomPageProps {
  params: Promise<{
    id: string
  }>
}

/**
 * Generate dynamic metadata for social sharing (OG tags, Twitter cards)
 * Preserves noindex privacy directives on shared keepsake links.
 */
export async function generateMetadata({ params }: WishBloomPageProps): Promise<Metadata> {
  const { id } = await params
  const idFilter = buildIdentifierFilter(id)

  if (!idFilter) {
    return {
      title: 'WishBloom Not Found',
      description: 'This WishBloom could not be found.',
      robots: { index: false, follow: false },
    }
  }

  try {
    await dbConnect()

    const doc = await WishBloom.findOne({
      ...idFilter,
      isArchived: { $ne: true },
    })
      .select('recipientName createdBy.name memories.imageUrl messages._id uniqueUrl')
      .lean()

    if (!doc) {
      return {
        title: 'WishBloom Not Found',
        description: 'This WishBloom could not be found.',
        robots: { index: false, follow: false },
      }
    }

    const publicDoc = serializePublicWishBloom(doc)
    const title = `Happy Birthday ${publicDoc.recipientName}! 🌸`
    const description = `A collection of memories and wishes created by ${publicDoc.createdBy.name}. ${publicDoc.memories.length} special memories, ${publicDoc.messages.length} heartfelt messages.`
    const firstImageUrl = publicDoc.memories.find((m) => m.imageUrl)?.imageUrl
    const baseUrl = process.env.NEXT_PUBLIC_BASE_URL || 'http://localhost:3000'
    const url = `${baseUrl}/${publicDoc.uniqueUrl}`

    return {
      title,
      description,
      robots: {
        index: false,
        follow: false,
      },
      openGraph: {
        title,
        description,
        url,
        type: 'website',
        siteName: 'WishBloom',
        images: firstImageUrl
          ? [
              {
                url: firstImageUrl,
                width: 1200,
                height: 630,
                alt: `Memory from ${publicDoc.recipientName}'s WishBloom`,
              },
            ]
          : [],
      },
      twitter: {
        card: firstImageUrl ? 'summary_large_image' : 'summary',
        title,
        description,
        images: firstImageUrl ? [firstImageUrl] : [],
      },
      keywords: [
        'birthday wishes',
        'digital scrapbook',
        'memory book',
        publicDoc.recipientName,
        'celebration',
      ],
      authors: [{ name: publicDoc.createdBy.name }],
      creator: publicDoc.createdBy.name,
    }
  } catch (error) {
    console.error('Error generating metadata:', error)

    return {
      title: 'WishBloom - Digital Memory Book',
      description: 'A beautiful collection of memories and wishes.',
      robots: { index: false, follow: false },
    }
  }
}

/**
 * Dynamic route for viewing WishBlooms
 * Uses an explicitly allowlisted public DTO so zero emails, ownership metadata,
 * or account identifiers are ever serialized to recipient browsers.
 */
export default async function WishBloomPage({ params }: WishBloomPageProps) {
  const { id } = await params
  const idFilter = buildIdentifierFilter(id)

  if (!idFilter) {
    notFound()
  }

  await dbConnect()

  const wishbloom = await WishBloom.findOne({
    ...idFilter,
    isArchived: { $ne: true },
  }).lean()

  if (!wishbloom) {
    notFound()
  }

  // Increment view count (fire and forget)
  WishBloom.updateOne(
    { _id: wishbloom._id, isArchived: { $ne: true } },
    { $inc: { viewCount: 1 } }
  )
    .exec()
    .catch((err) => {
      console.error('Failed to increment view count:', err)
    })

  const serializedWishbloom = serializePublicWishBloom(wishbloom)

  return (
    <ErrorBoundary>
      <WishBloomView wishbloom={serializedWishbloom} />
    </ErrorBoundary>
  )
}
