<script setup>
import {computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch} from 'vue'
import HoverCard from '../components/HoverCard.vue'
import moduleIcon from '../assets/brand/module-icon.png'
import controllerIcon from '../assets/brand/controller-icon.png'
import radioIcon from '../assets/brand/radio-icon.png'
import {trackConfigurator, trackConfiguratorConnected, trackConfiguratorConnectFailed} from '../js/analytics.js'

// The Configurator page. On opening it looks for a TitanLRS device on its USB network interface
// (netconfig.js) by itself, behind a spinner; if exactly one answers the dashboard takes the
// session. Otherwise it falls back to the connect panel, whose Connect to Device button runs the
// same search. On a first visit the search raises Chrome's Local Network Access prompt. The panel
// also offers a demo device (MockTransport) for trying the configurator without hardware.
// probing -> idle (connect panel) | connecting -> connected -> lost
const phase = ref('probing')
const errorText = ref('')
const connectError = ref('')       // shown on the connect panel
const connectBusy = ref(false)
const choices = shallowRef([])     // more than one device answered: [{address, hello}]
const hello = ref(null)
const tabs = shallowRef([])
const activeTab = ref('info')
const panelHost = ref(null)
const rebooting = ref(false)
const drawerOpen = ref(false)   // mobile: the firmware shell's slide-in sidebar
// The device is running the RF Tools (link stopped until it reboots): the other tabs say so.
const rfDiagActive = ref(false)
const RF_TOOLS_TAB = 'rftools'

const session = shallowRef(null)
const dashboard = shallowRef(null)   // the lazily-imported src/dashboard/index.js module
// Which device we were talking to, so a reconnect goes back to the same one.
const retainedAddress = ref(null)

// The demo device: 'tx' | 'rx' while one is open, from the connect panel or ?dashboard&mock=tx|rx.
const demo = ref(new URLSearchParams(window.location.search).get('mock'))
// Kept across the demo's simulated reboots, so changes made in the demo survive them.
let demoSession = null
let unsubscribeLost = null

async function loadDashboardModule() {
  if (!dashboard.value) {
    dashboard.value = await import('../dashboard/index.js')
  }
  return dashboard.value
}

/**
 * Analytics: the user pressed Connect and no device was found, or opening one failed. The page's own
 * searches finding nothing is not a failure: people come to explore the demo devices.
 */
async function reportConnectFailure(trigger, {error = null, isDemo = false} = {}) {
  let permission = null
  try {
    const {localNetworkPermission} = await import('../js/netconfig.js')
    permission = (await localNetworkPermission())?.state ?? null
  } catch { /* unknown */ }
  const reason = error ? 'connect_failed' : permission === 'denied' ? 'permission_denied' : 'no_device_found'
  trackConfiguratorConnectFailed({trigger, reason, demo: isDemo, permission, error})
}

/** Take over an already-connected session and build the panels for it. */
async function adopt(s, {reconnect = false} = {}) {
  errorText.value = ''
  phase.value = 'connecting'
  session.value = s
  hello.value = s.hello
  retainedAddress.value = s.address || null

  // A reconnect can hand back the same session (the demo), so drop the previous registration.
  if (unsubscribeLost) unsubscribeLost()
  unsubscribeLost = s.onLost((reason) => {
    // A reboot/reset drops the port too; the dashboard announces those in advance so we can
    // say "reconnect once it comes back" instead of reporting a failure.
    errorText.value = rebooting.value ? '' : reason
    phase.value = 'lost'
  })

  const mod = await loadDashboardModule()
  const data = await mod.initDashboard(s)
  trackConfiguratorConnected({hello: s.hello, doc: data, demo: !!demo.value, reconnect})
  tabs.value = mod.tabsFor(data.config || {})
  rfDiagActive.value = !!data.features?.RF_DIAG_ACTIVE
  // A reconnect (after a reboot) comes back to the tab the user was on, if the device still has it.
  if (!tabs.value.some((t) => t.id === activeTab.value)) activeTab.value = tabs.value[0]?.id || 'info'
  phase.value = 'connected'
  await renderPanel()
}

async function newSession() {
  if (demo.value) {
    if (!demoSession) {
      const {MockTransport} = await import('../js/demodevice.js')
      demoSession = new MockTransport(demo.value)
    }
    return demoSession
  }
  const {HttpConfigSession} = await import('../js/netconfig.js')
  return new HttpConfigSession()
}

