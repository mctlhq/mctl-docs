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
  complete,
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

  test('a hidden code-group block publishes nothing, and <br> in a bare pre is a line break', () => {
    const out = md('<h1>T</h1><div class="vp-code-group"><div class="tabs"><label>A</label><label>B</label></div><div class="blocks">' +
      '<div class="language-bash" hidden><pre><code>echo private</code></pre></div>' +
      '<div class="language-bash"><pre><code>echo b</code></pre></div></div></div><pre>echo one<br>echo two</pre>')
    expect(out).toBe('# T\n\n**B**\n\n```bash\necho b\n```\n\n```\necho one\necho two\n```\n')
  })

  test('a code group publishes nothing from a hidden wrapper, and cleans blocks it keeps as they are', () => {
    const out = md('<h1>T</h1><div class="vp-code-group"><div class="tabs"><label>A</label><label>B</label></div>' +
      '<div class="blocks" hidden><div class="language-bash"><pre><code>private</code></pre></div></div></div>' +
      '<div class="vp-code-group"><div class="tabs"><label>Note</label></div><div class="blocks">' +
      '<div><p>See <a href="javascript:x">this</a><span hidden> secret</span>.</p></div></div></div>')
    expect(out).toBe('# T\n\n**Note**\n\nSee this.\n')
  })

  test('a code-group block that is itself a link is cleaned too', () => {
    const out = md('<h1>T</h1><div class="vp-code-group"><div class="tabs"><label>A</label><label>B</label></div><div class="blocks">' +
      '<a href="javascript:alert(1)">Run</a><a href="/ok">Docs</a></div></div>')
    expect(out).toBe('# T\n\n**A**\n\nRun\n\n**B**\n\n[Docs](https://docs.mctl.ai/ok)\n')
  })

  test('a tab label leaves out hidden and skipped parts of the tab', () => {
    const out = md('<h1>T</h1><div role="tablist"><button role="tab" id="t">Deploy<span hidden>private</span>' +
      '<script>x</script></button></div><div role="tabpanel" aria-labelledby="t"><p>p</p></div>')
    expect(out).toBe('# T\n\n**Deploy**\n\np\n')
  })

  test('a highlighted block publishes every visible code element, none hidden or skipped', () => {
    const out = md('<h1>T</h1><div class="language-sh"><pre hidden><code>private</code></pre><pre><code>one</code></pre>' +
      '<form><pre><code>form</code></pre></form><pre><code>two</code></pre></div>')
    expect(out).toBe('# T\n\n```sh\none\n```\n\n```sh\ntwo\n```\n')
  })

  test('a hidden tab labels nothing', () => {
    const out = md('<h1>T</h1><div role="tablist" hidden><button role="tab" id="t">Secret</button></div>' +
      '<div role="tabpanel" aria-labelledby="t"><p>p</p></div>')
    expect(out).toBe('# T\n\np\n')
  })

  test('inline styles are not interpreted: only the strict grammar and the listed literal forms pass', () => {
    const problems = (content: string, outer = '') =>
      htmlToMarkdown(`<html><body${outer}><main><div class="vp-doc">${content}</div></main></body></html>`, PAGE).leftovers
    // Allowed: custom properties with plain values, and the literal forms VitePress and McpSetup emit.
    expect(problems('<h1 style="--gap: 1.5rem; --w:50%">T</h1><div style="position:relative;"></div>' +
      '<div role="tabpanel" style="display:none;"></div><pre><code><span style="--shiki-light:#24292E;--shiki-dark:#E1E4E8;">x</span></code></pre>' +
      '<div role="tabpanel" style=""></div>')).toEqual([])
    // Anything else fails, whatever it would do in a browser.
    expect(problems('<p style="display:none;display:block">a</p><p style="visibility:hidden">b</p>' +
      '<div style="display:none;">c</div><p style="--c: url(x)">d</p><style>p{}</style>')).toEqual([
      'inline style not allowed: <p style="display:none;display:block">',
      'inline style not allowed: <p style="visibility:hidden">',
      'inline style not allowed: <div style="display:none;">',
      'inline style not allowed: <p style="--c: url(x)">',
      '<style> element in page content',
    ])
    // Ancestors of the content container are checked too.
    expect(problems('<h1>T</h1>', ' style="content-visibility:hidden"')).toEqual([
      'inline style not allowed: <body style="content-visibility:hidden">',
    ])
  })

  test('a highlighted wrapper keeps bare pre blocks and prose next to its code', () => {
    const out = md('<h1>T</h1><div class="language-sh"><button class="copy"></button><span class="lang">sh</span>' +
      '<pre><code>one</code></pre><pre>two</pre><p>Note</p></div>')
    expect(out).toBe('# T\n\n```sh\none\n```\n\n```\ntwo\n```\n\nNote\n')
  })

  test('a pre with its own language class keeps the language and its <br> line breaks', () => {
    expect(md('<h1>T</h1><pre class="language-sh">echo one<br>echo two</pre>')).toBe('# T\n\n```sh\necho one\necho two\n```\n')
  })

  test('a code group publishes nothing from a skipped wrapper such as a form', () => {
    const out = md('<h1>T</h1><div class="vp-code-group"><div class="tabs"><label>A</label></div>' +
      '<form class="blocks"><div><pre>private</pre></div></form></div>')
    expect(out).toBe('# T\n')
  })

  test('the style grammar check does not backtrack on long inputs', () => {
    const start = performance.now()
    const problems = htmlToMarkdown(doc(`<h1 style="---:${' ;---:'.repeat(5000)}x!">T</h1>`), PAGE).leftovers
    expect(problems.length).toBe(1)
    expect(performance.now() - start).toBeLessThan(1000)
  })

  test('a table with a list in a cell stays HTML', () => {
    const out = md('<h1>T</h1><table><thead><tr><th>Steps</th></tr></thead><tbody><tr><td><ul><li>Install</li><li>Restart</li></ul></td></tr></tbody></table>')
    expect(out).toBe('# T\n\n<table><thead><tr><th>Steps</th></tr></thead><tbody><tr><td><ul><li>Install</li><li>Restart</li></ul></td></tr></tbody></table>\n')
  })

  test('a highlighted block keeps the classes its code already has', () => {
    const out = md('<h1>T</h1><div class="language-sh"><pre><code class="copy">private</code></pre></div>' +
      '<div class="language-sh"><pre><code>public</code></pre></div>')
    expect(out).toBe('# T\n\n```sh\npublic\n```\n')
  })

  test('a tab inside a skipped element labels nothing', () => {
    const out = md('<h1>T</h1><form><button role="tab" id="t">Secret</button></form>' +
      '<div role="tabpanel" aria-labelledby="t"><p>p</p></div>')
    expect(out).toBe('# T\n\np\n')
  })

  test('a hidden code-group label labels nothing', () => {
    const out = md('<h1>T</h1><div class="vp-code-group"><div class="tabs"><label hidden>Private</label></div><div class="blocks">' +
      '<div class="language-sh"><pre><code>x</code></pre></div></div></div>')
    expect(out).toBe('# T\n\n```sh\nx\n```\n')
  })

  test('a table with a code block in a cell stays HTML, lines intact', () => {
    const out = md('<h1>T</h1><table><thead><tr><th>Cmd</th></tr></thead><tbody><tr><td><pre><code>echo one\necho two</code></pre></td></tr></tbody></table>')
    expect(out).toBe('# T\n\n<table><thead><tr><th>Cmd</th></tr></thead><tbody><tr><td><pre><code>echo one\necho two</code></pre></td></tr></tbody></table>\n')
  })

  test('a table with merged cells stays HTML', () => {
    const out = md('<h1>T</h1><table><thead><tr><th colspan="2">Both</th></tr></thead><tbody><tr><td>a</td><td>b</td></tr></tbody></table>')
    expect(out).toBe('# T\n\n<table><thead><tr><th colspan="2">Both</th></tr></thead><tbody><tr><td>a</td><td>b</td></tr></tbody></table>\n')
  })

  test('a plain pre>code keeps its <br> line breaks and language', () => {
    expect(md('<h1>T</h1><pre><code class="language-sh">echo one<br>echo two</code></pre>'))
      .toBe('# T\n\n```sh\necho one\necho two\n```\n')
  })

  test('scripts, buttons and other skipped elements stay out of code text', () => {
    expect(md('<h1>T</h1><pre>echo one<script type="application/json">{"x":1}</script><button>copy</button></pre>'))
      .toBe('# T\n\n```\necho one\n```\n')
  })

  test('a hidden <br> in code is not a line break', () => {
    expect(md('<h1>T</h1><pre>echo one<br hidden>two</pre>')).toBe('# T\n\n```\necho onetwo\n```\n')
  })

  test('strikethrough keeps its meaning', () => {
    expect(md('<h1>T</h1><p><del>Run this command</del> Use the portal.</p>')).toBe('# T\n\n~Run this command~ Use the portal.\n')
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

  test('reports an unrendered ::: container in text, not in code; literal {{ }} (v-pre) is fine', () => {
    const { markdown, leftovers } = htmlToMarkdown(doc('<h1>T</h1><p>::: tipp</p><pre><code>::: ok</code></pre>' +
      '<p><span>{{ name }}</span></p>'), PAGE)
    expect(leftovers).toEqual(['::: container: ::: tipp'])
    expect(markdown).toContain('{{ name }}')
  })

  test('a code block whose code or a wrapper inside the block is hidden publishes nothing', () => {
    const out = md('<h1>T</h1><div class="language-bash"><pre hidden><code>private</code></pre></div>' +
      '<div class="language-bash"><div hidden><pre><code>private too</code></pre></div></div>' +
      '<div class="language-bash"><pre><code>public</code></pre></div>')
    expect(out).toBe('# T\n\n```bash\npublic\n```\n')
  })

  test('hidden parts stay out of code; an inactive tab panel (display:none) is published', () => {
    const out = md('<h1>T</h1><pre>public<span hidden>private</span></pre>' +
      '<div role="tabpanel" style="display:none;"><p>inactive tab</p></div>')
    expect(out).toBe('# T\n\n```\npublic\n```\n\ninactive tab\n')
  })
})

