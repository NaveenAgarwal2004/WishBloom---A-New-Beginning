import { z } from '@/lib/zod'
import { revalidatePath } from 'next/cache'
import dbConnect from '@/lib/mongodb'
import BlogPost from '@/models/BlogPost'
import { authorizeBlogAdmin } from '@/lib/blogAdmin'
import { jsonNoStore, verifySameOrigin } from '@/lib/http-security'
import {
  isBlogPostPubliclyVisible,
  parseStrictTimestampWithZone,
  resolvePatchPublicationState,
} from '@/lib/blog-publication'

const BLOG_SLUG_REGEX = /^[a-z0-9-]+$/i

const PatchBlogPostSchema = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    slug: z.string().trim().min(1).max(160).regex(BLOG_SLUG_REGEX).optional(),
    description: z.string().trim().min(1).max(600).optional(),
    content: z.string().min(1).optional(),
    coverImage: z.string().url().optional().or(z.literal('')),
    published: z.boolean().optional(),
    publishedAt: z.string().nullable().optional(),
    expectedUpdatedAt: z.string().optional(),
    tier: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
    readTime: z.string().trim().max(50).optional(),
    keywords: z.array(z.string().trim().max(80)).max(30).optional(),
    faqSchema: z.record(z.string(), z.unknown()).nullable().optional(),
  })
  .strict()
  .refine((data) => Object.keys(data).some((key) => key !== 'expectedUpdatedAt'), {
    message: 'At least one editable field is required',
  })

// GET — Fetch a single blog post by slug (unpublished/scheduled posts require admin auth)
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ slug: string }> }
) {
  try {
    const { slug } = await params
    if (!slug || !BLOG_SLUG_REGEX.test(slug)) {
      return jsonNoStore({ error: 'Invalid post slug' }, { status: 400 })
    }

    await dbConnect()
    const post = await BlogPost.findOne({ slug })
      .select('-author.email')
      .lean()
      .exec()

    if (!post) {
      return jsonNoStore({ error: 'Post not found' }, { status: 404 })
    }

    if (!isBlogPostPubliclyVisible(post, new Date())) {
      const authResult = await authorizeBlogAdmin()
      if (!authResult.authorized) {
        return jsonNoStore({ error: 'Post not found' }, { status: 404, varyAuth: true })
      }
      return jsonNoStore({ post: JSON.parse(JSON.stringify(post)) }, { status: 200, varyAuth: true })
    }

    return jsonNoStore({ post: JSON.parse(JSON.stringify(post)) }, { status: 200 })
  } catch (error) {
    console.error('Blog GET [slug] error:', error)
    return jsonNoStore({ error: 'Internal server error' }, { status: 500 })
  }
}

