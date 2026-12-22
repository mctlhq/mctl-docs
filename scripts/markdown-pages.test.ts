import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { getMarkdownFiles } from './generate-llms-full'
import {
  AGENT_BLOCK,
  AGENT_BLOCK_RE,
  builtPages,
  checkCopy,
  generate,
  htmlToMarkdown,
  linkTarget,
  markdownPath,
  pageOf,
  verifyDist,
} from './markdown-pages'

const DOCS = join(import.meta.dir, '..', 'docs')
const DIST = join(DOCS, '.vitepress', 'dist')

// The exact block from the shared spec. Changing it changes the hash of every
// page for readers that do not strip it: only change it when an endpoint does.
const SPEC_BLOCK = `---
agent:
  instructions: Markdown copy of an MCTL docs page. Connect the MCP endpoint to manage tenants, services and deployments; use tools/list for current schemas.
  index: https://docs.mctl.ai/llms.txt
  mcp: https://api.mctl.ai/mcp
  apps: https://mctl.ai/agents.json
---
`

const PAGE = 'https://docs.mctl.ai/guides/page'
// A VitePress doc page: chrome outside .vp-doc, content inside.
const doc = (content: string) =>
  `<html><body><nav>Sidebar</nav><main class="main"><div class="vp-doc _x">${content}</div></main>` +
  `<footer>Edit this page</footer></body></html>`
const md = (content: string) => htmlToMarkdown(doc(content), PAGE).markdown

function write(root: string, rel: string, body: string) {
  const p = join(root, rel)
  mkdirSync(join(p, '..'), { recursive: true })
  writeFileSync(p, body)
}


describe('agent block', () => {
  test('is the spec block, byte for byte', () => {
    expect(AGENT_BLOCK).toBe(SPEC_BLOCK)
  })

  test('matches the strip regex readers use, and nothing past the blank line', () => {
    const copy = AGENT_BLOCK + '\n# Title\n'
    // The regex as the spec writes it, and ours (which also eats blank lines).
    for (const re of [/^---\nagent:\n(?:[ \t][^\n]*\n)+---\n/, AGENT_BLOCK_RE]) {
      const m = re.exec(copy)
      expect(m?.index).toBe(0)
      expect(copy.slice(m![0].length).replace(/^\n/, '')).toBe('# Title\n')
    }
  })

  test('holds nothing page-specific: no dates, versions or docs page URLs', () => {
    expect(AGENT_BLOCK).not.toMatch(/\d{4}-\d{2}-\d{2}/)
    expect(AGENT_BLOCK).not.toMatch(/\b\d+\.\d+\.\d+\b/)
    expect(AGENT_BLOCK.match(/https:\/\/docs\.mctl\.ai\/\S*/g)).toEqual(['https://docs.mctl.ai/llms.txt'])
  })

  test('mcp is the endpoint the connecting page documents', () => {
    const mcp = /^ {2}mcp: (\S+)$/m.exec(AGENT_BLOCK)![1]
    expect(readFileSync(join(DOCS, 'mcp', 'connecting.md'), 'utf8')).toContain('`' + mcp + '`')
  })
})


