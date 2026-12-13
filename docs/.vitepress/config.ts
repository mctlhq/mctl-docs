import { defineConfig } from 'vitepress'
import { canonicalUrl } from './canonical'
import { socialMeta } from './social'

export default defineConfig({
  title: 'MCTL Docs',
  titleTemplate: ':title | MCTL Docs',
  description: 'Official documentation for the MCTL platform — AI agent workflows, MCP servers, and GitOps Kubernetes management',
  cleanUrls: true,
  lastUpdated: true,
  appearance: true,
  sitemap: {
    hostname: 'https://docs.mctl.ai',
  },

  transformPageData(pageData) {
    pageData.frontmatter.head ??= []
    const canonical = canonicalUrl(pageData.relativePath)
    pageData.frontmatter.head.push(['link', { rel: 'canonical', href: canonical }])

    const title = pageData.frontmatter.title || pageData.title || 'MCTL Docs'
    const description =
      pageData.frontmatter.description ||
      pageData.description ||
      'Documentation for the MCTL platform — AI-native infrastructure management'

    const schema = {
      '@context': 'https://schema.org',
      '@type': pageData.relativePath === 'index.md' ? 'WebSite' : 'TechArticle',
      '@id': `${canonical}#schema`,
      url: canonical,
      name: title,
      headline: title,
      description,
      isPartOf: {
        '@type': 'WebSite',
        '@id': 'https://docs.mctl.ai/#website',
        name: 'MCTL Docs',
        url: 'https://docs.mctl.ai',
      },
      publisher: {
        '@type': 'Organization',
        name: 'MCTL',
        url: 'https://mctl.ai',
        logo: 'https://ui.mctl.ai/brand/favicon.svg',
      },
    }

    pageData.frontmatter.head.push(
      ...socialMeta(title, description, canonical, pageData.relativePath === 'index.md'),
    )

    pageData.frontmatter.head.push([
      'script',
      { type: 'application/ld+json' },
      JSON.stringify(schema),
    ])
  },

  // The header and the VitePress offsets must work in the static HTML.
  // Mirror VitePress's saved theme before painting, after its own head script.
  transformHtml(html) {
    return html
      .replace(/<html\b[^>]*>/i, tag => /\sclass="/i.test(tag)
        ? tag.replace(/\sclass="/i, ' class="mx-site ')
        : tag.replace(/<html\b/i, '<html class="mx-site"'))
      .replace('</head>', `<script>document.documentElement.dataset.theme = document.documentElement.classList.contains('dark') ? 'dark' : 'light';</script></head>`)
  },

  head: [
    ['link', { rel: 'icon', href: 'https://ui.mctl.ai/brand/favicon-docs.svg?v=2', type: 'image/svg+xml' }],
    ['link', { rel: 'icon', href: '/favicon.ico?v=2', sizes: 'any' }],
    ['link', { rel: 'apple-touch-icon', href: '/apple-touch-icon.png?v=2' }],
    ['link', { rel: 'preconnect', href: 'https://fonts.googleapis.com' }],
    ['link', { rel: 'preconnect', href: 'https://fonts.gstatic.com', crossorigin: '' }],
    ['link', { rel: 'preconnect', href: 'https://ui.mctl.ai' }],
    // Onest is self-hosted (latin subset, variable wght) and preloaded so it is
    // in place before first paint; the Google Fonts swap reflowed the hero
    // text and shifted the page (mobile CLS).
    ['link', { rel: 'preload', href: '/fonts/Onest-latin.woff2', as: 'font', type: 'font/woff2', crossorigin: '' }],
    ['link', { href: 'https://fonts.googleapis.com/css2?family=Instrument+Serif:ital@0;1&family=JetBrains+Mono:wght@400;500;600;700;800&display=swap', rel: 'stylesheet' }],
    ['link', { rel: 'stylesheet', href: 'https://ui.mctl.ai/0.20.2/mctl.css' }],
    ['link', { rel: 'stylesheet', href: 'https://ui.mctl.ai/0.20.2/prose.css' }],
    ['link', { rel: 'stylesheet', href: 'https://ui.mctl.ai/0.20.2/site.css' }],
    ['meta', { name: 'theme-color', content: '#0a0b0d' }],
    ['meta', { property: 'og:image', content: 'https://docs.mctl.ai/og-image.png?v=2' }],
    ['meta', { property: 'og:image:width', content: '1200' }],
    ['meta', { property: 'og:image:height', content: '630' }],
    ['meta', { property: 'og:image:type', content: 'image/png' }],
    ['meta', { name: 'twitter:card', content: 'summary_large_image' }],
    ['meta', { name: 'twitter:image', content: 'https://docs.mctl.ai/og-image.png?v=2' }],
    // Self-hosted Umami (stats.mctl.ai). data-domains keeps previews and
    // local builds out of the numbers; the website ID is public by design.
    ['script', { src: 'https://stats.mctl.ai/insights.js', defer: '', 'data-website-id': 'a28d097d-de76-4beb-9acc-cffdbb85ccbf', 'data-domains': 'docs.mctl.ai' }],
  ],

  themeConfig: {
    siteTitle: 'Guides',

    search: {
      provider: 'local',
    },

    nav: [
      { text: 'Getting Started', link: '/getting-started/' },
      { text: 'First app', link: '/guides/deploy-first-app' },
      { text: 'MCP', link: '/mcp/overview' },
      { text: 'API', link: '/api/' },
      {
        text: 'Links',
        items: [
          { text: 'mctl.ai', link: 'https://mctl.ai' },
          { text: 'Academy', link: 'https://academy.mctl.ai' },
          { text: 'Telegram MCP', link: 'https://tg.mctl.ai' },
          { text: 'Portal', link: 'https://app.mctl.ai' },
          { text: 'GitHub', link: 'https://github.com/mctlhq' },
        ],
      },
    ],

    sidebar: [
      {
        text: 'Getting Started',
        items: [
          { text: 'Quick Start', link: '/getting-started/' },
        ],
      },
      {
        text: 'Platform',
        collapsed: false,
        items: [
          { text: 'Overview', link: '/platform/overview' },
          { text: 'Architecture', link: '/platform/architecture' },
          { text: 'Components', link: '/platform/components' },
        ],
      },
      {
        text: 'Guides',
        collapsed: false,
        items: [
          { text: 'First-user checklist', link: '/guides/first-user-checklist' },
          { text: 'Deploy your first app', link: '/guides/deploy-first-app' },
          { text: 'Tenants', link: '/guides/tenants' },
          { text: 'Services', link: '/guides/services' },
          { text: 'Scaffolding (Dockerfile + CI)', link: '/guides/scaffolding' },
          { text: 'GitOps Workflows', link: '/guides/gitops-workflows' },
          { text: 'Custom Domains', link: '/guides/domains' },
          { text: 'Databases', link: '/guides/databases' },
          { text: 'Preview Environments', link: '/guides/previews' },
          { text: 'Scaling', link: '/guides/scaling' },
          { text: 'Rollbacks', link: '/guides/rollbacks' },
          { text: 'kubectl Access', link: '/guides/kubectl' },
        ],
      },
      {
        text: 'MCP Server',
        collapsed: false,
        items: [
          { text: 'Overview', link: '/mcp/overview' },
          { text: 'Connecting', link: '/mcp/connecting' },
          { text: 'Tools Reference', link: '/mcp/tools-reference' },
          { text: 'Examples', link: '/mcp/examples' },
        ],
      },
      {
        text: 'Human Input',
        collapsed: true,
        items: [
          { text: 'Architecture', link: '/human-input/architecture' },
          { text: 'Semantics', link: '/human-input/semantics' },
          { text: 'Surface Adapters', link: '/human-input/surface-adapters' },
          { text: 'Surface Identity', link: '/human-input/surface-identity' },
          { text: 'Agent Authors', link: '/human-input/agent-authors' },
        ],
      },
      {
        text: 'Security',
        collapsed: true,
        items: [
          { text: 'Authentication', link: '/security/authentication' },
          { text: 'Authorization', link: '/security/authorization' },
        ],
      },
      {
        text: 'API',
        collapsed: true,
        items: [
          { text: 'REST API', link: '/api/' },
        ],
      },
      {
        text: 'Reference',
        collapsed: true,
        items: [
          { text: 'FAQ', link: '/reference/faq' },
          { text: 'Diagram Types', link: '/reference/diagrams' },
          { text: 'Troubleshooting', link: '/reference/troubleshooting' },
          { text: 'Telemetry Attributes', link: '/reference/telemetry-attributes' },
          { text: 'Glossary', link: '/reference/glossary' },
        ],
      },
    ],

    editLink: {
      pattern: 'https://github.com/mctlhq/mctl-docs/edit/main/docs/:path',
      text: 'Edit this page on GitHub',
    },
  },

  markdown: {
    config(md) {
      const defaultFence =
        md.renderer.rules.fence?.bind(md.renderer.rules) ??
        ((tokens, idx, options, env, self) => self.renderToken(tokens, idx, options))

      md.renderer.rules.fence = (tokens, idx, options, env, self) => {
        const token = tokens[idx]
        const language = token.info.trim().split(/\s+/)[0]

        if (language === 'mermaid') {
          const source = encodeURIComponent(token.content.trim())
          return `<div class="mermaid-diagram" data-mermaid="${source}"></div>`
        }

        return defaultFence(tokens, idx, options, env, self)
      }
    },
  },
})