/** Open a session to `address` (or the first device found) and build the panels for it. */
async function connect(address = null, options = {}) {
  const s = await newSession()
  await s.connect(address ? {address} : {})
  await adopt(s, options)
}

/**
 * The connect panel's button: find the devices on USB network links. One answers -> connect to
 * it; a TX and an RX both plugged in -> let the user pick.
 */
async function connectDevice(address = null, trigger = 'button') {
  if (connectBusy.value) return
  connectError.value = ''
  connectBusy.value = true
  try {
    if (!address && !demo.value) {
      const {discoverDevices, unreachableHelp} = await import('../js/netconfig.js')
      const found = await discoverDevices()
      if (found.length === 0) {
        if (trigger === 'button') reportConnectFailure(trigger)
        connectError.value = unreachableHelp()
        return
      }
      if (found.length > 1) {
        choices.value = found
        return
      }
      address = found[0].address
    }
    choices.value = []
    await connect(address)
  } catch (err) {
    reportConnectFailure(trigger, {error: err, isDemo: !!demo.value})
    resetToIdle()
    connectError.value = (err && err.message) || String(err)
  } finally {
    connectBusy.value = false
  }
}

/**
 * Opening the page: look for the device without waiting for the button. One device answers ->
 * connect to it. None (each probe times out) -> the connect panel, without an error, as nothing
 * was asked for yet. Several -> the panel with the choice.
 *
 * On a first visit the search raises Chrome's Local Network Access prompt, and the probes time
 * out while it is still open. If the user then allows it, search again from the panel.
 */
async function autoConnect() {
  if (demo.value) {
    await connectDevice()
    return
  }
  let found = []
  try {
    const {discoverDevices, localNetworkPermission} = await import('../js/netconfig.js')
    const permission = await localNetworkPermission()
    if (permission && permission.state !== 'granted') {
      permission.addEventListener('change', () => {
        if (permission.state === 'granted' && phase.value === 'idle' && !connectBusy.value && !unmounted) {
          connectDevice(null, 'permission_granted')
        }
      }, {once: true})
    }
    // Blocked: every request fails at once, so there is nothing to wait for; the panel explains.
    if (permission?.state !== 'denied') found = await discoverDevices()
  } catch { /* fall back to the panel */ }
  if (unmounted || phase.value !== 'probing') return
  if (found.length === 1) {
    try {
      await connect(found[0].address)
    } catch (err) {
      reportConnectFailure('auto', {error: err})
      resetToIdle()
      connectError.value = (err && err.message) || String(err)
    }
    return
  }
  choices.value = found
  phase.value = 'idle'
}

// The device chooser's cards, from each device's /hello.
function deviceIcon(h) {
  return h['module-type'] === 'RX' ? radioIcon : controllerIcon
}

function deviceTitle(h) {
  return h['module-type'] === 'RX' ? 'Receiver' : 'Transmitter'
}

function deviceText({address, hello: h}) {
  return `${h['product-name']} · firmware ${h.version} · ${address}`
}

/** The chooser's Search again: forget the list and look for devices afresh. */
function rescan() {
  choices.value = []
  connectDevice()
}

/** The connect panel's demo buttons: open a simulated transmitter or receiver. */
function startDemo(type) {
  demo.value = type
  demoSession = null
  choices.value = []
  connectDevice()
}

/** Drop the device and the panels, and show the connect panel again. */
function resetToIdle() {
  if (demo.value) {
    demo.value = null
    demoSession = null
    // So a reload does not land back in the demo.
    const url = new URL(window.location.href)
    if (url.searchParams.has('mock')) {
      url.searchParams.delete('mock')
      window.history.replaceState(window.history.state, '', url)
    }
  }
  session.value = null
  retainedAddress.value = null
  hello.value = null
  tabs.value = []
  activeTab.value = 'info'
  rfDiagActive.value = false
  rebooting.value = false
  drawerOpen.value = false
  errorText.value = ''
  clearPanel()
  phase.value = 'idle'
}

/**
 * Go back to the same device once it is reachable again. After a reboot it takes a few seconds
 * for the board to come back and the host to renew its address, so keep trying for a while.
 */
