/**
 * 🌸 WishBloom Production Configuration
 * Combines security hardening, performance optimization, and production best practices
 * Security & DevOps Hardening - COMPLETE
 * PWA & Reliability - Implementation
 * 
 * @type {import('next').NextConfig}
 */

// Import bundle analyzer for production analysis
import bundleAnalyzer from '@next/bundle-analyzer'
// Import PWA plugin for progressive web app features (App Router compatible)
import withPWAInit from '@ducanh2912/next-pwa'

const withBundleAnalyzer = bundleAnalyzer({
  enabled: process.env.ANALYZE === 'true',
})

// ✅ PWA Configuration (App Router compatible)
const withPWA = withPWAInit({
  dest: 'public',
  disable: process.env.NODE_ENV === 'development',
  register: false,
  reloadOnOnline: false,
  skipWaiting: true,
  cacheStartUrl: false,
  fallbacks: {
    document: '/offline.html',
  },
  // Exclude heavy media, duplicate public fonts, large social images, and large icons from install-time precaching
  publicExcludes: [
    '!noprecache/**/*',
    '!audio/**/*',
    '!fonts/**/*',
    '!og-image.png',
    '!wishbloom-logo-transparent.png',
    '!wishbloom-logo.webp',
    '!icons/icon.png',
    '!icons/icon-384x384.png',
    '!icons/icon-512x512.png',
    '!llms.txt',
  ],
  // Workbox configuration: strictly avoid caching user-specific API/RSC/dashboard/media responses
  // and exclude heavy/deferred route chunks from install-time precaching (cached at runtime as visited)
  workboxOptions: {
    cleanupOutdatedCaches: true,
    maximumFileSizeToCacheInBytes: 200000,
    // Allowlist only the standalone offline HTML shell, manifest, worker, and small icons.
    // Using static /offline.html avoids Next.js App Router RSC path-mismatch errors when
    // served offline for arbitrary routes, and avoids precaching heavy JS/CSS chunks.
    manifestTransforms: [
      async (manifestEntries) => {
        const keep = manifestEntries.filter((entry) => {
          const url = entry.url
          if (url === '/offline.html' || url === '/manifest.json') return true
          if (/^\/worker-[A-Za-z0-9_-]+\.js$/.test(url)) return true
          if (/^\/icons\/icon-(?:72x72|96x96|128x128|144x144|152x152|192x192)\.png$/.test(url)) return true
          return false
        })
        return { manifest: keep, warnings: [] }
      },
    ],
    runtimeCaching: [
      {
        urlPattern: /\/api\/.*$/i,
        handler: 'NetworkOnly'
      },
      {
        urlPattern: /\/dashboard(?:\/.*)?$/i,
        handler: 'NetworkOnly'
      },
      {
        urlPattern: /\/auth\/.*$/i,
        handler: 'NetworkOnly'
      },
      {
        urlPattern: /\/_next\/data\/.*$/i,
        handler: 'NetworkOnly'
      },
      {
        urlPattern: /\/_next\/image\?.*$/i,
        handler: 'NetworkOnly'
      },
      {
        urlPattern: /^https:\/\/res\.cloudinary\.com\/.*/i,
        handler: 'NetworkOnly'
      },
      {
        urlPattern: ({ request, url }) =>
          request.mode === 'navigate' &&
          url.origin === self.location.origin &&
          !/^\/(?:api|dashboard|auth|_next)(?:\/|$)/i.test(url.pathname),
        handler: 'NetworkOnly',
        options: {
          cacheName: 'navigation-network-only',
          plugins: [
            {
              handlerDidError: async ({ request }) =>
                typeof self !== 'undefined' && typeof self.fallback === 'function'
                  ? self.fallback(request)
                  : Response.error(),
            },
          ],
        },
      },
      {
        urlPattern: /^https:\/\/fonts\.(?:gstatic|googleapis)\.com\/.*/i,
        handler: 'CacheFirst',
        options: {
          cacheName: 'google-fonts',
          expiration: {
            maxEntries: 4,
            maxAgeSeconds: 365 * 24 * 60 * 60 // 1 year
          }
        }
      },
      {
        urlPattern: /\.(?:eot|otf|ttc|ttf|woff|woff2|font.css)$/i,
        handler: 'StaleWhileRevalidate',
        options: {
          cacheName: 'static-font-assets',
          expiration: {
            maxEntries: 4,
            maxAgeSeconds: 7 * 24 * 60 * 60 // 7 days
          }
        }
      },
      {
        urlPattern: /\.(?:jpg|jpeg|gif|png|svg|ico|webp)$/i,
        handler: 'StaleWhileRevalidate',
        options: {
          cacheName: 'static-image-assets',
          expiration: {
            maxEntries: 64,
            maxAgeSeconds: 24 * 60 * 60 // 24 hours
          }
        }
      },
      {
        urlPattern: /\.(?:mp3|wav|ogg)$/i,
        handler: 'CacheFirst',
        options: {
          rangeRequests: true,
          cacheName: 'static-audio-assets',
          expiration: {
            maxEntries: 32,
            maxAgeSeconds: 24 * 60 * 60 // 24 hours
          }
        }
      },
      {
        urlPattern: /\.(?:js)$/i,
        handler: 'StaleWhileRevalidate',
        options: {
          cacheName: 'static-js-assets',
          expiration: {
            maxEntries: 32,
            maxAgeSeconds: 24 * 60 * 60 // 24 hours
          }
        }
      },
      {
        urlPattern: /\.(?:css|less)$/i,
        handler: 'StaleWhileRevalidate',
        options: {
          cacheName: 'static-style-assets',
          expiration: {
            maxEntries: 32,
            maxAgeSeconds: 24 * 60 * 60 // 24 hours
          }
        }
      }
    ]
  }
})

