import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { getMarkdownFiles } from './generate-llms-full'
import {
  AGENT_BLOCK,
  AGENT_BLOCK_RE,
  COMPONENT_ROOTS,
  checkCopy,
  componentFromHtml,
  convertPage,
  generate,
  markdownPath,
  markdownPathForUrl,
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

const stub = (name: string) => {
  expect(COMPONENT_ROOTS[name]).toBeDefined()
  return `Rendered ${name}.`
}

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
  test('a copy sits at the page source path', () => {
    expect(markdownPath('mcp/connecting.md')).toBe('/mcp/connecting.md')
    expect(markdownPath('getting-started/index.md')).toBe('/getting-started/index.md')
    expect(markdownPath('index.md')).toBe('/index.md')
  })

  test('sitemap URLs map to the same copies', () => {
    expect(markdownPathForUrl('https://docs.mctl.ai/mcp/connecting')).toBe('/mcp/connecting.md')
    expect(markdownPathForUrl('https://docs.mctl.ai/getting-started/')).toBe('/getting-started/index.md')
    expect(markdownPathForUrl('https://docs.mctl.ai/')).toBe('/index.md')
  })
})

describe('convertPage', () => {
  test('drops front matter and folds the title into the heading when the page has none', () => {
    const out = convertPage('---\ntitle: "Hello: world"\ndescription: x\n---\n\nBody text.\n', { renderComponent: stub })
    expect(out).toBe('# Hello: world\n\nBody text.\n')
  })

  test('keeps the page heading when it has one', () => {
    const out = convertPage('---\ntitle: SEO title\n---\n\n# Page\n\nText\n', { renderComponent: stub })
    expect(out).toBe('# Page\n\nText\n')
  })

  test('turns containers into quotes and code groups into labelled blocks', () => {
    const src = [
      '# T', '', '::: tip Monorepo', 'Pass `dockerfile_path`.', ':::', '', '::: danger', 'Careful.', ':::', '',
      '::: code-group', '```json [Deploy]', '{"a": 1}', '```', '', '```bash [Shell]', 'echo hi', '```', ':::', '',
    ].join('\n')
    const out = convertPage(src, { renderComponent: stub })
    expect(out).toContain('> **Monorepo**\n>\n> Pass `dockerfile_path`.')
    expect(out).toContain('> **Danger**\n>\n> Careful.')
    expect(out).toContain('**Deploy**\n\n```json\n{"a": 1}\n```')
    expect(out).toContain('**Shell**\n\n```bash\necho hi\n```')
    expect(out).not.toContain(':::')
  })

  test('leaves code blocks alone, even when they look like VitePress syntax', () => {
    const src = '# T\n\n```yaml\nx: ${{ github.sha }}\n::: tip\n<McpSetup />\n```\n'
    expect(convertPage(src, { renderComponent: stub })).toBe(src.slice(0))
  })

  test('removes heading anchors, v-pre code, script blocks and resolves components and HTML', () => {
    const src = [
      '<script setup>', 'import X from "./x"', '</script>', '',
      '# T', '', '## Static {#static}', '', 'Pass <code v-pre>${{ github.ref_name }}</code> as tag.', '',
      '<McpSetup />', '',
      '<div class="cards">', '<h2>Card</h2>', '<p>See <a href="/x">the guide</a>.</p>', '</div>', '',
    ].join('\n')
    const out = convertPage(src, { renderComponent: stub })
    expect(out).toBe([
      '# T', '', '## Static', '', 'Pass `${{ github.ref_name }}` as tag.', '', 'Rendered McpSetup.', '',
      '## Card', '', 'See [the guide](/x).', '',
    ].join('\n'))
  })

  test('resolves @include, nested ones against the including file', () => {
    const files: Record<string, string> = {
      '/docs/guides/parts/a.md': '---\ntitle: part\n---\nA.\n\n<!--@include: ./b.md-->\n',
      '/docs/guides/parts/b.md': 'B.\n',
    }
    const out = convertPage('# T\n\n<!--@include: ./parts/a.md-->\n', {
      renderComponent: stub,
      file: '/docs/guides/page.md',
      root: '/docs',
      readInclude: (abs) => {
        if (!(abs in files)) throw Object.assign(new Error(`read ${abs}`), { code: 'ENOENT' })
        return files[abs]
      },
    })
    expect(out).toBe('# T\n\nA.\n\nB.\n')
  })

  test('handles @include the way VitePress does: anywhere, @/ root, ranges, missing files kept', () => {
    const files: Record<string, string> = { '/docs/snip.sh': 'one\ntwo\nthree\n', '/docs/x.md': 'X.' }
    const read = (abs: string) => {
      if (!(abs in files)) throw Object.assign(new Error(`read ${abs}`), { code: 'ENOENT' })
      return files[abs]
    }
    const src = '# T\n\n```sh\n<!--@include: @/snip.sh{2,3}-->\n```\n\n    <!--@include: ./missing.md-->\n\nSee <!--@include: ../x.md-->\n'
    expect(convertPage(src, { renderComponent: stub, file: '/docs/g/page.md', root: '/docs', readInclude: read }))
      .toBe('# T\n\n```sh\ntwo\nthree\n```\n\n    <!--@include: ./missing.md-->\n\nSee X.\n')
  })

  test('a quoted fence line inside plain code does not close it', () => {
    const src = '# T\n\n````md\n> ```\n\n\n\nkept\n````\n'
    expect(convertPage(src, { renderComponent: stub })).toBe(src)
  })

  test('a read error other than a missing file fails', () => {
    const read = () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }) }
    expect(() => convertPage('# T\n\n<!--@include: ./x.md-->\n', { renderComponent: stub, file: '/d/p.md', readInclude: read })).toThrow('EIO')
  })

  test('an indented <script> is an example, an unclosed top-level one fails', () => {
    const src = '# T\n\n    <script>\n\nAfter.\n'
    expect(convertPage(src, { renderComponent: stub })).toBe(src)
    expect(checkCopy(AGENT_BLOCK + '\n' + src)).toEqual([])
    expect(() => convertPage('# T\n\n<script setup>\nx\n', { renderComponent: stub })).toThrow('without </script>')
  })

  test('quoted fences in the source are code too', () => {
    const src = '# T\n\n> ```html\n> <code>foo</code>\n> ```\n'
    expect(convertPage(src, { renderComponent: stub })).toBe(src)
  })

  test('a quoted fence ends with its block quote', () => {
    const out = convertPage('# T\n\n> ```\n> code\n\n<McpSetup />\n', { renderComponent: stub })
    expect(out).toBe('# T\n\n> ```\n> code\n\nRendered McpSetup.\n')
  })

  test('indented fences and containers are indented code, not syntax', () => {
    const src = '# T\n\n    ```\n    ::: tip\n\n<McpSetup />\n'
    expect(convertPage(src, { renderComponent: stub })).toBe('# T\n\n    ```\n    ::: tip\n\nRendered McpSetup.\n')
  })

  test('code spans close only on a run of the same length', () => {
    const src = '# T\n\nWrite ``a ` <code>foo</code> ` b``.\n'
    expect(convertPage(src, { renderComponent: stub })).toBe(src)
  })

  test('a Setext H1 counts as the page heading', () => {
    const out = convertPage('Title\n=====\n\nText\n', { renderComponent: stub })
    expect(out).toBe('Title\n=====\n\nText\n')
    expect(checkCopy(AGENT_BLOCK + '\n' + out)).toEqual([])
  })

  test('HTML is converted safely: links, code delimiters, escaped text', () => {
    const src = '<div>\n<p>A <a href="javascript:alert(1)">bad</a>, <a href="//evil.example/x">proto</a>, ' +
      '<a href="/ok">ok</a>, <a href="mailto:a@b.c">mail</a>; <code>a`b</code> and 1 &lt; 2 *x*</p>\n' +
      '<pre>```\ninner\n```</pre>\n</div>\n'
    expect(convertPage('# T\n\n' + src, { renderComponent: stub })).toBe(
      '# T\n\nA bad, proto, [ok](/ok), [mail](mailto:a@b.c); ``a`b`` and 1 \\< 2 \\*x\\*\n\n````\n```\ninner\n```\n````\n')
  })

  test('HTML inside inline code stays literal', () => {
    const src = '# T\n\nWrite `<code>foo</code>` or <code v-pre>{{ x }}</code>.\n'
    expect(convertPage(src, { renderComponent: stub })).toBe('# T\n\nWrite `<code>foo</code>` or `{{ x }}`.\n')
  })

  test('keeps blank lines inside code blocks, collapses them outside', () => {
    const src = '# T\n\n\n\nText\n\n```sh\ncat <<EOF\na\n\n\n\nb\nEOF\n```\n'
    expect(convertPage(src, { renderComponent: stub })).toBe('# T\n\nText\n\n```sh\ncat <<EOF\na\n\n\n\nb\nEOF\n```\n')
  })
})