// PATCH — Update allowlisted blog post fields with server-enforced publication date integrity
// and optimistic concurrency protection.
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ slug: string }> }
) {
  const originCheck = verifySameOrigin(request)
  if (!originCheck.ok) {
    return jsonNoStore({ error: 'Forbidden' }, { status: 403 })
  }

  const authResult = await authorizeBlogAdmin()
  if (!authResult.authorized) {
    return jsonNoStore(
      {
        error:
          authResult.status === 503
            ? 'Session verification unavailable'
            : authResult.status === 401
              ? 'Unauthorized'
              : 'Forbidden',
      },
      { status: authResult.status, varyAuth: true }
    )
  }

  try {
    const { slug } = await params
    if (!slug || !BLOG_SLUG_REGEX.test(slug)) {
      return jsonNoStore({ error: 'Invalid post slug' }, { status: 400, varyAuth: true })
    }

    let rawBody: unknown
    try {
      rawBody = await request.json()
    } catch {
      return jsonNoStore({ error: 'Invalid JSON request body' }, { status: 400, varyAuth: true })
    }

    const validation = PatchBlogPostSchema.safeParse(rawBody)
    if (!validation.success) {
      const hasUnrecognized = validation.error.issues.some(
        (issue) => issue.code === 'unrecognized_keys'
      )
      return jsonNoStore(
        {
          error: hasUnrecognized ? 'Unsupported fields in request' : 'Validation failed',
          details: validation.error.flatten().fieldErrors,
        },
        { status: hasUnrecognized ? 400 : 422, varyAuth: true }
      )
    }

    const parsed = validation.data
    let expectedUpdatedAt: Date | null = null
    if (parsed.expectedUpdatedAt !== undefined) {
      expectedUpdatedAt = parseStrictTimestampWithZone(parsed.expectedUpdatedAt)
      if (!expectedUpdatedAt) {
        return jsonNoStore(
          { error: 'Invalid expectedUpdatedAt timestamp.' },
          { status: 422, varyAuth: true }
        )
      }
    }

    await dbConnect()
    const existing = await BlogPost.findOne({ slug }).lean().exec()
    if (!existing) {
      return jsonNoStore({ error: 'Post not found' }, { status: 404, varyAuth: true })
    }

    if (
      expectedUpdatedAt &&
      existing.updatedAt &&
      new Date(existing.updatedAt).getTime() !== expectedUpdatedAt.getTime()
    ) {
      return jsonNoStore(
        {
          code: 'BLOG_EDIT_CONFLICT',
          error:
            'This article was updated by another session. Reload the editor before saving your changes.',
        },
        { status: 409, varyAuth: true }
      )
    }

    const updates: Record<string, unknown> = {}
    if (parsed.title !== undefined) updates.title = parsed.title
    if (parsed.slug !== undefined) updates.slug = parsed.slug
    if (parsed.description !== undefined) updates.description = parsed.description
    if (parsed.content !== undefined) updates.content = parsed.content
    if (parsed.coverImage !== undefined) updates.coverImage = parsed.coverImage
    if (parsed.tier !== undefined) updates.tier = parsed.tier
    if (parsed.readTime !== undefined) updates.readTime = parsed.readTime
    if (parsed.keywords !== undefined) updates.keywords = parsed.keywords
    if (parsed.faqSchema !== undefined) updates.faqSchema = parsed.faqSchema

    const pubState = resolvePatchPublicationState({
      existing,
      requestedPublished: parsed.published,
      requestedPublishedAt: parsed.publishedAt,
      hasPublishedAtField: Object.prototype.hasOwnProperty.call(rawBody, 'publishedAt'),
      now: new Date(),
    })
    if (!pubState.ok) {
      return jsonNoStore({ error: pubState.error }, { status: 422, varyAuth: true })
    }

    updates.published = pubState.published
    updates.publishedAt = pubState.publishedAt

    const concurrencyFilter: Record<string, unknown> = { slug }
    if (expectedUpdatedAt) {
      concurrencyFilter.updatedAt = expectedUpdatedAt
    } else if (existing.updatedAt) {
      concurrencyFilter.updatedAt = existing.updatedAt
    }

    const post = await BlogPost.findOneAndUpdate(
      concurrencyFilter,
      { $set: updates },
      { returnDocument: 'after', runValidators: true }
    )
      .select('-author.email')
      .lean()
      .exec()

    if (!post) {
      const stillExists = await BlogPost.exists({ slug })
      if (stillExists) {
        return jsonNoStore(
          {
            code: 'BLOG_EDIT_CONFLICT',
            error:
              'This article was updated concurrently by another session. Reload before saving.',
          },
          { status: 409, varyAuth: true }
        )
      }
      return jsonNoStore({ error: 'Post not found' }, { status: 404, varyAuth: true })
    }

    revalidatePath('/blog')
    revalidatePath(`/blog/${slug}`)
    if (post.slug !== slug) {
      revalidatePath(`/blog/${post.slug}`)
    }
    revalidatePath('/sitemap.xml')

    return jsonNoStore({ post: JSON.parse(JSON.stringify(post)) }, { status: 200, varyAuth: true })
  } catch (error) {
    console.error('Blog PATCH error:', error)
    return jsonNoStore({ error: 'Internal server error' }, { status: 500, varyAuth: true })
  }
}

// DELETE — Delete a blog post
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ slug: string }> }
) {
  const originCheck = verifySameOrigin(request)
  if (!originCheck.ok) {
    return jsonNoStore({ error: 'Forbidden' }, { status: 403 })
  }

  const authResult = await authorizeBlogAdmin()
  if (!authResult.authorized) {
    return jsonNoStore(
      {
        error:
          authResult.status === 503
            ? 'Session verification unavailable'
            : authResult.status === 401
              ? 'Unauthorized'
              : 'Forbidden',
      },
      { status: authResult.status, varyAuth: true }
    )
  }

  try {
    const { slug } = await params
    if (!slug || !BLOG_SLUG_REGEX.test(slug)) {
      return jsonNoStore({ error: 'Invalid post slug' }, { status: 400, varyAuth: true })
    }

    await dbConnect()
    const post = await BlogPost.findOneAndDelete({ slug }).exec()

    if (!post) {
      return jsonNoStore({ error: 'Post not found' }, { status: 404, varyAuth: true })
    }

    revalidatePath('/blog')
    revalidatePath(`/blog/${slug}`)
    revalidatePath('/sitemap.xml')

    return jsonNoStore(
      { message: 'Post deleted successfully' },
      { status: 200, varyAuth: true }
    )
  } catch (error) {
    console.error('Blog DELETE error:', error)
    return jsonNoStore({ error: 'Internal server error' }, { status: 500, varyAuth: true })
  }
}
