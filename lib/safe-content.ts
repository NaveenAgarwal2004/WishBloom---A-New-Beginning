/**
 * Safe HTML sanitization for blog content and XSS-safe JSON-LD serialization.
 * Pure TypeScript, zero external dependencies, finite-state tokenizer (no regex HTML stripping).
 */

const ALLOWED_TAGS = new Set([
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'p', 'br', 'hr',
  'strong', 'b', 'em', 'i', 'u', 's', 'del', 'ins', 'mark', 'small', 'sub', 'sup',
  'code', 'pre', 'blockquote',
  'ul', 'ol', 'li',
  'a', 'img',
  'figure', 'figcaption',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td',
  'div', 'span', 'section', 'article', 'aside', 'details', 'summary',
])

const VOID_TAGS = new Set(['br', 'hr', 'img'])

// Elements whose entire content (up to matching closing tag) must be discarded.
const DROP_WITH_CONTENT_TAGS = new Set([
  'script', 'style', 'iframe', 'noembed', 'noframes', 'noscript',
  'textarea', 'title', 'xmp', 'object', 'embed', 'svg', 'math',
  'template', 'applet', 'frameset', 'frame', 'form',
])

const GLOBAL_ALLOWED_ATTRS = new Set(['class', 'id', 'title', 'dir', 'lang'])
const TAG_ALLOWED_ATTRS: Record<string, ReadonlySet<string>> = {
  a: new Set(['href', 'target', 'rel']),
  img: new Set(['src', 'alt', 'width', 'height', 'loading', 'decoding']),
  th: new Set(['colspan', 'rowspan', 'scope']),
  td: new Set(['colspan', 'rowspan']),
  ol: new Set(['start', 'type']),
}

const SAFE_REL_TOKENS = new Set(['noopener', 'noreferrer', 'nofollow', 'ugc', 'sponsored'])
const SAFE_ID_REGEX = /^[A-Za-z0-9_-]{1,64}$/
const SAFE_CLASS_REGEX = /^[A-Za-z0-9_\-:\s./[\]%]+$/
const SAFE_INT_REGEX = /^\d{1,5}$/
const SAFE_DIR = new Set(['ltr', 'rtl', 'auto'])
const SAFE_LOADING = new Set(['lazy', 'eager'])
const SAFE_DECODING = new Set(['async', 'auto', 'sync'])
const SAFE_SCOPE = new Set(['col', 'row', 'colgroup', 'rowgroup'])
const SAFE_OL_TYPE = new Set(['1', 'a', 'A', 'i', 'I'])

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  colon: ':',
  tab: '\t',
  newline: '\n',
  nbsp: ' ',
}

function decodeHtmlEntities(raw: string): string {
  let prev = raw
  for (let pass = 0; pass < 3; pass++) {
    const next = prev.replace(/&(#x[0-9a-fA-F]+|#\d+|[A-Za-z]+);?/g, (match, body: string) => {
      if (body.startsWith('#x') || body.startsWith('#X')) {
        const code = Number.parseInt(body.slice(2), 16)
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : match
      }
      if (body.startsWith('#')) {
        const code = Number.parseInt(body.slice(1), 10)
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : match
      }
      const mapped = NAMED_ENTITIES[body.toLowerCase()]
      return mapped !== undefined ? mapped : match
    })
    if (next === prev) break
    prev = next
  }
  return prev
}

function escapeAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function sanitizeUrl(rawValue: string, allowMailto: boolean): string | null {
  const decoded = decodeHtmlEntities(rawValue)
  // Remove ASCII control characters and whitespace when checking scheme to defeat java\tscript: etc.
  const trimmed = decoded.trim()
  if (!trimmed) return null

  const normalizedForScheme = trimmed.replace(/[\u0000-\u0020\u007f]+/g, '')
  if (!normalizedForScheme) return null

  // Reject protocol-relative and backslash-normalized external URLs (e.g. //evil.example, /\evil.example)
  if (
    normalizedForScheme.startsWith('//') ||
    normalizedForScheme.startsWith('\\\\') ||
    normalizedForScheme.startsWith('/\\') ||
    normalizedForScheme.startsWith('\\/')
  ) {
    return null
  }

  // Allow safe same-origin relative paths and fragments
  if (
    normalizedForScheme.startsWith('#') ||
    normalizedForScheme.startsWith('?') ||
    normalizedForScheme.startsWith('/') ||
    normalizedForScheme.startsWith('./') ||
    normalizedForScheme.startsWith('../')
  ) {
    return trimmed
  }

  const colonIdx = normalizedForScheme.indexOf(':')
  if (colonIdx === -1) {
    // Relative path without leading slash (e.g. "blog/post")
    return trimmed
  }

  const scheme = normalizedForScheme.slice(0, colonIdx).toLowerCase()
  if (scheme === 'https' || scheme === 'http') {
    return trimmed
  }
  if (allowMailto && scheme === 'mailto') {
    return trimmed
  }
  return null
}