/**
 * Content Security Policy for WishBloom
 * ✅ Part 8: Protects against XSS, clickjacking, and code injection attacks
 */
const isProdBuild = process.env.NODE_ENV === 'production'

const cspHeader = `
  default-src 'self';
  script-src 'self' ${isProdBuild ? '' : "'unsafe-eval' "}'unsafe-inline' https://va.vercel-scripts.com https://vercel.live https://assets.vercel.com https://cdnjs.cloudflare.com;
  style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://vercel.live https://assets.vercel.com;
  img-src 'self' data: https: blob:;
  font-src 'self' data: https://fonts.gstatic.com https://cdn.jsdelivr.net https://vercel.live https://assets.vercel.com;
  media-src 'self' data: blob: https://res.cloudinary.com https://*.cloudinary.com;
  connect-src 'self' data: blob: https://va.vercel-scripts.com https://vercel.live https://assets.vercel.com https://*.mongodb.net https://*.cloudinary.com https://*.upstash.io https://fonts.gstatic.com https://fonts.googleapis.com https://cdn.jsdelivr.net;
  frame-src 'self' https://vercel.live https://assets.vercel.com;
  object-src 'none';
  base-uri 'self';
  form-action 'self';
  frame-ancestors 'none';
  upgrade-insecure-requests;
`
  .replace(/\s{2,}/g, ' ')
  .trim()

