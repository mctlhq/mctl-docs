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
// container and strips what a reader cannot see or use (hidden parts, scripts,
// controls, header anchors, in-page links) and resolves links; turndown then
// writes the Markdown and does the escaping, list nesting and code fencing.
//
// Every copy starts with the agent block below. Keep it STABLE: some citation
// systems hash whole pages, so a block that changes (a date, a version, a
// count, a page URL) makes every page look changed although its text did not.
// It holds only fixed URLs, is byte-identical on every page, changes only when
// an endpoint changes, and its only top-level key is `agent`: readers strip
// front matter of exactly that shape (AGENT_BLOCK_RE) before hashing.
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { parse, serialize } from 'parse5'
import TurndownService from 'turndown'
import { strikethrough, tables } from 'turndown-plugin-gfm'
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
// HTML tree cleaning (parse5 default tree adapter nodes)

type El = {
  nodeName: string
  tagName?: string
  attrs?: { name: string; value: string }[]
  childNodes?: El[]
  parentNode?: El | null
  namespaceURI?: string
  value?: string
}

const SKIP = new Set(['script', 'style', 'template', 'noscript', 'svg', 'canvas', 'button', 'input',
  'textarea', 'select', 'form', 'dialog', 'nav', 'video', 'iframe', 'object', 'embed'])
// Chrome with no meaning outside the browser: heading permalinks, the code
// block language badge and copy button.
const SKIP_CLASS = ['header-anchor', 'lang', 'copy']

const attrs = (node: El) => Object.fromEntries((node.attrs ?? []).map((a) => [a.name, a.value]))
const classes = (node: El) => (attrs(node).class ?? '').split(/\s+/).filter(Boolean)
const textNode = (value: string, parentNode: El): El => ({ nodeName: '#text', value, parentNode })
// Text as displayed in code: a <br> is a line break, hidden parts are left out.
// A control's own visible text, such as a tab button's label: the control
// itself may be a skipped element, its hidden or skipped parts are left out.
const labelOf = (node: El): string => (node.childNodes ?? []).map(textOf).join('')
const textOf = (node: El): string =>
  node.nodeName === '#text' ? node.value ?? ''
    : node.tagName && (hidden(node) || SKIP.has(node.tagName)) ? ''
    : node.tagName === 'br' ? '\n'
    : (node.childNodes ?? []).map(textOf).join('')

function element(tagName: string, parentNode: El, children: (El | string)[], attrList: Record<string, string> = {}): El {
  const el: El = {
    nodeName: tagName, tagName, parentNode, namespaceURI: 'http://www.w3.org/1999/xhtml', childNodes: [],
    attrs: Object.entries(attrList).map(([name, value]) => ({ name, value })),
  }
  el.childNodes = children.map((c) => (typeof c === 'string' ? textNode(c, el) : Object.assign(c, { parentNode: el })))
  return el
}