async function reconnect() {
  rebooting.value = false
  errorText.value = ''
  phase.value = 'connecting'
  try { await session.value?.disconnect() } catch { /* ignore */ }
  session.value = null
  const deadline = Date.now() + RECONNECT_WINDOW_MS
  let lastErr = null
  while (Date.now() < deadline) {
    try {
      await connect(retainedAddress.value, {reconnect: true})
      return
    } catch (err) {
      lastErr = err
      await new Promise((r) => setTimeout(r, 1000))
    }
  }
  reportConnectFailure('reconnect', {error: lastErr, isDemo: !!demo.value})
  errorText.value = (lastErr && lastErr.message) || 'Device did not come back'
  phase.value = 'lost'
}

function clearPanel() {
  if (panelHost.value) panelHost.value.innerHTML = ''
}

async function renderPanel() {
  // On the first render the host does not exist yet — the connected branch of the template is
  // only created once Vue flushes the `phase` change. Without this wait the first panel comes up
  // blank and only appears after switching tabs.
  await nextTick()
  if (!panelHost.value) return
  const tab = tabs.value.find((t) => t.id === activeTab.value)
  panelHost.value.innerHTML = tab ? `<${tab.tag}></${tab.tag}>` : ''
}

watch(activeTab, () => { renderPanel() })

/** Nav icons come from the ported design-system helper (dashboard/assets/td.js). */
function navIcon(name) {
  return window.TD ? window.TD.icon(name) : ''
}

// The device is only "live" while connected and not on its way through a reboot. Otherwise the
// status bar above the panel says why and offers Reconnect.
const isLive = computed(() => phase.value === 'connected' && !rebooting.value)

const statusText = computed(() => {
  if (isLive.value) return ''
  if (phase.value === 'connecting') return 'Reconnecting…'
  if (rebooting.value) return 'Device is rebooting...'
  return 'Connection to the device lost'
})

// Sidebar sections in first-appearance order; tabs without one belong to Workspace.
const navGroups = computed(() => {
  const groups = []
  for (const t of tabs.value) {
    const title = t.section || 'Workspace'
    let g = groups.find((x) => x.title === title)
    if (!g) groups.push(g = {title, tabs: []})
    g.tabs.push(t)
  }
  return groups
})

function onRfDiagState(e) {
  rfDiagActive.value = !!e.detail?.active
}

async function endRfDiag() {
  try {
    await dashboard.value?.endRfDiagnostics()
  } catch (err) {
    errorText.value = (err && err.message) || String(err)
  }
}

function selectTab(id) {
  if (activeTab.value !== id) {
    activeTab.value = id
    trackConfigurator('tab_opened', {tab: id})
  }
  drawerOpen.value = false
}

/** Analytics: a live setting was changed on the Parameters tab, on this module or one linked to it. */
function onParamWritten(e) {
  const {name, device} = e.detail
  trackConfigurator('settings_saved', {source: 'parameters', settings: [name], parameter_device: device})
}

function onRebootAnnounced() {
  rebooting.value = true
}

// How long a reconnect keeps looking for the device after a reboot, and how long to wait before
// starting to look.
const RECONNECT_WINDOW_MS = 20000
const REBOOT_SETTLE_MS = 2000

// Over the network there is no chooser needing a click, so a device that announced a reboot is
// picked up again on its own once it is back.
watch(phase, async (p) => {
  if (p === 'lost' && rebooting.value && (retainedAddress.value || demo.value)) {
    // The device answers the reboot request before it goes down: give it time to actually leave,
    // or the first attempt reconnects to it just before it reboots.
    await new Promise((r) => setTimeout(r, REBOOT_SETTLE_MS))
    if (phase.value === 'lost' && rebooting.value) reconnect()
  }
})

let unmounted = false

onMounted(async () => {
  window.addEventListener('td-device-rebooting', onRebootAnnounced)
  window.addEventListener('td-rfdiag-state', onRfDiagState)
  window.addEventListener('td-param-written', onParamWritten)
  // ?dashboard&mock=tx|rx: straight into the demo device.
  await autoConnect()
})

onBeforeUnmount(() => {
  unmounted = true
  window.removeEventListener('td-device-rebooting', onRebootAnnounced)
  window.removeEventListener('td-rfdiag-state', onRfDiagState)
  window.removeEventListener('td-param-written', onParamWritten)
  if (session.value) session.value.disconnect().catch(() => {})
})

</script>