const nextConfig = {
  reactStrictMode: true,

  // ✅ ESLint flat config support - Disable during builds, run separately via npm run lint
  eslint: {
    ignoreDuringBuilds: true, // Use standalone 'npm run lint' instead to avoid ESLint 9 compatibility issues with Next.js build
  },

  // ✅ Image optimization for performance
  images: {
    remotePatterns: [
      {
        protocol: 'https',
        hostname: 'res.cloudinary.com',
      },
      {
        protocol: 'https',
        hostname: 'images.unsplash.com',
      },
    ],
    formats: ['image/avif', 'image/webp'], // Modern formats first
    
    // Mobile-first responsive image sizes
    deviceSizes: [640, 750, 828, 1080, 1200, 1920],
    imageSizes: [16, 32, 48, 64, 96, 128, 256, 384],
    
    // Lazy loading and caching
    minimumCacheTTL: 60,
    
    // SVG security
    dangerouslyAllowSVG: true,
    contentDispositionType: 'attachment',
    contentSecurityPolicy: "default-src 'self'; script-src 'none'; sandbox;",
  },

  // ✅ Server external packages (graduated from experimental in Next.js 15)
  serverExternalPackages: ['mongodb', 'mongoose'],

  // ✅ Experimental features for better performance
  experimental: {
    optimizeCss: true, // Optimize CSS in production
  },

  // ✅ Compiler optimizations
  compiler: {
    removeConsole: process.env.NODE_ENV === 'production' ? {
      exclude: ['error', 'warn'], // Keep error and warn logs
    } : false,
  },

  // ✅ Optimized webpack configuration
  webpack(config, { dev }) {
    if (dev) {
      config.watchOptions = {
        poll: 2000,
        aggregateTimeout: 300,
        ignored: ['**/node_modules', '**/.git', '**/.next'],
      }
    }

    return config
  },

  // ✅ On-demand entry optimization
  onDemandEntries: {
    maxInactiveAge: 25000,
    pagesBufferLength: 2,
  },

  // ✅ Part 8: Comprehensive Security Headers + Performance Headers
  async headers() {
    const allowedOrigins = (process.env.ALLOWED_ORIGINS || 'http://localhost:3000')
      .split(',')
      .map(origin => origin.trim())

    return [
      // Prevent HTTP / CDN / browser reuse of private dashboard & auth responses
      {
        source: '/dashboard/:path*',
        headers: [
          {
            key: 'Cache-Control',
            value: 'private, no-store, no-cache, must-revalidate, max-age=0',
          },
          {
            key: 'Pragma',
            value: 'no-cache',
          },
          {
            key: 'Vary',
            value: 'Cookie, Authorization',
          },
        ],
      },
      {
        source: '/auth/:path*',
        headers: [
          {
            key: 'Cache-Control',
            value: 'private, no-store, no-cache, must-revalidate, max-age=0',
          },
          {
            key: 'Pragma',
            value: 'no-cache',
          },
          {
            key: 'Vary',
            value: 'Cookie, Authorization',
          },
        ],
      },
      // API CORS headers
      {
        source: '/api/:path*',
        headers: [
          {
            key: 'Access-Control-Allow-Origin',
            value: allowedOrigins[0],
          },
          {
            key: 'Access-Control-Allow-Methods',
            value: 'GET, POST, PATCH, DELETE, OPTIONS',
          },
          {
            key: 'Access-Control-Allow-Headers',
            value: 'Content-Type, Authorization',
          },
          {
            key: 'Access-Control-Allow-Credentials',
            value: 'true',
          },
        ],
      },
      // Font caching optimization
      {
        source: '/fonts/:path*',
        headers: [
          {
            key: 'Cache-Control',
            value: 'public, max-age=31536000, immutable',
          },
          {
            key: 'Access-Control-Allow-Origin',
            value: '*',
          },
        ],
      },
      // Global security and performance headers
      {
        source: '/:path*',
        headers: [
          {
            key: 'Content-Security-Policy',
            value: cspHeader,
          },
          {
            key: 'X-DNS-Prefetch-Control',
            value: 'on',
          },
          {
            key: 'Strict-Transport-Security',
            value: 'max-age=63072000; includeSubDomains; preload',
          },
          {
            key: 'X-Frame-Options',
            value: 'DENY',
          },
          {
            key: 'X-Content-Type-Options',
            value: 'nosniff',
          },
          {
            key: 'X-XSS-Protection',
            value: '1; mode=block',
          },
          {
            key: 'Referrer-Policy',
            value: 'strict-origin-when-cross-origin',
          },
          {
            key: 'Permissions-Policy',
            value: 'camera=(), microphone=(self), geolocation=()',
          },
          {
            key: 'Cross-Origin-Opener-Policy',
            value: 'same-origin-allow-popups',
          },
        ],
      },
    ]
  },

  // ✅ URL redirects
  async redirects() {
    return [
      {
        source: '/create-memory',
        destination: '/create',
        permanent: true,
      },
      // P6: GSC weird slugs — 301 to correct canonical URLs
      {
        source: '/blog/sentimental-birthday-editing-for-best-friend',
        destination: '/blog/sentimental-birthday-gifts-for-best-friend',
        permanent: true,
      },
      {
        source: '/blog/sentimental-birthday-gift-for-best-friend',
        destination: '/blog/sentimental-birthday-gifts-for-best-friend',
        permanent: true,
      },
      {
        source: '/blog/virtual-birthday-virtual-birthday-gift-ideas',
        destination: '/blog/virtual-birthday-gift-ideas',
        permanent: true,
      },
    ]
  },
}

// ✅ Export with PWA wrapper, stripping next-pwa's unused sw-entry.js shim from
// client entries (since register: false and WishBloom registers /sw.js safely in
// Providers.tsx). Without this, sw-entry.js bundles workbox-window into shared JS
// and throws uncaught SecurityError when navigator.serviceWorker access is denied.
const pwaConfig = withPWA(nextConfig)
const configWithSafeSwEntry = {
  ...pwaConfig,
  webpack(config, options) {
    const resolved =
      typeof pwaConfig.webpack === 'function' ? pwaConfig.webpack(config, options) : config
    if (!options.isServer && typeof resolved.entry === 'function') {
      const originalEntry = resolved.entry
      resolved.entry = async () => {
        const entries = await originalEntry()
        for (const key of ['main.js', 'main-app']) {
          if (Array.isArray(entries[key])) {
            entries[key] = entries[key].filter(
              (item) => !(typeof item === 'string' && item.includes('sw-entry.js'))
            )
          }
        }
        return entries
      }
    }
    return resolved
  },
}

export default withBundleAnalyzer(configWithSafeSwEntry)