test('a component is converted from its rendered HTML, tabs become headings', () => {
  const html = '<main><div class="mcp-setup" data-v-1><h3>Sign in</h3><p>Use <code>https://x/mcp</code>.</p>' +
    '<div role="tablist"><button role="tab">Cursor</button><button role="tab">Other</button></div>' +
    '<div class="tab-content"><p>Add to <code>mcp.json</code></p><pre>{\n  &quot;url&quot;: 1\n}</pre><button>copy</button></div>' +
    '<div class="tab-content" style="display:none;"><p>Plain &amp; simple</p></div></div><div class="after">no</div></main>'
  expect(componentFromHtml(html, 'McpSetup', 'x.md')).toBe([
    '### Sign in', 'Use `https://x/mcp`.', '### Cursor', 'Add to `mcp.json`', '```\n{\n  "url": 1\n}\n```',
    '### Other', 'Plain & simple',
  ].join('\n\n'))
  expect(() => componentFromHtml(html, 'Unknown', 'x.md')).toThrow(/COMPONENT_ROOTS/)
})

test('every docs page converts to a clean copy', async () => {
  const files = await getMarkdownFiles(DOCS)
  expect(files.length).toBeGreaterThan(20)
  for (const file of files) {
    const copy = AGENT_BLOCK + '\n' + convertPage(readFileSync(file, 'utf8'), { renderComponent: stub })
    expect({ page: relative(DOCS, file), problems: checkCopy(copy) }).toEqual({ page: relative(DOCS, file), problems: [] })
  }
})

