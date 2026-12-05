'use client'

import { useState } from 'react'
import { signOut } from 'next-auth/react'
import { AlertTriangle, Loader2, Trash2 } from 'lucide-react'
import { toast as sonnerToast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import useWishBloomStore from '@/store/useWishBloomStore'

interface AccountDeletionSectionProps {
  userEmail: string
  bloomCount: number
}

export default function AccountDeletionSection({
  userEmail,
  bloomCount,
}: AccountDeletionSectionProps) {
  const [isDialogOpen, setIsDialogOpen] = useState(false)
  const [confirmationText, setConfirmationText] = useState('')
  const [deleteWishBlooms, setDeleteWishBlooms] = useState(true)
  const [isDeleting, setIsDeleting] = useState(false)
  const [errorMessage, setErrorMessage] = useState('')

  const handleOpenChange = (open: boolean) => {
    if (isDeleting) return
    setIsDialogOpen(open)
    if (!open) {
      setConfirmationText('')
      setErrorMessage('')
      setDeleteWishBlooms(true)
    }
  }

  const handleDeleteAccount = async () => {
    if (confirmationText.trim() !== 'DELETE') {
      setErrorMessage('Please type DELETE in all caps to confirm.')
      return
    }

    setIsDeleting(true)
    setErrorMessage('')

    try {
      const response = await fetch('/api/user/delete', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          confirmation: 'DELETE',
          deleteWishBlooms,
        }),
      })

      const data = await response.json().catch(() => null)

      if (!response.ok || !data?.success) {
        throw new Error(data?.error || 'Failed to delete account. Please try again.')
      }

      // Clear local draft state cleanly before signing out
      useWishBloomStore.getState().resetStore()
      try {
        window.localStorage.removeItem('wishbloom-storage')
      } catch {
        // Ignore storage restrictions
      }

      setIsDialogOpen(false)
      sonnerToast.success('Your account and personal data have been permanently deleted.')
      await signOut({ callbackUrl: '/' })
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Something went wrong while deleting your account.'
      setErrorMessage(message)
      setIsDeleting(false)
    }
  }

  return (
    <section aria-labelledby="account-privacy-heading" className="mt-14">
      <Card className="border-fadedRose/40 bg-warmCream-50/90">
        <CardHeader>
          <CardTitle
            id="account-privacy-heading"
            className="text-h5 font-heading font-bold text-sepiaInk"
          >
            Account &amp; Data Privacy
          </CardTitle>
          <CardDescription className="text-body-sm font-body text-warmCream-700">
            Signed in as <span className="font-semibold text-sepiaInk">{userEmail}</span>. You can
            permanently erase your account profile, OAuth links, and saved drafts at any time.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <p className="text-body-sm font-body text-warmCream-700">
            Need a fresh start? Deleting your account removes personal records permanently and signs you out.
          </p>
          <Button
            type="button"
            variant="outline"
            onClick={() => handleOpenChange(true)}
            data-testid="open-delete-account-btn"
            className="border-fadedRose text-burntSienna hover:bg-fadedRose/15 hover:text-sepiaInk font-heading font-semibold gap-2 flex-shrink-0"
          >
            <Trash2 size={16} />
            Delete Account
          </Button>
        </CardContent>
      </Card>

      <Dialog open={isDialogOpen} onOpenChange={handleOpenChange}>
        <DialogContent className="bg-warmCream-50 border-warmCream-300 text-warmCream-900">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-h5 font-heading font-bold text-sepiaInk">
              <AlertTriangle className="w-5 h-5 text-burntSienna" aria-hidden="true" />
              Delete Your WishBloom Account?
            </DialogTitle>
            <DialogDescription className="text-body-sm font-body text-warmCream-700 pt-2">
              This action is permanent and cannot be undone. Your profile ({userEmail}), sign-in
              connections, and saved drafts will be erased immediately.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4 py-2">
            {bloomCount > 0 && (
              <div className="rounded-xl bg-warmCream-100 border border-warmCream-300 p-3.5">
                <label
                  htmlFor="delete-wishblooms-checkbox"
                  className="flex items-start gap-3 cursor-pointer text-body-sm font-body text-warmCream-800"
                >
                  <input
                    id="delete-wishblooms-checkbox"
                    type="checkbox"
                    checked={deleteWishBlooms}
                    onChange={(e) => setDeleteWishBlooms(e.target.checked)}
                    disabled={isDeleting}
                    className="mt-1 h-4 w-4 rounded border-warmCream-400 accent-burntSienna"
                  />
                  <span>
                    Permanently delete my <strong>{bloomCount}</strong> published{' '}
                    {bloomCount === 1 ? 'WishBloom' : 'WishBlooms'} too.
                    <span className="block text-caption text-warmCream-600 mt-0.5">
                      Uncheck to keep shared recipient links accessible without your personal account details.
                    </span>
                  </span>
                </label>
              </div>
            )}

            <div className="space-y-2">
              <label
                htmlFor="delete-account-confirm-input"
                className="block text-body-sm font-body font-semibold text-sepiaInk"
              >
                Type <span className="font-mono text-burntSienna">DELETE</span> to confirm
              </label>
              <Input
                id="delete-account-confirm-input"
                type="text"
                value={confirmationText}
                onChange={(e) => setConfirmationText(e.target.value)}
                placeholder="DELETE"
                disabled={isDeleting}
                autoComplete="off"
                className="bg-white border-warmCream-300 font-mono"
                data-testid="delete-account-confirm-input"
              />
            </div>

            {errorMessage && (
              <p
                role="alert"
                className="text-caption font-body font-semibold text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2"
              >
                {errorMessage}
              </p>
            )}
          </div>

          <DialogFooter className="gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => handleOpenChange(false)}
              disabled={isDeleting}
              className="border-warmCream-300 text-warmCream-800 hover:bg-warmCream-200"
            >
              Cancel
            </Button>
            <Button
              type="button"
              onClick={handleDeleteAccount}
              disabled={confirmationText.trim() !== 'DELETE' || isDeleting}
              data-testid="confirm-delete-account-btn"
              className="bg-burntSienna hover:bg-burntSienna/90 text-white font-heading font-semibold gap-2"
            >
              {isDeleting ? (
                <>
                  <Loader2 size={16} className="animate-spin" />
                  Deleting...
                </>
              ) : (
                <>
                  <Trash2 size={16} />
                  Permanently Delete Account
                </>
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  )
}
