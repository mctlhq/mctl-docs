// Writes a Markdown copy of every docs page next to its HTML, for AI agents:
//
//   docs/mcp/connecting.md       -> dist/mcp/connecting.md       (https://docs.mctl.ai/mcp/connecting.md)
//   docs/getting-started/index.md -> dist/getting-started/index.md (https://docs.mctl.ai/getting-started/index.md)
//   docs/index.md                -> dist/index.md                (https://docs.mctl.ai/index.md)
//
// The URL of a copy is the page's source path, so a copy sits at the page URL
// plus `.md`, and a directory page (`/api/`) at `index.md` inside it. nginx
// also answers a page URL with its copy when the request asks for
// `Accept: text/markdown`.
//
// The body is the page's own Markdown, the source VitePress renders, with the
// VitePress-only syntax turned into plain Markdown: front matter, custom
// containers, code-group tabs, heading anchors, inline HTML and Vue
// components. A component has no Markdown source, so its part of the page is
// converted from the HTML VitePress rendered for that page: the copy cannot
// drift from what people see.
//
// Every copy starts with the agent block below. Keep it STABLE: some citation
// systems hash whole pages, so a block that changes (a date, a version, a
// count, a page URL) makes every page look changed although its text did not.
// It holds only fixed URLs, is byte-identical on every page, changes only when
// an endpoint changes, and its only top-level key is `agent`: readers strip
// front matter of exactly that shape (AGENT_BLOCK_RE) before hashing.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { getMarkdownFiles, sortFiles } from './generate-llms-full'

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

// The shape readers strip before hashing (mctlhq/mctl-academy#975), written
// `^---\nagent:\n(?:[ \t]+[^\n]*\n)+---\n\n*` there. This is the same language
// without the overlap between `[ \t]+` and `[^\n]*` that backtracks badly.
export const AGENT_BLOCK_RE = /^---\nagent:\n(?:[ \t][^\n]*\n)+---\n\n*/

// Vue components used in the docs, by the class of the element they render.
// A page that uses an unlisted component fails the build: add it here.
export const COMPONENT_ROOTS: Record<string, string> = {
  McpSetup: 'mcp-setup',
}

/** URL path of a page's Markdown copy, from its path under docs/. */
export function markdownPath(relPath: string): string {
  return '/' + relPath.split('\\').join('/')
}

/** Markdown copy path that belongs to a sitemap URL (`/api/` -> `/api/index.md`). */
export function markdownPathForUrl(url: string): string {
  const path = new URL(url, ORIGIN).pathname
  return path.endsWith('/') ? `${path}index.md` : `${path}.md`
}

/** Built HTML file for a page source path, with cleanUrls (`a/b.md` -> `a/b.html`). */
export function htmlPath(relPath: string): string {
  return relPath.replace(/\.md$/, '.html')
}

// ---------------------------------------------------------------------------
// Front matter

export function splitFrontMatter(source: string): { data: Record<string, string>; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(source)
  if (!m) return { data: {}, body: source }
  const data: Record<string, string> = {}
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line)
    if (!kv) continue
    let value = kv[2].trim()
    if (/^(["']).*\1$/.test(value)) value = value.slice(1, -1)
    data[kv[1]] = value
  }
  return { data, body: source.slice(m[0].length) }
}

// ---------------------------------------------------------------------------
// HTML -> Markdown, for inline HTML blocks and rendered components

type Node = { tag: string; attrs: Record<string, string>; children: Node[] } | { text: string }

const VOID = new Set(['br', 'hr', 'img', 'input', 'meta', 'link', 'wbr', 'source', 'area', 'col'])
const SKIP = new Set(['script', 'style', 'template', 'noscript', 'svg', 'button', 'input', 'textarea',
  'select', 'form', 'img', 'video', 'iframe', 'canvas'])
const BLOCK = new Set(['p', 'div', 'section', 'article', 'main', 'aside', 'header', 'footer', 'ul', 'ol',
  'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'pre', 'blockquote', 'table', 'details', 'summary', 'figure',
  'figcaption', 'nav', 'dl', 'dt', 'dd', 'hr'])

const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', rarr: '→', larr: '←',
  mdash: '—', ndash: '–', hellip: '…', copy: '©',
}

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, e: string) => {
    if (e[0] === '#') {
      const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)
      return String.fromCodePoint(code)
    }
    return ENTITIES[e.toLowerCase()] ?? all
  })
}

