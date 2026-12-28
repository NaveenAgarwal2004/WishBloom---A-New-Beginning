'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import dynamic from 'next/dynamic'
import Link from 'next/link'
import { ArrowLeft, Save, Eye, EyeOff, Plus, Trash2 } from 'lucide-react'
import {
  formatBlogDisplayDate,
  formatIstDateTimeInput,
  getEffectivePublishedDate,
  parseIstDateTimeInputToIso,
} from '@/lib/blog-publication'

// Lazy-load the heavy editor component
const BlogEditor = dynamic(() => import('@/components/blog/BlogEditor'), {
  ssr: false,
  loading: () => (
    <div className="bg-white/60 rounded-2xl border border-warmCream-200 p-8 text-center text-warmCream-500 min-h-[400px] flex items-center justify-center">
      Loading editor…
    </div>
  ),
})

interface FaqItem {
  question: string
  answer: string
}

interface BlogEditorFormProps {
  initialData?: {
    title: string
    slug: string
    description: string
    content: string
    published: boolean
    publishedAt?: Date | string | null
    createdAt?: Date | string | null
    updatedAt?: Date | string | null
    tier: number
    readTime: string
    faqSchema?: { mainEntity?: FaqItem[] } | null
    keywords?: string[]
  }
  mode: 'create' | 'edit'
}

function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\w\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .trim()
}

function formatDateTimeForInput(d?: Date | string | null): string {
  return formatIstDateTimeInput(d)
}