function parseAttributes(rawAttrs: string): Array<[string, string]> {
  const attrs: Array<[string, string]> = []
  let i = 0
  const len = rawAttrs.length

  while (i < len) {
    while (i < len && /[\s/]/.test(rawAttrs[i])) i++
    if (i >= len) break

    const nameStart = i
    while (i < len && !/[\s=/>"'`]/.test(rawAttrs[i])) i++
    const name = rawAttrs.slice(nameStart, i).toLowerCase()
    if (!name) {
      i++
      continue
    }

    while (i < len && /\s/.test(rawAttrs[i])) i++
    let value = ''
    if (i < len && rawAttrs[i] === '=') {
      i++
      while (i < len && /\s/.test(rawAttrs[i])) i++
      if (i < len && (rawAttrs[i] === '"' || rawAttrs[i] === "'")) {
        const quote = rawAttrs[i]
        i++
        const valStart = i
        while (i < len && rawAttrs[i] !== quote) i++
        value = rawAttrs.slice(valStart, i)
        if (i < len && rawAttrs[i] === quote) i++
      } else {
        const valStart = i
        while (i < len && !/[\s>]/.test(rawAttrs[i])) i++
        value = rawAttrs.slice(valStart, i)
      }
    }
    attrs.push([name, value])
  }

  return attrs
}

function findTagEnd(html: string, start: number): number {
  let quote: string | null = null
  for (let i = start; i < html.length; i++) {
    const ch = html[i]
    if (quote) {
      if (ch === quote) quote = null
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '>') {
      return i
    }
  }
  return -1
}

function sanitizeTagAttributes(tag: string, rawAttrs: string): string {
  const parsed = parseAttributes(rawAttrs)
  const tagAllowed = TAG_ALLOWED_ATTRS[tag]
  const out = new Map<string, string>()

  for (const [name, rawVal] of parsed) {
    if (name.startsWith('on')) continue
    if (!GLOBAL_ALLOWED_ATTRS.has(name) && !(tagAllowed && tagAllowed.has(name))) continue

    const val = decodeHtmlEntities(rawVal).trim()

    if (name === 'id') {
      if (SAFE_ID_REGEX.test(val)) out.set('id', val)
    } else if (name === 'class') {
      if (val && SAFE_CLASS_REGEX.test(val)) out.set('class', val)
    } else if (name === 'dir') {
      if (SAFE_DIR.has(val.toLowerCase())) out.set('dir', val.toLowerCase())
    } else if (name === 'lang' || name === 'title' || name === 'alt') {
      out.set(name, val)
    } else if (tag === 'a' && name === 'href') {
      const safeHref = sanitizeUrl(rawVal, true)
      if (safeHref !== null) out.set('href', safeHref)
    } else if (tag === 'a' && name === 'target') {
      const lower = val.toLowerCase()
      if (lower === '_blank' || lower === '_self') out.set('target', lower)
    } else if (tag === 'a' && name === 'rel') {
      const tokens = val
        .toLowerCase()
        .split(/\s+/)
        .filter((t) => SAFE_REL_TOKENS.has(t))
      if (tokens.length > 0) out.set('rel', Array.from(new Set(tokens)).join(' '))
    } else if (tag === 'img' && name === 'src') {
      const safeSrc = sanitizeUrl(rawVal, false)
      if (safeSrc !== null) out.set('src', safeSrc)
    } else if ((tag === 'img' && (name === 'width' || name === 'height')) || ((tag === 'td' || tag === 'th') && (name === 'colspan' || name === 'rowspan')) || (tag === 'ol' && name === 'start')) {
      if (SAFE_INT_REGEX.test(val)) out.set(name, val)
    } else if (tag === 'img' && name === 'loading') {
      if (SAFE_LOADING.has(val.toLowerCase())) out.set('loading', val.toLowerCase())
    } else if (tag === 'img' && name === 'decoding') {
      if (SAFE_DECODING.has(val.toLowerCase())) out.set('decoding', val.toLowerCase())
    } else if (tag === 'th' && name === 'scope') {
      if (SAFE_SCOPE.has(val.toLowerCase())) out.set('scope', val.toLowerCase())
    } else if (tag === 'ol' && name === 'type') {
      if (SAFE_OL_TYPE.has(val)) out.set('type', val)
    }
  }

  if (tag === 'a' && out.get('target') === '_blank') {
    const existingRel = new Set((out.get('rel') || '').split(/\s+/).filter(Boolean))
    existingRel.add('noopener')
    existingRel.add('noreferrer')
    out.set('rel', Array.from(existingRel).join(' '))
  }

  let serialized = ''
  for (const [k, v] of out.entries()) {
    serialized += ` ${k}="${escapeAttr(v)}"`
  }
  return serialized
}

/**
 * Sanitize blog HTML against XSS using a strict allowlist tokenizer.
 * Preserves legitimate TipTap/editorial markup, classes, links, images, and tables
 * while dropping dangerous tags (including content), event handlers, styles, and
 * unsafe URL schemes (javascript:, vbscript:, data:, protocol-relative //).
 */
export function sanitizeBlogHtml(input: string): string {
  if (typeof input !== 'string' || !input) return ''

  const out: string[] = []
  const openStack: string[] = []
  let i = 0
  const len = input.length

  while (i < len) {
    const lt = input.indexOf('<', i)
    if (lt === -1) {
      out.push(input.slice(i))
      break
    }

    if (lt > i) {
      out.push(input.slice(i, lt))
    }

    // HTML comments <!-- ... -->
    if (input.startsWith('<!--', lt)) {
      const end = input.indexOf('-->', lt + 4)
      i = end === -1 ? len : end + 3
      continue
    }

    // CDATA / DOCTYPE / processing instructions
    if (input.startsWith('<!', lt) || input.startsWith('<?', lt)) {
      const end = input.indexOf('>', lt + 2)
      i = end === -1 ? len : end + 1
      continue
    }

    const gt = findTagEnd(input, lt + 1)
    if (gt === -1) {
      out.push('&lt;')
      i = lt + 1
      continue
    }

    const inside = input.slice(lt + 1, gt).trim()
    if (!inside) {
      out.push('&lt;')
      i = lt + 1
      continue
    }

    // Closing tag
    if (inside.startsWith('/')) {
      const tagMatch = inside.slice(1).trim().match(/^([A-Za-z][A-Za-z0-9:-]*)/)
      if (tagMatch) {
        const closeTag = tagMatch[1].toLowerCase()
        if (ALLOWED_TAGS.has(closeTag) && !VOID_TAGS.has(closeTag)) {
          const stackIdx = openStack.lastIndexOf(closeTag)
          if (stackIdx !== -1) {
            while (openStack.length > stackIdx) {
              out.push(`</${openStack.pop()}>`)
            }
          }
        }
      }
      i = gt + 1
      continue
    }

    // Opening or self-closing tag
    const openMatch = inside.match(/^([A-Za-z][A-Za-z0-9:-]*)([\s\S]*)$/)
    if (!openMatch) {
      out.push('&lt;')
      i = lt + 1
      continue
    }

    const tagName = openMatch[1].toLowerCase()
    const rest = openMatch[2]
    const selfClosing = /\/\s*$/.test(rest)

    if (DROP_WITH_CONTENT_TAGS.has(tagName)) {
      if (selfClosing) {
        i = gt + 1
        continue
      }
      // Advance to matching closing tag </tagName> (handling nested occurrences of the same tag)
      let depth = 1
      let scan = gt + 1
      while (scan < len && depth > 0) {
        const nextLt = input.indexOf('<', scan)
        if (nextLt === -1) {
          scan = len
          break
        }
        const nextGt = findTagEnd(input, nextLt + 1)
        if (nextGt === -1) {
          scan = len
          break
        }
        const inner = input.slice(nextLt + 1, nextGt).trim()
        const isClose = inner.startsWith('/')
        const innerMatch = (isClose ? inner.slice(1).trim() : inner).match(/^([A-Za-z][A-Za-z0-9:-]*)/)
        if (innerMatch && innerMatch[1].toLowerCase() === tagName) {
          if (isClose) {
            depth--
          } else if (!/\/\s*$/.test(inner)) {
            depth++
          }
        }
        scan = nextGt + 1
      }
      i = scan
      continue
    }

    if (!ALLOWED_TAGS.has(tagName)) {
      i = gt + 1
      continue
    }

    const attrStr = selfClosing ? rest.replace(/\/\s*$/, '') : rest
    const safeAttrs = sanitizeTagAttributes(tagName, attrStr)

    if (VOID_TAGS.has(tagName)) {
      out.push(`<${tagName}${safeAttrs} />`)
    } else {
      out.push(`<${tagName}${safeAttrs}>`)
      if (!selfClosing) {
        openStack.push(tagName)
      } else {
        out.push(`</${tagName}>`)
      }
    }

    i = gt + 1
  }

  while (openStack.length > 0) {
    out.push(`</${openStack.pop()}>`)
  }

  return out.join('')
}

/**
 * Serialize structured data safely for inline <script type="application/ld+json">.
 * Escapes HTML/script breakout characters and JS line terminators without altering
 * the parsed JSON value.
 */
export function safeJsonLdStringify(data: unknown): string {
  const json = JSON.stringify(data)
  if (json === undefined) return 'null'
  return json
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}