describe('URL scheme', () => {
  test('a copy sits at the page URL plus .md, a directory page at index.md', () => {
    expect(pageOf('mcp/connecting.html')).toEqual({ url: 'https://docs.mctl.ai/mcp/connecting', copy: 'mcp/connecting.md' })
    expect(pageOf('getting-started/index.html')).toEqual({ url: 'https://docs.mctl.ai/getting-started/', copy: 'getting-started/index.md' })
    expect(pageOf('index.html')).toEqual({ url: 'https://docs.mctl.ai/', copy: 'index.md' })
  })

  test('a build with both x.html and x/index.html fails', () => {
    const dist = mkdtempSync(join(tmpdir(), 'mdpages-'))
    write(dist, 'index.html', doc('<h1>Home</h1>'))
    write(dist, 'guide.html', doc('<h1>A</h1>'))
    write(dist, 'guide/index.html', doc('<h1>B</h1>'))
    expect(() => builtPages(dist)).toThrow(/share the URL https:\/\/docs\.mctl\.ai\/guide\//)
  })
})

describe('htmlToMarkdown', () => {
  test('takes the doc container only, without sidebar, footer or header anchors', () => {
    const out = md('<h1 id="t">Title <a class="header-anchor" href="#t" aria-label="Permalink">\u200b</a></h1><p>Text.</p>')
    expect(out).toBe('# Title\n\nText.\n')
  })

  test('falls back to the page container for layout: page', () => {
    const html = '<html><body><nav>x</nav><div class="VPPage"><div><h1>Home</h1><p>Hi</p></div></div></body></html>'
    expect(htmlToMarkdown(html, 'https://docs.mctl.ai/').markdown).toBe('# Home\n\nHi\n')
  })

  test('drops hidden parts, scripts and controls', () => {
    const out = md('<h1>T</h1><p hidden>secret</p><div aria-hidden="true">x</div><script>alert(1)</script><button>copy</button><p>kept</p>')
    expect(out).toBe('# T\n\nkept\n')
  })

  test('keeps only web and mail links, resolved against the page and encoded', () => {
    const out = md('<h1>T</h1><p><a href="javascript:alert(1)">js</a> <a href="#s">here</a> ' +
      '<a href="../x (1)">rel</a> <a href="//evil.example/y">proto</a> <a href="mailto:a@b.c">mail</a></p>')
    expect(out).toBe('# T\n\njs here [rel](https://docs.mctl.ai/x%20%281%29) [proto](https://evil.example/y) [mail](mailto:a@b.c)\n')
    expect(linkTarget('data:text/html,x', PAGE)).toBeNull()
  })

  test('highlighted code becomes a fenced block with its language, longer fence when needed', () => {
    const out = md('<h1>T</h1><div class="language-yaml vp-adaptive-theme"><button class="copy"></button><span class="lang">yaml</span>' +
      '<pre class="shiki"><code><span class="line"><span>a: ${{ x }}</span></span>\n<span class="line"><span>```</span></span></code></pre></div>')
    expect(out).toBe('# T\n\n````yaml\na: ${{ x }}\n```\n````\n')
  })

  test('code groups label each block with its tab', () => {
    const out = md('<h1>T</h1><div class="vp-code-group"><div class="tabs"><input type="radio"><label>Deploy</label>' +
      '<input type="radio"><label>Rollback</label></div><div class="blocks">' +
      '<div class="language-json active"><pre><code>{"a":1}</code></pre></div>' +
      '<div class="language-bash"><pre><code>echo hi</code></pre></div></div></div>')
    expect(out).toBe('# T\n\n**Deploy**\n\n```json\n{"a":1}\n```\n\n**Rollback**\n\n```bash\necho hi\n```\n')
  })

  test('mermaid diagrams keep their source', () => {
    const out = md('<h1>T</h1><div class="mermaid-diagram" data-mermaid="flowchart%20LR%0A%20%20a%20--%3E%20b"></div>')
    expect(out).toBe('# T\n\n```mermaid\nflowchart LR\n  a --> b\n```\n')
  })

  test('tab panels get the label of the tab that names them by id; a bare pre is code', () => {
    // Panels out of tab order, one labelled through aria-controls, one a <pre>.
    const out = md('<h1>T</h1><div class="mcp-setup"><div role="tablist">' +
      '<button role="tab" id="t-a" aria-controls="p-a">Cursor</button>' +
      '<button role="tab" id="t-b">Other</button><button role="tab" aria-controls="p-c">Shell</button></div>' +
      '<div role="tabpanel" id="p-b" aria-labelledby="t-b" style="display:none;"><p>Plain</p></div>' +
      '<div role="tabpanel" id="p-a"><p>Add to <code>mcp.json</code></p><pre>{"url": 1}</pre></div>' +
      '<pre role="tabpanel" id="p-c">ls</pre><div class="tab-content"><p>No panel role, no label</p></div></div>')
    expect(out).toBe('# T\n\n**Other**\n\nPlain\n\n**Cursor**\n\nAdd to `mcp.json`\n\n```\n{"url": 1}\n```\n\n' +
      '**Shell**\n\n```\nls\n```\n\nNo panel role, no label\n')
  })

  test('a hidden panel publishes nothing and takes no other panel\'s label', () => {
    const out = md('<h1>T</h1><div role="tablist"><button role="tab" id="a">A</button><button role="tab" id="b">B</button></div>' +
      '<div role="tabpanel" aria-labelledby="a" hidden><p>a</p></div><div role="tabpanel" aria-labelledby="b"><p>b</p></div>')
    expect(out).toBe('# T\n\n**B**\n\nb\n')
  })

  test('a hidden container or ancestor publishes nothing; type="hidden" in any case is hidden', () => {
    const html = '<html><body><main hidden><div class="vp-doc"><h1>T</h1></div></main></body></html>'
    expect(htmlToMarkdown(html, PAGE).markdown).toBe('\n')
    expect(md('<h1>T</h1><div type=" HIDDEN "><p>x</p></div><p>y</p>')).toBe('# T\n\ny\n')
  })

  test('markup inside code is copied as is, no spaces added', () => {
    expect(md('<h1>T</h1><p><code><span>mctl</span><span>-api</span></code></p><pre><code><span>a</span><span>b</span></code></pre>'))
      .toBe('# T\n\n`mctl-api`\n\n```\nab\n```\n')
  })

  test('images keep a resolved web address, with or without alt text', () => {
    expect(md('<h1>T</h1><p><img src="/a.png" alt="Flow"> <img src="javascript:x" alt="Bad"> <img src="/b.png"></p>'))
      .toBe('# T\n\n![Flow](https://docs.mctl.ai/a.png) Bad ![](https://docs.mctl.ai/b.png)\n')
  })

  test('tables keep their columns; a | in a cell is escaped', () => {
    const out = md('<h1>T</h1><table><thead><tr><th>Required</th><th>Optional</th></tr></thead>' +
      '<tbody><tr><td><code>token</code></td><td>a<br>b | <code>x|y</code></td></tr></tbody></table>')
    expect(out).toBe('# T\n\n| Required | Optional |\n| --- | --- |\n| `token` | a b \\| `x\\|y` |\n')
  })

  test('adjacent inline elements stay together', () => {
    expect(md('<h1>T</h1><p><code>mctl</code><strong>-api</strong></p>')).toBe('# T\n\n`mctl`**\\-api**\n')
  })

  test('escapes Markdown and < in text', () => {
    expect(md('<h1>T</h1><p>Use &lt;team&gt; and *x*</p>')).toBe('# T\n\nUse \\<team> and \\*x\\*\n')
  })

  test('reports VitePress syntax that reached the page as text, not inside code', () => {
    const { leftovers } = htmlToMarkdown(doc('<h1>T</h1><p>::: tip</p><p>Hi {{ name }}</p><pre><code>{{ ok }}</code></pre>' +
      '<p><code><span>{{ also ok }}</span></code></p>'), PAGE)
    expect(leftovers).toEqual(['::: container: ::: tip', '{{ }} interpolation: Hi {{ name }}'])
  })
})

test('checkCopy wants the block, a blank line and a # heading', () => {
  expect(checkCopy(AGENT_BLOCK + '\n# T\n')).toEqual([])
  expect(checkCopy('# T\n')).toContain('does not start with the agent block and a blank line')
  expect(checkCopy(AGENT_BLOCK + '\nText\n')).toContain('body does not start with a # heading')
})

test('generate writes a copy for every built page and verifyDist checks them', () => {
  const dist = mkdtempSync(join(tmpdir(), 'mdpages-'))
  write(dist, 'index.html', '<html><body><div class="VPPage"><h1>Home</h1></div></body></html>')
  write(dist, 'mcp/connecting.html', doc('<h1>Connect</h1><p>Widget text</p>'))
  write(dist, 'api/index.html', doc('<h1>API</h1>'))
  write(dist, '404.html', '<p>404</p>')

  expect(generate(dist)).toEqual(['api/index.html', 'index.html', 'mcp/connecting.html'])
  expect(readFileSync(join(dist, 'index.md'), 'utf8')).toBe(AGENT_BLOCK + '\n# Home\n')
  expect(readFileSync(join(dist, 'mcp/connecting.md'), 'utf8')).toBe(AGENT_BLOCK + '\n# Connect\n\nWidget text\n')
  expect(existsSync(join(dist, '404.md'))).toBe(false)
  expect(verifyDist(dist)).toEqual([])

  expect(verifyDist(dist, ['index.md', 'mcp/connecting.md', 'api/index.md', 'guides/missing.md']))
    .toEqual(['guides/missing.md: not built (no guides/missing.html)'])

  rmSync(join(dist, 'api/index.md'))
  write(dist, 'stray.md', AGENT_BLOCK + '\n# Stray\n')
  expect(verifyDist(dist)).toEqual(['api/index.html: no Markdown copy at /api/index.md', '/stray.md: no page for this copy'])
})

test('a build without the home page fails instead of writing nothing', () => {
  const dist = mkdtempSync(join(tmpdir(), 'mdpages-'))
  write(dist, '404.html', '<p>404</p>')
  expect(() => generate(dist)).toThrow('no index.html')
})

test('escaped <script> in prose is text, not leftover syntax', () => {
  const { markdown, leftovers } = htmlToMarkdown(doc('<h1>T</h1><p>Use &lt;script&gt; to load the widget</p>'), PAGE)
  expect(leftovers).toEqual([])
  expect(markdown).toBe('# T\n\nUse \\<script> to load the widget\n')
})

test('a truncated page fails the build', () => {
  const dist = mkdtempSync(join(tmpdir(), 'mdpages-'))
  write(dist, 'index.html', doc('<h1>Home</h1>'))
  write(dist, 'a.html', '<html><body><div class="vp-doc"><h1>Connect</h1>')
  expect(() => generate(dist)).toThrow('a.html: truncated, no closing </html>')
})

test('the CLI checks the docs sources also when MD_DIST_DIR is set', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mdpages-'))
  write(join(dir, 'docs'), 'index.md', '# Home\n')
  write(join(dir, 'docs'), 'guide.md', '# Guide\n')
  write(join(dir, 'dist'), 'index.html', doc('<h1>Home</h1>'))
  const run = Bun.spawnSync(['bun', 'run', join(import.meta.dir, 'markdown-pages.ts')], {
    env: { ...process.env, MD_DIST_DIR: join(dir, 'dist'), MD_DOCS_DIR: join(dir, 'docs') },
  })
  expect(run.exitCode).toBe(1)
  expect(run.stderr.toString()).toContain('guide.md: not built (no guide.html)')
})