export default function BlogEditorForm({ initialData, mode }: BlogEditorFormProps) {
  const router = useRouter()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  const [title, setTitle] = useState(initialData?.title || '')
  const [slug, setSlug] = useState(initialData?.slug || '')
  const [description, setDescription] = useState(initialData?.description || '')
  const [content, setContent] = useState(initialData?.content || '<p>Start writing your blog post here…</p>')
  
  const [publishStatus, setPublishStatus] = useState<'draft' | 'published' | 'scheduled'>(() => {
    if (!initialData?.published) return 'draft'
    if (initialData?.publishedAt && new Date(initialData.publishedAt) > new Date()) return 'scheduled'
    return 'published'
  })
  const [initialScheduledInput] = useState(() => formatDateTimeForInput(initialData?.publishedAt))
  const [scheduledDate, setScheduledDate] = useState(initialScheduledInput)

  const [tier, setTier] = useState(initialData?.tier || 2)
  const [readTime, setReadTime] = useState(initialData?.readTime || '3 min read')
  const [faqItems, setFaqItems] = useState<FaqItem[]>(() => {
    const entities = initialData?.faqSchema?.mainEntity
    if (!entities || !Array.isArray(entities)) return []
    return (entities as Array<{ question?: string; name?: string; answer?: string; acceptedAnswer?: { text?: string } }>).map((e) => ({
      question: e.question || e.name || '',
      answer: e.answer || e.acceptedAnswer?.text || '',
    }))
  })
  const [keywords, setKeywords] = useState(initialData?.keywords?.join(', ') || '')

  const handleTitleChange = (value: string) => {
    setTitle(value)
    if (mode === 'create') {
      setSlug(slugify(value))
    }
  }

  const addFaqItem = () => {
    setFaqItems([...faqItems, { question: '', answer: '' }])
  }

  const removeFaqItem = (index: number) => {
    setFaqItems(faqItems.filter((_, i) => i !== index))
  }

  const updateFaqItem = (index: number, field: 'question' | 'answer', value: string) => {
    const updated = [...faqItems]
    updated[index][field] = value
    setFaqItems(updated)
  }

  const handleSave = async () => {
    if (!title || !slug || !description || !content) {
      setError('Title, slug, description, and content are required.')
      return
    }

    setSaving(true)
    setError('')

    try {
      let isPublished = false
      let pubDate: string | null = null

      const wasAlreadyLive =
        mode === 'edit' &&
        Boolean(initialData?.published) &&
        (!initialData?.publishedAt || new Date(initialData.publishedAt) <= new Date())

      if (publishStatus === 'published') {
        isPublished = true
        // Preserve original publication timestamp when editing a live article or
        // republishing an article with historical publication metadata.
        pubDate =
          mode === 'edit' && initialData?.publishedAt && new Date(initialData.publishedAt) <= new Date()
            ? new Date(initialData.publishedAt).toISOString()
            : wasAlreadyLive
            ? null
            : new Date().toISOString()
      } else if (publishStatus === 'scheduled') {
        // Preserve exact stored timestamp (including seconds/ms) when schedule input was not edited.
        if (
          mode === 'edit' &&
          initialData?.publishedAt &&
          scheduledDate === initialScheduledInput
        ) {
          isPublished = true
          pubDate = new Date(initialData.publishedAt).toISOString()
        } else {
          const isoUtc = parseIstDateTimeInputToIso(scheduledDate)
          if (!isoUtc) {
            setError('Please select a valid schedule date and time (IST, UTC+05:30).')
            setSaving(false)
            return
          }
          isPublished = true
          pubDate = isoUtc
        }
      } else {
        isPublished = false
        pubDate = wasAlreadyLive
          ? initialData?.publishedAt
            ? new Date(initialData.publishedAt).toISOString()
            : initialData?.createdAt
            ? new Date(initialData.createdAt).toISOString()
            : null
          : initialData?.publishedAt && new Date(initialData.publishedAt) <= new Date()
          ? new Date(initialData.publishedAt).toISOString()
          : null
      }

      // Build FAQ schema if items exist
      const faqSchema =
        faqItems.length > 0
          ? {
              '@context': 'https://schema.org',
              '@type': 'FAQPage',
              mainEntity: faqItems
                .filter((item) => item.question && item.answer)
                .map((item) => ({
                  '@type': 'Question',
                  name: item.question,
                  acceptedAnswer: {
                    '@type': 'Answer',
                    text: item.answer,
                  },
                })),
            }
          : null

      const keywordsArray = keywords
        .split(',')
        .map((k) => k.trim())
        .filter(Boolean)

      const body: Record<string, unknown> = {
        title,
        slug,
        description,
        content,
        published: isPublished,
        publishedAt: pubDate,
        tier,
        readTime,
        keywords: keywordsArray,
        faqSchema,
      }

      if (mode === 'edit' && initialData?.updatedAt) {
        body.expectedUpdatedAt = new Date(initialData.updatedAt).toISOString()
      }

      const url = mode === 'create' ? '/api/blog' : `/api/blog/${initialData?.slug}`
      const method = mode === 'create' ? 'POST' : 'PATCH'

      const res = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })

      const data = await res.json()

      if (!res.ok) {
        setError(data.error || 'Something went wrong')
        return
      }

      router.push('/dashboard/blog')
      router.refresh()
    } catch {
      setError('Network error. Please try again.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="min-h-screen bg-warmCream-50 py-8 px-4 sm:px-6 lg:px-8">
      <div className="max-w-4xl mx-auto">
        <Link
          href="/dashboard/blog"
          className="inline-flex items-center gap-2 text-body font-body text-warmCream-700 hover:text-sepiaInk transition-colors mb-8"
        >
          <ArrowLeft size={18} />
          <span>Back to Blog Manager</span>
        </Link>

        <h1 className="text-h2 font-heading font-bold text-sepiaInk mb-8">
          {mode === 'create' ? 'New Blog Post' : 'Edit Post'}
        </h1>

        {error && (
          <div className="bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded-xl mb-6 text-body font-body">
            {error}
          </div>
        )}

        <div className="space-y-6">
          {/* Title */}
          <div>
            <label className="block text-body-sm font-heading text-sepiaInk mb-2">Title</label>
            <input
              type="text"
              value={title}
              onChange={(e) => handleTitleChange(e.target.value)}
              placeholder="How to Make a Birthday Scrapbook Online"
              className="w-full px-4 py-3 bg-white/60 border border-warmCream-300 rounded-xl text-body font-body text-sepiaInk placeholder:text-warmCream-400 focus:outline-none focus:ring-2 focus:ring-fadedGold/50 focus:border-fadedGold transition-colors"
            />
          </div>

          {/* Slug */}
          <div>
            <label className="block text-body-sm font-heading text-sepiaInk mb-2">
              URL Slug
            </label>
            <div className="flex items-center gap-2">
              <span className="text-warmCream-500 text-body-sm font-mono">/blog/</span>
              <input
                type="text"
                value={slug}
                onChange={(e) => setSlug(e.target.value)}
                placeholder="how-to-make-a-birthday-scrapbook-online"
                className="flex-1 px-4 py-3 bg-white/60 border border-warmCream-300 rounded-xl text-body font-mono text-sepiaInk placeholder:text-warmCream-400 focus:outline-none focus:ring-2 focus:ring-fadedGold/50 focus:border-fadedGold transition-colors"
              />
            </div>
          </div>

          {/* Description */}
          <div>
            <label className="block text-body-sm font-heading text-sepiaInk mb-2">
              Meta Description
            </label>
            <textarea
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="SEO meta description for this post (150-160 characters ideal)"
              rows={3}
              className="w-full px-4 py-3 bg-white/60 border border-warmCream-300 rounded-xl text-body font-body text-sepiaInk placeholder:text-warmCream-400 focus:outline-none focus:ring-2 focus:ring-fadedGold/50 focus:border-fadedGold transition-colors resize-none"
            />
          </div>

          {/* Row: Tier + Read Time */}
          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="block text-body-sm font-heading text-sepiaInk mb-2">
                Keyword Tier
              </label>
              <select
                value={tier}
                onChange={(e) => setTier(Number(e.target.value))}
                className="w-full px-4 py-3 bg-white/60 border border-warmCream-300 rounded-xl text-body font-body text-sepiaInk focus:outline-none focus:ring-2 focus:ring-fadedGold/50 focus:border-fadedGold transition-colors"
              >
                <option value={1}>Tier 1 — Primary</option>
                <option value={2}>Tier 2 — Secondary</option>
                <option value={3}>Tier 3 — Long-tail</option>
              </select>
            </div>
            <div>
              <label className="block text-body-sm font-heading text-sepiaInk mb-2">
                Read Time
              </label>
              <input
                type="text"
                value={readTime}
                onChange={(e) => setReadTime(e.target.value)}
                placeholder="4 min read"
                className="w-full px-4 py-3 bg-white/60 border border-warmCream-300 rounded-xl text-body font-body text-sepiaInk placeholder:text-warmCream-400 focus:outline-none focus:ring-2 focus:ring-fadedGold/50 focus:border-fadedGold transition-colors"
              />
            </div>
          </div>

          {/* Keywords */}
          <div>
            <label className="block text-body-sm font-heading text-sepiaInk mb-2">
              SEO Keywords
            </label>
            <input
              type="text"
              value={keywords}
              onChange={(e) => setKeywords(e.target.value)}
              placeholder="birthday scrapbook, memory book, online gift (comma-separated)"
              className="w-full px-4 py-3 bg-white/60 border border-warmCream-300 rounded-xl text-body font-body text-sepiaInk placeholder:text-warmCream-400 focus:outline-none focus:ring-2 focus:ring-fadedGold/50 focus:border-fadedGold transition-colors"
            />
            <p className="mt-1 text-caption text-warmCream-500 font-mono">Comma-separated keywords for the meta tag</p>
          </div>

          {/* Rich Text Editor */}
          <div>
            <label className="block text-body-sm font-heading text-sepiaInk mb-2">
              Content
            </label>
            <BlogEditor content={content} onChange={setContent} />
          </div>

          {/* FAQ Schema Builder */}
          <div className="bg-white/40 rounded-2xl border border-warmCream-200 p-6">
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-h5 font-heading text-sepiaInk">
                FAQ Schema (for AEO / Rich Snippets)
              </h2>
              <button
                type="button"
                onClick={addFaqItem}
                className="inline-flex items-center gap-2 px-4 py-2 bg-mossGreen/10 text-mossGreen border border-mossGreen/30 rounded-full text-body-sm font-heading hover:bg-mossGreen/20 transition-colors"
              >
                <Plus size={16} />
                Add Q&A
              </button>
            </div>

            {faqItems.length === 0 && (
              <p className="text-warmCream-500 text-body-sm font-body italic">
                No FAQ items. Add Q&A pairs to generate FAQPage JSON-LD for rich snippets.
              </p>
            )}

            <div className="space-y-4">
              {faqItems.map((item, index) => (
                <div key={index} className="bg-white/60 rounded-xl border border-warmCream-200 p-4">
                  <div className="flex items-start justify-between gap-2 mb-3">
                    <span className="text-caption font-mono text-warmCream-500">
                      Q{index + 1}
                    </span>
                    <button
                      type="button"
                      onClick={() => removeFaqItem(index)}
                      className="text-warmCream-400 hover:text-red-500 transition-colors"
                    >
                      <Trash2 size={16} />
                    </button>
                  </div>
                  <input
                    type="text"
                    value={item.question}
                    onChange={(e) => updateFaqItem(index, 'question', e.target.value)}
                    placeholder="Question (e.g., What is WishBloom?)"
                    className="w-full px-3 py-2 bg-warmCream-50 border border-warmCream-200 rounded-lg text-body-sm font-body text-sepiaInk placeholder:text-warmCream-400 focus:outline-none focus:ring-1 focus:ring-fadedGold/50 mb-2"
                  />
                  <textarea
                    value={item.answer}
                    onChange={(e) => updateFaqItem(index, 'answer', e.target.value)}
                    placeholder="Answer (2-3 sentences, concise)"
                    rows={2}
                    className="w-full px-3 py-2 bg-warmCream-50 border border-warmCream-200 rounded-lg text-body-sm font-body text-sepiaInk placeholder:text-warmCream-400 focus:outline-none focus:ring-1 focus:ring-fadedGold/50 resize-none"
                  />
                </div>
              ))}
            </div>
          </div>

          {/* Publishing & Scheduling Status Control */}
          <div className="bg-white/60 rounded-2xl border border-warmCream-200 p-6 space-y-4">
            <label className="block text-body-sm font-heading text-sepiaInk">
              Publishing Options
            </label>
            
            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={() => setPublishStatus('draft')}
                className={`inline-flex items-center gap-2 px-5 py-2.5 rounded-full text-body-sm font-heading transition-all ${
                  publishStatus === 'draft'
                    ? 'bg-warmCream-200 text-sepiaInk font-bold border border-warmCream-400 shadow-sm'
                    : 'bg-white/60 text-warmCream-600 border border-warmCream-200 hover:bg-warmCream-100'
                }`}
              >
                <EyeOff size={16} />
                Draft
              </button>

              <button
                type="button"
                onClick={() => setPublishStatus('scheduled')}
                className={`inline-flex items-center gap-2 px-5 py-2.5 rounded-full text-body-sm font-heading transition-all ${
                  publishStatus === 'scheduled'
                    ? 'bg-amber-100 text-amber-900 font-bold border border-amber-300 shadow-sm'
                    : 'bg-white/60 text-warmCream-600 border border-warmCream-200 hover:bg-warmCream-100'
                }`}
              >
                📅 Schedule
              </button>

              <button
                type="button"
                onClick={() => setPublishStatus('published')}
                className={`inline-flex items-center gap-2 px-5 py-2.5 rounded-full text-body-sm font-heading transition-all ${
                  publishStatus === 'published'
                    ? 'bg-mossGreen/15 text-mossGreen font-bold border border-mossGreen/40 shadow-sm'
                    : 'bg-white/60 text-warmCream-600 border border-warmCream-200 hover:bg-warmCream-100'
                }`}
              >
                <Eye size={16} />
                Publish Immediately
              </button>
            </div>

            {/* DateTime picker when Scheduled is active */}
            {publishStatus === 'scheduled' && (
              <div className="pt-2 animate-fadeIn">
                <label className="block text-caption font-heading text-sepiaInk mb-1.5">
                  Schedule Date &amp; Time (IST, UTC+05:30)
                </label>
                <input
                  type="datetime-local"
                  value={scheduledDate}
                  onChange={(e) => setScheduledDate(e.target.value)}
                  className="px-4 py-2.5 bg-white border border-warmCream-300 rounded-xl text-body-sm font-mono text-sepiaInk focus:outline-none focus:ring-2 focus:ring-fadedGold/50"
                />
                {parseIstDateTimeInputToIso(scheduledDate) && (
                  <p className="mt-1 text-caption text-warmCream-600 font-mono">
                    Stored in UTC: {parseIstDateTimeInputToIso(scheduledDate)}
                  </p>
                )}
                <p className="mt-1 text-caption text-warmCream-500 font-mono">
                  The post will remain hidden from the public blog until this date and time arrives.
                </p>
              </div>
            )}

            {mode === 'edit' &&
              initialData?.published &&
              (!initialData.publishedAt || new Date(initialData.publishedAt) <= new Date()) && (
                <p className="text-caption text-warmCream-600 font-mono">
                  Original publication date preserved:{' '}
                  {formatBlogDisplayDate(
                    getEffectivePublishedDate({
                      publishedAt: initialData.publishedAt,
                      createdAt: initialData.createdAt,
                    })
                  )}
                </p>
              )}
          </div>

          {/* Actions */}
          <div className="flex items-center justify-end gap-4 pt-2">
            <button
              type="button"
              onClick={handleSave}
              disabled={saving}
              className="inline-flex items-center justify-center gap-2 px-8 py-3 bg-sepiaInk text-white rounded-full font-heading hover:bg-sepiaInk/90 transition-all shadow-soft disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <Save size={18} />
              {saving
                ? 'Saving…'
                : publishStatus === 'scheduled'
                ? 'Schedule Post'
                : publishStatus === 'published'
                ? 'Publish Post'
                : 'Save Draft'}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
