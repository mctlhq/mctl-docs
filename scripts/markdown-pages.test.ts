import { describe, expect, spyOn, test } from 'bun:test'
import * as fs from 'node:fs'
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, statSync, symlinkSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { getMarkdownFiles } from './generate-llms-full'
import {
  AGENT_BLOCK,
  AGENT_BLOCK_RE,
  checkCopy,
  complete,
  generate,
  htmlToMarkdown,
  markdownPath,
  pageOf,
  RESERVED_PAGES,
  roundTripHtml,
  sourcePages,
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

  test('pages come from the docs sources, mapped as VitePress builds them', () => {
    expect(sourcePages(['mcp/connecting.md', 'index.md', 'api/index.md'])).toEqual([
      { src: 'api/index.md', html: 'api/index.html', copy: 'api/index.md', url: 'https://docs.mctl.ai/api/' },
      { src: 'index.md', html: 'index.html', copy: 'index.md', url: 'https://docs.mctl.ai/' },
      { src: 'mcp/connecting.md', html: 'mcp/connecting.html', copy: 'mcp/connecting.md', url: 'https://docs.mctl.ai/mcp/connecting' },
    ])
  })

  test('sources without the home page, or none at all, fail', () => {
    expect(() => sourcePages([])).toThrow('no index.md: the docs sources have no home page')
    expect(() => sourcePages(['guides/a.md'])).toThrow('no index.md: the docs sources have no home page')
  })

  test('source names whose URLs would clash or need encoding fail, checked as written', () => {
    expect(() => sourcePages(['index.md', 'guide.md', 'guide/index.md'])).toThrow('guide.md and guide/index.md would share the URL /guide/')
    // No dots before .md (x.md.md would be served at /x.md, a copy URL; index.html.md at
    // /index.html; x.png.md as an image), and a literal backslash is not a separator.
    for (const src of ['guides/client.md.md', 'guides/client.md/index.md', 'index.html.md', 'a.html/b.md', 'logo.png.md',
      'guides\\a.md', 'guides/client#setup.md', 'guides/a b.md', 'guides/q?.md']) {
      expect(() => sourcePages(['index.md', src])).toThrow(`${src}: source paths may use only letters, digits, "_", "-" and "/", then .md`)
    }
  })

  test('source pages at a URL nginx answers itself fail', () => {
    // Every exact and prefix location in nginx.conf, except / itself.
    const conf = readFileSync(join(import.meta.dir, '..', 'nginx.conf'), 'utf8')
    const exact = [...conf.matchAll(/location = \/([^\s]+) \{/g)].map((m) => m[1].replace(/\.html$/, ''))
    const prefixes = [...conf.matchAll(/location \/([^\s]+)\/ \{/g)].map((m) => m[1])
    expect(exact.sort()).toEqual([...RESERVED_PAGES].sort())
    expect(prefixes).toEqual(['assets'])
    for (const stem of [...exact, 'assets/x']) {
      expect(() => sourcePages(['index.md', `${stem}.md`])).toThrow(`${stem}.md: its URL /${stem} is reserved in nginx.conf`)
    }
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

  test('a page needs exactly one content container, and some content', () => {
    const problems = (html: string) => htmlToMarkdown(html, PAGE).problems
    expect(problems('<html><body><div class="VPPage"><p>Intro</p><div class="vp-doc"><p>Inner</p></div></div></body></html>'))
      .toEqual(['2 content containers (.vp-doc or .VPPage), want exactly one'])
    expect(problems(doc('<p>a</p><div class="VPPage"><p>b</p></div>')))
      .toEqual(['2 content containers (.vp-doc or .VPPage), want exactly one'])
    expect(problems(doc('<p>a</p>').replace('</main>', '<div class="vp-doc"><p>b</p></div></main>')))
      .toEqual(['2 content containers (.vp-doc or .VPPage), want exactly one'])
    expect(problems(doc(''))).toEqual(['page converts to no content'])
    expect(problems(doc('<p> </p>'))).toEqual(['page converts to no content'])
  })

  test('a page without a content container is a problem', () => {
    expect(htmlToMarkdown('<html><body><main><h1>T</h1></main></body></html>', PAGE).problems)
      .toEqual(['0 content containers (.vp-doc or .VPPage), want exactly one'])
  })

  test('links resolve against the page and are encoded; in-page links keep their text', () => {
    const out = md('<h1>T</h1><p><a href="#s">here</a> <a href="/x (1)">root</a> ' +
      '<a href="https://example.com/y">web</a> <a href="mailto:a@b.c">mail</a></p>')
    expect(out).toBe('# T\n\nhere [root](https://docs.mctl.ai/x%20%281%29) [web](https://example.com/y) [mail](mailto:a@b.c)\n')
    // ...and the copy reads back with the page's plain &.
    expect(htmlToMarkdown(doc('<p><a href="/search?a=1&amp;b=2">s</a></p>'), PAGE).problems).toEqual([])
    // & in a destination is escaped, so "&copy;" is not read as an entity.
    expect(md('<h1>T</h1><p><a href="/s?q&amp;copy;=1&amp;b=2">s</a></p>')).toBe('# T\n\n[s](https://docs.mctl.ai/s?q\\&copy;=1\\&b=2)\n')
  })

  test('a line break in a paragraph is kept', () => {
    expect(md('<h1>T</h1><p class="auth-hint">one<br>two</p>')).toBe('# T\n\none  \ntwo\n')
  })

  test('highlighted code becomes a fenced block with its language, longer fence when needed', () => {
    const out = md('<h1>T</h1><div class="language-yaml vp-adaptive-theme"><button class="copy"></button><span class="lang">yaml</span>' +
      '<pre class="shiki"><code><span class="line"><span>a: ${{ x }}</span></span>\n<span class="line"><span>```</span></span></code></pre></div>' +
      '<div class="language- vp-adaptive-theme"><pre><code><span>plain</span></code></pre></div>')
    expect(out).toBe('# T\n\n````yaml\na: ${{ x }}\n```\n````\n\n```\nplain\n```\n')
  })

  test('inline code is compared exactly: whitespace turndown would collapse fails', () => {
    const problems = (content: string) => htmlToMarkdown(doc(content), PAGE).problems
    expect(problems("<p><code>printf 'a  b'</code></p>")).toEqual([
      'Markdown reads differently from the page at block 1: page "p: ⟦code \\"printf␣\'a␣␣b\'\\"⟧", copy "p: ⟦code \\"printf␣\'a␣b\'\\"⟧"',
    ])
    for (const code of [' a ', 'a\nb', 'a\tb']) expect(problems(`<p><code>${code}</code></p>`)[0]).toContain('Markdown reads differently')
    expect(problems("<p><code>printf 'a b'</code> and <code>`a`</code></p>")).toEqual([])
  })

  test('inline code is plain text; markup inside it fails', () => {
    expect(md('<h1>T</h1><p><code>mctl-api</code></p>')).toBe('# T\n\n`mctl-api`\n')
    const problems = (content: string) => htmlToMarkdown(doc(content), PAGE).problems
    expect(problems('<p><code><a href="/security/authorization">admin</a></code></p>')).toEqual(['unsupported markup inside inline code'])
    expect(problems('<p><code><span>mctl</span><strong>-api</strong></code></p>')).toEqual(['unsupported markup inside inline code'])
    expect(problems('<table><thead><tr><th><code>a<br>b</code></th></tr></thead><tbody><tr><td>x</td></tr></tbody></table>'))
      .toContain('unsupported markup inside inline code')
  })

  test('code groups label each block with its tab', () => {
    const out = md('<h1>T</h1><div class="vp-code-group"><div class="tabs"><input type="radio" id="r1"><label for="r1">Deploy</label>' +
      '<input type="radio" id="r2"><label for="r2">Rollback</label></div><div class="blocks">' +
      '<div class="language-json active"><pre><code>{"a":1}</code></pre></div>' +
      '<div class="language-bash"><pre><code>echo hi</code></pre></div></div></div>')
    expect(out).toBe('# T\n\n**Deploy**\n\n```json\n{"a":1}\n```\n\n**Rollback**\n\n```bash\necho hi\n```\n')
  })

  test('mermaid diagrams keep their source; a malformed one throws', () => {
    const out = md('<h1>T</h1><div class="mermaid-diagram" data-mermaid="flowchart%20LR%0A%20%20a%20--%3E%20b"></div>')
    expect(out).toBe('# T\n\n```mermaid\nflowchart LR\n  a --> b\n```\n')
    expect(() => md('<h1>T</h1><div class="mermaid-diagram" data-mermaid="%E0%A4%A"></div>'))
      .toThrow('mermaid diagram with a malformed data-mermaid attribute')
    const problems = (content: string) => htmlToMarkdown(doc(content), PAGE).problems
    const message = ['unsupported mermaid diagram: an empty <div> with a data-mermaid source']
    expect(problems('<div class="mermaid-diagram"></div>')).toEqual(message)
    expect(problems('<div class="mermaid-diagram" data-mermaid="a"><p>b</p></div>')).toEqual(message)
  })

  test('McpSetup tab panels get the label of the tab that names them; its config samples are code', () => {
    const out = md('<h1>T</h1><div class="mcp-setup"><div role="tablist" class="tabs-nav">' +
      '<button role="tab" id="mcp-tab-a" class="tab-btn">Cursor</button><button role="tab" id="mcp-tab-b" class="tab-btn">Other</button></div>' +
      '<div role="tabpanel" id="mcp-panel-b" aria-labelledby="mcp-tab-b" style="display:none;"><p>Plain</p></div>' +
      '<div role="tabpanel" id="mcp-panel-a" aria-labelledby="mcp-tab-a"><p>Add to <code>mcp.json</code></p>' +
      '<div class="code-block-wrap"><pre>{"url": 1}</pre><button class="btn-copy">Copy</button></div></div></div>')
    expect(out).toBe('# T\n\n**Other**\n\nPlain\n\n**Cursor**\n\nAdd to `mcp.json`\n\n```\n{"url": 1}\n```\n')
  })

  test('tables keep their columns', () => {
    const out = md('<h1>T</h1><table><thead><tr><th>Required</th><th>Optional</th></tr></thead>' +
      '<tbody><tr><td><code>token</code></td><td>a <strong>b</strong></td></tr></tbody></table>')
    expect(out).toBe('# T\n\n| Required | Optional |\n| --- | --- |\n| `token` | a **b** |\n')
  })

  test('adjacent inline elements stay together', () => {
    expect(md('<h1>T</h1><p><code>mctl</code><strong>-api</strong></p>')).toBe('# T\n\n`mctl`**\\-api**\n')
  })

  test('escapes Markdown and < in text; escaped <script> is text', () => {
    expect(md('<h1>T</h1><p>Use &lt;team&gt; and *x*</p>')).toBe('# T\n\nUse \\<team> and \\*x\\*\n')
    // Tildes in text are not strikethrough; in code they stay as they are.
    expect(md('<h1>T</h1><p>~~enabled~~ and ~x~ <code>~/.kube</code></p>')).toBe('# T\n\n\\~\\~enabled\\~\\~ and \\~x\\~ `~/.kube`\n')
    // A trailing # run does not close a heading.
    expect(md('<h1>T</h1><p>1) Deploy</p><p>Step 1) here</p><h2>Shell prompt #</h2><h2>Use C#</h2>'))
      .toBe('# T\n\n1\\) Deploy\n\nStep 1) here\n\n## Shell prompt \\#\n\n## Use C#\n')
    // Literal entity text stays literal; & in code is not escaped.
    expect(md('<h1>T</h1><p>Write &amp;lt;team&amp;gt; &amp; more <code>a &amp;&amp; b</code></p>'))
      .toBe('# T\n\nWrite \\&lt;team\\&gt; \\& more `a && b`\n')
    const { markdown, problems } = htmlToMarkdown(doc('<h1>T</h1><p>Use &lt;script&gt; to load the widget</p>'), PAGE)
    expect(problems).toEqual([])
    expect(markdown).toBe('# T\n\nUse \\<script> to load the widget\n')
  })

  test('a block marker at the start of a line is escaped, in every kind of block and after <br>', () => {
    // [text as written, escaped Markdown]
    const cases: [string, string][] = [
      ['1. Deploy', '1\\. Deploy'], ['1) Deploy', '1\\) Deploy'], ['12.', '12\\.'],
      ['- item', '\\- item'], ['+ item', '\\+ item'], ['* item', '\\* item'],
      ['# Title', '\\# Title'], ['## Title', '\\## Title'], ['> quote', '\\> quote'], ['| a | b |', '\\| a | b |'],
      ['``` sh', '\\`\\`\\` sh'], ['~~~ sh', '\\~\\~\\~ sh'],
      ['===', '\\==='], ['---', '\\---'], ['***', '\\*\\*\\*'], ['___', '\\_\\_\\_'], ['- - -', '\\- - -'],
    ]
    for (const [text, out] of cases) {
      expect(md(`<p>${text}</p>`)).toBe(`${out}\n`)
      expect(md(`<p> ${text}</p>`)).toBe(`${out}\n`)
      expect(md(`<ul><li>${text}</li></ul>`)).toBe(`-   ${out}\n`)
      expect(md(`<h2>${text}</h2>`)).toBe(`## ${out}\n`)
      expect(md(`<p>x<br>${text}</p>`)).toBe(`x  \n${out}\n`)
    }
    // A single-character marker in its own element is still the line's first text node, and escaped.
    expect(md('<p><span>-</span> item</p><p><em>></em> quote</p>')).toBe('\\- item\n\n*\\>* quote\n')
    // In the middle of a line nothing is escaped.
    expect(md('<p><code>round</code> > 3 - 1. ok</p>')).toBe('`round` > 3 - 1. ok\n')
  })

  test('reports a line starting with an unrendered ::: container, not ::: in code or later in a line', () => {
    expect(htmlToMarkdown(doc('<h1>T</h1><p>::: tipp</p>'), PAGE).problems).toEqual(['unrendered ::: container: ::: tipp'])
    const { markdown, problems } = htmlToMarkdown(doc('<h1>T</h1>' +
      '<div class="language-md"><pre><code><span>::: ok</span></code></pre></div><p><code>:::</code> opens one</p>' +
      '<p><strong>Use</strong>\n::: to open a container.</p><p><span>{{ name }}</span></p>'), PAGE)
    expect(problems).toEqual([])
    expect(markdown).toContain('**Use** ::: to open a container.')
    // Literal {{ }} (v-pre) is fine.
    expect(markdown).toContain('{{ name }}')
  })
})

// Markup the 34 built pages never contain is not converted: it is reported,
// and generate() and verifyDist() fail the build with the message.
describe('unsupported markup fails', () => {
  const problems = (content: string, outer = '') =>
    htmlToMarkdown(`<html><body${outer}><main><div class="vp-doc">${content}</div></main></body></html>`, PAGE).problems

  test('inline styles are not interpreted: only the strict grammar and the listed literal forms pass', () => {
    // Allowed: custom properties with plain values, and the literal forms VitePress and McpSetup emit.
    expect(problems('<h1>T</h1><div style="--gap: 1.5rem; --w:50%"></div><div style="position:relative;"></div>' +
      '<div role="tablist"><button role="tab" id="mcp-tab-a">A</button></div><div role="tabpanel" aria-labelledby="mcp-tab-a" style="display:none;"></div>' +
      '<div role="tabpanel" aria-labelledby="mcp-tab-a" style=""></div>' +
      '<div class="language-sh"><pre><code><span style="--shiki-light:#24292E;--shiki-dark:#E1E4E8;">x</span></code></pre></div>'))
      .toEqual([])
    // Anything else fails, whatever it would do in a browser.
    expect(problems('<p style="display:none;display:block">a</p><p style="visibility:hidden">b</p>' +
      '<div style="display:none;">c</div><p style="--c: url(x)">d</p>')).toEqual([
      'inline style not allowed: <p style="display:none;display:block">',
      'unsupported attributes: <p style>',
      'inline style not allowed: <p style="visibility:hidden">',
      'inline style not allowed: <div style="display:none;">',
      'inline style not allowed: <p style="--c: url(x)">',
    ])
    // Ancestors of the content container are checked too.
    expect(problems('<h1>T</h1>', ' style="content-visibility:hidden"')).toEqual([
      'inline style not allowed: <body style="content-visibility:hidden">',
    ])
  })

  test('the style grammar check does not backtrack on long inputs', () => {
    const start = performance.now()
    expect(problems(`<div style="---:${' ;---:'.repeat(5000)}x!">T</div>`).length).toBe(1)
    expect(performance.now() - start).toBeLessThan(1000)
  })

  test('hidden elements, in the content or around it', () => {
    expect(problems('<p hidden>a</p><div aria-hidden="true">b</div><div inert>c</div>')).toEqual([
      'hidden element not supported: <p>',
      'unsupported attributes: <p hidden>',
      'hidden element not supported: <div>',
      'unsupported attributes: <div aria-hidden>',
      'unsupported attributes: <div inert>',
    ])
    expect(problems('<h1>T</h1>', ' hidden')).toEqual(['hidden element not supported: <body>'])
  })

  test('elements the docs do not use', () => {
    expect(problems('<h1>T</h1><script>x</script><style>p{}</style><p><img src="/a.png"><del>old</del></p><form></form>')).toEqual([
      'unsupported element: <script>',
      'unsupported element: <style>',
      'unsupported element: <img>',
      'unsupported attributes: <img src>',
      'unsupported element: <del>',
      'unsupported element: <form>',
    ])
  })

  test('a line break anywhere inside a heading', () => {
    expect(problems('<h2>A<br>B</h2><h3><span>C<br></span></h3>')).toEqual(['line break inside a heading'])
  })

  test('the dropped chrome classes outside their place', () => {
    expect(problems('<p>Use <span class="lang">Python</span> here</p><h2><span class="header-anchor">x</span></h2>' +
      '<p><a class="header-anchor" href="#x">x</a></p><h2><a class="header-anchor" href="#deploy">Deploy</a></h2>' +
      '<h2>Ok <a class="header-anchor" href="#ok">\u200b</a></h2><h2>Empty <a class="header-anchor" href="#e"></a></h2>')).toEqual([
      'unsupported class="lang" on <span> outside a highlighted block',
      'unsupported class="header-anchor" on <span> outside an empty heading permalink',
      'unsupported class="header-anchor" on <a> outside an empty heading permalink',
    ])
  })

  test('a block marker split across elements', () => {
    const message = (text: string) => [`block text starts with a Markdown marker split across elements: ${text}`]
    // [first element's text, rest]
    const cases: [string, string][] = [
      ['1', '. Deploy'], ['1', ') Deploy'], ['12', '.'], ['#', '# Title'], ['`', '`` sh'], ['~', '~~ sh'],
      ['==', '='], ['--', '-'], ['*', '**'], ['__', '_'],
    ]
    for (const [head, rest] of cases) {
      expect(problems(`<p><span>${head}</span>${rest}</p>`)).toEqual(message(head + rest))
      expect(problems(`<ul><li><strong>${head}</strong>${rest}</li></ul>`)).toEqual(message(head + rest))
      expect(problems(`<h2><span>${head}</span>${rest}</h2>`)).toEqual(message(head + rest))
      expect(problems(`<p>x<br><span>${head}</span>${rest}</p>`)).toEqual(message(head + rest))
      expect(problems(`<blockquote><span>${head}</span>${rest}</blockquote>`)).toEqual(message(head + rest))
    }
    expect(problems('<table><thead><tr><th>A</th></tr></thead><tbody><tr><td><code>1</code>. a</td></tr></tbody></table>'))
      .toEqual(message('1. a'))
    // A ::: line split across elements is still an unrendered container.
    expect(problems('<p><span>:</span>:: tip</p>')).toEqual(['unrendered ::: container: ::: tip'])
  })

  test('adjacent inline elements, whose delimiters would touch, and "!" before a link', () => {
    const adjacent = (text: string) => [`adjacent inline elements with nothing between them: ${text}`]
    expect(problems('<p><code>foo</code><code>bar</code></p>')).toEqual(adjacent('foobar'))
    expect(problems('<p><code>foo</code><span><code>bar</code></span></p>')).toEqual(adjacent('foobar'))
    expect(problems('<p><strong>foo</strong><strong>bar</strong></p>')).toEqual(adjacent('foobar'))
    expect(problems('<p><em>foo</em><strong>bar</strong></p>')).toEqual(adjacent('foobar'))
    expect(problems('<p><em>foo</em><em>bar</em></p>')).toEqual(adjacent('foobar'))
    expect(problems('<p>Go!<a href="/guides/services">Services</a></p>')).toEqual(['"!" right before a link: Go!Services'])
    // A closing delimiter already separates them: `!`[Services](...).
    expect(problems('<p><code>!</code><a href="/guides/services">Services</a></p>')).toEqual([])
    // An in-page link is reduced to its text.
    expect(problems('<p>Important!<a href="#details">Details</a></p>')).toEqual([])
    // Different delimiters may touch: `a`**b**, [a](x)[b](y).
    expect(problems('<p><code>a</code><strong>b</strong><a href="/a">c</a><a href="/b">d</a></p>')).toEqual([])
    // Separated by text, or nested, they are fine.
    expect(problems('<p><code>foo</code> <code>bar</code> <strong>a <em>b</em></strong> Go! <a href="/x">x</a></p>')).toEqual([])
    expect(md('<p><code>foo</code> or <code>bar</code>, <strong>a</strong> <strong>b</strong></p>')).toBe('`foo` or `bar`, **a** **b**\n')
  })

  test('attributes on lists, which turndown would drop', () => {
    expect(problems('<ol start="3" reversed><li>Deploy</li><li value="9">Verify</li></ol><ul class="x"><li>a</li></ul>')).toEqual([
      'unsupported attributes: <ol start reversed>',
      'unsupported attributes: <li value>',
      'unsupported attributes: <ul class>',
    ])
  })

  test('a line break outside a paragraph', () => {
    expect(problems('<ul><li>a<br>b</li></ul>')).toEqual(['unsupported <br> inside <li>'])
  })

  test('role="tab" on anything but McpSetup\'s tab button, and other roles', () => {
    expect(problems('<div role="tab" id="mcp-tab-a">A</div>')).toEqual(['unsupported role="tab" on <div>'])
    expect(problems('<button role="tab" id="t">A</button>')).toEqual(['unsupported role="tab" on <button>'])
    expect(problems('<div role="tabpanel" aria-labelledby="nope"><p>p</p></div>')).toEqual(['unsupported role="tabpanel" on <div>'])
    expect(problems('<p role="button">x</p>')).toEqual(['unsupported role="button" on <p>', 'unsupported attributes: <p role>'])
  })

  test('content that clean() would drop: label, tab and button text, language badges', () => {
    const tab = (inner: string) => `<div role="tablist"><button role="tab" id="mcp-tab-a">${inner}</button></div>` +
      '<div role="tabpanel" aria-labelledby="mcp-tab-a"><p>a</p></div>'
    const button = 'unsupported <button>: only empty or "copy" copy buttons and plain-text McpSetup tabs'
    expect(problems(tab('A<a href="/x">x</a>'))).toEqual([button])
    expect(problems(tab(''))).toEqual([button])
    expect(problems('<div class="language-sh"><button class="copy">Run it</button><pre><code>x</code></pre></div>')).toEqual([button])
    expect(problems('<div class="code-block-wrap"><pre>x</pre><button class="btn-copy"><a href="/security/authorization">copy</a></button></div>'))
      .toEqual([button])
    expect(problems('<div class="language-sh"><span class="lang">bash</span><pre><code>x</code></pre></div>'))
      .toEqual(['language badge "bash" differs from the block\'s language'])
    expect(problems('<div class="language-sh"><span class="lang"><a href="/guides/services">sh</a></span><pre><code>x</code></pre></div>'))
      .toEqual(['language badge "sh" differs from the block\'s language'])
    expect(problems('<div class="language-sh"><button class="copy"></button><span class="lang">sh</span><pre><code>x</code></pre></div>'))
      .toEqual([])
    const group = (label: string) => '<div class="vp-code-group"><div class="tabs"><input type="radio" id="a">' +
      `<label for="a">${label}</label></div><div class="blocks"><div class="language-sh"><pre><code>x</code></pre></div></div></div>`
    expect(problems(group('Deploy'))).toEqual([])
    expect(problems(group('<a href="/guides/services">Deploy</a>'))).toEqual(['unsupported code-group label: plain text only'])
    expect(problems(group('<strong>Deploy</strong>'))).toEqual(['unsupported code-group label: plain text only'])
    expect(problems(group(''))).toEqual(['unsupported code-group label: plain text only'])
  })

  test('a radio outside a code group\'s tabs', () => {
    expect(problems('<div class="tabs"><input type="radio" id="mode"><label for="mode">Manual mode</label></div>'))
      .toEqual(['unsupported <input>: only code-group tab radios'])
  })

  test('controls other than copy buttons, tab buttons and code-group radios', () => {
    expect(problems('<p><button class="copy">Python</button><button class="btn-copy">Deploy</button></p>' +
      '<div role="tablist"><button role="tab" id="mcp-tab-a">A</button></div><div role="tabpanel" aria-labelledby="mcp-tab-a"></div>')).toEqual([
      'unsupported <button>: only empty or "copy" copy buttons and plain-text McpSetup tabs',
    ])
    expect(problems('<button role="tab" id="mcp-tab-a">A</button>')).toEqual(['unsupported role="tab" on <button>'])
    // Every tab needs a panel that names it.
    expect(problems('<div role="tablist"><button role="tab" id="mcp-tab-a">A</button><button role="tab" id="mcp-tab-b">B</button></div>' +
      '<div role="tabpanel" aria-labelledby="mcp-tab-a"><p>a</p></div>')).toEqual(['unsupported role="tab" on <button>'])
    expect(problems('<button>Go</button><div class="tabs"><input type="text"></div>')).toEqual([
      'unsupported <button>: only empty or "copy" copy buttons and plain-text McpSetup tabs',
      'unsupported <input>: only code-group tab radios',
    ])
  })

  test('attributes the copy would lose, on any element', () => {
    expect(problems('<p><span title="Requires workspace admin access">Deploy</span></p>')).toEqual(['unsupported attributes: <span title>'])
    expect(problems('<div class="code-block-wrap"><pre>x</pre><button class="btn-copy" title="Requires workspace admin access">copy</button></div>'))
      .toEqual(['unsupported attributes: <button title="Requires workspace admin access">'])
    expect(problems('<div class="language-sh"><button title="Copy Code" class="copy"></button><pre><code>x</code></pre></div>')).toEqual([])
    expect(problems('<h2 title="t">T</h2><p lang="de">x</p>')).toEqual(['unsupported attributes: <h2 title>', 'unsupported attributes: <p lang>'])
  })

  test('link attributes the copy would lose', () => {
    expect(problems('<p><a href="/guides/services" title="Requires workspace admin access">Deploy</a></p>'))
      .toEqual(['unsupported attributes: <a title>'])
    expect(problems('<p><a href="/x" aria-label="Open the guide">x</a></p>')).toEqual(['unsupported attributes: <a aria-label>'])
    expect(problems('<p><a href="https://x.dev/" target="_blank" rel="noreferrer" data-v-1a2b="">x</a></p>')).toEqual([])
  })

  test('links other than #, site-relative, http(s) and mailto', () => {
    expect(problems('<p><a href="javascript:alert(1)">a</a><a href="../x">b</a><a href="//evil.example/y">c</a><a>d</a></p>')).toEqual([
      'unsupported link: <a href="javascript:alert(1)">',
      'unsupported link: <a href="../x">',
      'unsupported link: <a href="//evil.example/y">',
      'unsupported link: <a href="">',
    ])
  })

  test('tables with merged cells, block content or "|" in a cell, or no header row', () => {
    const table = (head: string, body: string) => `<table><thead><tr>${head}</tr></thead><tbody><tr>${body}</tr></tbody></table>`
    expect(problems(table('<th colspan="2">Both</th>', '<td>a</td><td>b</td>'))).toEqual([
      'unsupported table: merged cells',
      'unsupported table: rows with different cell counts',
      'unsupported attributes: <th colspan>',
    ])
    expect(problems(table('<th>Steps</th>', '<td><ul><li>Install</li></ul></td>'))).toEqual(['unsupported table: block content in a cell'])
    expect(problems(table('<th>Cmd</th>', '<td><div class="language-sh"><pre><code>echo</code></pre></div></td>')))
      .toEqual(['unsupported table: block content in a cell'])
    expect(problems(table('<th>Q</th>', '<td><blockquote>q</blockquote></td>'))).toEqual(['unsupported table: block content in a cell'])
    expect(problems(table('<th>Or</th>', '<td>a | <code>x|y</code></td>'))).toEqual(['unsupported table: "|" in a cell'])
    expect(problems(table('<th>L</th>', '<td><a href="/a|b">Link</a></td>'))).toEqual(['unsupported table: "|" in a cell'])
    expect(problems(table('<th>A</th>', '<td>a</td><td>extra</td>'))).toEqual(['unsupported table: rows with different cell counts'])
    expect(problems('<table><tbody><tr><td>a</td></tr></tbody></table>')).toEqual(['unsupported table: no header row'])
    expect(problems('<table><thead><tr><th>A</th></tr><tr><th>B</th></tr></thead><tbody><tr><td>a</td></tr></tbody></table>'))
      .toEqual(['unsupported table: more than one header row'])
  })

  test('code outside the shapes VitePress and McpSetup produce', () => {
    expect(problems('<pre><code>bare</code></pre>')).toEqual(['unsupported <pre> outside a highlighted block or component code sample'])
    expect(problems('<div class="language-sh"><pre><code>a</code></pre><pre><code>b</code></pre></div>')).toEqual([
      'unsupported highlighted block: one <pre> plus copy button and language badge',
    ])
    expect(problems('<div class="language-sh">Run this only in staging.<pre><code>deploy</code></pre></div>')).toEqual([
      'unsupported highlighted block: text outside its <pre>',
    ])
    expect(problems('<div class="language-sh"><pre><code>a</code></pre><p>note</p></div>')).toEqual([
      'unsupported highlighted block: one <pre> plus copy button and language badge',
    ])
    expect(problems('<div class="language-sh"><pre><code class="x">a</code></pre></div>')).toEqual([
      'unsupported <pre>: a highlighted block holds one plain <code>',
      'unsupported attributes: <code class>',
    ])
    expect(problems('<div class="language-sh"><pre><code>a<b>b</b></code></pre></div>')).toEqual([
      'unsupported markup inside highlighted code',
      'unsupported element: <b>',
    ])
    expect(problems('<div class="code-block-wrap"><pre>a<span>b</span></pre></div>')).toEqual([
      'unsupported markup inside a component <pre>',
    ])
  })

  test('a code group that does not pair one label with one highlighted block', () => {
    const group = (labels: string, blocks: string) =>
      `<div class="vp-code-group"><div class="tabs">${labels}</div><div class="blocks">${blocks}</div></div>`
    const tab = (id: string, text: string) => `<input type="radio" id="${id}"><label for="${id}">${text}</label>`
    const block = '<div class="language-sh"><pre><code>x</code></pre></div>'
    const message = ['unsupported code group: only tabs and blocks, one label per highlighted block']
    expect(problems(group(tab('a', 'A') + tab('b', 'B'), block + block))).toEqual([])
    expect(problems(group(tab('a', 'A') + tab('b', 'B'), block))).toEqual(message)
    expect(problems(group(tab('a', 'A'), '<div><p>note</p></div>'))).toEqual(message)
    expect(problems(group(tab('a', 'A'), block).replace('</div></div>', '</div><p>Warning</p></div>'))).toEqual(message)
    expect(problems(group(tab('a', 'A'), block).replace('<div class="blocks">', 'Warning<div class="blocks">'))).toEqual(message)
    expect(problems(group(tab('a', 'A') + '<p>Warning</p>', block))).toEqual(message)
    // Labels must follow their own radio, in order.
    expect(problems(group('<input type="radio" id="a"><label for="b">A</label><input type="radio" id="b"><label for="a">B</label>',
      block + block))).toEqual(message)
    expect(problems(group('<label for="a">A</label><input type="radio" id="a">', block))).toEqual(message)
    expect(problems(group('<label>A</label>', block))).toEqual(message)
  })

  test('duplicate ids, which tabs, panels and code-group radios are matched by', () => {
    expect(problems('<h2 id="x">A</h2><h2 id="x">B</h2>')).toEqual(['duplicate id="x"'])
    const setup = '<div role="tablist"><button role="tab" id="mcp-tab-a">A</button></div>' +
      '<div role="tabpanel" aria-labelledby="mcp-tab-a"><p>a</p></div>'
    expect(problems(setup + setup)).toEqual(['duplicate id="mcp-tab-a"'])
  })

  test('generate fails the build with the message', () => {
    const dist = mkdtempSync(join(tmpdir(), 'mdpages-'))
    write(dist, 'index.html', doc('<h1>Home</h1>'))
    write(dist, 'a.html', doc('<h1>A<br>B</h1><table><thead><tr><th rowspan="2">x</th></tr></thead><tbody></tbody></table>'))
    expect(() => generate(dist, sourcesIn(dist))).toThrow('a.html: line break inside a heading\na.html: unsupported table: merged cells')
  })
})

describe('round trip: the copy, parsed back, reads like the page', () => {
  test('the two current Codex findings fail the build', () => {
    // Emphasis delimiters next to punctuation and a letter cannot open or close.
    expect(htmlToMarkdown(doc('<p>a<strong>(foo)</strong>b</p>'), PAGE).problems).toEqual([
      'Markdown reads differently from the page at block 1: page "p: a⟦s⟧(foo)⟦/s⟧b", copy "p: a**(foo)**b"',
    ])
    // A backtick in the language ends the fence line: the language check fails it first...
    expect(htmlToMarkdown(doc('<div class="language-shell`"><pre><code><span>ls</span></code></pre></div>'), PAGE).problems)
      .toEqual(['unsupported code language: shell`'])
    // ...and the round trip would have caught the fence it used to write.
    expect(roundTripHtml('<pre><code class="language-shell`">ls</code></pre>', '```shell`\nls\n```\n'))
      .toBe('Markdown reads differently from the page at block 1: page "code shell`: ls", copy "p: ```shell` ls"')
  })

  test('earlier findings, as the converter used to write them, fail too', () => {
    // A split ordered-list marker.
    expect(roundTripHtml('<p><span>1</span>. Deploy</p>', '1. Deploy\n'))
      .toBe('Markdown reads differently from the page at block 1: page "p: 1. Deploy", copy "ol[[p: Deploy]]"')
    // Literal entity text.
    expect(roundTripHtml('<p>&amp;lt;team&amp;gt;</p>', '&lt;team&gt;\n'))
      .toBe('Markdown reads differently from the page at block 1: page "p: &lt;team&gt;", copy "p: <team>"')
    // Adjacent inline code.
    expect(roundTripHtml('<p><code>foo</code><code>bar</code></p>', '`foo``bar`\n'))
      .toBe('Markdown reads differently from the page at block 1: page "p: ⟦code \\"foo\\"⟧⟦code \\"bar\\"⟧", copy "p: ⟦code \\"foo``bar\\"⟧"')
    // "!" right before a link.
    expect(roundTripHtml('<p>Go!<a href="https://docs.mctl.ai/x">x</a></p>', 'Go![x](https://docs.mctl.ai/x)\n'))
      .toBe('Markdown reads differently from the page at block 1: page "p: Go!⟦a https://docs.mctl.ai/x⟧x⟦/a⟧", copy "p: Go⟦img https://docs.mctl.ai/x⟧"')
    // Tildes read as strikethrough.
    expect(roundTripHtml('<p>~~enabled~~</p>', '~~enabled~~\n'))
      .toBe('Markdown reads differently from the page at block 1: page "p: ~~enabled~~", copy "p: ⟦d⟧enabled⟦/d⟧"')
    // What the converter writes now reads back the same.
    // (A split marker is still failed by its own check before conversion.)
    for (const html of ['<p>1) Deploy</p>', '<p>&amp;lt;team&amp;gt;</p>', '<p><code>foo</code> <code>bar</code></p>',
      '<p>Go! <a href="/x">x</a></p>', '<p>~~enabled~~</p>']) {
      expect(htmlToMarkdown(doc(html), PAGE).problems).toEqual([])
    }
  })

  test('blocks, list nesting, tables, code and marks are all compared', () => {
    const page = '<h2>T</h2><ul><li>a<ul><li><em>b</em></li></ul></li></ul><blockquote><p>q</p></blockquote>' +
      '<table><thead><tr><th>A</th></tr></thead><tbody><tr><td><a href="https://x.dev/">l</a></td></tr></tbody></table>' +
      '<pre><code class="language-sh">ls\n</code></pre><hr>'
    const copy = '## T\n\n-   a\n    -   *b*\n\n> q\n\n| A |\n| --- |\n| [l](https://x.dev/) |\n\n```sh\nls\n```\n\n---\n'
    expect(roundTripHtml(page, copy)).toBeNull()
    expect(roundTripHtml(page, copy.replace('    -   *b*', '-   *b*'))).toContain('at block 2')
    expect(roundTripHtml(page, copy.replace('*b*', 'b'))).toContain('at block 2')
    expect(roundTripHtml(page, copy.replace('> q', 'q'))).toContain('at block 3')
    expect(roundTripHtml(page, copy.replace('x.dev/', 'y.dev/'))).toContain('at block 4')
    expect(roundTripHtml(page, copy.replace('```sh', '```bash'))).toContain('at block 5')
    expect(roundTripHtml(page, copy.replace('## T', '### T'))).toContain('at block 1')
  })
})

test('checkCopy wants the block, a blank line and some content', () => {
  expect(checkCopy(AGENT_BLOCK + '\n# T\n')).toEqual([])
  // A page may open with a paragraph before its heading.
  expect(checkCopy(AGENT_BLOCK + '\nIntro.\n\n# T\n')).toEqual([])
  expect(checkCopy('# T\n')).toContain('does not start with the agent block and a blank line')
  expect(checkCopy(AGENT_BLOCK + '\n\n')).toContain('has no content')
})

// The docs sources a fixture dist was built from: its pages, 404 excepted.
const sourcesIn = (dist: string) => (readdirSync(dist, { recursive: true }) as string[])
  .filter((f) => f.endsWith('.html') && f !== '404.html').map((f) => f.replace(/\.html$/, '.md'))

// generate() refuses existing copies, so a test that builds again clears them first.
function regenerate(dist: string) {
  const sources = sourcesIn(dist)
  for (const f of readdirSync(dist, { recursive: true }) as string[]) if (f.endsWith('.md')) rmSync(join(dist, f))
  return generate(dist, sources)
}

test('generate writes nothing when dist holds a stray page or copy', () => {
  const dist = mkdtempSync(join(tmpdir(), 'mdpages-'))
  write(dist, 'index.html', doc('<h1>Home</h1>'))
  write(dist, 'old.html', doc('<h1>Old</h1>'))
  write(dist, 'notes.md', 'stray\n')
  expect(() => generate(dist, ['index.md'])).toThrow('/notes.md: no page for this copy\nold.html: no docs source for this page')
  expect(existsSync(join(dist, 'index.md'))).toBe(false)
  // A linked directory (pages from outside the build) fails too.
  rmSync(join(dist, 'old.html'))
  rmSync(join(dist, 'notes.md'))
  const outside = mkdtempSync(join(tmpdir(), 'mdpages-'))
  write(outside, 'index.html', doc('<h1>Guide</h1>'))
  symlinkSync(outside, join(dist, 'guide'))
  expect(() => generate(dist, ['index.md', 'guide/index.md'])).toThrow('guide: not a regular file or directory')
  expect(existsSync(join(dist, 'index.md'))).toBe(false)
  expect(verifyDist(dist, ['index.md', 'guide/index.md'])).toEqual(['guide: not a regular file or directory'])
  // A FIFO at a page's path is never opened (reading it would block).
  rmSync(join(dist, 'guide'))
  rmSync(join(dist, 'index.html'))
  expect(Bun.spawnSync(['mkfifo', join(dist, 'index.html')]).exitCode).toBe(0)
  expect(() => generate(dist, ['index.md'])).toThrow('index.html: not a regular file or directory')
  expect(verifyDist(dist, ['index.md'])).toEqual(['index.html: not a regular file or directory'])
})

// Root ignores directory permissions (the Docker build runs as root), so
// there the unwritable directory cannot fail a write.
test.skipIf(process.getuid?.() === 0)('generate removes every copy it wrote when a write fails', () => {
  const dist = mkdtempSync(join(tmpdir(), 'mdpages-'))
  write(dist, 'index.html', doc('<h1>Home</h1>'))
  write(dist, 'z/index.html', doc('<h1>Z</h1>'))
  chmodSync(join(dist, 'z'), 0o555)
  try {
    expect(() => generate(dist, ['index.md', 'z/index.md'])).toThrow('/z/index.md: ')
    expect(existsSync(join(dist, 'index.md'))).toBe(false)
    expect(existsSync(join(dist, 'z', 'index.md'))).toBe(false)
  } finally {
    chmodSync(join(dist, 'z'), 0o755)
  }
})

test('generate removes a copy whose write failed after creating it', () => {
  const dist = mkdtempSync(join(tmpdir(), 'mdpages-'))
  write(dist, 'index.html', doc('<h1>Home</h1>'))
  write(dist, 'z/index.html', doc('<h1>Z</h1>'))
  const real = fs.writeFileSync
  const spy = spyOn(fs, 'writeFileSync').mockImplementation(((path: string, data: string, options: fs.WriteFileOptions) => {
    real(path, data, options)
    if (path.endsWith(join('z', 'index.md'))) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
  }) as typeof fs.writeFileSync)
  try {
    expect(() => generate(dist, ['index.md', 'z/index.md'])).toThrow('/z/index.md: ENOSPC')
  } finally {
    spy.mockRestore()
  }
  expect(existsSync(join(dist, 'index.md'))).toBe(false)
  expect(existsSync(join(dist, 'z', 'index.md'))).toBe(false)
})

test('generate never overwrites an existing copy', () => {
  const dist = mkdtempSync(join(tmpdir(), 'mdpages-'))
  write(dist, 'index.html', doc('<h1>Home</h1>'))
  write(dist, 'a.html', doc('<h1>A</h1>'))
  writeFileSync(join(dist, 'a.md'), 'old')
  expect(() => generate(dist, sourcesIn(dist))).toThrow('/a.md: already exists; generate expects a fresh build')
  expect(readFileSync(join(dist, 'a.md'), 'utf8')).toBe('old')
  expect(existsSync(join(dist, 'index.md'))).toBe(false)
})

test('generate writes a copy for every built page and verifyDist checks them', () => {
  const dist = mkdtempSync(join(tmpdir(), 'mdpages-'))
  write(dist, 'index.html', '<html><body><div class="VPPage"><h1>Home</h1></div></body></html>')
  write(dist, 'mcp/connecting.html', doc('<h1>Connect</h1><p>Widget text</p>'))
  write(dist, 'api/index.html', doc('<h1>API</h1>'))
  write(dist, '404.html', '<p>404</p>')

  expect(generate(dist, sourcesIn(dist))).toEqual(['api/index.html', 'index.html', 'mcp/connecting.html'])
  expect(readFileSync(join(dist, 'index.md'), 'utf8')).toBe(AGENT_BLOCK + '\n# Home\n')
  expect(readFileSync(join(dist, 'mcp/connecting.md'), 'utf8')).toBe(AGENT_BLOCK + '\n# Connect\n\nWidget text\n')
  expect(existsSync(join(dist, '404.md'))).toBe(false)
  expect(verifyDist(dist, sourcesIn(dist))).toEqual([])

  expect(verifyDist(dist, ['index.md', 'mcp/connecting.md', 'api/index.md', 'guides/missing.md']))
    .toEqual(['guides/missing.md: not built (no guides/missing.html)'])
  // A page with no source (a stale page, say) fails: nginx would link a copy that does not exist.
  expect(verifyDist(dist, ['index.md', 'api/index.md'])).toEqual([
    '/mcp/connecting.md: no page for this copy',
    'mcp/connecting.html: no docs source for this page',
  ])

  // A page cut before </html> fails even when its copy still matches.
  const page = readFileSync(join(dist, 'mcp/connecting.html'), 'utf8')
  write(dist, 'mcp/connecting.html', page.replace('</body></html>', ''))
  expect(verifyDist(dist, sourcesIn(dist))).toEqual(['mcp/connecting.html: truncated, no closing </html>'])
  write(dist, 'mcp/connecting.html', page)

  // verifyDist runs the markup checks on what it converts, too.
  write(dist, 'mcp/connecting.html', page.replace('<p>Widget text</p>', '<p>::: tipp</p>'))
  write(dist, 'mcp/connecting.md', AGENT_BLOCK + '\n# Connect\n\n::: tipp\n')
  expect(verifyDist(dist, sourcesIn(dist))).toEqual(['mcp/connecting.html: unrendered ::: container: ::: tipp'])
  write(dist, 'mcp/connecting.html', page)
  regenerate(dist, sourcesIn(dist))

  // A copy cut after its heading, or edited, no longer matches its page.
  write(dist, 'mcp/connecting.md', AGENT_BLOCK + '\n# Connect\n')
  expect(verifyDist(dist, sourcesIn(dist))).toEqual([
    '/mcp/connecting.md: Markdown reads differently from the page at block 2: page "p: Widget text", copy (none)',
    '/mcp/connecting.md: differs from its page mcp/connecting.html (stale or truncated)',
  ])
  regenerate(dist, sourcesIn(dist))

  rmSync(join(dist, 'api/index.md'))
  write(dist, 'stray.md', AGENT_BLOCK + '\n# Stray\n')
  expect(verifyDist(dist, sourcesIn(dist))).toEqual(['/stray.md: no page for this copy', 'api/index.html: no Markdown copy at /api/index.md'])
})

test('generate writes nothing when a page fails, and fails on invalid UTF-8', () => {
  const dist = mkdtempSync(join(tmpdir(), 'mdpages-'))
  write(dist, 'index.html', doc('<h1>Home</h1>'))
  write(dist, 'a.html', doc('<h1>A</h1>'))
  generate(dist, sourcesIn(dist))
  const good = readFileSync(join(dist, 'a.md'), 'utf8')
  write(dist, 'a.html', doc('<h1>A</h1><p><img src="/x.png"></p>'))
  expect(() => generate(dist, sourcesIn(dist))).toThrow('a.html: unsupported element: <img>')
  expect(readFileSync(join(dist, 'a.md'), 'utf8')).toBe(good)
  // A copy path that is a directory fails before anything is written.
  write(dist, 'a.html', doc('<h1>A</h1>'))
  write(dist, 'index.html', doc('<h1>Home again</h1>'))
  write(dist, 'z.html', doc('<h1>Z</h1>'))
  mkdirSync(join(dist, 'z.md'))
  expect(() => generate(dist, sourcesIn(dist))).toThrow('/z.md: already exists; generate expects a fresh build')
  expect(readFileSync(join(dist, 'index.md'), 'utf8')).toBe(AGENT_BLOCK + '\n# Home\n')
  rmSync(join(dist, 'z.md'), { recursive: true })
  rmSync(join(dist, 'z.html'))
  write(dist, 'a.html', doc(''))
  expect(() => generate(dist, sourcesIn(dist))).toThrow('a.html: page converts to no content')
  expect(readFileSync(join(dist, 'a.md'), 'utf8')).toBe(good)
  writeFileSync(join(dist, 'a.html'), Buffer.concat([Buffer.from(doc('<h1>A</h1><p>x').split('</p>')[0]),
    Buffer.from([0xff]), Buffer.from('</p></div></main></body></html>')]))
  expect(() => generate(dist, sourcesIn(dist))).toThrow('a.html: not valid UTF-8')
  expect(() => verifyDist(dist, sourcesIn(dist))).toThrow('a.html: not valid UTF-8')
  // A copy that starts with a byte order mark fails: readers see the bytes.
  write(dist, 'a.html', doc('<h1>A</h1>'))
  regenerate(dist, sourcesIn(dist))
  writeFileSync(join(dist, 'a.md'), '\uFEFF' + readFileSync(join(dist, 'a.md'), 'utf8'))
  expect(verifyDist(dist, sourcesIn(dist))).toContain('/a.md: does not start with the agent block and a blank line')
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
  expect(() => generate(dist, sourcesIn(dist))).toThrow('a.html: truncated, no closing </html>')
})

test('the CLI fails on empty docs and dist directories', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mdpages-'))
  mkdirSync(join(dir, 'docs'))
  mkdirSync(join(dir, 'dist'))
  const run = Bun.spawnSync(['bun', 'run', join(import.meta.dir, 'markdown-pages.ts')], {
    env: { ...process.env, MD_DIST_DIR: join(dir, 'dist'), MD_DOCS_DIR: join(dir, 'docs') },
  })
  expect(run.exitCode).toBe(1)
  expect(run.stderr.toString()).toContain('no index.md: the docs sources have no home page')
})

test('the CLI checks the docs sources also when MD_DIST_DIR is set', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mdpages-'))
  write(join(dir, 'docs'), 'index.md', '# Home\n')
  write(join(dir, 'docs'), 'guide.md', '# Guide\n')
  write(join(dir, 'dist'), 'index.html', doc('<h1>Home</h1><p>Rebuilt</p>'))
  write(join(dir, 'dist'), 'index.md', 'previous copy\n')
  const run = Bun.spawnSync(['bun', 'run', join(import.meta.dir, 'markdown-pages.ts')], {
    env: { ...process.env, MD_DIST_DIR: join(dir, 'dist'), MD_DOCS_DIR: join(dir, 'docs') },
  })
  expect(run.exitCode).toBe(1)
  expect(run.stderr.toString()).toContain('guide.md: not built (no guide.html)')
  // A partial build writes nothing.
  expect(readFileSync(join(dir, 'dist', 'index.md'), 'utf8')).toBe('previous copy\n')
})

test('generate fails on VitePress syntax left in a page', () => {
  const dist = mkdtempSync(join(tmpdir(), 'mdpages-'))
  write(dist, 'index.html', doc('<h1>Home</h1>'))
  write(dist, 'a.html', doc('<h1>A</h1><p>::: tipp</p>'))
  expect(() => generate(dist, sourcesIn(dist))).toThrow('a.html: unrendered ::: container: ::: tipp')
})

// Runs when a build exists (`bun run build` runs the tests after building). It
// converts a copy of the built pages, so
// stale or broken copies in dist (which the build regenerates) do not fail
// it; the Docker build runs the same checks in scripts/markdown-pages.ts.
// Skipped only when there is no dist at all: a dist without index.html is
// an incomplete build and fails, and one that cannot be read throws.
const built = (() => {
  try {
    lstatSync(DIST)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw e
  }
  // Something is there: it must be a directory (a dangling link throws).
  if (!statSync(DIST).isDirectory()) throw new Error(`${DIST} exists but is not a directory`)
  return true
})()
test.skipIf(!built)(
  'the built site converts to a valid copy of every page, with one identical block',
  async () => {
    const dist = mkdtempSync(join(tmpdir(), 'mdpages-dist-'))
    cpSync(DIST, dist, { recursive: true, filter: (src) => !src.endsWith('.md') })
    // The pages come from the docs sources, so a partial build fails too.
    const sources = (await getMarkdownFiles(DOCS)).map((f) => relative(DOCS, f).split(sep).join('/'))
    generate(dist, sources)
    expect(verifyDist(dist, sources)).toEqual([])
    const found = Bun.spawnSync(['find', dist, '-name', '*.md'])
    expect(found.exitCode).toBe(0)
    const blocks = new Set(
      found.stdout.toString().trim().split('\n')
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