// Inline styles allowed inside page content and on its ancestors. Rather than
// interpret CSS, a style must be custom properties with plain values, or one
// of the literal forms VitePress and our components emit (listed from the
// 34 built pages):
//   div  style="position:relative;"                 (VitePress content wrapper)
//   div[role=tabpanel] style="display:none;"        (McpSetup's inactive tabs, v-show)
//   span style="--shiki-light:#RRGGBB;--shiki-dark:#RRGGBB;" (Shiki colours, inside code)
// Anything else fails the build with the element and its style.
// Checked one declaration at a time (split on ;), so the regex cannot backtrack.
const STYLE_DECL = /^\s*--[A-Za-z0-9_-]+\s*:[A-Za-z0-9.% -]*$/
const styleGrammar = (style: string) => style.split(';').every((d) => d.trim() === '' || STYLE_DECL.test(d))
const STYLE_EXCEPTIONS: { allows: (n: El) => boolean; style: RegExp }[] = [
  { allows: (n) => n.tagName === 'div', style: /^position:relative;$/ },
  { allows: (n) => n.tagName === 'div' && attrs(n).role === 'tabpanel', style: /^display:none;$/ },
  { allows: (n) => n.tagName === 'span', style: /^--shiki-light:#[0-9A-Fa-f]{6};--shiki-dark:#[0-9A-Fa-f]{6};$/ },
]

/** Problems with inline styles and <style> elements in the content and around it. */
export function checkStyles(root: El): string[] {
  const problems: string[] = []
  const check = (n: El) => {
    const style = attrs(n).style
    if (style === undefined || styleGrammar(style)) return
    if (STYLE_EXCEPTIONS.some((e) => e.allows(n) && e.style.test(style))) return
    problems.push(`inline style not allowed: <${n.tagName} style="${style}">`)
  }
  const visit = (n: El) => {
    if (!n.tagName) return
    if (n.tagName === 'style') problems.push('<style> element in page content')
    check(n)
    for (const c of n.childNodes ?? []) visit(c)
  }
  visit(root)
  for (let n = root.parentNode; n?.tagName; n = n.parentNode) check(n)
  return problems
}

/** A label line placed before a block: tabs show one block at a time, a copy shows them all. */
const label = (text: string, parent: El) => element('p', parent, [element('strong', parent, [text.trim()])])

function hidden(node: El): boolean {
  const a = attrs(node)
  // Inline styles are not interpreted here: checkStyles() fails the build
  // on any style that could change visibility. An inactive tab panel's
  // display:none is allowed there; the copy shows every tab under its label.
  return 'hidden' in a || 'inert' in a || a['aria-hidden'] === 'true' || (a.type ?? '').trim().toLowerCase() === 'hidden' ||
    classes(node).some((c) => SKIP_CLASS.includes(c))
}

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

/**
 * Resolves a link against the page. Only web and mail links survive; any
 * other scheme (javascript:, data: ...) and in-page `#` links lose their link
 * and keep their text. Characters that could end or break a Markdown
 * destination are percent-encoded.
 */
export function linkTarget(href: string | undefined, pageUrl: string): string | null {
  if (!href || href.trim().startsWith('#')) return null
  let url: URL
  try {
    url = new URL(href.trim(), pageUrl)
  } catch {
    return null
  }
  if (!['http:', 'https:', 'mailto:'].includes(url.protocol)) return null
  return url.href.replace(/[()<>\\\s]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'))
}

// VitePress-specific blocks, rewritten into plain HTML that turndown knows.
// `cleanChild` cleans an element that is kept as it is, like any other.
function rewrite(child: El, parent: El, cleanChild: (el: El) => void): El[] | null {
  const cls = classes(child)
  // Mermaid diagrams render in the browser from data-mermaid: keep the source.
  if (cls.includes('mermaid-diagram')) {
    let source = attrs(child)['data-mermaid'] ?? ''
    try {
      source = decodeURIComponent(source)
    } catch {}
    return [element('pre', parent, [element('code', parent, [source], { class: 'language-mermaid' })])]
  }
  // Any <pre> (a component's config sample, a plain pre>code, the pre of a
  // highlighted block) is converted through textOf, so <br> is a line break
  // and hidden or skipped parts stay out. A language-x class on the pre, its
  // code or the highlighted block around it is kept.
  if (child.tagName === 'pre') {
    const code = (child.childNodes ?? []).find((n) => n.tagName === 'code')
    const langOf = (n: El | undefined) => n && classes(n).map((c) => /^language-(\S+)$/.exec(c)?.[1]).find(Boolean)
    const lang = langOf(code) ?? langOf(child)
    return [element('pre', parent, [element('code', parent, [textOf(child)], lang ? { class: `language-${lang}` } : {})])]
  }
  // Highlighted code: <div class="language-x"><pre><code>. Give the code
  // element the language class turndown's fenced rule reads.
  const lang = cls.map((c) => /^language-(\S+)$/.exec(c)?.[1]).find(Boolean)
  if (lang) {
    // Give every pre>code inside the block the language, then let the block
    // be cleaned like any other element: hidden and skipped parts stay out,
    // and every visible pre and prose in it is kept.
    for (const code of findAll(child, (n) => n.tagName === 'code' && n.parentNode?.tagName === 'pre')) {
      if (!classes(code).some((c) => c.startsWith('language-'))) {
        // Added to the existing classes, which may matter (a class that hides).
        const rest = (code.attrs ?? []).filter((a) => a.name !== 'class')
        code.attrs = [...rest, { name: 'class', value: [...classes(code), `language-${lang}`].join(' ') }]
      }
    }
    return null
  }
  // Code group: each block gets its tab label on the line before it.
  if (cls.includes('vp-code-group')) {
    const tabs = find(child, (n) => classes(n).includes('tabs'))
    // A label that is hidden, or inside something hidden, labels nothing.
    const shown = (n: El) => {
      for (let m: El | null | undefined = n; m && m !== child; m = m.parentNode) {
        if (hidden(m) || SKIP.has(m.tagName ?? '')) return false
      }
      return true
    }
    const labels = (tabs?.childNodes ?? []).filter((n) => n.tagName === 'label').map((n) => (shown(n) ? labelOf(n) : ''))
    const blocks = (find(child, (n) => classes(n).includes('blocks'))?.childNodes ?? []).filter((n) => n.tagName)
    const out: El[] = []
    blocks.forEach((b, i) => {
      // Blocks pair with tabs by position, as VitePress pairs them. A block
      // that is hidden, or sits in a hidden wrapper inside the group,
      // publishes nothing, its label included.
      for (let n: El | null | undefined = b; n && n !== child; n = n.parentNode) {
        if (hidden(n) || SKIP.has(n.tagName ?? '')) return
      }
      if (labels[i]) out.push(label(labels[i], parent))
      const rewritten = rewrite(b, parent, cleanChild)
      if (rewritten) out.push(...rewritten)
      else {
        // Clean the block itself, not only its children: a wrapper holds it.
        const wrapper = element('div', parent, [b])
        cleanChild(wrapper)
        out.push(...(wrapper.childNodes ?? []).map((c) => Object.assign(c, { parentNode: parent })))
      }
    })
    return out
  }
  return null
}

type Context = {
  pageUrl: string
  leftovers: string[]
  /** Label of a tab panel, from the tab that names it by id. */
  tabLabel: (panel: El) => string | null
}

/**
 * Tab panels are labelled by the tab that points at them: the panel's
 * aria-labelledby names the tab, or the tab's aria-controls names the panel.
 */
function tabLabels(document: El): Context['tabLabel'] {
  const byTabId = new Map<string, string>()
  const byPanelId = new Map<string, string>()
  for (const tab of findAll(document, (n) => attrs(n).role === 'tab')) {
    // A tab that is hidden, or inside something hidden or skipped (the tab
    // itself is a button, which is skipped as a control), labels nothing.
    let shown = !hidden(tab)
    for (let n: El | null | undefined = tab.parentNode; n?.tagName; n = n.parentNode) {
      if (hidden(n) || SKIP.has(n.tagName)) shown = false
    }
    if (!shown) continue
    const a = attrs(tab)
    const text = labelOf(tab).trim()
    if (a.id) byTabId.set(a.id, text)
    if (a['aria-controls']) byPanelId.set(a['aria-controls'], text)
  }
  return (panel) => {
    const a = attrs(panel)
    if (a.role !== 'tabpanel') return null
    return byTabId.get(a['aria-labelledby'] ?? '') ?? byPanelId.get(a.id ?? '') ?? null
  }
}

/** Cleans the tree in place, before any Markdown is written. Inside code the markup is copied as it is. */
function clean(node: El, ctx: Context, inCode = false): void {
  const out: El[] = []
  for (const child of node.childNodes ?? []) {
    if (!child.tagName) {
      if (child.nodeName === '#text') out.push(child)
      continue
    }
    if (hidden(child) || SKIP.has(child.tagName)) continue
    const tab = ctx.tabLabel(child)
    if (tab) out.push(label(tab, node))
    const rewritten = rewrite(child, node, (el) => clean(el, ctx, inCode))
    if (rewritten) {
      out.push(...rewritten)
      continue
    }
    clean(child, ctx, inCode || ['pre', 'code', 'kbd', 'samp'].includes(child.tagName))
    // Images keep a resolved web address (alt text may be empty), or are
    // dropped and leave their alt text.
    if (child.tagName === 'img') {
      const { alt = '', src } = attrs(child)
      const target = linkTarget(src, ctx.pageUrl)
      if (!target) {
        if (alt.trim()) out.push(textNode(alt, node))
        continue
      }
      child.attrs = [{ name: 'alt', value: alt }, { name: 'src', value: target }]
    }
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
  // A ::: line that reached the page as text is a container VitePress did
  // not render (a typo in its name). This reads parse5 text nodes outside
  // code. Literal {{ }} is not checked: Vue compiles every interpolation in
  // prose, so braces that survive were made literal on purpose (v-pre).
  if (!inCode) {
    for (const c of node.childNodes) {
      if (c.nodeName !== '#text') continue
      const t = c.value ?? ''
      if (/^\s*:::/m.test(t)) ctx.leftovers.push(`::: container: ${t.trim().slice(0, 60)}`)
    }
  }
}

function service(): TurndownService {
  const td = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced', bulletListMarker: '-',
    emDelimiter: '*', hr: '---' })
  // turndown leaves `<` alone; escape it so text such as "<team>" never reads
  // as an HTML tag. turndown's own escape already handles backslashes.
  const escape = td.escape.bind(td)
  td.escape = (text: string) => escape(text).split('<').join('\\<')
  // Tables keep their columns. A cell is one line, and a `|` in it, code
  // included, becomes `\|` so it does not split the cell. Backslashes stay
  // as they are: GFM turns exactly `\|` back into `|` before reading the cell,
  // so `a\|b` written as `a\\|b` reads as `a\|b` again.
  td.use([tables, strikethrough])
  td.addRule('tableCell', {
    filter: ['th', 'td'],
    replacement: (content, node) => {
      const first = node.parentNode?.firstElementChild === node
      return (first ? '| ' : ' ') + content.replace(/\s*\n+\s*/g, ' ').split('|').join('\\|').trim() + ' |'
    },
  })
  // A table with merged cells, or code blocks in cells, has no GFM form;
  // keep it as (cleaned) HTML so no column, cell or line is lost.
  td.addRule('spannedTable', {
    // Multi-line code, lists or quotes in a cell have no GFM form either.
    filter: (node) => node.nodeName === 'TABLE' && Boolean(node.querySelector('[colspan], [rowspan], pre, ul, ol, blockquote')),
    replacement: (_content, node) => '\n\n' + (node as HTMLElement).outerHTML + '\n\n',
  })
  // A line break inside a heading would end the ATX heading early.
  td.addRule('headingBreak', {
    filter: (node) => node.nodeName === 'BR' && /^H[1-6]$/.test(node.parentNode?.nodeName ?? ''),
    replacement: () => ' ',
  })
  return td
}

/**
 * The page's content as Markdown, without the agent block: the VitePress doc
 * container (`.vp-doc`), or the page container for `layout: page` pages.
 */
export function htmlToMarkdown(html: string, pageUrl: string): { markdown: string; leftovers: string[] } {
  const document = parse(html) as unknown as El
  const root = find(document, (n) => classes(n).includes('vp-doc')) ??
    find(document, (n) => classes(n).includes('VPPage')) ??
    find(document, (n) => n.tagName === 'main')
  if (!root) throw new Error('no content container (.vp-doc, .VPPage or main)')
  // The container, or anything around it, may be hidden, not only what it
  // holds: then the page publishes nothing (and the build check fails).
  for (let n: El | null | undefined = root; n?.tagName; n = n.parentNode) {
    if (hidden(n)) return { markdown: '\n', leftovers: [] }
  }
  const leftovers: string[] = checkStyles(root)
  clean(root, { pageUrl, leftovers, tabLabel: tabLabels(document) })
  const markdown = service().turndown(serialize(root as never)).trim() + '\n'
  return { markdown, leftovers }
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

function walk(dir: string, base = dir): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => {
      const full = join(dir, e.name)
      return e.isDirectory() ? walk(full, base) : [relative(base, full).split('\\').join('/')]
    })
    .sort()
}