test('checkCopy catches leftover VitePress syntax and a missing block', () => {
  const ok = AGENT_BLOCK + '\n# T\n\n```\n{{ x }}\n:::\n```\n'
  expect(checkCopy(ok)).toEqual([])
  // A code block inside a container ends up quoted; it is still code.
  const quoted = convertPage('# T\n\n::: tip\n```yaml\nsha: ${{ github.sha }}\n```\n:::\n', { renderComponent: stub })
  expect(quoted).toBe('# T\n\n> **Tip**\n>\n> ```yaml\n> sha: ${{ github.sha }}\n> ```\n')
  expect(checkCopy(AGENT_BLOCK + '\n' + quoted)).toEqual([])
  expect(checkCopy(AGENT_BLOCK + '\n# T\n\n::: tip\n')).toContain('leftover ::: container')
  expect(checkCopy(AGENT_BLOCK + '\n# T\n\nHi {{ name }}\n')).toContain('leftover {{ }} interpolation')
  // A code span over two lines of one paragraph is still code.
  expect(checkCopy(AGENT_BLOCK + '\n# T\n\nUse `a\n{{ x }}` here.\n')).toEqual([])
  expect(checkCopy(AGENT_BLOCK + '\n# T\n\n<script setup>\n')).toContain('leftover <script>')
  expect(checkCopy('# T\n')).toContain('does not start with the agent block and a blank line')
})

