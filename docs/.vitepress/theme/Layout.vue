<template>
  <DefaultTheme.Layout>
    <template #layout-top>
      <header class="mx-head">
        <div id="mx-bar" class="mx-bar">
          <a class="mx-logo" href="https://mctl.ai/" aria-label="MCTL home"><span>M</span>CTL</a>
          <nav class="mx-links" aria-label="MCTL">
            <button type="button" popovertarget="mx-apps" class="mx-wide">
              Apps
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"><path d="m6 9 6 6 6-6" /></svg>
            </button>
            <a class="mx-fallback" href="#mx-apps">Menu</a>
            <div id="mx-apps" class="mx-picker" popover="auto">
              <a class="mx-fallback" href="#mx-bar">Close menu</a>
              <a href="https://tg.mctl.ai/">Telegram</a>
              <a href="https://alice.mctl.ai/en/">Alice</a>
              <a href="https://jf.mctl.ai/">Job Feed</a>
              <a href="https://academy.mctl.ai/">Academy</a>
              <a class="mx-more" href="https://docs.mctl.ai/" aria-current="true">Docs</a>
            </div>
            <a href="https://docs.mctl.ai/" aria-current="true">Docs</a>
          </nav>
          <div class="mx-tools">
            <span id="mx-search-slot" class="mx-slot mx-slot-search"></span>
            <span id="mx-guide-slot" class="mx-slot mx-slot-guide"></span>
          </div>
          <button type="button" popovertarget="mx-apps" class="mx-menu" aria-label="MCTL menu">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"><path d="M3 7h18M3 12h18M3 17h18" /></svg>
          </button>
        </div>
      </header>
    </template>
    <template #layout-bottom>
      <DocsFooter />
    </template>
  </DefaultTheme.Layout>
  <MermaidOverlay />
  <MermaidLinkConfirm />
</template>

<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, watch } from 'vue'
import { useData, useRoute } from 'vitepress'
import DefaultTheme from 'vitepress/theme-without-fonts'
import DocsFooter from './components/DocsFooter.vue'
import MermaidLinkConfirm from './components/MermaidLinkConfirm.vue'
import MermaidOverlay from './components/MermaidOverlay.vue'

const route = useRoute()
const { isDark } = useData()

const PAPER = '#faf9f6'
const INK_PAPER = '#111316'

function applySystemTheme(dark: boolean) {
  const root = document.documentElement
  root.classList.toggle('dark', dark)
  root.dataset.theme = dark ? 'dark' : 'light'
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? INK_PAPER : PAPER)
}

// Moving inside the docs (another page, or Back to another heading) keeps the
// header, so an open menu would stay open.
function closeApps() {
  const menu = document.getElementById('mx-apps')
  if (!menu?.hidePopover || !menu.matches(':popover-open')) return false
  menu.hidePopover()
  return true
}

// Each side of this width has its own Apps button (same query as ecosystem.css).
// Crossing it hides the one in use, open menu or not, so focus moves to the other.
// The browser may drop focus from a hidden button before the query reports the
// change, so remember it: losing focus while still on screen is a real move away.
const NARROW = '(max-width: 960px)'
const APPS_BUTTON = '.mx-head [popovertarget="mx-apps"]'
let appsFocused = false
function isInApps(el: Element | null) {
  return !!el?.matches(`${APPS_BUTTON}, #mx-apps *`)
}
function trackAppsFocus(event: FocusEvent) {
  const el = event.target
  if (!(el instanceof Element)) return
  const inApps = isInApps(el)
  if (event.type === 'focusin') {
    appsFocused = inApps
    // Tabbing past the last link is not an outside click for the popover.
    if (!inApps) closeApps()
  } else if (inApps && el.getClientRects().length) appsFocused = false
}
function moveAppsFocus() {
  const hadFocus = appsFocused
  closeApps()
  if (!hadFocus) return
  const button = Array.from(document.querySelectorAll<HTMLElement>(APPS_BUTTON)).find(item => item.getClientRects().length)
  // In a very short window the header scrolls away with the page. Focusing a
  // button up there would either hide the focus or pull the reader to the top.
  if (button && button.getBoundingClientRect().bottom > 0) button.focus({ preventScroll: true })
}

let dockFrame = 0
function placeDocked(slotId: string, selector: string, topVar: string, leftVar: string) {
  const slot = document.getElementById(slotId)
  const root = document.documentElement
  if (!slot || getComputedStyle(slot).display === 'none') {
    root.style.setProperty(topVar, '-80px')
    return
  }
  if (!document.querySelector(selector)) return
  const rect = slot.getBoundingClientRect()
  root.style.setProperty(topVar, `${rect.top}px`)
  root.style.setProperty(leftVar, `${rect.left}px`)
}

function placeChrome() {
  placeDocked('mx-search-slot', '.VPNavBarSearch', '--mx-search-top', '--mx-search-left')
  placeDocked('mx-guide-slot', '.VPLocalNav .menu', '--mx-guide-top', '--mx-guide-left')
}

function schedulePlace() {
  if (dockFrame) return
  dockFrame = requestAnimationFrame(() => {
    dockFrame = 0
    placeChrome()
  })
}

let dockObserver: ResizeObserver | undefined
let narrow: MediaQueryList | undefined

if (typeof document !== 'undefined') {
  document.documentElement.classList.add('mx-site')
  watch(isDark, value => applySystemTheme(value), { immediate: true })
  watch(() => route.path, () => {
    closeApps()
    nextTick(schedulePlace)
  })
}

onMounted(() => {
  dockObserver = new ResizeObserver(schedulePlace)
  const head = document.querySelector('.mx-head')
  if (head) dockObserver.observe(head)
  window.addEventListener('scroll', schedulePlace, { passive: true })
  window.addEventListener('resize', schedulePlace)
  window.addEventListener('popstate', closeApps)
  // The prerendered button can take focus before this code is running.
  appsFocused = isInApps(document.activeElement)
  document.addEventListener('focusin', trackAppsFocus)
  document.addEventListener('focusout', trackAppsFocus)
  narrow = window.matchMedia(NARROW)
  narrow.addEventListener('change', moveAppsFocus)
  schedulePlace()
})

onBeforeUnmount(() => {
  dockObserver?.disconnect()
  window.removeEventListener('scroll', schedulePlace)
  window.removeEventListener('resize', schedulePlace)
  window.removeEventListener('popstate', closeApps)
  document.removeEventListener('focusin', trackAppsFocus)
  document.removeEventListener('focusout', trackAppsFocus)
  narrow?.removeEventListener('change', moveAppsFocus)
  if (dockFrame) cancelAnimationFrame(dockFrame)
})
</script>