/**
 * The pages VitePress built: every HTML file but the 404 page. `x.html` and
 * `x/index.html` both answer `/x/` in nginx, so a build with both fails.
 */
export function builtPages(distDir: string): string[] {
  const pages = walk(distDir).filter((p) => p.endsWith('.html') && p !== '404.html')
  if (!pages.includes('index.html')) throw new Error(`${distDir} has no index.html: not a complete build`)
  const set = new Set(pages)
  for (const p of pages) {
    const dirIndex = p.replace(/\.html$/, '/index.html')
    if (!/(^|\/)index\.html$/.test(p) && set.has(dirIndex)) {
      throw new Error(`${p} and ${dirIndex} would share the URL ${pageOf(dirIndex).url}; rename one`)
    }
  }
  return pages
}

/** Writes the copies; returns the pages written. Fails on leftover VitePress syntax. */
export function generate(distDir: string): string[] {
  const pages = builtPages(distDir)
  const problems: string[] = []
  for (const page of pages) {
    const { url, copy } = pageOf(page)
    const html = readFileSync(join(distDir, page), 'utf8')
    // parse5 repairs a cut-off file silently, so check the end first.
    if (!complete(html)) {
      problems.push(`${page}: truncated, no closing </html>`)
      continue
    }
    const { markdown, leftovers } = htmlToMarkdown(html, url)
    for (const l of leftovers) problems.push(`${page}: leftover ${l}`)
    writeFileSync(join(distDir, copy), AGENT_BLOCK + '\n' + markdown)
  }
  if (problems.length) throw new Error(problems.join('\n'))
  return pages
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
 * Every built page must have a valid copy, and every copy a page. With
 * `sources` (docs page paths such as `mcp/connecting.md`), every source page
 * must also have been built, so a partial build fails.
 */
export function verifyDist(distDir: string, sources?: string[]): string[] {
  const problems: string[] = []
  const pages = builtPages(distDir)
  for (const src of sources ?? []) {
    const html = src.replace(/\.md$/, '.html')
    if (!pages.includes(html)) problems.push(`${src}: not built (no ${html})`)
  }
  const copies = new Set(pages.map((p) => pageOf(p).copy))
  for (const page of pages) {
    const { copy } = pageOf(page)
    if (!existsSync(join(distDir, copy))) {
      problems.push(`${page}: no Markdown copy at /${copy}`)
      continue
    }
    const text = readFileSync(join(distDir, copy), 'utf8')
    for (const p of checkCopy(text)) problems.push(`/${copy}: ${p}`)
    // The copy must be exactly what its page converts to now: a stale,
    // edited or truncated copy fails.
    const html = readFileSync(join(distDir, page), 'utf8')
    if (!complete(html)) problems.push(`${page}: truncated, no closing </html>`)
    const converted = htmlToMarkdown(html, pageOf(page).url)
    for (const l of converted.leftovers) problems.push(`${page}: leftover ${l}`)
    const expected = AGENT_BLOCK + '\n' + converted.markdown
    if (text !== expected) problems.push(`/${copy}: differs from its page ${page} (stale or truncated)`)
  }
  for (const md of walk(distDir).filter((p) => p.endsWith('.md'))) {
    if (!copies.has(md)) problems.push(`/${md}: no page for this copy`)
  }
  return problems
}

if (import.meta.main) {
  const distDir = process.env.MD_DIST_DIR ?? join(import.meta.dir, '..', 'docs', '.vitepress', 'dist')
  // Always compare with the docs sources, also for an MD_DIST_DIR build.
  const docsDir = process.env.MD_DOCS_DIR ?? join(import.meta.dir, '..', 'docs')
  const sources = (await getMarkdownFiles(docsDir)).map((f) => relative(docsDir, f).split('\\').join('/'))
  const pages = generate(distDir)
  const problems = verifyDist(distDir, sources)
  if (problems.length) {
    console.error(`Markdown copies failed verification:\n- ${problems.join('\n- ')}`)
    process.exit(1)
  }
  console.log(`Wrote ${pages.length} Markdown copies to ${distDir}`)
}
