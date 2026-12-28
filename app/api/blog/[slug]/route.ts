import { NextResponse } from 'next/server'
import dbConnect from '@/lib/mongodb'
import BlogPost from '@/models/BlogPost'
import { requireBlogAdmin } from '@/lib/blogAdmin'
import {
  isBlogPostPubliclyVisible,
  resolvePatchPublicationState,
} from '@/lib/blog-publication'

// GET — Fetch a single blog post by slug
// Public callers only receive live published articles; drafts and future scheduled
// articles return 404 unless requested by an authenticated blog admin.
export async function GET(
  _request: Request,
  { params }: { params: { slug: string } }
) {
  try {
    await dbConnect()
    const post = await BlogPost.findOne({ slug: params.slug }).lean().exec()

    if (!post) {
      return NextResponse.json(
        { error: 'Post not found' },
        { status: 404, headers: { 'Cache-Control': 'no-store' } }
      )
    }

    if (!isBlogPostPubliclyVisible(post, new Date())) {
      const session = await requireBlogAdmin()
      if (!session) {
        return NextResponse.json(
          { error: 'Post not found' },
          { status: 404, headers: { 'Cache-Control': 'no-store' } }
        )
      }
    }

    return NextResponse.json(
      { post: JSON.parse(JSON.stringify(post)) },
      { headers: { 'Cache-Control': 'no-store' } }
    )
  } catch (error) {
    console.error('Blog GET [slug] error:', error)
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500, headers: { 'Cache-Control': 'no-store' } }
    )
  }
}

// PATCH — Update a blog post (server-enforces original publication timestamp preservation)
export async function PATCH(
  request: Request,
  { params }: { params: { slug: string } }
) {
  const session = await requireBlogAdmin()
  if (!session) {
    return NextResponse.json(
      { error: 'Unauthorized' },
      { status: 401, headers: { 'Cache-Control': 'no-store' } }
    )
  }

  try {
    await dbConnect()
    const existing = await BlogPost.findOne({ slug: params.slug }).lean().exec()
    if (!existing) {
      return NextResponse.json(
        { error: 'Post not found' },
        { status: 404, headers: { 'Cache-Control': 'no-store' } }
      )
    }

    const body = (await request.json()) as Record<string, unknown>
    const updates: Record<string, unknown> = {}
    const allowedKeys = [
      'title',
      'slug',
      'description',
      'content',
      'coverImage',
      'tier',
      'readTime',
      'keywords',
      'faqSchema',
    ] as const
    for (const key of allowedKeys) {
      if (Object.prototype.hasOwnProperty.call(body, key)) {
        updates[key] = body[key]
      }
    }

    if (
      Object.prototype.hasOwnProperty.call(body, 'published') &&
      typeof body.published !== 'boolean'
    ) {
      return NextResponse.json(
        { error: 'Invalid published flag' },
        { status: 422, headers: { 'Cache-Control': 'no-store' } }
      )
    }

    const pubState = resolvePatchPublicationState({
      existing,
      requestedPublished:
        Object.prototype.hasOwnProperty.call(body, 'published')
          ? (body.published as boolean)
          : undefined,
      requestedPublishedAt: body.publishedAt,
      hasPublishedAtField: Object.prototype.hasOwnProperty.call(body, 'publishedAt'),
      now: new Date(),
    })
    if (!pubState.ok) {
      return NextResponse.json(
        { error: pubState.error },
        { status: 422, headers: { 'Cache-Control': 'no-store' } }
      )
    }

    updates.published = pubState.published
    updates.publishedAt = pubState.publishedAt

    const post = await BlogPost.findOneAndUpdate(
      { slug: params.slug },
      { $set: updates },
      { new: true, runValidators: true }
    )
      .lean()
      .exec()

    if (!post) {
      return NextResponse.json(
        { error: 'Post not found' },
        { status: 404, headers: { 'Cache-Control': 'no-store' } }
      )
    }

    return NextResponse.json(
      { post: JSON.parse(JSON.stringify(post)) },
      { headers: { 'Cache-Control': 'no-store' } }
    )
  } catch (error) {
    console.error('Blog PATCH error:', error)
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500, headers: { 'Cache-Control': 'no-store' } }
    )
  }
}

// DELETE — Delete a blog post
export async function DELETE(
  _request: Request,
  { params }: { params: { slug: string } }
) {
  const session = await requireBlogAdmin()
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  try {
    await dbConnect()
    const post = await BlogPost.findOneAndDelete({ slug: params.slug }).exec()

    if (!post) {
      return NextResponse.json({ error: 'Post not found' }, { status: 404 })
    }

    return NextResponse.json({ message: 'Post deleted successfully' })
  } catch (error) {
    console.error('Blog DELETE error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
