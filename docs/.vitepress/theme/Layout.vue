<template>
  <DefaultTheme.Layout>
    <template #layout-top>
      <header class="mx-head">
        <div class="mx-bar">
          <a class="mx-logo" href="https://mctl.ai/" aria-label="MCTL home"><span>M</span>CTL</a>
          <button
            ref="burger"
            type="button"
            class="mx-menu"
            :aria-label="menuOpen ? 'Close menu' : 'Menu'"
            :aria-expanded="menuOpen"
            aria-controls="mx-nav"
            @click="toggleMenu"
          >
            <svg class="i-menu" width="23" height="23" viewBox="0 0 24 24" fill="none" aria-hidden="true" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"><path d="M3 7h18M3 12h18M3 17h18" /></svg>
            <svg class="i-close" width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"><path d="M5 5l14 14M5 19 19 5" /></svg>
          </button>
          <nav
            id="mx-nav"
            ref="nav"
            class="mx-links"
            aria-label="MCTL"
            :data-open="menuOpen ? '' : undefined"
          >
            <div ref="appMenu" class="mx-directory">
              <button
                id="mx-apps-button"
                ref="trigger"
                type="button"
                :aria-expanded="appsOpen"
                aria-controls="mx-apps"
                @click="appsOpen = !appsOpen"
              >
                Apps
                <svg class="i-down" width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"><path d="m6 9 6 6 6-6" /></svg>
              </button>
              <div id="mx-apps" class="mx-picker" :hidden="!appsOpen">
                <a href="https://tg.mctl.ai/">
                  <span class="mx-glyph tg">
                    <svg width="19" height="19" viewBox="0 0 24 24" fill="none" aria-hidden="true" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"><path d="M21.8 3.2c-.4-.3-1-.2-1.8.1L2.9 10.1c-1.3.5-1.2 1.3-.2 1.6l4.5 1.4 10.6-6.6c.5-.3.9-.1.5.3l-8.6 7.8-.3 4.5c.5 0 .7-.2 1-.5l2.2-2.2 4.5 3.3c.9.6 1.6.3 1.8-.9l3.2-14.2q.2-1-.3-1.4Z" stroke="none" fill="currentColor" /></svg>
                  </span>
                  Telegram
                </a>
                <a href="https://alice.mctl.ai/en/">
                  <span class="mx-glyph alice">
                    <svg width="19" height="19" viewBox="0 0 24 24" fill="none" aria-hidden="true" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"><path d="M2 10v4m5-8v12m5-15v18m5-15v12m5-8v4" stroke-width="2.6" /></svg>
                  </span>
                  Alice
                </a>
                <a href="https://gm.mctl.ai/">
                  <span class="mx-glyph gm">
                    <svg width="19" height="19" viewBox="0 0 24 24" fill="none" aria-hidden="true" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"><rect x="2" y="6.8" width="20" height="14.2" rx="2.8" /><path d="M8 6.8V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v1.8M2 11q10 5 20 0m-10 1.5v3" /></svg>
                  </span>
                  Job Feed
                </a>
                <a href="https://academy.mctl.ai/">
                  <span class="mx-glyph academy">
                    <svg width="19" height="19" viewBox="0 0 24 24" fill="none" aria-hidden="true" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"><path d="m1 9 11-5 11 5-11 5ZM5.5 11.3V17q6.5 5 13 0v-5.7M22.6 9v7" /></svg>
                  </span>
                  Academy
                </a>
              </div>
            </div>
            <a href="https://mctl.ai/approach/">Approach</a>
            <a href="https://mctl.ai/platform/">Platform</a>
            <a href="https://docs.mctl.ai/" :aria-current="route.path === '/' ? 'page' : undefined">Docs</a>
          </nav>
          <div class="mx-tools">
            <span id="mx-search-slot" class="mx-slot mx-slot-search"></span>
            <span id="mx-guide-slot" class="mx-slot mx-slot-guide"></span>
          </div>
        </div>
      </header>
      <noscript>
        <style>
          .mx-head .mx-menu { display: none !important; }
          .mx-head .mx-links {
            display: block !important;
            position: static !important;
            width: 100%;
            padding: 0.5rem 4% 1.15rem;
            border-bottom: 1px solid var(--mx-line);
          }
          .mx-head .mx-picker[hidden] {
            display: block !important;
            position: static !important;
            width: 100%;
            margin: 0 0 0.35rem;
            padding: 0;
            border: 0;
            box-shadow: none;
            background: transparent;
          }
        </style>
      </noscript>
    </template>
    <template #layout-bottom>
      <DocsFooter />
    </template>
  </DefaultTheme.Layout>
  <MermaidOverlay />
  <MermaidLinkConfirm />
