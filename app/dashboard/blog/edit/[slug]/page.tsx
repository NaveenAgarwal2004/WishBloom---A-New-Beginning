import { redirect, notFound } from 'next/navigation'
import dbConnect from '@/lib/mongodb'
import BlogPost from '@/models/BlogPost'
import { authorizeBlogAdmin } from '@/lib/blogAdmin'
import BlogEditorForm from '@/components/blog/BlogEditorForm'

export const dynamic = 'force-dynamic'
export const revalidate = 0

export default async function EditBlogPostPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params
  const authResult = await authorizeBlogAdmin()
  if (!authResult.authorized) {
    if (authResult.status === 503) {
      redirect('/dashboard')
    }
    if (authResult.status === 401) {
      redirect(`/api/auth/signin?callbackUrl=/dashboard/blog/edit/${encodeURIComponent(slug)}`)
    }
    redirect('/dashboard')
  }

  await dbConnect()
  const post = await BlogPost.findOne({ slug }).select('-author.email').lean().exec()

  if (!post) {
    notFound()
  }

  const serialized = JSON.parse(JSON.stringify(post))

  return <BlogEditorForm mode="edit" initialData={serialized} />
}
