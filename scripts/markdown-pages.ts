// Writes a Markdown copy of every page VitePress built, next to its HTML, for
// AI agents:
//
//   dist/mcp/connecting.html        -> dist/mcp/connecting.md        (https://docs.mctl.ai/mcp/connecting.md)
//   dist/getting-started/index.html -> dist/getting-started/index.md (https://docs.mctl.ai/getting-started/index.md)
//   dist/index.html                 -> dist/index.md                 (https://docs.mctl.ai/index.md)
//
// A copy sits at the page URL plus `.md`, and a directory page (`/api/`) at
// `index.md` inside it. nginx also answers a page URL with its copy when the
// request asks for `Accept: text/markdown`.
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
const textOf = (node: El): string =>
  node.nodeName === '#text' ? node.value ?? '' : (node.childNodes ?? []).map(textOf).join('')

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

function hidden(node: El): boolean {
  const a = attrs(node)
  return 'hidden' in a || 'inert' in a || a['aria-hidden'] === 'true' || a.type === 'hidden' ||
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
function rewrite(child: El, parent: El): El[] | null {
  const cls = classes(child)
  // Mermaid diagrams render in the browser from data-mermaid: keep the source.
  if (cls.includes('mermaid-diagram')) {
    let source = attrs(child)['data-mermaid'] ?? ''
    try {
      source = decodeURIComponent(source)
    } catch {}
    return [element('pre', parent, [element('code', parent, [source], { class: 'language-mermaid' })])]
  }
  // Highlighted code: <div class="language-x"><pre><code>. Give the code
  // element the language class turndown's fenced rule reads.
  const lang = cls.map((c) => /^language-(\S+)$/.exec(c)?.[1]).find(Boolean)
  if (lang) {
    const code = find(child, (n) => n.tagName === 'code' && n.parentNode?.tagName === 'pre')
    if (code) {
      return [element('pre', parent, [element('code', parent, [textOf(code)], { class: `language-${lang}` })])]
    }
  }
  // A bare <pre> (a component's config sample) is code too.
  if (child.tagName === 'pre' && !find(child, (n) => n.tagName === 'code')) {
    return [element('pre', parent, [element('code', parent, [textOf(child)])])]
  }
  // Code group: each block gets its tab label on the line before it.
  if (cls.includes('vp-code-group')) {
    const tabs = find(child, (n) => classes(n).includes('tabs'))
    const labels = (tabs?.childNodes ?? []).filter((n) => n.tagName === 'label').map((n) => textOf(n))
    const blocks = (find(child, (n) => classes(n).includes('blocks'))?.childNodes ?? []).filter((n) => n.tagName)
    const out: El[] = []
    blocks.forEach((b, i) => {
      if (labels[i]) out.push(label(labels[i], parent))
      out.push(...(rewrite(b, parent) ?? [b]))
    })
    return out
  }
  return null
}

/** Cleans the tree in place, before any Markdown is written. */
function clean(node: El, pageUrl: string, leftovers: string[], inCode = false): void {
  const out: El[] = []
  let tabLabels: string[] = []
  for (const child of node.childNodes ?? []) {
    if (!child.tagName) {
      if (child.nodeName === '#text') out.push(child)
      continue
    }
    if (hidden(child)) {
      // A hidden panel still uses up its tab's label.
      if (tabLabels.length) tabLabels.shift()
      continue
    }
    // A tab list labels the panels that follow it, in order.
    if (attrs(child).role === 'tablist') {
      tabLabels = [...findAll(child, (n) => attrs(n).role === 'tab')].map((n) => textOf(n))
      continue
    }
    if (SKIP.has(child.tagName)) continue
    const rewritten = rewrite(child, node)
    if (rewritten) {
      out.push(...rewritten)
      continue
    }
    clean(child, pageUrl, leftovers, inCode || ['pre', 'code'].includes(child.tagName))
    if (tabLabels.length) out.push(label(tabLabels.shift()!, node))
    // Images keep their alt text and a resolved web address, or are dropped.
    if (child.tagName === 'img') {
      const { alt = '', src } = attrs(child)
      const target = linkTarget(src, pageUrl)
      if (!target || !alt.trim()) {
        if (alt.trim()) out.push(textNode(alt, node))
        continue
      }
      child.attrs = [{ name: 'alt', value: alt }, { name: 'src', value: target }]
    }
    if (child.tagName === 'a') {
      const target = linkTarget(attrs(child).href, pageUrl)
      if (!target) {
        out.push(...(child.childNodes ?? []).map((c) => Object.assign(c, { parentNode: node })))
        continue
      }
      child.attrs = [{ name: 'href', value: target }]
    }
    out.push(child)
  }
  node.childNodes = out
  // VitePress syntax that reached the page as text was not rendered.
  if (!inCode) {
    for (const c of node.childNodes) {
      if (c.nodeName !== '#text') continue
      const t = c.value ?? ''
      const at = t.trim().slice(0, 60)
      if (/^\s*:::/m.test(t)) leftovers.push(`::: container: ${at}`)
      if (/\{\{[^]*?\}\}/.test(t)) leftovers.push(`{{ }} interpolation: ${at}`)
      if (/<script\b/i.test(t)) leftovers.push(`<script>: ${at}`)
    }
  }
}

function service(): TurndownService {
  const td = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced', bulletListMarker: '-',
    emDelimiter: '*', hr: '---' })
  // turndown leaves `<` alone; write it as `&lt;` so text such as "<team>"
  // never reads as an HTML tag. (An entity rather than `\<`: the escape
  // turndown already applied stays untouched.)
  const escape = td.escape.bind(td)
  td.escape = (text: string) => escape(text).replace(/</g, '&lt;')
  // Tables keep their columns. A cell is one line, and a `|` in it, code
  // included, becomes `\|` so it does not split the cell. Backslashes stay
  // as they are: GFM turns exactly `\|` back into `|` before reading the cell,
  // so `a\|b` written as `a\\|b` reads as `a\|b` again.
  td.use(tables)
  td.addRule('tableCell', {
    filter: ['th', 'td'],
    replacement: (content, node) => {
      const first = node.parentNode?.firstElementChild === node
      return (first ? '| ' : ' ') + content.replace(/\s*\n+\s*/g, ' ').split('|').join('\\|').trim() + ' |'
    },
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
  const leftovers: string[] = []
  clean(root, pageUrl, leftovers)
  const markdown = service().turndown(serialize(root as never)).trim() + '\n'
  return { markdown, leftovers }
}

// ---------------------------------------------------------------------------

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
    const { markdown, leftovers } = htmlToMarkdown(readFileSync(join(distDir, page), 'utf8'), url)
    for (const l of leftovers) problems.push(`${page}: leftover ${l}`)
    writeFileSync(join(distDir, copy), AGENT_BLOCK + '\n' + markdown)
  }
  if (problems.length) throw new Error(problems.join('\n'))
  return pages
}

