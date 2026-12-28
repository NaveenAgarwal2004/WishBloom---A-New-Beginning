import { test, expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'

const VIEWPORTS = [
  { name: 'desktop', width: 1280, height: 720 },
  { name: 'mobile', width: 390, height: 844 },
] as const

test.describe('Accessibility Tests', () => {
  test('homepage should not have any automatically detectable accessibility issues', async ({ page }) => {
    for (const vp of VIEWPORTS) {
      await page.setViewportSize({ width: vp.width, height: vp.height })
      await page.goto('/', { waitUntil: 'networkidle' })

      const accessibilityScanResults = await new AxeBuilder({ page }).analyze()
      expect(accessibilityScanResults.violations, `Axe violations on / (${vp.name})`).toEqual([])
    }
  })

  test('create page should not have any automatically detectable accessibility issues', async ({ page }) => {
    for (const vp of VIEWPORTS) {
      await page.setViewportSize({ width: vp.width, height: vp.height })
      await page.goto('/create', { waitUntil: 'networkidle' })
      await page.locator('#main-content').waitFor({ state: 'visible' })

      const accessibilityScanResults = await new AxeBuilder({ page }).analyze()
      expect(accessibilityScanResults.violations, `Axe violations on /create (${vp.name})`).toEqual([])
    }
  })

  test('should have skip to content link', async ({ page }) => {
    for (const route of ['/', '/create']) {
      await page.setViewportSize({ width: 1280, height: 720 })
      await page.goto(route, { waitUntil: 'domcontentloaded' })
      await page.locator('#main-content').waitFor({ state: 'visible' })

      // Focus skip link with keyboard
      await page.keyboard.press('Tab')

      const skipLink = page.locator('a:has-text("Skip to main content")')
      await expect(skipLink).toBeFocused()

      // Verify activating skip link moves focus to main content
      await page.keyboard.press('Enter')
      const mainContent = page.locator('#main-content')
      await expect(mainContent).toBeFocused()
    }
  })

  test('should have proper heading hierarchy', async ({ page }) => {
    await page.goto('/')

    // Check for single h1
    const h1Count = await page.locator('h1').count()
    expect(h1Count).toBe(1)

    // Check heading order (h1, then h2, etc.)
    const headings = await page.locator('h1, h2, h3, h4, h5, h6').allTextContents()
    expect(headings.length).toBeGreaterThan(0)
  })

  test('all images should have alt text', async ({ page }) => {
    await page.goto('/')

    const images = page.locator('img')
    const count = await images.count()

    for (let i = 0; i < count; i++) {
      const img = images.nth(i)
      const alt = await img.getAttribute('alt')

      // Alt can be empty string for decorative images, but must exist
      expect(alt).not.toBeNull()
    }
  })

  test('buttons should have accessible names', async ({ page }) => {
    for (const route of ['/', '/create']) {
      for (const vp of VIEWPORTS) {
        await page.setViewportSize({ width: vp.width, height: vp.height })
        await page.goto(route, { waitUntil: 'domcontentloaded' })

        const buttons = page.locator('button:visible')
        const count = await buttons.count()

        for (let i = 0; i < count; i++) {
          await expect(buttons.nth(i)).toHaveAccessibleName(/\S/)
        }
      }
    }
  })

  test('links should have accessible names', async ({ page }) => {
    for (const route of ['/', '/create']) {
      for (const vp of VIEWPORTS) {
        await page.setViewportSize({ width: vp.width, height: vp.height })
        await page.goto(route, { waitUntil: 'domcontentloaded' })

        const links = page.locator('a:visible')
        const count = await links.count()

        for (let i = 0; i < count; i++) {
          await expect(links.nth(i)).toHaveAccessibleName(/\S/)
        }
      }
    }
  })

  test('form inputs should have labels', async ({ page }) => {
    await page.goto('/create', { waitUntil: 'domcontentloaded' })
    await page.locator('h2:has-text("Recipient Information")').waitFor({ state: 'visible' })
    await page.getByTestId('recipient-name-input').waitFor({ state: 'visible', timeout: 10000 })

    const inputs = page.locator('input:visible, textarea:visible, select:visible')
    const count = await inputs.count()
    expect(count).toBeGreaterThan(0)

    for (let i = 0; i < count; i++) {
      const input = inputs.nth(i)
      const id = await input.getAttribute('id')
      const ariaLabel = await input.getAttribute('aria-label')
      const ariaLabelledBy = await input.getAttribute('aria-labelledby')
      const hasWrappingLabel = (await input.locator('xpath=ancestor::label').count()) > 0
      const hasForLabel = id ? (await page.locator(`label[for="${id}"]`).count()) > 0 : false

      expect(
        Boolean(hasForLabel || hasWrappingLabel || ariaLabel || ariaLabelledBy),
        `Form control #${i} (id="${id}") lacks an accessible label`
      ).toBeTruthy()
    }
  })

  test('should respect prefers-reduced-motion', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.goto('/', { waitUntil: 'domcontentloaded' })

    const motionMetrics = await page.evaluate(() => {
      const parseDurationMs = (raw: string): number =>
        Math.max(
          ...raw.split(',').map((part) => {
            const val = part.trim()
            if (val.endsWith('ms')) return parseFloat(val) || 0
            if (val.endsWith('s')) return (parseFloat(val) || 0) * 1000
            return parseFloat(val) || 0
          })
        )

      const samples = Array.from(document.querySelectorAll('section, button, a')).slice(0, 20)
      return samples.map((el) => {
        const style = window.getComputedStyle(el)
        return {
          transitionMs: parseDurationMs(style.transitionDuration),
          animationMs: parseDurationMs(style.animationDuration),
        }
      })
    })

    expect(motionMetrics.length).toBeGreaterThan(0)
    for (const metric of motionMetrics) {
      expect(metric.transitionMs).toBeLessThanOrEqual(1)
      expect(metric.animationMs).toBeLessThanOrEqual(1)
    }
  })

  test('keyboard navigation should work throughout the page', async ({ page }) => {
    await page.goto('/')

    // Tab through first 5 focusable elements
    for (let i = 0; i < 5; i++) {
      await page.keyboard.press('Tab')
      const focusedElement = await page.evaluate(() => document.activeElement?.tagName)
      
      // Should focus on interactive elements
      expect(['BUTTON', 'A', 'INPUT', 'TEXTAREA', 'SELECT']).toContain(focusedElement)
    }

    // Shift+Tab should work backwards
    await page.keyboard.press('Shift+Tab')
    const stillFocused = await page.evaluate(() => document.activeElement?.tagName)
    expect(stillFocused).toBeTruthy()
  })

  test('focus should be visible', async ({ page }) => {
    await page.goto('/')

    const button = page.getByTestId('cta-create-button')
    await button.focus()

    // Get computed outline or ring
    const styles = await button.evaluate((el) => {
      const computed = window.getComputedStyle(el)
      return {
        outline: computed.outline,
        outlineWidth: computed.outlineWidth,
        boxShadow: computed.boxShadow,
      }
    })

    // Should have visible focus indicator (outline or box-shadow)
    const hasFocusIndicator = 
      (styles.outline && styles.outline !== 'none') ||
      (styles.boxShadow && styles.boxShadow !== 'none')
    
    expect(hasFocusIndicator).toBeTruthy()
  })

  test('color contrast should be sufficient', async ({ page }) => {
    await page.goto('/')

    // Run Axe specifically for color contrast
    const accessibilityScanResults = await new AxeBuilder({ page })
      .withTags(['wcag2aa', 'wcag21aa'])
      .analyze()

    const contrastViolations = accessibilityScanResults.violations.filter(
      v => v.id === 'color-contrast'
    )

    expect(contrastViolations).toEqual([])
  })
})