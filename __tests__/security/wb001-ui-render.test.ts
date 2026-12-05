import { describe, it, expect, jest } from '@jest/globals'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({
    href,
    children,
    ...rest
  }: {
    href: string
    children: React.ReactNode
  }) => React.createElement('a', { href, ...rest }, children),
}))

jest.mock('next/navigation', () => ({
  __esModule: true,
  useRouter: () => ({ push: jest.fn(), refresh: jest.fn() }),
}))

jest.mock('next-auth/react', () => ({
  __esModule: true,
  signOut: jest.fn(),
  useSession: () => ({ data: null, status: 'unauthenticated' }),
}))

jest.mock('sonner', () => ({
  __esModule: true,
  toast: { success: jest.fn(), error: jest.fn() },
}))

jest.mock('@/components/dashboard/DraftsSection', () => ({
  __esModule: true,
  default: () => React.createElement('div', { 'data-testid': 'drafts-section' }, 'Drafts'),
}))

jest.mock('@/components/dashboard/IndexingDashboard', () => ({
  __esModule: true,
  default: () => React.createElement('div', { 'data-testid': 'indexing-dashboard' }, 'Indexing'),
}))

jest.mock('@react-pdf/renderer', () => ({
  __esModule: true,
  pdf: jest.fn(() => ({ toBlob: jest.fn(async () => new Blob()) })),
}))

jest.mock('@/components/pdf/HeirloomDocument', () => ({
  __esModule: true,
  default: () => React.createElement('div', null, 'PDF'),
}))

import AccountDeletionSection from '@/components/dashboard/AccountDeletionSection'
import DashboardClient from '@/app/dashboard/DashboardClient'
import PrivacyPolicyPage from '@/app/privacy/page'

describe('WB-001 UI Render & Privacy Copy Verification', () => {
  it('renders AccountDeletionSection with paused gate notice and zero destructive actions', () => {
    const html = renderToStaticMarkup(
      React.createElement(AccountDeletionSection, {
        userEmail: 'alice@example.com',
        bloomCount: 2,
      })
    )

    expect(html).toContain('Self-Serve Deletion Paused')
    expect(html).toContain('agarwalnaveen9001@gmail.com')
    expect(html).toContain('alice@example.com')
    expect(html).not.toContain('Delete My Account')
    expect(html).not.toContain('/api/user/delete')
  })

  it('renders DashboardClient distinguishing verified vs legacy-unverified attribution', () => {
    const html = renderToStaticMarkup(
      React.createElement(DashboardClient, {
        userName: 'Alice',
        userEmail: 'alice@example.com',
        blooms: [
          {
            _id: '507f1f77bcf86cd799439011',
            recipientName: 'Verified Friend',
            uniqueUrl: 'verified-1',
            createdDate: '2026-04-01T00:00:00.000Z',
            viewCount: 5,
            isArchived: false,
            memories: [],
            messages: [],
            ownershipStatus: 'verified',
          },
          {
            _id: '507f1f77bcf86cd799439012',
            recipientName: 'Legacy Friend',
            uniqueUrl: 'legacy-1',
            createdDate: '2025-11-01T00:00:00.000Z',
            viewCount: 12,
            isArchived: false,
            memories: [],
            messages: [],
            ownershipStatus: 'legacy-unverified',
          },
        ],
      })
    )

    expect(html).toContain('Verified Friend')
    expect(html).toContain('Legacy Friend')
    expect(html).toContain('Legacy Attribution')
    expect(html).toContain('verified server ownership is required for mutations')
    expect(html).toContain('Self-Serve Deletion Paused')
    expect(html).not.toContain('Delete My Account')
  })

  it('renders PrivacyPolicyPage with truthful temporarily paused deletion disclosure', () => {
    const html = renderToStaticMarkup(React.createElement(PrivacyPolicyPage))

    expect(html).toContain('Automated self-service account deletion is temporarily paused')
    expect(html).toContain('agarwalnaveen9001@gmail.com')
    expect(html).not.toContain(
      'You can delete your account and associated personal data directly from the'
    )
  })
})