</template>

<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useData, useRoute } from 'vitepress'
import DefaultTheme from 'vitepress/theme-without-fonts'
import DocsFooter from './components/DocsFooter.vue'
import MermaidLinkConfirm from './components/MermaidLinkConfirm.vue'
import MermaidOverlay from './components/MermaidOverlay.vue'

const route = useRoute()
const { isDark } = useData()
const burger = ref<HTMLButtonElement | null>(null)
const nav = ref<HTMLElement | null>(null)
const appMenu = ref<HTMLElement | null>(null)
const trigger = ref<HTMLButtonElement | null>(null)
const menuOpen = ref(false)
const appsOpen = ref(false)

const PAPER = '#faf9f6'
const INK_PAPER = '#111316'

function applySystemTheme(dark: boolean) {
  const root = document.documentElement
  root.classList.toggle('dark', dark)
  root.dataset.theme = dark ? 'dark' : 'light'
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? INK_PAPER : PAPER)
}

function closeMenus() {
  menuOpen.value = false
  appsOpen.value = false
}

function toggleMenu() {
  if (menuOpen.value) {
    closeMenus()
    return
  }
  menuOpen.value = true
  nextTick(() => trigger.value?.focus({ preventScroll: true }))
}

function onPointerDown(event: Event) {
  const target = event.target
  if (!(target instanceof Node)) return
  if (appsOpen.value && !appMenu.value?.contains(target)) appsOpen.value = false
  if (menuOpen.value && !burger.value?.contains(target) && !nav.value?.contains(target)) closeMenus()
}

function onFocusIn(event: FocusEvent) {
  const target = event.target
  if (!(target instanceof Node)) return
  if (appsOpen.value && !appMenu.value?.contains(target)) appsOpen.value = false
  if (menuOpen.value && !burger.value?.contains(target) && !nav.value?.contains(target)) closeMenus()
}

function onKeyDown(event: KeyboardEvent) {
  if (event.key !== 'Escape') return
  if (appsOpen.value) {
    appsOpen.value = false
    trigger.value?.focus()
  } else if (menuOpen.value) {
    closeMenus()
    burger.value?.focus()
  }
}

function focusIfHidden() {
  const active = document.activeElement
  if (!(active instanceof HTMLElement) || active.getClientRects().length) return
  const wide = window.matchMedia('(min-width: 961px)').matches
  ;(wide ? trigger.value : burger.value)?.focus()
}

let wideQuery: MediaQueryList | undefined
function onWideChange() {
  closeMenus()
  nextTick(() => focusIfHidden())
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

if (typeof document !== 'undefined') {
  document.documentElement.classList.add('mx-site')
  watch(isDark, value => applySystemTheme(value), { immediate: true })
  watch(() => route.path, () => {
    closeMenus()
    nextTick(schedulePlace)
  })
}

onMounted(() => {
  wideQuery = window.matchMedia('(min-width: 961px)')
  wideQuery.addEventListener('change', onWideChange)
  document.addEventListener('pointerdown', onPointerDown)
  document.addEventListener('focusin', onFocusIn)
  document.addEventListener('keydown', onKeyDown)
  dockObserver = new ResizeObserver(schedulePlace)
  const head = document.querySelector('.mx-head')
  if (head) dockObserver.observe(head)
  window.addEventListener('scroll', schedulePlace, { passive: true })
  window.addEventListener('resize', schedulePlace)
  schedulePlace()
})

onBeforeUnmount(() => {
  wideQuery?.removeEventListener('change', onWideChange)
  document.removeEventListener('pointerdown', onPointerDown)
  document.removeEventListener('focusin', onFocusIn)
  document.removeEventListener('keydown', onKeyDown)
  dockObserver?.disconnect()
  window.removeEventListener('scroll', schedulePlace)
  window.removeEventListener('resize', schedulePlace)
  if (dockFrame) cancelAnimationFrame(dockFrame)
})
</script>
