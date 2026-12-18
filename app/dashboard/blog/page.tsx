import { redirect } from 'next/navigation'
import dbConnect from '@/lib/mongodb'
import BlogPost from '@/models/BlogPost'
import { authorizeBlogAdmin } from '@/lib/blogAdmin'
import BlogPostList from '@/components/blog/BlogPostList'

export const dynamic = 'force-dynamic'
export const revalidate = 0

export default async function BlogManagerPage() {
  const authResult = await authorizeBlogAdmin()
  if (!authResult.authorized) {
    if (authResult.status === 503) {
      redirect('/dashboard')
    }
    if (authResult.status === 401) {
      redirect('/api/auth/signin?callbackUrl=/dashboard/blog')
    }
    redirect('/dashboard')
  }

  await dbConnect()
  const posts = await BlogPost.find()
    .sort({ createdAt: -1 })
    .select('-content -author.email')
    .lean()
    .exec()

  const serialized = JSON.parse(JSON.stringify(posts))

  return <BlogPostList posts={serialized} />
}