<template>
  <!--
    Before a device is open: the connect panel, laid out like the flasher's pages. Once connected:
    the firmware's shell (#sidedrawer / #main-wrapper / #main) with the scoped copy of its CSS, so
    the config pages look like the on-device UI, under the site header, which App.vue pins while
    this page is shown. The shell's own topbar and sidebar brand are left out (the site header
    replaces them). Additions: a status bar with Reconnect while the device is unreachable (the
    port re-enumerates on a reboot), and on phones a button that opens the slide-in sidebar.
    Leaving the page (FIRMWARE) closes the device.
  -->
  <main v-if="phase === 'idle'" class="td-main">
    <div class="section">
      <div class="td-title__sub">TitanLRS Configurator</div>
      <VContainer max-width="720px">
        <div class="containerMain">
          <div class="containerHeader">
            <VCardTitle>Device Configuration</VCardTitle>
          </div>
          <VAlert v-if="connectError" type="error" variant="tonal" class="td-dash-connect-alert"
                  style="white-space: pre-line" closable @click:close="connectError = ''">
            {{ connectError }}
          </VAlert>
          <!-- More than one device answered: one card per device, as on the Firmware page. -->
          <template v-if="choices.length">
            <p class="td-dash-choose">{{ choices.length }} devices found. Choose the one to configure.</p>
            <div class="td-dash-choices">
              <HoverCard v-for="c in choices" :key="c.address" min-height="100%"
                         :image="deviceIcon(c.hello)" :hover-image="deviceIcon(c.hello)"
                         :title="deviceTitle(c.hello)" :text="deviceText(c)"
                         @click="connectDevice(c.address)"/>
            </div>
            <div class="td-dash-rescan">
              <VBtn variant="text" size="small" :disabled="connectBusy" @click="rescan">Search again</VBtn>
            </div>
          </template>
          <template v-else>
            <HoverCard min-height="100%" :interactive="false"
                       :image="moduleIcon" :hover-image="moduleIcon"
                       title="USB Device Config"
                       text="Connect a TitanLRS device over USB
                       and click &quot;Connect to Device&quot; to edit the settings.">
              <template #action>
                <VBtn color="primary" size="large" :loading="connectBusy" @click="connectDevice()">
                  Connect to Device
                </VBtn>
              </template>
            </HoverCard>
            <!-- No hardware to hand: the configurator against a simulated device. -->
            <div class="td-dash-demo">
              <span>Want to try a demo device?</span>
              <div class="td-dash-demo-buttons">
                <VBtn variant="outlined" :disabled="connectBusy" @click="startDemo('tx')">Try a demo transmitter</VBtn>
                <VBtn variant="outlined" :disabled="connectBusy" @click="startDemo('rx')">Try a demo receiver</VBtn>
              </div>
            </div>
          </template>
        </div>
      </VContainer>
    </div>
  </main>

  <!-- The automatic search on opening, then the gap before the first panel; no controls. -->
  <div v-else-if="phase === 'probing' || (phase === 'connecting' && !tabs.length)" class="td-dash-loading">
    <VProgressCircular indeterminate color="primary" size="28"/>
    <span>{{ phase === 'probing' ? 'Looking for a device…' : 'Reading device configuration…' }}</span>
  </div>

  <div v-else class="td-dashboard">
    <div class="td">
      <div id="sidedrawer" :class="{active: drawerOpen}">
        <div id="sidebar">
          <nav id="sidebar-nav">
            <template v-for="g in navGroups" :key="g.title">
              <div class="td-nav-section">{{ g.title }}</div>
              <a v-for="t in g.tabs" :key="t.id" class="td-nav-item"
                 :class="{'is-active': activeTab === t.id}"
                 href="#" @click.prevent="selectTab(t.id)">
                <span class="td-dash-nav-icon" v-html="navIcon(t.icon)"></span>{{ t.label }}
              </a>
            </template>
          </nav>
        </div>
      </div>

      <div id="main-wrapper">
        <!-- Only while the device is unreachable: why, and the way back. -->
        <div v-if="statusText" class="td-dash-status-bar" :title="errorText">
          <span>{{ statusText }}</span>
          <button class="td-btn td-btn-primary" :disabled="phase === 'connecting'" @click="reconnect">Reconnect</button>
        </div>
        <!-- RF Tools running: the link is down on every other tab too. -->
        <div v-else-if="rfDiagActive && activeTab !== RF_TOOLS_TAB" class="td-dash-status-bar td-dash-status-warn">
          <span>RF Tools are running, so the RF link is down.</span>
          <span class="td-dash-status-actions">
            <button class="td-btn td-btn-ghost" @click="selectTab(RF_TOOLS_TAB)">Open RF Tools</button>
            <button class="td-btn" title="Reboots the device to bring the RF link back" @click="endRfDiag">Stop</button>
          </span>
        </div>
        <!-- The demo device: say so, and the way out. -->
        <div v-else-if="demo" class="td-dash-status-bar">
          <span>Demo {{ demo === 'rx' ? 'receiver' : 'transmitter' }}: a simulated device, no hardware connected.</span>
          <button class="td-btn td-btn-ghost" @click="resetToIdle">Exit demo</button>
        </div>
        <!-- The ported Lit panels render here, exactly as #main does on-device. -->
        <div id="main" ref="panelHost"></div>
      </div>

      <div id="sidebar-backdrop" :class="{active: drawerOpen}" @click="drawerOpen = false"></div>
      <!-- Phones: the firmware shell's slide-in sidebar, opened from here as there is no topbar. -->
      <button class="td-btn td-btn-icon td-mobile-only td-dash-drawer-toggle" type="button"
              @click="drawerOpen = !drawerOpen" aria-label="Toggle navigation"
              v-html="navIcon('sidebar')"></button>
    </div>
  </div>
