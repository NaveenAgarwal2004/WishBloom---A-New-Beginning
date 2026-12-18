import { redirect } from 'next/navigation'
import { authorizeBlogAdmin } from '@/lib/blogAdmin'
import BlogEditorForm from '@/components/blog/BlogEditorForm'

export const dynamic = 'force-dynamic'
export const revalidate = 0

export default async function NewBlogPostPage() {
  const authResult = await authorizeBlogAdmin()
  if (!authResult.authorized) {
    if (authResult.status === 503) {
      redirect('/dashboard')
    }
    if (authResult.status === 401) {
      redirect('/api/auth/signin?callbackUrl=/dashboard/blog/new')
    }
    redirect('/dashboard')
  }

  return <BlogEditorForm mode="create" />
}
