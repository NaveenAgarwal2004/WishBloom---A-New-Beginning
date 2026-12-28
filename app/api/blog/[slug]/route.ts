import { z } from '@/lib/zod'
import dbConnect from '@/lib/mongodb'
import BlogPost from '@/models/BlogPost'
import { authorizeBlogAdmin } from '@/lib/blogAdmin'
import { jsonNoStore, verifySameOrigin } from '@/lib/http-security'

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
    tier: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
    readTime: z.string().trim().max(50).optional(),
    keywords: z.array(z.string().trim().max(80)).max(30).optional(),
    faqSchema: z.record(z.string(), z.unknown()).nullable().optional(),
  })
  .strict()
  .refine((data) => Object.keys(data).length > 0, {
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

    const isScheduledFuture =
      post.publishedAt !== null &&
      post.publishedAt !== undefined &&
      new Date(post.publishedAt) > new Date()

    if (!post.published || isScheduledFuture) {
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

// PATCH — Update allowlisted blog post fields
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

    const updates: Record<string, unknown> = {}
    const parsed = validation.data
    if (parsed.title !== undefined) updates.title = parsed.title
    if (parsed.slug !== undefined) updates.slug = parsed.slug
    if (parsed.description !== undefined) updates.description = parsed.description
    if (parsed.content !== undefined) updates.content = parsed.content
    if (parsed.coverImage !== undefined) updates.coverImage = parsed.coverImage
    if (parsed.published !== undefined) updates.published = parsed.published
    if (parsed.publishedAt !== undefined) {
      updates.publishedAt = parsed.publishedAt ? new Date(parsed.publishedAt) : null
    }
    if (parsed.tier !== undefined) updates.tier = parsed.tier
    if (parsed.readTime !== undefined) updates.readTime = parsed.readTime
    if (parsed.keywords !== undefined) updates.keywords = parsed.keywords
    if (parsed.faqSchema !== undefined) updates.faqSchema = parsed.faqSchema

    await dbConnect()

    const post = await BlogPost.findOneAndUpdate(
      { slug },
      { $set: updates },
      { returnDocument: 'after', runValidators: true }
    )
      .select('-author.email')
      .lean()
      .exec()

    if (!post) {
      return jsonNoStore({ error: 'Post not found' }, { status: 404, varyAuth: true })
    }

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

    return jsonNoStore(
      { message: 'Post deleted successfully' },
      { status: 200, varyAuth: true }
    )
  } catch (error) {
    console.error('Blog DELETE error:', error)
    return jsonNoStore({ error: 'Internal server error' }, { status: 500, varyAuth: true })
  }
}