test('generate fails on VitePress syntax left in a page', () => {
  const dist = mkdtempSync(join(tmpdir(), 'mdpages-'))
  write(dist, 'index.html', doc('<h1>Home</h1>'))
  write(dist, 'a.html', doc('<h1>A</h1><p>Hi {{ name }}</p>'))
  expect(() => generate(dist)).toThrow('a.html: leftover {{ }} interpolation')
})

// Runs after a local `bun run build`; the Docker build runs the same checks in
// scripts/markdown-pages.ts itself, which fails the build on any problem.
test.skipIf(!existsSync(join(DIST, 'index.md')))(
  'the built site has a valid copy of every page, with one identical block',
  () => {
    expect(verifyDist(DIST)).toEqual([])
    const blocks = new Set(
      (Bun.spawnSync(['find', DIST, '-name', '*.md']).stdout.toString().trim().split('\n'))
        .map((f) => AGENT_BLOCK_RE.exec(readFileSync(f, 'utf8'))?.[0]),
    )
    expect([...blocks]).toEqual([AGENT_BLOCK + '\n'])
  },
)

test('llms.txt lists exactly the copies of the docs pages and says how to strip the block', async () => {
  const llms = readFileSync(join(DOCS, 'public', 'llms.txt'), 'utf8')
  expect(llms).toContain('Each copy starts with the same short front-matter block whose only key is `agent`; strip it before comparing page versions.')
  const listed = [...llms.matchAll(/\]\((https:\/\/docs\.mctl\.ai\/\S+?\.md)\)/g)].map((m) => m[1]).sort()
  const pages = (await getMarkdownFiles(DOCS))
    .map((f) => 'https://docs.mctl.ai' + markdownPath(relative(DOCS, f)))
    .sort()
  expect(listed).toEqual(pages)
})

