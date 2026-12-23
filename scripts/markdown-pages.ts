// Writes a Markdown copy of every page VitePress built, next to its HTML, for
// AI agents:
//
//   dist/mcp/connecting.html        -> dist/mcp/connecting.md        (https://docs.mctl.ai/mcp/connecting.md)
//   dist/getting-started/index.html -> dist/getting-started/index.md (https://docs.mctl.ai/getting-started/index.md)
//   dist/index.html                 -> dist/index.md                 (https://docs.mctl.ai/index.md)
//
// A copy sits at the page URL plus `.md`, and a directory page (`/api/`) at
// `index.md` inside it. HTML pages link to their copy (Link rel=alternate).
//
// The Markdown is converted from the built HTML, so it can never drift from
// what people see, Vue components included. parse5 takes the page's content
// container, checks that it holds only markup the docs actually produce
// (checkSupported: anything else fails the build), drops controls, header
// anchors and in-page links, and resolves links; turndown then writes the
// Markdown and does the escaping, list nesting and code fencing.
//
// Every copy starts with the agent block below. Keep it STABLE: some citation
// systems hash whole pages, so a block that changes (a date, a version, a
// count, a page URL) makes every page look changed although its text did not.
// It holds only fixed URLs, is byte-identical on every page, changes only when
// an endpoint changes, and its only top-level key is `agent`: readers strip
// front matter of exactly that shape (AGENT_BLOCK_RE) before hashing.
import { lstatSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import MarkdownIt from 'markdown-it'
import { parse, parseFragment, serialize } from 'parse5'
import TurndownService from 'turndown'
import { tables } from 'turndown-plugin-gfm'
import { getMarkdownFiles } from './generate-llms-full'

export const ORIGIN = 'https://docs.mctl.ai'

export const AGENT_BLOCK = [
  '---',
  'agent:',
  '  instructions: Markdown copy of an MCTL docs page. Connect the MCP endpoint to manage tenants, services and deployments; use tools/list for current schemas.',
  `  index: ${ORIGIN}/llms.txt`,
  '  mcp: https://api.mctl.ai/mcp',
  '  apps: https://mctl.ai/agents.json',
  '---',
  '',
].join('\n')

// The shape readers strip before hashing (mctlhq/mctl-academy#975), plus the
// blank lines that follow it.
export const AGENT_BLOCK_RE = /^---\nagent:\n(?:[ \t][^\n]*\n)+---\n\n*/

/** URL path of the Markdown copy of a docs source page (`mcp/connecting.md`). */
export function markdownPath(relPath: string): string {
  return '/' + relPath.split('\\').join('/')
}

/** Page URL and copy path for a built HTML file, relative to dist. */
export function pageOf(htmlRel: string): { url: string; copy: string } {
  const copy = htmlRel.replace(/\.html$/, '.md')
  const path = htmlRel.replace(/(^|\/)index\.html$/, '$1').replace(/\.html$/, '')
  return { url: `${ORIGIN}/${path}`, copy }
}

// ---------------------------------------------------------------------------
// HTML tree (parse5 default tree adapter nodes)
//
// The converter handles exactly the markup the built docs contain (surveyed
// on the 34 built pages) and fails the build, with the element named, on
// anything else, instead of guessing how to convert it. checkSupported()
// below lists what is allowed; a docs change that needs more extends it,
// with a test, when it happens.

type El = {
  nodeName: string
  tagName?: string
  attrs?: { name: string; value: string }[]
  childNodes?: El[]
  parentNode?: El | null
  namespaceURI?: string
  value?: string
}

// Controls the built pages contain, left out of the copy: the copy button of
// code blocks, McpSetup's tab buttons and the code-group radio inputs.
const SKIP = new Set(['button', 'input'])
// Chrome with no meaning outside the browser: heading permalinks and the code
// block language badge.
const SKIP_CLASS = ['header-anchor', 'lang']

const attrs = (node: El) => Object.fromEntries((node.attrs ?? []).map((a) => [a.name, a.value]))
const classes = (node: El) => (attrs(node).class ?? '').split(/\s+/).filter(Boolean)
const textNode = (value: string, parentNode: El): El => ({ nodeName: '#text', value, parentNode })
const textOf = (node: El): string =>
  node.nodeName === '#text' ? node.value ?? '' : (node.childNodes ?? []).map(textOf).join('')
const elements = (node: El) => (node.childNodes ?? []).filter((n) => n.tagName)
/** Non-empty text with no elements in it. */
const plainText = (node: El) => !elements(node).length && Boolean(textOf(node).trim())
const langOf = (node: El) => classes(node).map((c) => /^language-(\S+)$/.exec(c)?.[1]).find(Boolean)
// A language name that is safe on a fence line.
const LANGUAGE = /^[A-Za-z0-9_+.#-]+$/
// A Shiki-highlighted block: <div class="language-x">, x may be empty.
const highlighted = (node: El) => node.tagName === 'div' && classes(node).some((c) => c.startsWith('language-'))

function element(tagName: string, parentNode: El, children: (El | string)[], attrList: Record<string, string> = {}): El {
  const el: El = {
    nodeName: tagName, tagName, parentNode, namespaceURI: 'http://www.w3.org/1999/xhtml', childNodes: [],
    attrs: Object.entries(attrList).map(([name, value]) => ({ name, value })),
  }
  el.childNodes = children.map((c) => (typeof c === 'string' ? textNode(c, el) : Object.assign(c, { parentNode: el })))
  return el
}

/** A label line placed before a block: tabs show one block at a time, a copy shows them all. */
const label = (text: string, parent: El) => element('p', parent, [element('strong', parent, [text.trim()])])

function find(node: El, test: (n: El) => boolean): El | null {
  if (node.tagName && test(node)) return node
  for (const child of node.childNodes ?? []) {
    const hit = find(child, test)
    if (hit) return hit
  }
  return null
}

function* findAll(node: El, test: (n: El) => boolean): Generator<El> {
  for (const child of node.childNodes ?? []) {
    if (child.tagName && test(child)) yield child
    yield* findAll(child, test)
  }
}

// Inline styles allowed inside page content and on its ancestors. Rather than
// interpret CSS, a style must be custom properties with plain values, or one
// of the literal forms VitePress and our components emit (listed from the
// 34 built pages):
//   div  style="position:relative;"                 (VitePress content wrapper)
//   div[role=tabpanel] style="display:none;"        (McpSetup's inactive tabs, v-show)
//   span style="--shiki-light:#RRGGBB;--shiki-dark:#RRGGBB;" (Shiki colours, inside code)
// Checked one declaration at a time (split on ;), so the regex cannot backtrack.
const STYLE_DECL = /^\s*--[A-Za-z0-9_-]+\s*:[A-Za-z0-9.% -]*$/
const styleGrammar = (style: string) => style.split(';').every((d) => d.trim() === '' || STYLE_DECL.test(d))
const STYLE_EXCEPTIONS: { allows: (n: El) => boolean; style: RegExp }[] = [
  { allows: (n) => n.tagName === 'div', style: /^position:relative;$/ },
  { allows: (n) => n.tagName === 'div' && attrs(n).role === 'tabpanel', style: /^display:none;$/ },
  { allows: (n) => n.tagName === 'span', style: /^--shiki-light:#[0-9A-Fa-f]{6};--shiki-dark:#[0-9A-Fa-f]{6};$/ },
]

function styleProblem(n: El): string | null {
  const style = attrs(n).style
  if (style === undefined || styleGrammar(style)) return null
  if (STYLE_EXCEPTIONS.some((e) => e.allows(n) && e.style.test(style))) return null
  return `inline style not allowed: <${n.tagName} style="${style}">`
}

function hiddenProblem(n: El): string | null {
  const a = attrs(n)
  if ('hidden' in a || 'inert' in a || a['aria-hidden'] === 'true' || (a.type ?? '').trim().toLowerCase() === 'hidden') {
    return `hidden element not supported: <${n.tagName}>`
  }
  return null
}

const BLOCK_IN_CELL = new Set(['pre', 'ul', 'ol', 'blockquote', 'p', 'div', 'table', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'])
type Tabs = { tabIds: Set<string>; labelled: Set<string> }
// A tab's text is published only as the label of its panel, so a tab with
// no panel naming it, or a panel with no such tab, fails.
const ALLOWED_ROLES: Record<string, (n: El, tabs: Tabs) => boolean> = {
  tablist: (n) => n.tagName === 'div',
  tab: (n, { labelled }) => n.tagName === 'button' && /^mcp-tab-[\w-]+$/.test(attrs(n).id ?? '') &&
    attrs(n.parentNode!).role === 'tablist' && labelled.has(attrs(n).id ?? ''),
  tabpanel: (n, { tabIds }) => n.tagName === 'div' && tabIds.has(attrs(n)['aria-labelledby'] ?? ''),
}

/**
 * Markup the converter does not handle, as messages; empty when the content
 * and its ancestors hold only what the built docs contain.
 */
export function checkSupported(root: El): string[] {
  const problems: string[] = []
  const add = (p: string | null) => p && problems.push(p)
  for (let n = root.parentNode; n?.tagName; n = n.parentNode) {
    add(styleProblem(n))
    add(hiddenProblem(n))
  }
  const tabs: Tabs = {
    tabIds: new Set([...findAll(root, (n) => attrs(n).role === 'tab')].map((n) => attrs(n).id ?? '')),
    labelled: new Set([...findAll(root, (n) => attrs(n).role === 'tabpanel')].map((n) => attrs(n)['aria-labelledby'] ?? '')),
  }
  const inside = (n: El, test: (m: El) => boolean) => {
    for (let m = n.parentNode; m && m !== root.parentNode; m = m.parentNode) if (m.tagName && test(m)) return true
    return false
  }
  for (const n of [root, ...findAll(root, () => true)]) {
    const t = n.tagName!
    const a = attrs(n)
    add(styleProblem(n))
    add(hiddenProblem(n))
    if (!SUPPORTED_TAGS.has(t)) add(`unsupported element: <${t}>`)
    if (a.role && !ALLOWED_ROLES[a.role]?.(n, tabs)) add(`unsupported role="${a.role}" on <${t}>`)
    // Buttons are dropped, so only the ones whose text means nothing in a
    // copy pass: a code block's copy button, McpSetup's copy buttons (text
    // "copy") and its tab buttons, whose text labels the panels.
    // A code block's copy button is empty; McpSetup's copy button says only
    // "copy"; a tab button is plain text, published as its panel's label.
    const copyButton = (classes(n).includes('copy') && highlighted(n.parentNode!) && !textOf(n).trim()) ||
      (classes(n).includes('btn-copy') && plainText(n) && textOf(n).trim().toLowerCase() === 'copy')
    if (t === 'button' && !(copyButton || (a.role === 'tab' && plainText(n)))) {
      add('unsupported <button>: only empty or "copy" copy buttons and plain-text McpSetup tabs')
    }
    // A radio is dropped with its code group's tabs, so only there.
    const groupTabs = classes(n.parentNode!).includes('tabs') && classes(n.parentNode!.parentNode!).includes('vp-code-group')
    if (t === 'input' && !(a.type === 'radio' && groupTabs)) add('unsupported <input>: only code-group tab radios')
    // The chrome clean() drops: the language badge of a highlighted block and
    // a heading's permalink. The same classes anywhere else would lose text.
    if (classes(n).includes('lang') && !(t === 'span' && highlighted(n.parentNode!))) {
      add(`unsupported class="lang" on <${t}> outside a highlighted block`)
    } else if (classes(n).includes('lang') && (elements(n).length || textOf(n) !== (langOf(n.parentNode!) ?? ''))) {
      // The badge is dropped because the fence carries the language: it must say nothing else.
      add(`language badge "${textOf(n)}" differs from the block's language`)
    }
    // A permalink holds no text (VitePress writes a zero-width space).
    if (classes(n).includes('header-anchor') &&
      !(t === 'a' && /^h[1-6]$/.test(n.parentNode?.tagName ?? '') && (a.href ?? '').startsWith('#') &&
        !textOf(n).split('\u200b').join('').trim())) {
      add(`unsupported class="header-anchor" on <${t}> outside an empty heading permalink`)
    }
    // Only the attributes the built pages use: any other (a title, a list's
    // start or value, an aria-label) could carry content the copy loses.
    const extra = Object.keys(a).filter((k) => !k.startsWith('data-v-') && !(ATTRIBUTES[t] ?? []).includes(k))
    if (extra.length) add(`unsupported attributes: <${t} ${extra.join(' ')}>`)
    if ('aria-label' in a && !classes(n).includes('header-anchor')) add(`unsupported attributes: <${t} aria-label>`)
    // Buttons are dropped: the only tooltip they may carry is VitePress's own.
    if (t === 'button' && 'title' in a && !(a.title === 'Copy Code' && classes(n).includes('copy'))) {
      add(`unsupported attributes: <button title="${a.title}">`)
    }
    // Inline code is written, and read back by the round trip, as plain
    // text: a link or mark inside it would be lost unseen. (Highlighted
    // code in a <pre> holds only Shiki spans, checked above.)
    if (t === 'code' && n.parentNode?.tagName !== 'pre' && elements(n).length) add('unsupported markup inside inline code')
    if (t === 'br') {
      if (inside(n, (m) => /^h[1-6]$/.test(m.tagName!))) add('line break inside a heading')
      else if (n.parentNode?.tagName !== 'p') add(`unsupported <br> inside <${n.parentNode?.tagName}>`)
    }
    if (t === 'a') {
      const href = (a.href ?? '').trim()
      if (!(href.startsWith('#') || /^https?:\/\//i.test(href) || /^mailto:/i.test(href) || /^\/(?!\/)/.test(href))) {
        add(`unsupported link: <a href="${a.href ?? ''}">`)
      }
    }
    if (t === 'pre') {
      const parent = n.parentNode!
      const code = elements(n)
      if (highlighted(parent)) {
        if (code.length !== 1 || code[0].tagName !== 'code' || classes(code[0]).length) add('unsupported <pre>: a highlighted block holds one plain <code>')
        else if (!findAll(code[0], (m) => m.tagName !== 'span').next().done) add('unsupported markup inside highlighted code')
      } else if (classes(parent).includes('code-block-wrap')) {
        if (code.length) add('unsupported markup inside a component <pre>')
      } else {
        add('unsupported <pre> outside a highlighted block or component code sample')
      }
    }
    if (highlighted(n) && langOf(n) && !LANGUAGE.test(langOf(n)!)) add(`unsupported code language: ${langOf(n)}`)
    if (highlighted(n)) {
      if ((n.childNodes ?? []).some((c) => c.nodeName === '#text' && (c.value ?? '').trim())) {
        add('unsupported highlighted block: text outside its <pre>')
      }
      const kids = elements(n)
      const ok = kids.filter((k) => k.tagName === 'pre').length === 1 &&
        kids.every((k) => k.tagName === 'pre' || (k.tagName === 'button' && classes(k).includes('copy')) ||
          (k.tagName === 'span' && classes(k).includes('lang')))
      if (!ok) add('unsupported highlighted block: one <pre> plus copy button and language badge')
    }
    // A code group is exactly <div class="tabs"> (radio + label pairs) and
    // <div class="blocks"> (highlighted blocks), with nothing else in them.
    if (classes(n).includes('vp-code-group')) {
      const [tabs, blocks, ...rest] = elements(n)
      const shaped = !rest.length && tabs && blocks && classes(tabs).includes('tabs') && classes(blocks).includes('blocks') &&
        [n, tabs, blocks].every((m) => (m.childNodes ?? []).every((c) => c.tagName || !(c.value ?? '').trim()))
      const labels = shaped ? elements(tabs).filter((m) => m.tagName === 'label') : []
      const items = shaped ? elements(blocks) : []
      // The tabs are radio + label pairs in order, each label for its radio:
      // VitePress shows the block at the checked radio's position.
      const pairs = shaped ? elements(tabs) : []
      const paired = pairs.length === 2 * labels.length && labels.every((l, i) => {
        const radio = pairs[2 * i]
        return pairs[2 * i + 1] === l && radio.tagName === 'input' && attrs(radio).type === 'radio' &&
          Boolean(attrs(radio).id) && attrs(l).for === attrs(radio).id
      })
      if (!shaped || !labels.length || labels.length !== items.length || !items.every(highlighted) || !paired) {
        add('unsupported code group: only tabs and blocks, one label per highlighted block')
      }
      // A label is published as bold text, so it may hold only plain text.
      if (labels.some((l) => !plainText(l))) add('unsupported code-group label: plain text only')
    }
    // A diagram is an empty <div> with its source in data-mermaid.
    if (classes(n).includes('mermaid-diagram') && (!(attrs(n)['data-mermaid'] ?? '').trim() || (n.childNodes ?? []).length)) {
      add('unsupported mermaid diagram: an empty <div> with a data-mermaid source')
    }
    if (t === 'table') {
      // GFM has exactly one header row.
      const head = find(n, (m) => m.tagName === 'thead')
      if (!head) add('unsupported table: no header row')
      else if (elements(head).length !== 1 || elements(head)[0].tagName !== 'tr') add('unsupported table: more than one header row')
      if (find(n, (m) => 'colspan' in attrs(m) || 'rowspan' in attrs(m))) add('unsupported table: merged cells')
      // GFM drops cells past the header's count.
      const rows = [...findAll(n, (m) => m.tagName === 'tr')].map((r) => elements(r).length)
      if (rows.some((c) => c !== rows[0])) add('unsupported table: rows with different cell counts')
      for (const cell of findAll(n, (m) => m.tagName === 'td' || m.tagName === 'th')) {
        if (find(cell, (m) => BLOCK_IN_CELL.has(m.tagName!))) add('unsupported table: block content in a cell')
        // In text or in a link destination, a | would split the cell.
        if (textOf(cell).includes('|') || find(cell, (m) => (attrs(m).href ?? '').includes('|'))) {
          add('unsupported table: "|" in a cell')
        }
      }
    }
  }
  // Tabs, panels and code-group radios are matched by id.
  const seen = new Set<string>()
  for (const n of [root, ...findAll(root, (m) => attrs(m).id !== undefined)]) {
    const id = attrs(n).id
    if (id === undefined) continue
    if (seen.has(id)) add(`duplicate id="${id}"`)
    seen.add(id)
  }
  for (const n of [root, ...findAll(root, () => true)]) {
    if (!LINE_BLOCKS.has(n.tagName!)) continue
    for (const line of lines(n)) {
      const text = line.map((t) => t.value ?? '').join('').trimStart()
      const first = line.find((t) => (t.value ?? '').trim())
      const marker = MARKER.exec(text)?.[0]
      if (marker && !(first?.value ?? '').trimStart().startsWith(marker)) {
        add(`block text starts with a Markdown marker split across elements: ${text.slice(0, 40)}`)
      }
      // A line that starts with ::: is a container VitePress did not render
      // (a typo in its name); ::: in code, or later in a line, is text.
      // Literal {{ }} is not checked: Vue compiles every interpolation in
      // prose, so braces that survive were made literal on purpose (v-pre).
      const inCode = (t: El) => {
        for (let m = t.parentNode; m && m !== n; m = m.parentNode) if (m.tagName === 'code') return true
        return false
      }
      if (text.startsWith(':::') && first && !inCode(first)) add(`unrendered ::: container: ${text.slice(0, 60)}`)
      // Where one inline element closes and another with the same kind of
      // delimiter opens with nothing between them, the delimiters touch:
      // `a``b` is one code span, **a****b** and *a***b** misparse. And a "!"
      // right before a link turns it into an image.
      const inline = (t: El) => {
        const out: El[] = []
        for (let m = t.parentNode; m && m !== n; m = m.parentNode) if (INLINE_MARKUP.has(m.tagName ?? '')) out.push(m)
        return out
      }
      for (let i = 1; i < line.length; i++) {
        const [before, after] = [inline(line[i - 1]), inline(line[i])]
        const closed = before.filter((m) => !after.includes(m))
        const opened = after.filter((m) => !before.includes(m))
        const at = (textOf(n).trim() || '').slice(0, 40)
        const kinds = (els: El[]) => new Set(els.map((m) => DELIMITER[m.tagName ?? '']).filter(Boolean))
        const [c, o] = [kinds(closed), kinds(opened)]
        if ([...c].some((k) => o.has(k))) add(`adjacent inline elements with nothing between them: ${at}`)
        // Only when nothing closes between them: a closing delimiter (code,
        // bold...) already separates the ! from the [.
        // An in-page # link is reduced to its text, so it cannot become an image.
        const link = opened.find((m) => m.tagName === 'a' && !(attrs(m).href ?? '').trim().startsWith('#'))
        if (!closed.length && link && (line[i - 1].value ?? '').endsWith('!')) {
          add(`"!" right before a link: ${at}`)
        }
      }
    }
  }
  return [...new Set(problems)]
}

// Block syntax a line of text can start with: an ordered or bullet list
// item, an ATX heading, a quote, a table row, a code fence, a setext
// underline or a thematic break. Each alternative consumes at least one
// fixed character per step, so the regex does not backtrack badly.
const MARKER = /^(?:\d{1,9}[.)](?=\s|$)|[-+*](?=\s|$)|#{1,6}(?=\s|$)|>|\||`{3}|~{3}|=+[ \t]*$|(?:[-*_][ \t]*){3,}$)/
// Inline elements turndown writes with delimiters, and the delimiter kind.
const INLINE_MARKUP = new Set(['code', 'strong', 'em', 'a'])
const DELIMITER: Record<string, string> = { code: '`', strong: '*', em: '*' }
// Elements whose inline content starts a Markdown line.
const LINE_BLOCKS = new Set(['p', 'li', 'td', 'th', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'div', 'article', 'label'])
const BLOCKS = new Set([...LINE_BLOCKS, 'ul', 'ol', 'pre', 'table', 'thead', 'tbody', 'tr', 'hr'])

/**
 * The lines an element's own inline content makes: runs of text nodes
 * (inside inline elements, code included) up to a <br> or a block element,
 * which starts a line of its own. Dropped controls and chrome are left out.
 */
function lines(block: El): El[][] {
  const out: El[][] = [[]]
  const walk = (n: El) => {
    for (const c of n.childNodes ?? []) {
      if (c.nodeName === '#text') out[out.length - 1].push(c)
      else if (!c.tagName || SKIP.has(c.tagName) || classes(c).some((x) => SKIP_CLASS.includes(x))) continue
      else if (c.tagName === 'br' || BLOCKS.has(c.tagName)) out.push([])
      else walk(c)
    }
  }
  walk(block)
  return out
}

/**
 * Escapes a block marker at the start of a text node: a backslash before
 * the marker's punctuation. turndown has already removed the whitespace a
 * line starts with, so a node that still starts with whitespace is in the
 * middle of a line and left alone. checkSupported() fails a line whose
 * marker spans several text nodes, so the line's first node holds it.
 */
function leadingMarker(text: string): string {
  const marker = MARKER.exec(text)?.[0]
  if (!marker) return text
  const at = /^\d/.test(marker) ? marker.search(/[.)]/) : 0
  return text.slice(0, at) + '\\' + text.slice(at)
}

// Attributes, per element, that the 34 built pages use in their content
// (plus Vue's data-v-*; aria-label only on a heading's permalink).
const ATTRIBUTES: Record<string, string[]> = {
  a: ['href', 'class', 'rel', 'target', 'aria-label'], article: ['class'],
  button: ['aria-controls', 'aria-selected', 'class', 'id', 'role', 'title'], // title only "Copy Code", below
  div: ['aria-labelledby', 'class', 'data-mermaid', 'id', 'role', 'style'],
  h1: ['id', 'tabindex'], h2: ['id', 'tabindex'], h3: ['id', 'tabindex'], h4: ['id', 'tabindex'], h5: ['id', 'tabindex'],
  h6: ['id', 'tabindex'], input: ['checked', 'id', 'name', 'type'], label: ['data-title', 'for'], p: ['class'],
  pre: ['class', 'tabindex'], span: ['class', 'style'], table: ['tabindex'],
}

// Elements the 34 built pages contain inside their content.
const SUPPORTED_TAGS = new Set(['div', 'p', 'span', 'a', 'strong', 'em', 'code', 'pre', 'br', 'hr',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'blockquote', 'table', 'thead', 'tbody', 'tr', 'th', 'td',
  'button', 'input', 'label', 'article'])

/**
 * Resolves a link against the page and percent-encodes characters that could
 * end or break a Markdown destination; `&` is backslash-escaped (as in text)
 * so an entity-like run such as `&copy;` is not decoded by Markdown readers. In-page `#` links keep their text only.
 * checkSupported() fails any link that is not #, site-relative (/...),
 * http(s) or mailto, so no other scheme reaches this.
 */
export function linkTarget(href: string | undefined, pageUrl: string): string | null {
  if (!href || href.trim().startsWith('#')) return null
  return new URL(href.trim(), pageUrl).href
    .replace(/[()<>\\\s]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'))
    .split('&').join('\\&')
}

/** A fenced code block for turndown: <pre><code class="language-x">. */
const codeBlock = (text: string, lang: string | undefined, parent: El) =>
  element('pre', parent, [element('code', parent, [text], lang ? { class: `language-${lang}` } : {})])

// VitePress blocks, rewritten into plain HTML that turndown knows.
function rewrite(child: El, parent: El, cleanChild: (el: El) => void): El[] | null {
  const cls = classes(child)
  // Mermaid diagrams render in the browser from data-mermaid: keep the source.
  if (cls.includes('mermaid-diagram')) {
    let source: string
    try {
      source = decodeURIComponent(attrs(child)['data-mermaid'] ?? '')
    } catch {
      throw new Error('mermaid diagram with a malformed data-mermaid attribute')
    }
    return [codeBlock(source, 'mermaid', parent)]
  }
  // A highlighted block's <pre> takes the block's language; McpSetup's
  // config samples are plain <pre>.
  if (child.tagName === 'pre') return [codeBlock(textOf(child), langOf(child.parentNode!), parent)]
  // Code group: each block gets its tab label on the line before it.
  if (cls.includes('vp-code-group')) {
    const labels = elements(find(child, (n) => classes(n).includes('tabs'))!).filter((n) => n.tagName === 'label')
    const blocks = elements(find(child, (n) => classes(n).includes('blocks'))!)
    const wrapper = element('div', parent, blocks.flatMap((b, i) => [label(textOf(labels[i]), parent), b]))
    cleanChild(wrapper)
    return (wrapper.childNodes ?? []).map((c) => Object.assign(c, { parentNode: parent }))
  }
  return null
}

type Context = {
  pageUrl: string
  problems: string[]
  /** Tab label by tab id (McpSetup), for the panel that names it. */
  tabs: Map<string, string>
}

/** Cleans the tree in place, before any Markdown is written. */
function clean(node: El, ctx: Context): void {
  const out: El[] = []
  for (const child of node.childNodes ?? []) {
    if (!child.tagName) {
      if (child.nodeName === '#text') out.push(child)
      continue
    }
    if (SKIP.has(child.tagName) || classes(child).some((c) => SKIP_CLASS.includes(c))) continue
    if (attrs(child).role === 'tabpanel') out.push(label(ctx.tabs.get(attrs(child)['aria-labelledby'] ?? '') ?? '', node))
    const rewritten = rewrite(child, node, (el) => clean(el, ctx))
    if (rewritten) {
      out.push(...rewritten)
      continue
    }
    clean(child, ctx)
    if (child.tagName === 'a') {
      const target = linkTarget(attrs(child).href, ctx.pageUrl)
      if (!target) {
        out.push(...(child.childNodes ?? []).map((c) => Object.assign(c, { parentNode: node })))
        continue
      }
      child.attrs = [{ name: 'href', value: target }]
    }
    out.push(child)
  }
  node.childNodes = out
}

/** Escapes a trailing run of # that follows a space (or starts the text). */
function closingHashes(text: string): string {
  const end = text.trimEnd()
  let i = end.length
  while (i > 0 && end[i - 1] === '#') i--
  if (i === end.length || (i > 0 && !/\s/.test(end[i - 1]))) return text
  return end.slice(0, i) + '\\#'.repeat(end.length - i) + text.slice(end.length)
}

function service(): TurndownService {
  const td = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced', bulletListMarker: '-',
    emDelimiter: '*', hr: '---' })
  // turndown leaves `<`, `&` and `~` alone; escape them (CommonMark backslash
  // escapes) so text such as "<team>" never reads as an HTML tag, "&lt;"
  // never as an entity and "~x~" never as GFM strikethrough. turndown's own
  // escape already handles backslashes.
  // Also any block marker turndown leaves at the start of the text (see
  // MARKER), and a run of # after a space at the end of text, which would
  // close an ATX heading.
  const escape = td.escape.bind(td)
  td.escape = (text: string) =>
    // turndown escapes a leading ~~~ itself; undo that so every ~ gets
    // exactly one backslash.
    closingHashes(leadingMarker(escape(text).replace(/^\\~~~/, '~~~')
      .split('<').join('\\<').split('&').join('\\&').split('~').join('\\~')))
  // Tables keep their columns, one line per cell (checkSupported() allows
  // only inline content without "|" in cells).
  td.use(tables)
  td.addRule('tableCell', {
    filter: ['th', 'td'],
    replacement: (content, node) => {
      const first = node.parentNode?.firstElementChild === node
      return (first ? '| ' : ' ') + content.replace(/\s*\n+\s*/g, ' ').trim() + ' |'
    },
  })
  return td
}

/**
 * The page's content as Markdown, without the agent block: the VitePress doc
 * container (`.vp-doc`), or the page container for `layout: page` pages.
 * `problems` lists unsupported markup; generate() and verifyDist() fail on it.
 */
// ---------------------------------------------------------------------------
// Round trip: the copy, parsed back as CommonMark (+ GFM tables and
// strikethrough, which GFM readers apply), must have
// the same blocks and inline marks as the cleaned page it was written from.
// This catches any text that Markdown reads differently from the HTML
// (stray delimiters, markers, entities, fences...) without a rule per case.

const markdownParser = new MarkdownIt('commonmark', { html: false, linkify: false }).enable(['table', 'strikethrough'])

const BLOCK_TAGS = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'blockquote', 'pre', 'table',
  'thead', 'tbody', 'tr', 'th', 'td', 'hr', 'div', 'article', 'section', 'main'])

const href = (h: string) => {
  // linkTarget() escapes & as \& for Markdown; the page's link has a plain &.
  const plain = h.split('\\&').join('&')
  try {
    return decodeURI(plain)
  } catch {
    return plain
  }
}

/** Inline content as text with its marks: strong, em, code, link (href), line break, image. */
function inlineOf(nodes: El[]): string {
  let s = ''
  const walk = (n: El) => {
    if (n.nodeName === '#text') s += (n.value ?? '').replace(/\s+/g, ' ')
    else if (!n.tagName) return
    else if (n.tagName === 'br') s += '⟦br⟧'
    else if (n.tagName === 'img') s += `⟦img ${href(attrs(n).src ?? '')}⟧`
    // Inline code is compared exactly: a copy that changes a command fails.
    // Its text is quoted, with spaces shown as ␣, so the whitespace
    // normalization below cannot touch it.
    else if (n.tagName === 'code') s += `⟦code ${JSON.stringify(textOf(n)).split(' ').join('␣')}⟧`
    else {
      const mark = n.tagName === 'strong' || n.tagName === 'b' ? 's' : n.tagName === 'em' || n.tagName === 'i' ? 'e'
        : n.tagName === 'a' ? `a ${href(attrs(n).href ?? '')}` : n.tagName === 's' || n.tagName === 'del' ? 'd' : ''
      if (mark) s += `⟦${mark}⟧`
      for (const c of n.childNodes ?? []) walk(c)
      if (mark) s += `⟦/${mark[0]}⟧`
    }
  }
  for (const n of nodes) walk(n)
  // Whitespace at the edge of a mark sits outside its delimiters in Markdown.
  let prev = ''
  while (prev !== s) {
    prev = s
    s = s.replace(/(⟦(?:s|e|d|a [^⟧]*)⟧) /g, ' $1').replace(/ (⟦\/[sead]⟧)/g, '$1 ').replace(/⟦s⟧⟦\/s⟧|⟦e⟧⟦\/e⟧/g, '')
      .replace(/ ?⟦br⟧ ?/g, '⟦br⟧').replace(/ {2,}/g, ' ')
  }
  return s.trim().replace(/^(?:⟦br⟧)+|(?:⟦br⟧)+$/g, '').trim()
}

/** The blocks of a container, as comparable strings; inline runs between blocks are paragraphs. */
function blocksOf(container: El): string[] {
  const out: string[] = []
  let run: El[] = []
  const flush = () => {
    const text = inlineOf(run)
    if (text) out.push(`p: ${text}`)
    run = []
  }
  for (const c of container.childNodes ?? []) {
    if (!c.tagName || !BLOCK_TAGS.has(c.tagName)) {
      if (c.nodeName === '#text' || c.tagName) run.push(c)
      continue
    }
    flush()
    const t = c.tagName
    if (t === 'p') {
      const text = inlineOf(c.childNodes ?? [])
      if (text) out.push(`p: ${text}`)
    } else if (/^h[1-6]$/.test(t)) out.push(`${t}: ${inlineOf(c.childNodes ?? [])}`)
    else if (t === 'ul' || t === 'ol') {
      out.push(`${t}[${elements(c).filter((li) => li.tagName === 'li').map((li) => `[${blocksOf(li).join(' | ')}]`).join(' ')}]`)
    } else if (t === 'blockquote') out.push(`quote[${blocksOf(c).join(' | ')}]`)
    else if (t === 'pre') {
      const code = elements(c).find((m) => m.tagName === 'code')
      out.push(`code ${(code && langOf(code)) ?? ''}: ${textOf(c).replace(/\n$/, '')}`)
    } else if (t === 'table') {
      const rows = [...findAll(c, (m) => m.tagName === 'tr')]
      out.push(`table[${rows.map((r) => elements(r).map((cell) => `${cell.tagName} ${inlineOf(cell.childNodes ?? [])}`).join(' ¦ ')).join(' / ')}]`)
    } else if (t === 'hr') out.push('hr')
    else out.push(...blocksOf(c))
  }
  flush()
  return out
}

/**
 * Parses a copy's Markdown (without the agent block) and compares it with
 * the cleaned page: null when they match, else the first block that differs.
 */
export function roundTrip(source: El, markdown: string): string | null {
  const parsed = parseFragment(markdownParser.render(markdown)) as unknown as El
  const want = blocksOf(source)
  const got = blocksOf(parsed)
  for (let i = 0; i < Math.max(want.length, got.length); i++) {
    if (want[i] !== got[i]) {
      const cut = (b: string | undefined) => (b === undefined ? '(none)' : JSON.stringify(b.length > 120 ? b.slice(0, 120) + '...' : b))
      return `Markdown reads differently from the page at block ${i + 1}: page ${cut(want[i])}, copy ${cut(got[i])}`
    }
  }
  return null
}

/** roundTrip() for a cleaned HTML fragment, for tests. */
export const roundTripHtml = (html: string, markdown: string) => roundTrip(parseFragment(html) as unknown as El, markdown)

export function htmlToMarkdown(html: string, pageUrl: string): {
  markdown: string
  problems: string[]
  /** The round trip of a copy's body against this page. */
  check: (markdown: string) => string | null
} {
  const none = () => null
  const document = parse(html) as unknown as El
  // A layout: page page has one .VPPage, a doc page one .vp-doc: anything
  // else (none, two, or both kinds) is ambiguous and fails.
  const containers = [...findAll(document, (n) => classes(n).includes('VPPage') || classes(n).includes('vp-doc'))]
  if (containers.length !== 1) {
    return { markdown: '\n', problems: [`${containers.length} content containers (.vp-doc or .VPPage), want exactly one`], check: none }
  }
  const root = containers[0]
  const problems = checkSupported(root)
  // rewrite() relies on the shapes checkSupported() enforces: convert nothing otherwise.
  if (problems.length) return { markdown: '\n', problems, check: none }
  const tabs = new Map([...findAll(root, (n) => attrs(n).role === 'tab')].map((n) => [attrs(n).id ?? '', textOf(n).trim()]))
  clean(root, { pageUrl, problems, tabs })
  const markdown = service().turndown(serialize(root as never)).trim() + '\n'
  if (!markdown.trim()) problems.push('page converts to no content')
  const check = (md: string) => roundTrip(root, md)
  const mismatch = check(markdown)
  if (mismatch) problems.push(mismatch)
  return { markdown, problems, check }
}

// ---------------------------------------------------------------------------

/**
 * Whether a built page was written to the end: parse5 must have read real
 * </body> and </html> end tags (a comment or text holding "</html>" does
 * not count).
 */
export function complete(html: string): boolean {
  const document = parse(html, { sourceCodeLocationInfo: true }) as unknown as El
  type Located = El & { sourceCodeLocation?: { endTag?: unknown } | null }
  const htmlEl = find(document, (n) => n.tagName === 'html') as Located | null
  const body = find(document, (n) => n.tagName === 'body') as Located | null
  return Boolean(htmlEl?.sourceCodeLocation?.endTag && body?.sourceCodeLocation?.endTag)
}

/** A built file as UTF-8; an invalid byte fails instead of becoming U+FFFD. */
function readUtf8(path: string): string {
  try {
    // ignoreBOM keeps a byte order mark in the text, so a copy that starts
    // with one fails the agent-block check like any other prefix.
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(path))
  } catch (e) {
    if (e instanceof TypeError) throw new Error(`${path}: not valid UTF-8`)
    throw e
  }
}

/** Page stems whose URL nginx.conf answers itself (`location = /...`). */
export const RESERVED_PAGES = ['healthz', 'readyz', '404']

/** A docs page: its source, the HTML VitePress builds from it, its copy and its URL. */
export type Page = { src: string; html: string; copy: string; url: string }

/**
 * The pages the docs sources build to, as VitePress (cleanUrls) maps them:
 * `mcp/connecting.md` -> `mcp/connecting.html`, copy `mcp/connecting.md`,
 * URL `/mcp/connecting`; `api/index.md` -> `api/index.html`, URL `/api/`.
 * Source names are checked as written, since they become URLs unencoded.
 */
export function sourcePages(sources: string[]): Page[] {
  const problems: string[] = []
  const pages = [...sources].sort().map((src) => {
    // No dot before .md: a name such as x.md.md, x.html.md or x.png.md
    // would have a URL nginx serves as a copy, a page or an image.
    if (!/^[A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+)*\.md$/.test(src)) {
      problems.push(`${src}: source paths may use only letters, digits, "_", "-" and "/", then .md`)
    }
    const stem = src.replace(/\.md$/, '')
    // URLs nginx answers itself (nginx.conf): health checks, the 404 page, assets.
    const [first] = stem.split('/')
    if (RESERVED_PAGES.includes(stem) || (first === 'assets' && stem !== 'assets')) {
      problems.push(`${src}: its URL /${stem} is reserved in nginx.conf`)
    }
    const html = `${stem}.html`
    return { src, html, copy: src, url: pageOf(html).url }
  })
  // x.md and x/index.md both answer /x/ in nginx.
  const stems = new Set(pages.map((p) => p.src.replace(/\.md$/, '')))
  for (const p of pages) {
    const stem = p.src.replace(/\.md$/, '')
    if (!/(^|\/)index$/.test(stem) && stems.has(`${stem}/index`)) problems.push(`${p.src} and ${stem}/index.md would share the URL /${stem}/`)
  }
  // The home page must be among them: an empty or partial docs tree fails.
  if (!sources.includes('index.md')) problems.push('no index.md: the docs sources have no home page')
  if (problems.length) throw new Error(problems.join('\n'))
  return pages
}

/**
 * Files in dist that belong to no docs page: a .md file that is the copy
 * of no page, an HTML page (404 aside) with no source, for which nginx
 * would advertise a copy that does not exist, and anything that is not a
 * directory or regular file.
 */
function strayFiles(distDir: string, pages: Page[]): string[] {
  const problems: string[] = []
  const copies = new Set(pages.map((p) => p.copy))
  const htmls = new Set(pages.map((p) => p.html))
  const entries = readdirSync(distDir, { recursive: true, withFileTypes: true })
  const path = (e: (typeof entries)[number]) => relative(distDir, join(e.parentPath, e.name)).split(sep).join('/')
  // A build holds only directories and regular files: a link could point
  // pages or copies outside it.
  for (const e of entries) if (!e.isFile() && !e.isDirectory()) problems.push(`${path(e)}: not a regular file or directory`)
  const files = entries.filter((e) => e.isFile()).map(path).sort()
  for (const md of files.filter((f) => f.endsWith('.md'))) {
    if (!copies.has(md)) problems.push(`/${md}: no page for this copy`)
  }
  for (const html of files.filter((f) => f.endsWith('.html') && f !== '404.html')) {
    if (!htmls.has(html)) problems.push(`${html}: no docs source for this page`)
  }
  return problems
}

/** A built page's HTML, or null when it was not built. */
function builtHtml(distDir: string, page: Page): string | null {
  try {
    return readUtf8(join(distDir, page.html))
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw e
  }
}

/**
 * Writes a copy for the page of every docs source (`sources`, paths such as
 * `mcp/connecting.md`); returns the pages written. Fails, writing nothing,
 * on a page that was not built, unsupported markup or leftover syntax.
 */
export function generate(distDir: string, sources: string[]): string[] {
  const pages = sourcePages(sources)
  // The dist-level checks verifyDist() makes that need no copy (stray
  // copies and pages, anything not a directory or regular file) run first,
  // before any file is read: a run that verification would reject reads
  // and writes nothing.
  const stray = strayFiles(distDir, pages)
  if (stray.length) throw new Error(stray.join('\n'))
  const problems: string[] = []
  const copies: [string, string][] = []
  for (const page of pages) {
    const html = builtHtml(distDir, page)
    if (html === null) {
      problems.push(`${page.src}: not built (no ${page.html})`)
      continue
    }
    // parse5 repairs a cut-off file silently, so check the end first.
    if (!complete(html)) {
      problems.push(`${page.html}: truncated, no closing </html>`)
      continue
    }
    const converted = htmlToMarkdown(html, page.url)
    for (const p of converted.problems) problems.push(`${page.html}: ${p}`)
    copies.push([page.copy, AGENT_BLOCK + '\n' + converted.markdown])
  }
  // generate() writes into a fresh build only: an existing copy is never
  // overwritten, so a failed write cannot leave old and new copies mixed.
  for (const [copy] of copies) {
    try {
      lstatSync(join(distDir, copy))
      problems.push(`/${copy}: already exists; generate expects a fresh build`)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    }
  }
  // Nothing is written unless every page converts.
  if (problems.length) throw new Error(problems.join('\n'))
  // Every copy this run writes is new (none existed above, and 'wx' never
  // overwrites), so a failed write removes them all: nothing is left half
  // written. A path is recorded before its write, since the write can fail
  // after creating the file. A write refused because the file already
  // exists created nothing of ours, so that path is not removed.
  const written: string[] = []
  for (const [copy, text] of copies) {
    const path = join(distDir, copy)
    written.push(path)
    try {
      writeFileSync(path, text, { flag: 'wx' })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') written.pop()
      const left: string[] = []
      for (const done of written) {
        try {
          unlinkSync(done)
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ENOENT') left.push(`${relative(distDir, done)}: ${(e as Error).message}`)
        }
      }
      const message = `/${copy}: ${(error as Error).message}`
      throw new Error(left.length ? `${message}\ncould not remove:\n${left.join('\n')}` : message, { cause: error })
    }
  }
  return pages.map((p) => p.html)
}

/** Problems with one copy's agent block and body. */
export function checkCopy(copy: string): string[] {
  const problems: string[] = []
  if (!copy.startsWith(AGENT_BLOCK + '\n')) problems.push('does not start with the agent block and a blank line')
  if (!AGENT_BLOCK_RE.test(copy)) problems.push('agent block does not match the strip regex')
  if (!copy.replace(AGENT_BLOCK_RE, '').trim()) problems.push('has no content')
  return problems
}

/**
 * The page of every docs source must be built and have a valid copy, and
 * dist must hold no other copy and no other page.
 */
export function verifyDist(distDir: string, sources: string[]): string[] {
  const pages = sourcePages(sources)
  // Checked first: a page is read only from a build of directories and
  // regular files.
  const problems = strayFiles(distDir, pages)
  if (problems.some((p) => p.endsWith(': not a regular file or directory'))) return problems
  for (const page of pages) {
    const html = builtHtml(distDir, page)
    if (html === null) {
      problems.push(`${page.src}: not built (no ${page.html})`)
      continue
    }
    let text: string
    try {
      text = readUtf8(join(distDir, page.copy))
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
      problems.push(`${page.html}: no Markdown copy at /${page.copy}`)
      continue
    }
    for (const p of checkCopy(text)) problems.push(`/${page.copy}: ${p}`)
    // The copy must be exactly what its page converts to now: a stale,
    // edited or truncated copy fails.
    if (!complete(html)) problems.push(`${page.html}: truncated, no closing </html>`)
    const converted = htmlToMarkdown(html, page.url)
    for (const p of converted.problems) problems.push(`${page.html}: ${p}`)
    // The copy on disk, parsed back, must read like its page.
    if (!converted.problems.length) {
      const mismatch = converted.check(text.replace(AGENT_BLOCK_RE, ''))
      if (mismatch) problems.push(`/${page.copy}: ${mismatch}`)
      if (text !== AGENT_BLOCK + '\n' + converted.markdown) {
        problems.push(`/${page.copy}: differs from its page ${page.html} (stale or truncated)`)
      }
    }
  }
  return problems
}

if (import.meta.main) {
  const distDir = process.env.MD_DIST_DIR ?? join(import.meta.dir, '..', 'docs', '.vitepress', 'dist')
  // Always compare with the docs sources, also for an MD_DIST_DIR build.
  const docsDir = process.env.MD_DOCS_DIR ?? join(import.meta.dir, '..', 'docs')
  // Paths as written; only the platform separator becomes "/".
  const sources = (await getMarkdownFiles(docsDir)).map((f) => relative(docsDir, f).split(sep).join('/'))
  const pages = generate(distDir, sources)
  const problems = verifyDist(distDir, sources)
  if (problems.length) {
    console.error(`Markdown copies failed verification:\n- ${problems.join('\n- ')}`)
    process.exit(1)
  }
  console.log(`Wrote ${pages.length} Markdown copies to ${distDir}`)
}