test('generate writes a copy for every built page and verifyDist checks them', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mdpages-'))
  const docs = join(dir, 'docs')
  const dist = join(dir, 'dist')
  write(docs, 'index.md', '---\ntitle: Home\n---\n\nWelcome.\n')
  write(docs, 'mcp/connecting.md', '---\ntitle: C\n---\n\n# Connect\n\n<McpSetup />\n')
  write(docs, 'api/index.md', '# API\n')
  write(docs, 'public/skip.md', 'PUBLIC')
  write(dist, 'index.html', '<p>home</p>')
  write(dist, 'mcp/connecting.html', '<div class="mcp-setup"><p>Widget text</p></div>')
  write(dist, 'api/index.html', '<p>api</p>')
  write(dist, '404.html', '<p>404</p>')
  write(dist, 'sitemap.xml', '<urlset><url><loc>https://docs.mctl.ai/</loc></url><url><loc>https://docs.mctl.ai/mcp/connecting</loc></url><url><loc>https://docs.mctl.ai/api/</loc></url></urlset>')

  expect(await generate(docs, dist)).toBe(3)
  expect(readFileSync(join(dist, 'index.md'), 'utf8')).toBe(AGENT_BLOCK + '\n# Home\n\nWelcome.\n')
  expect(readFileSync(join(dist, 'mcp/connecting.md'), 'utf8')).toBe(AGENT_BLOCK + '\n# Connect\n\nWidget text\n')
  expect(existsSync(join(dist, 'api/index.md'))).toBe(true)
  expect(existsSync(join(dist, 'public/skip.md'))).toBe(false)
  expect(verifyDist(dist)).toEqual([])

  const sitemap = readFileSync(join(dist, 'sitemap.xml'), 'utf8')
  write(dist, 'sitemap.xml', '<urlset></urlset>')
  expect(verifyDist(dist)).toEqual([
    'api/index.html: not in sitemap.xml (https://docs.mctl.ai/api/)',
    'index.html: not in sitemap.xml (https://docs.mctl.ai/)',
    'mcp/connecting.html: not in sitemap.xml (https://docs.mctl.ai/mcp/connecting)',
  ])
  // Right count, wrong set: the home page twice, the API page missing.
  write(dist, 'sitemap.xml', sitemap.replace('https://docs.mctl.ai/api/', 'https://docs.mctl.ai/'))
  expect(verifyDist(dist)).toEqual([
    'sitemap.xml lists https://docs.mctl.ai/ twice',
    'api/index.html: not in sitemap.xml (https://docs.mctl.ai/api/)',
  ])
  // Truncated: one complete entry, then a cut one.
  write(dist, 'sitemap.xml', sitemap.slice(0, sitemap.indexOf('/mcp/connecting') + 5))
  expect(verifyDist(dist)).toEqual([
    'sitemap.xml is truncated: no closing </urlset>',
    'api/index.html: not in sitemap.xml (https://docs.mctl.ai/api/)',
    'mcp/connecting.html: not in sitemap.xml (https://docs.mctl.ai/mcp/connecting)',
  ])
  // An entry with junk inside.
  write(dist, 'sitemap.xml', sitemap.replace('</loc></url><url><loc>https://docs.mctl.ai/api/', '</loc><broken></url><url><loc>https://docs.mctl.ai/api/'))
  expect(verifyDist(dist)).toEqual([
    'sitemap.xml has a malformed <url> entry',
    'mcp/connecting.html: not in sitemap.xml (https://docs.mctl.ai/mcp/connecting)',
  ])
  // An extra URL with a copy but no page.
  write(dist, 'extra.md', AGENT_BLOCK + '\n# Extra\n')
  write(dist, 'sitemap.xml', sitemap.replace('</urlset>', '<url><loc>https://docs.mctl.ai/extra</loc></url></urlset>'))
  expect(verifyDist(dist)).toEqual(['sitemap.xml lists https://docs.mctl.ai/extra, which the build has no page for'])
  rmSync(join(dist, 'extra.md'))
  write(dist, 'sitemap.xml', sitemap)

  rmSync(join(dist, 'api/index.md'))
  expect(verifyDist(dist)).toEqual([
    'api/index.html: no Markdown copy at /api/index.md',
    'https://docs.mctl.ai/api/: no Markdown copy at /api/index.md',
  ])
})

// Runs after a local `bun run build`; the Docker build runs the same checks in
// scripts/markdown-pages.ts itself, which fails the build on any problem.
test.skipIf(!existsSync(join(DIST, 'sitemap.xml')) || !existsSync(join(DIST, 'index.md')))(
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