// The Accept regexes of nginx.conf, run here with the cases probed against
// nginx itself (PCRE and JS agree on the constructs they use).
test('nginx negotiates Markdown only for the text/markdown media range without q=0', () => {
  const conf = readFileSync(join(import.meta.dir, '..', 'nginx.conf'), 'utf8')
  const block = /map \$http_accept \$accept_markdown \{([^]*?)\n\}/.exec(conf)![1]
  const rules = [...block.matchAll(/^\s*'~\*((?:[^'\\]|\\.)*)' ([01]);$/gm)].map(([, rx, v]) => ({
    re: new RegExp(rx.replace(/\\(.)/g, '$1'), 'i'),
    value: v,
  }))
  expect(rules.map((r) => r.value)).toEqual(['0', '1'])
  const negotiate = (accept: string) => rules.find((r) => r.re.test(accept))?.value ?? '0'
  const cases: Record<string, string> = {
    'text/markdown': '1',
    'text/markdown, text/html': '1',
    'text/html,, text/markdown': '1',
    ', text/markdown': '1',
    'text/html,, text/markdown;q=0': '0',
    'text/html, */*;q=0.8, text/markdown': '1',
    'text/markdown; q=0.5, text/html': '1',
    'TEXT/Markdown ;q=0.9': '1',
    'text/markdown;x-q0': '1',
    'text/markdown;x-q=0': '1',
    "application/x`custom, text/markdown": '1',
    "application/x'c$1, text/markdown": '1',
    'text/html': '0',
    '': '0',
    'text/html, text/markdown;q=0': '0',
    'text/markdown;q=0.0, text/html': '0',
    'text/markdown; charset=utf-8; q=0': '0',
    'text/markdown;x-q0;q=0': '0',
    'text/html, text/markdown-example': '0',
    'application/xtext/markdown': '0',
    'text/html;x="a, text/markdown, y"': '0',
    'text/html;x="a\\", text/markdown, b"': '0',
  }
  for (const [accept, want] of Object.entries(cases)) expect({ accept, got: negotiate(accept) }).toEqual({ accept, got: want })
})