</template>

<style scoped>
/* The automatic search, then the gap before the first panel. Fills the shell's column below the
   site header (App.vue's .td-shell), so the spinner sits in the middle of the visible page. */
.td-dash-loading {
  flex: 1 0 auto;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 12px;
  color: var(--td-fg-mute);
}

.td-dash-connect-alert {
  margin-bottom: 12px;
}

.td-dash-choose {
  margin: 0 0 12px;
  color: var(--td-fg-mute);
}

.td-dash-choices {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.td-dash-rescan {
  display: flex;
  justify-content: flex-end;
  margin-top: 8px;
}

/* Under the connect card: the demo device buttons. */
.td-dash-demo {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
  margin-top: 32px;
  color: var(--td-fg-mute);
}

.td-dash-demo-buttons {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 12px;
}

/* ── Connected shell ────────────────────────────────────────────────────────
   Layout for #sidedrawer / #main-wrapper / #main comes from the scoped copy of the firmware's
   td-extensions.css. Only the flasher-specific changes live here. Deep selectors are required
   because those elements are styled by the ported global stylesheet, not by this component.

   The site header is pinned at the top (App.vue + SiteBar.vue) and replaces the shell's topbar,
   so the fixed sidebar starts below the header and the content no longer leaves room for a
   topbar. #main-wrapper is in the flow after the header's spacer. */
.td-dashboard :deep(#sidedrawer) {
  top: var(--td-sitebar-h);
  height: calc(100vh - var(--td-sitebar-h));
}

.td-dashboard :deep(#main-wrapper) {
  padding-top: 0;
  min-height: calc(100vh - var(--td-sitebar-h));
}

.td-dashboard :deep(#sidebar-nav) {
  padding-top: var(--td-s-3);
}

.td-dashboard :deep(.td-dash-nav-icon) {
  display: inline-flex;
  align-items: center;
}

/* Shown while the device is unreachable (lost, rebooting, reconnecting), or for the demo device. */
.td-dashboard .td-dash-status-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 8px 32px;
  font-size: 13px;
  color: var(--td-fg-mute);
  background: var(--td-bg-1);
  border-bottom: 1px solid var(--td-line);
}

/* RF Tools running while another tab is open. */
.td-dashboard .td-dash-status-warn {
  color: var(--td-fg);
  background: var(--td-warn-soft);
  border-bottom-color: rgba(229, 165, 59, 0.45);
}

.td-dashboard .td-dash-status-actions {
  display: inline-flex;
  gap: 8px;
  flex-shrink: 0;
}

/* Phones only (td-mobile-only): opens the slide-in sidebar. */
.td-dashboard .td-dash-drawer-toggle {
  position: fixed;
  left: 16px;
  bottom: max(16px, env(safe-area-inset-bottom));
  z-index: 210;
  width: 44px;
  height: 44px;
  border-radius: 50%;
  background: var(--td-bg-2);
  border: 1px solid var(--td-line);
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.45);
}

@media (max-width: 768px) {
  .td-dashboard .td-dash-status-bar {
    padding: 8px 16px;
  }
}
</style>
