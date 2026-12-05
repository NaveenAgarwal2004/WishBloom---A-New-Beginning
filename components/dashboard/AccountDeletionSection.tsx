'use client'

import Link from 'next/link'
import { ShieldAlert, Mail, ExternalLink } from 'lucide-react'

interface AccountDeletionSectionProps {
  userEmail: string
  bloomCount: number
}

const SUPPORT_EMAIL = 'agarwalnaveen9001@gmail.com'

export default function AccountDeletionSection({
  userEmail,
  bloomCount,
}: AccountDeletionSectionProps) {
  const mailtoSubject = encodeURIComponent('WishBloom Account Deletion / Privacy Request')
  const mailtoBody = encodeURIComponent(
    `Hello WishBloom Team,\n\nI would like to request manual verification for account deletion or data export.\n\nAccount email: ${userEmail || '[provide your sign-in email]'}\n\nThank you.`
  )

  return (
    <section
      className="mt-12 rounded-2xl border border-warmCream-300 bg-warmCream-50/80 p-6 md:p-8 shadow-soft"
      aria-labelledby="account-privacy-heading"
    >
      <div className="flex flex-col md:flex-row md:items-start md:justify-between gap-6">
        <div className="flex items-start gap-4">
          <div className="p-3 rounded-xl bg-amber-100/80 text-amber-800 shrink-0">
            <ShieldAlert size={24} aria-hidden="true" />
          </div>
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <h2
                id="account-privacy-heading"
                className="text-h4 font-heading font-bold text-sepiaInk"
              >
                Account &amp; Data Privacy
              </h2>
              <span className="px-2.5 py-0.5 rounded-full text-xs font-body bg-amber-100 text-amber-900 border border-amber-300">
                Self-Serve Deletion Paused
              </span>
            </div>
            <p className="text-body-sm font-body text-warmCream-700 max-w-2xl">
              Automated one-click account deletion is temporarily paused on our servers while we
              complete cross-database authentication and uploaded media cleanup safeguards.
              Your WishBlooms ({bloomCount} shown in your dashboard for{' '}
              <span className="font-medium text-sepiaInk">{userEmail || 'your account'}</span>)
              will not be automatically removed through this page right now.
            </p>
            <p className="text-body-sm font-body text-warmCream-700 max-w-2xl">
              To request verified account deletion, data access, or export, contact{' '}
              <a
                href={`mailto:${SUPPORT_EMAIL}?subject=${mailtoSubject}&body=${mailtoBody}`}
                className="text-burntSienna hover:text-sepiaInk underline font-medium"
              >
                {SUPPORT_EMAIL}
              </a>{' '}
              from your registered email address, or review our{' '}
              <Link
                href="/privacy"
                className="inline-flex items-center gap-1 text-burntSienna hover:text-sepiaInk underline"
              >
                Privacy Policy
                <ExternalLink size={12} aria-hidden="true" />
              </Link>
              .
            </p>
          </div>
        </div>

        <div className="shrink-0">
          <a
            href={`mailto:${SUPPORT_EMAIL}?subject=${mailtoSubject}&body=${mailtoBody}`}
            className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl border border-warmCream-400 bg-white text-sepiaInk hover:bg-warmCream-100 text-body-sm font-body font-medium shadow-xs transition-colors"
          >
            <Mail size={16} aria-hidden="true" />
            Request Privacy Assistance
          </a>
        </div>
      </div>
    </section>
  )
}
