import { z } from '@/lib/zod'
import dbConnect from '@/lib/mongodb'
import BlogPost from '@/models/BlogPost'
import { authorizeBlogAdmin } from '@/lib/blogAdmin'
import { jsonNoStore, verifySameOrigin } from '@/lib/http-security'

const CreateBlogPostSchema = z.object({
  title: z.string().trim().min(1).max(200),
  slug: z
    .string()
    .trim()
    .min(1)
    .max(160)
    .regex(/^[a-z0-9-]+$/i, 'Invalid blog slug format'),
  description: z.string().trim().min(1).max(600),
  content: z.string().min(1),
  coverImage: z.string().url().optional().or(z.literal('')),
  published: z.boolean().optional(),
  publishedAt: z.string().nullable().optional(),
  tier: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
  readTime: z.string().trim().max(50).optional(),
  keywords: z.array(z.string().trim().max(80)).max(30).optional(),
  faqSchema: z.record(z.string(), z.unknown()).nullable().optional(),
})

// GET — List blog posts
// Admin sees all (drafts + published). Public sees published only.
export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url)
    const adminView = searchParams.get('admin') === 'true'

    let query = {}

    if (adminView) {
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
    } else {
      const now = new Date()
      query = {
        published: true,
        $or: [
          { publishedAt: { $exists: false } },
          { publishedAt: null },
          { publishedAt: { $lte: now } },
        ],
      }
    }

    await dbConnect()

    const posts = await BlogPost.find(query)
      .sort({ createdAt: -1 })
      .select('-content -author.email')
      .lean()
      .exec()

    const payload = { posts: JSON.parse(JSON.stringify(posts)) }
    if (adminView) {
      return jsonNoStore(payload, { status: 200, varyAuth: true })
    }
    return jsonNoStore(payload, { status: 200 })
  } catch (error) {
    console.error('Blog GET error:', error)
    return jsonNoStore({ error: 'Internal server error' }, { status: 500, varyAuth: true })
  }
}

// POST — Create a new blog post
export async function POST(request: Request) {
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
    let rawBody: unknown
    try {
      rawBody = await request.json()
    } catch {
      return jsonNoStore({ error: 'Invalid JSON request body' }, { status: 400, varyAuth: true })
    }

    const validation = CreateBlogPostSchema.safeParse(rawBody)
    if (!validation.success) {
      return jsonNoStore(
        {
          error: 'Missing or invalid required fields: title, slug, description, content',
          details: validation.error.flatten().fieldErrors,
        },
        { status: 422, varyAuth: true }
      )
    }

    const {
      title,
      slug,
      description,
      content,
      coverImage,
      published,
      publishedAt,
      tier,
      readTime,
      keywords,
      faqSchema,
    } = validation.data

    await dbConnect()

    const existing = await BlogPost.findOne({ slug }).lean()
    if (existing) {
      return jsonNoStore(
        { error: 'A post with this slug already exists' },
        { status: 409, varyAuth: true }
      )
    }

    const post = await BlogPost.create({
      title,
      slug,
      description,
      content,
      ...(coverImage ? { coverImage } : {}),
      published: published || false,
      publishedAt: publishedAt ? new Date(publishedAt) : null,
      tier: tier || 2,
      readTime: readTime || '3 min read',
      keywords: keywords || [],
      ...(faqSchema ? { faqSchema } : {}),
      author: {
        name: authResult.owner.name || 'WishBloom Editor',
        email: authResult.owner.email || 'editorial@wishblooms.in',
      },
    })

    const safePost = JSON.parse(JSON.stringify(post)) as Record<string, unknown>
    if (safePost.author && typeof safePost.author === 'object') {
      delete (safePost.author as Record<string, unknown>).email
    }

    return jsonNoStore({ post: safePost }, { status: 201, varyAuth: true })
  } catch (error) {
    console.error('Blog POST error:', error)
    return jsonNoStore({ error: 'Internal server error' }, { status: 500, varyAuth: true })
  }
}