/** Problems with one copy's agent block and heading. */
export function checkCopy(copy: string): string[] {
  const problems: string[] = []
  if (!copy.startsWith(AGENT_BLOCK + '\n')) problems.push('does not start with the agent block and a blank line')
  if (!AGENT_BLOCK_RE.test(copy)) problems.push('agent block does not match the strip regex')
  if (!/^# \S/.test(copy.replace(AGENT_BLOCK_RE, ''))) problems.push('body does not start with a # heading')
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
    for (const p of checkCopy(readFileSync(join(distDir, copy), 'utf8'))) problems.push(`/${copy}: ${p}`)
  }
  for (const md of walk(distDir).filter((p) => p.endsWith('.md'))) {
    if (!copies.has(md)) problems.push(`/${md}: no page for this copy`)
  }
  return problems
}

if (import.meta.main) {
  const distDir = process.env.MD_DIST_DIR ?? join(import.meta.dir, '..', 'docs', '.vitepress', 'dist')
  const docsDir = join(import.meta.dir, '..', 'docs')
  const sources = (await getMarkdownFiles(docsDir)).map((f) => relative(docsDir, f).split('\\').join('/'))
  const pages = generate(distDir)
  const problems = verifyDist(distDir, process.env.MD_DIST_DIR ? undefined : sources)
  if (problems.length) {
    console.error(`Markdown copies failed verification:\n- ${problems.join('\n- ')}`)
    process.exit(1)
  }
  console.log(`Wrote ${pages.length} Markdown copies to ${distDir}`)
}