export function parseHtml(html: string): Node[] {
  const root: Node = { tag: '#root', attrs: {}, children: [] }
  const stack: Extract<Node, { tag: string }>[] = [root as Extract<Node, { tag: string }>]
  // Attribute values never hold a raw `>`: Vue SSR escapes it, and the docs'
  // own HTML does not use one.
  const re = /<!--[\s\S]*?-->|<\/([a-zA-Z][\w-]*)\s*>|<([a-zA-Z][\w-]*)((?:\s|\/)[^>]*)?>|[^<]+|</g
  for (const m of html.matchAll(re)) {
    const top = stack[stack.length - 1]
    if (m[0].startsWith('<!--')) continue
    if (m[1]) {
      const tag = m[1].toLowerCase()
      const at = stack.map((n) => n.tag).lastIndexOf(tag)
      if (at > 0) stack.length = at
      continue
    }
    if (m[2]) {
      const tag = m[2].toLowerCase()
      const attrs: Record<string, string> = {}
      const raw = m[3] ?? ''
      for (const a of raw.matchAll(/([^\s"'=/>]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) {
        attrs[a[1].toLowerCase()] = decodeEntities(a[2] ?? a[3] ?? a[4] ?? '')
      }
      const node = { tag, attrs, children: [] as Node[] }
      top.children.push(node)
      if (!VOID.has(tag) && !raw.trimEnd().endsWith('/')) stack.push(node)
      continue
    }
    top.children.push({ text: decodeEntities(m[0]) })
  }
  return root.children
}

const isEl = (n: Node): n is Extract<Node, { tag: string }> => 'tag' in n
const collapse = (s: string) => s.replace(/[ \t\r\n\f]+/g, ' ').trim()
const textOf = (n: Node): string => (isEl(n) ? n.children.map(textOf).join('') : n.text)
const hidden = (n: Extract<Node, { tag: string }>) =>
  'hidden' in n.attrs || n.attrs['aria-hidden'] === 'true' || SKIP.has(n.tag)

function inline(n: Node): string {
  if (!isEl(n)) return escapeText(n.text)
  if (hidden(n)) return ''
  const inner = () => n.children.map(inline).join('')
  switch (n.tag) {
    case 'br': return '\n'
    case 'code': case 'kbd': return codeSpan(collapse(textOf(n)))
    case 'strong': case 'b': { const t = collapse(inner()); return t ? `**${t}**` : '' }
    case 'em': case 'i': { const t = collapse(inner()); return t ? `*${t}*` : '' }
    case 'a': {
      const t = collapse(inner())
      const href = safeHref(n.attrs.href)
      return t && href && href !== t ? `[${t}](${href})` : t
    }
    default: return inner()
  }
}

// Only links an agent can follow safely: http(s), mailto and site paths.
const safeHref = (href: string | undefined) =>
  href && (/^(https?:\/\/|mailto:)/i.test(href) || /^\/(?!\/)/.test(href)) ? href : null

/** Code span or fence delimiter one backtick longer than any run inside. */
function ticks(text: string, min: number): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((r) => r.length))
  return '`'.repeat(Math.max(min, longest + 1))
}

function codeSpan(text: string): string {
  const t = ticks(text, 1)
  const pad = /^`|`$/.test(text) ? ' ' : ''
  return t + pad + text + pad + t
}

const escapeText = (text: string) => text.replace(/([\\`*_[\]<])/g, '\\$1')

const inlineText = (nodes: Node[]) =>
  nodes.map(inline).join('').split('\n').map(collapse).filter(Boolean).join('\n')

/** Markdown blocks for a list of sibling nodes. */
function blocks(nodes: Node[]): string[] {
  const out: string[] = []
  let run: Node[] = []
  const flush = () => {
    const t = inlineText(run)
    if (t) out.push(t)
    run = []
  }
  // A tab list labels the panels that follow it, in order: the labels become
  // headings, since the copy shows every panel at once.
  let tabLabels: string[] = []
  for (const n of nodes) {
    if (isEl(n) && n.attrs.role === 'tablist') {
      flush()
      tabLabels = collectTabs(n)
      continue
    }
    if (!isEl(n) || !BLOCK.has(n.tag)) {
      run.push(n)
      continue
    }
    flush()
    if (hidden(n)) continue
    if (tabLabels.length) out.push(`### ${tabLabels.shift()}`)
    out.push(...block(n))
  }
  flush()
  return out
}

function collectTabs(n: Node): string[] {
  if (!isEl(n)) return []
  if (n.attrs.role === 'tab') return [collapse(textOf(n))]
  return n.children.flatMap(collectTabs)
}

function block(n: Extract<Node, { tag: string }>): string[] {
  const h = /^h([1-6])$/.exec(n.tag)
  if (h) {
    const t = collapse(inline(n))
    return t ? ['#'.repeat(Number(h[1])) + ' ' + t] : []
  }
  switch (n.tag) {
    case 'pre': {
      const body = textOf(n).replace(/\n+$/, '')
      const fence = ticks(body, 3)
      return [fence + '\n' + body + '\n' + fence]
    }
    case 'hr': return ['---']
    case 'ul': case 'ol': {
      const items = n.children.filter((c) => isEl(c) && c.tag === 'li') as Extract<Node, { tag: string }>[]
      return [items.map((li, i) => `${n.tag === 'ol' ? `${i + 1}.` : '-'} ${blocks(li.children).join(' ')}`).join('\n')]
    }
    case 'blockquote':
      return blocks(n.children).map((b) => b.split('\n').map((l) => (l ? '> ' + l : '>')).join('\n'))
    default: return blocks(n.children)
  }
}

export function htmlToMarkdown(html: string): string {
  return blocks(parseHtml(html)).join('\n\n')
}

/** Outer HTML of the first element whose class list contains `className`. */
export function extractByClass(html: string, className: string): string | null {
  const open = new RegExp(`<([a-zA-Z][\\w-]*)\\b[^>]*\\bclass="(?:[^"]*\\s)?${className}(?:\\s[^"]*)?"[^>]*>`)
  const m = open.exec(html)
  if (!m) return null
  const tag = m[1]
  const re = new RegExp(`<${tag}\\b[^>]*>|</${tag}\\s*>`, 'g')
  re.lastIndex = m.index
  let depth = 0
  for (let t = re.exec(html); t; t = re.exec(html)) {
    depth += t[0][1] === '/' ? -1 : 1
    if (depth === 0) return html.slice(m.index, t.index + t[0].length)
  }
  return null
}

// ---------------------------------------------------------------------------
// VitePress Markdown -> plain Markdown

export type ComponentRenderer = (name: string) => string

const CONTAINER_TITLES: Record<string, string> = {
  info: 'Info', tip: 'Tip', warning: 'Warning', danger: 'Danger', details: 'Details', note: 'Note',
  important: 'Important', caution: 'Caution',
}

// A fence may be indented by up to three spaces; more is indented code.
const FENCE = /^( {0,3})(`{3,}|~{3,})(.*)$/

export interface ConvertOptions {
  /** Renders a Vue component of this page as Markdown. */
  renderComponent: ComponentRenderer
  /** Path of the page file; `<!--@include: path-->` resolves against it. */
  file?: string
  /** The docs root, for `<!--@include: @/path-->`. */
  root?: string
  /** Reads an included file by path; a throw leaves the directive as is. */
  readInclude?: (path: string) => string
}

/**
 * For each line, whether it is part of a fenced code block (the fence lines
 * included). Fences inside block quotes count too, since containers become
 * block quotes.
 */
export function codeLines(lines: string[]): boolean[] {
  return codeKinds(lines).map(Boolean)
}

export type CodeKind = 'open' | 'body' | 'close' | null

/** Like codeLines, but tells a fence's opening and closing lines apart. */
export function codeKinds(lines: string[]): CodeKind[] {
  // Open fence: its marker and the block-quote depth it was opened at. Only a
  // fence at that same depth closes it.
  let open: { fence: string; depth: number } | null = null
  return lines.map((line): CodeKind => {
    const quote = /^(?: {0,3}> ?)*/.exec(line)![0]
    const depth = (quote.match(/>/g) ?? []).length
    const f = FENCE.exec(line.slice(quote.length))
    // A quoted fence also ends with its block quote (no lazy continuation
    // for code); the line is then read as ordinary text.
    if (open && depth < open.depth) open = null
    if (open) {
      if (f && depth === open.depth && f[2][0] === open.fence[0] && f[2].length >= open.fence.length && !f[3].trim()) {
        open = null
        return 'close'
      }
      return 'body'
    }
    if (f) {
      open = { fence: f[2], depth }
      return 'open'
    }
    return null
  })
}

/** Collapses runs of blank lines outside code, and trims blank edges. */
function collapseBlankLines(lines: string[]): string[] {
  const code = codeLines(lines)
  const out = lines.filter((line, i) => code[i] || line.trim() !== '' || (i > 0 && (code[i - 1] || lines[i - 1].trim() !== '')))
  while (out.length && out[0].trim() === '') out.shift()
  while (out.length && out[out.length - 1].trim() === '') out.pop()
  return out
}

/**
 * Turns a VitePress page source into the body of its Markdown copy (without
 * the agent block). The page's front matter is dropped; its title becomes the
 * `# ` heading when the page has none of its own.
 */
export function convertPage(source: string, opts: ConvertOptions): string {
  const { data, body } = splitFrontMatter(source)
  const file = opts.file ?? 'page.md'
  const src = resolveIncludes(body, file, opts.root ?? dirname(file), opts.readInclude, 0)
  const lines = collapseBlankLines(convertLines(src.split(/\r?\n/), opts))
  let text = lines.join('\n')
  if (!hasH1(text) && data.title) text = `# ${data.title}\n\n${text}`
  return text + '\n'
}

// Mirrors VitePress' processIncludes, so the copy holds what the page shows:
// every `<!--@include: path-->` is replaced, inside code too, a path is
// relative to the file that holds the directive (`@/` is the docs root), a
// `#region` or `{start,end}` suffix selects part of the file, an included .md
// loses its front matter, and a missing file leaves the directive.
function resolveIncludes(src: string, file: string, root: string, read: ConvertOptions['readInclude'], depth: number): string {
  return src.replace(/<!--\s*@include:\s*(.*?)\s*-->/g, (all, target: string) => {
    if (!target.length || !read) return all
    if (depth > 20) throw new Error(`@include nested too deep at ${target}`)
    const range = /\{(\d*),(\d*)\}$/.exec(target)
    const region = /(#[\w-]+)/.exec(target)
    const hasMeta = Boolean(region || range)
    if (hasMeta) target = target.slice(0, -((region?.[0].length ?? 0) + (range?.[0].length ?? 0)))
    const path = target[0] === '@' ? join(root, target.slice(target[1] === '/' ? 2 : 1)) : join(dirname(file), target)
    let content: string
    try {
      content = read(path)
    } catch (err) {
      // VitePress keeps the directive when the file is missing. Any other
      // read error must fail the build, not drop the content silently.
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return all
      throw err
    }
    if (region) {
      const lines = content.split(/\r?\n/)
      const r = findRegion(lines, region[0].slice(1))
      content = lines.slice(r?.start, r?.end).join('\n')
    }
    if (range) {
      const lines = content.split(/\r?\n/)
      content = lines.slice(range[1] ? parseInt(range[1], 10) - 1 : undefined, range[2] ? parseInt(range[2], 10) : undefined).join('\n')
    }
    if (!hasMeta && path.endsWith('.md')) content = splitFrontMatter(content).body
    return resolveIncludes(content, path, root, read, depth + 1)
  })
}

// VitePress' findRegion: `// #region name` ... `// #endregion name` and the
// equivalents of other languages.
const REGION_RES = [
  /^\/\/ ?#?((?:end)?region) ([\w*-]+)$/,
  /^\/\* ?#((?:end)?region) ([\w*-]+) ?\*\/$/,
  /^#pragma ((?:end)?region) ([\w*-]+)$/,
  /^<!-- #?((?:end)?region) ([\w*-]+) -->$/,
  /^#((?:End )Region) ([\w*-]+)$/,
  /^::#((?:end)region) ([\w*-]+)$/,
  /^# ?((?:end)?region) ([\w*-]+)$/,
]

function regionLine(line: string, re: RegExp, name: string, end: boolean): boolean {
  const [full, tag, n] = re.exec(line.trim()) ?? []
  return Boolean(full && tag && n === name && tag.match(end ? /^[Ee]nd ?[rR]egion$/ : /^[rR]egion$/))
}

function findRegion(lines: string[], name: string): { start: number; end: number } | null {
  let re: RegExp | null = null
  let start = -1
  for (const [i, line] of lines.entries()) {
    if (!re) {
      re = REGION_RES.find((r) => regionLine(line, r, name, false)) ?? null
      if (re) start = i + 1
    } else if (regionLine(line, re, name, true)) {
      return { start, end: i }
    }
  }
  return null
}

function hasH1(text: string): boolean {
  const lines = text.split('\n')
  const code = codeLines(lines)
  return lines.some((line, i) => !code[i] && (/^ {0,3}# \S/.test(line) ||
    (/^ {0,3}=+\s*$/.test(line) && i > 0 && !code[i - 1] && lines[i - 1].trim() !== '')))
}

function convertLines(lines: string[], opts: ConvertOptions): string[] {
  const out: string[] = []
  // Open containers: each either quotes its body or is dropped (code-group).
  const containers: { quote: boolean; codeGroup: boolean }[] = []
  const code = codeKinds(lines)
  let quoteDepth = 0
  const push = (line: string) => out.push(quoteDepth ? (line ? '> '.repeat(quoteDepth) + line : '>'.repeat(quoteDepth)) : line)

  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]

    // Code, quoted or not, is copied as is.
    if (code[i] === 'body' || code[i] === 'close') {
      push(line)
      continue
    }
    if (code[i] === 'open') {
      // Code-group tab: ```json [Deploy a service] -> a bold label, then the block.
      const f = FENCE.exec(line)
      const label = f && /^(\S*)\s*\[([^\]]+)\]\s*$/.exec(f[3].trim())
      if (f && label) {
        push(`**${label[2]}**`)
        push('')
        line = `${f[1]}${f[2]}${label[1]}`
      }
      push(line)
      continue
    }

    // Custom containers: ::: tip Title ... :::
    const open = /^ {0,3}:::+\s*([\w-]+)\s*(.*)$/.exec(line)
    if (open) {
      const type = open[1]
      const codeGroup = type === 'code-group'
      const plain = codeGroup || type === 'v-pre' || type === 'raw'
      containers.push({ quote: !plain, codeGroup })
      if (!plain) {
        const title = open[2].trim() || CONTAINER_TITLES[type] || type
        quoteDepth++
        push(`**${title}**`)
        push('')
      }
      continue
    }
    if (/^ {0,3}:::+\s*$/.test(line)) {
      const c = containers.pop()
      if (c?.quote) {
        while (out.length && /^>+\s*$/.test(out[out.length - 1])) out.pop()
        quoteDepth--
      }
      continue
    }

    // <script setup> / <style> blocks are page code, not content.
    // VitePress only takes them unindented; an indented one is an example.
    const block = /^<(script|style)\b/i.exec(line)
    if (block) {
      const close = new RegExp(`</${block[1]}>`, 'i')
      let j = i
      while (j < lines.length && !close.test(lines[j])) j++
      if (j === lines.length) throw new Error(`<${block[1]}> without </${block[1]}>`)
      i = j
      continue
    }

    // A Vue component on its own line.
    const comp = /^ {0,3}<([A-Z][\w]*)\b[^>]*?(?:\/>|>\s*<\/\1>)\s*$/.exec(line)
    if (comp) {
      const md = opts.renderComponent(comp[1]).trim()
      for (const l of md.split('\n')) push(l)
      continue
    }

    // An HTML block: a paragraph that starts with a lowercase tag.
    if (/^ {0,3}<[a-z][\w-]*[\s>]/.test(line) && !/^\s*<(code|a|strong|em|b|i|kbd|br|span)\b/i.test(line)) {
      const html: string[] = []
      while (i < lines.length && lines[i].trim() !== '') html.push(lines[i++])
      i--
      for (const l of htmlToMarkdown(html.join('\n')).split('\n')) push(l)
      continue
    }

    if (/^\s*\[\[toc\]\]\s*$/i.test(line)) continue

    // Heading anchors: ## Static {#static}
    line = line.replace(/^(#{1,6} .*?)\s+\{#[\w-]+\}\s*$/, '$1')
    // Inline <code v-pre>...</code> and friends -> backticks, outside code spans.
    line = outsideCodeSpans(line, (t) =>
      t.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/g, (_a, inner: string) => codeSpan(decodeEntities(inner))))
    push(line)
  }
  if (containers.length) throw new Error('unclosed ::: container')
  return out
}

/**
 * Applies `fn` to the parts of a line that are not inline code spans. As in
 * CommonMark, a span closes only at a backtick run of the same length.
 */
export function outsideCodeSpans(line: string, fn: (text: string) => string, span: (code: string) => string = (c) => c): string {
  let out = ''
  let text = ''
  let i = 0
  while (i < line.length) {
    if (line[i] !== '`') {
      text += line[i++]
      continue
    }
    let n = 0
    while (line[i + n] === '`') n++
    const run = '`'.repeat(n)
    // The closing run: exactly n backticks, not part of a longer run.
    let j = i + n
    let close = -1
    while ((j = line.indexOf(run, j)) !== -1) {
      let m = 0
      while (line[j + m] === '`') m++
      if (m === n && line[j - 1] !== '`') {
        close = j
        break
      }
      j += m
    }
    if (close === -1) {
      text += run
      i += n
      continue
    }
    out += fn(text) + span(line.slice(i, close + n))
    text = ''
    i = close + n
  }
  return out + fn(text)
}

// ---------------------------------------------------------------------------
// Checks shared by the build and the tests

/** Problems with one copy: the block, and VitePress syntax left in the body. */
export function checkCopy(copy: string): string[] {
  const problems: string[] = []
  if (!copy.startsWith(AGENT_BLOCK + '\n')) problems.push('does not start with the agent block and a blank line')
  if (!AGENT_BLOCK_RE.test(copy)) problems.push('agent block does not match the strip regex')
  const body = copy.replace(AGENT_BLOCK_RE, '')
  if (body.startsWith('---')) problems.push('body starts with front matter')
  if (!/^# \S/.test(body) && !/^[^\n]*\S[^\n]*\n=+[ \t]*(\n|$)/.test(body)) problems.push('body does not start with a level-1 heading')
  const prose = stripCode(body)
  if (/^\s*:::/m.test(prose)) problems.push('leftover ::: container')
  // VitePress only treats an unindented <script> as page code.
  if (/^<script\b/im.test(prose)) problems.push('leftover <script>')
  if (/\{\{[\s\S]*?\}\}/.test(prose)) problems.push('leftover {{ }} interpolation')
  if (/<[A-Z][\w]*[\s/>]/.test(prose)) problems.push('leftover Vue component')
  if (/\{#[\w-]+\}/.test(prose)) problems.push('leftover {#anchor}')
  return problems
}

/** The text outside fenced code blocks and inline code spans. */
export function stripCode(md: string): string {
  const lines = md.split('\n')
  const code = codeLines(lines)
  // Code spans may run over several lines of one paragraph, not past it.
  return lines
    .map((l, i) => (code[i] ? '' : l))
    .join('\n')
    .split(/\n[ \t]*\n/)
    .map((para) => outsideCodeSpans(para, (t) => t, () => ''))
    .join('\n\n')
}

/** Every page the build emitted (HTML and sitemap) must have a valid copy. */
export function verifyDist(distDir: string): string[] {
  const problems: string[] = []
  const pages = walk(distDir).filter((p) => p.endsWith('.html') && p !== '404.html')
  for (const page of pages) {
    const md = page.replace(/\.html$/, '.md')
    if (!existsSync(join(distDir, md))) problems.push(`${page}: no Markdown copy at /${md}`)
  }
  const sitemap = join(distDir, 'sitemap.xml')
  if (existsSync(sitemap)) {
    const xml = readFileSync(sitemap, 'utf8')
    // Every <url> must be exactly <loc> plus optional simple fields; whatever
    // is left between <urlset> and </urlset> after removing them is malformed.
    const entry = /<url>\s*<loc>([^<]+)<\/loc>(?:\s*<(lastmod|changefreq|priority)>[^<]*<\/\2>)*\s*<\/url>/g
    const locs = [...xml.matchAll(entry)].map((m) => m[1])
    const body = /<urlset\b[^>]*>([^]*)<\/urlset>\s*$/.exec(xml)
    if (!body) problems.push('sitemap.xml is truncated: no closing </urlset>')
    else if (body[1].replace(entry, '').trim()) problems.push('sitemap.xml has a malformed <url> entry')
    // The sitemap and the built pages must name the same set of URLs.
    const listed = new Set<string>()
    for (const loc of locs) {
      if (listed.has(loc)) problems.push(`sitemap.xml lists ${loc} twice`)
      listed.add(loc)
    }
    const built = new Set<string>()
    for (const page of pages) {
      const url = ORIGIN + '/' + page.replace(/(^|\/)index\.html$/, '$1').replace(/\.html$/, '')
      built.add(url)
      if (!listed.has(url)) problems.push(`${page}: not in sitemap.xml (${url})`)
    }
    for (const loc of listed) {
      if (!built.has(loc)) problems.push(`sitemap.xml lists ${loc}, which the build has no page for`)
    }
    for (const loc of locs) {
      const md = markdownPathForUrl(loc)
      if (!existsSync(join(distDir, md))) problems.push(`${loc}: no Markdown copy at ${md}`)
    }
  } else {
    problems.push('sitemap.xml missing')
  }
  for (const md of walk(distDir).filter((p) => p.endsWith('.md'))) {
    for (const p of checkCopy(readFileSync(join(distDir, md), 'utf8'))) problems.push(`/${md}: ${p}`)
  }
  return problems
}

function walk(dir: string, base = dir): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = join(dir, e.name)
    return e.isDirectory() ? walk(full, base) : [relative(base, full).split('\\').join('/')]
  }).sort()
}

// ---------------------------------------------------------------------------

/** Renders component `name` from the built HTML of a page. */
export function componentFromHtml(html: string, name: string, where: string): string {
  const cls = COMPONENT_ROOTS[name]
  if (!cls) throw new Error(`${where}: unknown component <${name}>; add it to COMPONENT_ROOTS`)
  const fragment = extractByClass(html, cls)
  if (!fragment) throw new Error(`${where}: <${name}> (.${cls}) not found in the built HTML`)
  return htmlToMarkdown(fragment)
}

export async function generate(docsDir: string, distDir: string): Promise<number> {
  const files = sortFiles(await getMarkdownFiles(docsDir), docsDir)
  for (const file of files) {
    const rel = relative(docsDir, file).split('\\').join('/')
    const htmlFile = join(distDir, htmlPath(rel))
    const body = convertPage(readFileSync(file, 'utf8'), {
      renderComponent: (name) => componentFromHtml(readFileSync(htmlFile, 'utf8'), name, rel),
      file,
      root: docsDir,
      readInclude: (p) => readFileSync(p, 'utf8'),
    })
    const out = join(distDir, markdownPath(rel))
    mkdirSync(dirname(out), { recursive: true })
    writeFileSync(out, AGENT_BLOCK + '\n' + body)
  }
  return files.length
}

if (import.meta.main) {
  const docsDir = process.env.MD_DOCS_DIR ?? join(import.meta.dir, '..', 'docs')
  const distDir = process.env.MD_DIST_DIR ?? join(docsDir, '.vitepress', 'dist')
  const count = await generate(docsDir, distDir)
  const problems = verifyDist(distDir)
  if (problems.length) {
    console.error(`Markdown copies failed verification:\n- ${problems.join('\n- ')}`)
    process.exit(1)
  }
  console.log(`Wrote ${count} Markdown copies to ${distDir}`)
}
