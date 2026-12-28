import { NextResponse } from 'next/server'
import dbConnect from '@/lib/mongodb'
import BlogPost from '@/models/BlogPost'
import { requireBlogAdmin } from '@/lib/blogAdmin'
import {
  getPublicBlogFilter,
  sortPostsByEffectivePublishedDate,
} from '@/lib/blog-publication'

// GET — List blog posts
// Admin sees all (drafts + published). Public sees published only.
export async function GET(request: Request) {
  try {
    await dbConnect()

    const { searchParams } = new URL(request.url)
    const adminView = searchParams.get('admin') === 'true'

    let query = {}

    if (adminView) {
      const session = await requireBlogAdmin()
      if (!session) {
        return NextResponse.json(
          { error: 'Unauthorized' },
          { status: 401, headers: { 'Cache-Control': 'no-store' } }
        )
      }
      // Admin sees everything
    } else {
      // Public only sees published posts whose scheduled time has arrived
      query = getPublicBlogFilter(new Date())
    }

    const rawPosts = await BlogPost.find(query)
      .sort({ publishedAt: -1, createdAt: -1 })
      .select('-content') // Don't send full content for list view
      .lean()
      .exec()

    const posts = adminView
      ? rawPosts
      : sortPostsByEffectivePublishedDate(rawPosts as Array<{ publishedAt?: Date | null; createdAt?: Date }>)

    return NextResponse.json(
      { posts: JSON.parse(JSON.stringify(posts)) },
      { headers: { 'Cache-Control': 'no-store' } }
    )
  } catch (error) {
    console.error('Blog GET error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

// POST — Create a new blog post
export async function POST(request: Request) {
  const session = await requireBlogAdmin()
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  try {
    await dbConnect()
    const body = await request.json()

    const { title, slug, description, content, published, publishedAt, tier, readTime, keywords, faqSchema } = body

    if (!title || !slug || !description || !content) {
      return NextResponse.json(
        { error: 'Missing required fields: title, slug, description, content' },
        { status: 422 }
      )
    }

    // Check for duplicate slug
    const existing = await BlogPost.findOne({ slug })
    if (existing) {
      return NextResponse.json({ error: 'A post with this slug already exists' }, { status: 409 })
    }

    const isPublished = Boolean(published)
    let resolvedPublishedAt: Date | null = null
    if (publishedAt !== undefined && publishedAt !== null && publishedAt !== '') {
      const candidate = new Date(publishedAt)
      if (Number.isNaN(candidate.getTime())) {
        return NextResponse.json({ error: 'Invalid publishedAt timestamp' }, { status: 422 })
      }
      resolvedPublishedAt = candidate
    } else if (isPublished) {
      resolvedPublishedAt = new Date()
    }

    const post = await BlogPost.create({
      title,
      slug,
      description,
      content,
      published: isPublished,
      publishedAt: resolvedPublishedAt,
      tier: tier || 2,
      readTime: readTime || '3 min read',
      keywords: keywords || [],
      faqSchema: faqSchema || null,
      author: {
        name: session.user?.name || 'Naveen Agarwal',
        email: session.user?.email || '',
      },
    })

    return NextResponse.json(
      { post: JSON.parse(JSON.stringify(post)) },
      { status: 201, headers: { 'Cache-Control': 'no-store' } }
    )
  } catch (error) {
    console.error('Blog POST error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
