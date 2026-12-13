<template>
  <DefaultTheme.Layout>
    <template #layout-top>
<header class="mx-head">
  <div class="mx-bar" id="mx-bar">
    <a class="mx-logo" href="https://mctl.ai/" aria-label="MCTL home"><span>M</span>CTL</a>
    <nav class="mx-links" aria-label="MCTL">
      <button type="button" popovertarget="mx-apps" class="mx-wide">Apps <svg width="16" height="16" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg></button>
      <a class="mx-fallback" target="_self" href="#mx-apps">Menu</a>
      <div id="mx-apps" class="mx-picker" popover="auto">
        <a class="mx-fallback" target="_self" href="#mx-bar">Close menu</a>
        <a href="https://tg.mctl.ai/">Telegram</a>
<a href="https://alice.mctl.ai/en/">Alice</a>
<a href="https://gm.mctl.ai/">Job Feed</a>
<a href="https://academy.mctl.ai/">Academy</a>
<div class="mx-more"><a href="https://mctl.ai/platform/">Platform</a> <a href="https://mctl.ai/approach/">Approach</a> <a :aria-current="route.path === '/' ? 'page' : 'true'" href="https://docs.mctl.ai/">Docs</a></div>
      </div>
      <a href="https://mctl.ai/platform/">Platform</a> <a href="https://mctl.ai/approach/">Approach</a> <a :aria-current="route.path === '/' ? 'page' : 'true'" href="https://docs.mctl.ai/">Docs</a>
    </nav>
    <div class="mx-tools">
      <div class="mx-switch" role="group" aria-label="Theme">
        <button type="button" data-mx-theme="light" :aria-pressed="mounted ? mode === 'light' : undefined" @click="setTheme('light')" aria-label="Light theme"><svg width="18" height="18" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5"/></svg></button>
<button type="button" data-mx-theme="dark" :aria-pressed="mounted ? mode === 'dark' : undefined" @click="setTheme('dark')" aria-label="Dark theme"><svg width="18" height="18" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 14A9 9 0 0 1 10 3a9 9 0 1 0 11 11Z"/></svg></button>
</div>
    </div>
        <button type="button" popovertarget="mx-apps" class="mx-menu" aria-label="MCTL menu"><svg width="22" height="22" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7h18M3 12h18M3 17h18"/></svg></button>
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
import { computed, onMounted, onBeforeUnmount, ref, watch } from 'vue'
import { useData, useRoute } from 'vitepress'
import DefaultTheme from 'vitepress/theme-without-fonts'
import DocsFooter from './components/DocsFooter.vue'
import MermaidLinkConfirm from './components/MermaidLinkConfirm.vue'
import MermaidOverlay from './components/MermaidOverlay.vue'

// Use identical markup for SSR and hydration, then reflect the user's saved theme.
const mounted = ref(false)
function focusDirectoryTrigger() {
  const buttons = document.querySelectorAll<HTMLButtonElement>('[popovertarget="mx-apps"]');
  Array.from(buttons)
    .find((button) => button.getClientRects().length)
    ?.focus();
}

// The disappearing element may still have focus at the media event, or
// the browser can blur it first. Handle either order, including the links
// nested in the mobile directory. Ordinary dismissal must not steal focus.
function restoreHiddenControl(event: FocusEvent) {
  if (
    !event.relatedTarget &&
    event.target instanceof HTMLElement &&
    !event.target.getClientRects().length
  ) {
    restoreDirectoryFocus(event.target);
  }
}

function restoreDirectoryFocus(target: Element | null) {
  const menu = document.getElementById('mx-apps');
  const open = menu?.hidePopover && menu.matches(':popover-open');
  const inside = open && menu.contains(target);
  const trigger = target?.matches('.mx-head [popovertarget="mx-apps"]');
  const hiddenLink = target?.matches('.mx-links > a') && !target.getClientRects().length;
  if (inside || trigger || hiddenLink) focusDirectoryTrigger();
}

function closeOnLayoutChange() {
  const menu = document.getElementById('mx-apps');
  restoreDirectoryFocus(document.activeElement);
  if (menu?.hidePopover && menu.matches(':popover-open')) menu.hidePopover();
}

function dismissDirectory(event: FocusEvent) {
  const menu = document.getElementById('mx-apps')
  const target = event.target
  if (!menu?.hidePopover || !(target instanceof Element) || menu.contains(target)) return
  if (target.getAttribute('popovertarget') === menu.id) return
  if (menu.matches(':popover-open')) menu.hidePopover()
}
let directoryLayout: MediaQueryList | undefined
onMounted(() => {
  directoryLayout = window.matchMedia('(max-width: 960px)')
  directoryLayout.addEventListener('change', closeOnLayoutChange)
  mounted.value = true
  document.addEventListener('focusin', dismissDirectory)
  document.addEventListener('focusout', restoreHiddenControl)
})
onBeforeUnmount(() => {
  document.removeEventListener('focusin', dismissDirectory)
  document.removeEventListener('focusout', restoreHiddenControl)
  directoryLayout?.removeEventListener('change', closeOnLayoutChange)
})
const route = useRoute()
const { isDark } = useData()
const mode = computed(() => isDark.value ? 'dark' : 'light')
function setTheme(value: string) {
  isDark.value = value === 'dark'
}
if (typeof document !== 'undefined') {
  document.documentElement.classList.add('mx-site')
  watch(mode, value => { document.documentElement.dataset.theme = value }, { immediate: true })
  watch(() => route.path, () => document.querySelector<HTMLElement>('#mx-apps')?.hidePopover?.())
}
</script>
