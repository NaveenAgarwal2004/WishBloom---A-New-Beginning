import { MetadataRoute } from 'next'

export default function robots(): MetadataRoute.Robots {
  // Use production URL to prevent Vercel preview domains from leaking into SEO
  const baseUrl = 'https://wishblooms.in'

  return {
    rules: [
      {
        userAgent: '*',
        allow: ['/', '/_next/image'],
        disallow: ['/api/', '/admin/', '/_next/static/', '/_next/webpack-hmr'],
      },
    ],
    sitemap: `${baseUrl}/sitemap.xml`,
  }
}