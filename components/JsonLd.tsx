import { safeJsonLdStringify } from '@/lib/safe-content'

export { safeJsonLdStringify }

interface JsonLdProps {
  data: Record<string, unknown> | Record<string, unknown>[]
}

/**
 * Server/Client helper component to safely inject JSON-LD structured data into page HTML.
 */
export default function JsonLd({ data }: JsonLdProps) {
  return (
    <script
      type="application/ld+json"
      dangerouslySetInnerHTML={{ __html: safeJsonLdStringify(data) }}
    />
  )
}