test('checkCopy wants the block, a blank line and some content', () => {
  expect(checkCopy(AGENT_BLOCK + '\n# T\n')).toEqual([])
  // A page may open with a paragraph before its heading.
  expect(checkCopy(AGENT_BLOCK + '\nIntro.\n\n# T\n')).toEqual([])
  expect(checkCopy('# T\n')).toContain('does not start with the agent block and a blank line')
  expect(checkCopy(AGENT_BLOCK + '\n\n')).toContain('has no content')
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

  // A page cut before </html> fails even when its copy still matches.
  const page = readFileSync(join(dist, 'mcp/connecting.html'), 'utf8')
  write(dist, 'mcp/connecting.html', page.replace('</body></html>', ''))
  expect(verifyDist(dist)).toEqual(['mcp/connecting.html: truncated, no closing </html>'])
  write(dist, 'mcp/connecting.html', page)

  // verifyDist runs the leftover check on what it converts, too.
  write(dist, 'mcp/connecting.html', page.replace('<p>Widget text</p>', '<p>::: tipp</p>'))
  write(dist, 'mcp/connecting.md', AGENT_BLOCK + '\n# Connect\n\n::: tipp\n')
  expect(verifyDist(dist)).toEqual(['mcp/connecting.html: leftover ::: container: ::: tipp'])
  write(dist, 'mcp/connecting.html', page)
  generate(dist)

  // A copy cut after its heading, or edited, no longer matches its page.
  write(dist, 'mcp/connecting.md', AGENT_BLOCK + '\n# Connect\n')
  expect(verifyDist(dist)).toEqual(['/mcp/connecting.md: differs from its page mcp/connecting.html (stale or truncated)'])
  generate(dist)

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

test('a page counts as complete only with real </body> and </html> end tags', () => {
  expect(complete(doc('<h1>T</h1>'))).toBe(true)
  expect(complete('<html><body><div class="vp-doc"><h1>T</h1><!-- </body></html>')).toBe(false)
  expect(complete('<html><body><h1>T</h1></body>')).toBe(false)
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
  write(dist, 'a.html', doc('<h1>A</h1><p>::: tipp</p>'))
  expect(() => generate(dist)).toThrow('a.html: leftover ::: container')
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
