<script setup>
import {ref, watch, watchPostEffect} from 'vue';
import {store} from '../js/state';
import {compareSemanticVersions} from '../js/version';
import {fetchTargets, repoNameFromUrl} from '../js/targets';
import {fetchFirmwareVersions, masterTitle, MASTER_VERSION} from '../js/firmwareSource';
import {trackListFailed} from '../js/analytics';

let firmware = ref(null);
let hardware = ref(null);
let versions = ref([]);
let vendors = ref([]);
let radios = ref([]);
let targets = ref([]);
let hasUrlParams = ref(false);
let urlTargetResolved = ref(false);
let fetchFailed = ref(false);
let fetchFailedMessage = ref('');
let quickSearch = ref(null);
let quickSearchItems = ref([]);

function setTargetFromParams() {
  if (urlTargetResolved.value) return;
  let urlParams = new URLSearchParams(window.location.search);
  let target = urlParams.get('target');
  if (target) {
    const [vendor, radio, targetName] = target.split('.');
    const targetConfig = hardware.value?.[vendor]?.[radio]?.[targetName];
    if (targetConfig) {
      hasUrlParams.value = true;
      store.target = {
        vendor,
        radio,
        target: targetName,
        config: targetConfig
      }
    } else {
      hasUrlParams.value = false;
      console.warn('[hardware] Ignoring invalid target URL parameter', {target});
    }
    urlTargetResolved.value = true;
  }
}

watchPostEffect(() => {
  // Releases and the master build are read from R2 at runtime (see firmwareSource.js).
  fetchFirmwareVersions().then(result => {
    if (result.error) {
      trackListFailed('versions', result.error)
      fetchFailedMessage.value = result.error
      fetchFailed.value = true
    }
    firmware.value = result
  })
})

function updateVersions() {
  if (firmware.value) {
    hardware.value = null
    store.version = null
    versions.value = []
    const savedVersion = localStorage.getItem(`titan-last-version-${store.firmware}`)
    firmware.value.releases.forEach((version) => {
      versions.value.push({title: version, value: version})
      if (!store.version) store.version = version
    })
    // Always last, below a separator line, so a release stays the default.
    if (firmware.value.master) {
      versions.value.push({type: 'divider'})
      versions.value.push({title: masterTitle(firmware.value.master), value: MASTER_VERSION})
    }
    if (savedVersion) {
      const found = versions.value.find(v => v.value === savedVersion)
      if (found) store.version = found.value
    }
  }
}

watch(firmware, updateVersions)

watch(() => store.version, v => { if (v) localStorage.setItem(`titan-last-version-${store.firmware}`, v) })

function buildVendorList(hardwareData) {
  const list = []
  for (const [k, v] of Object.entries(hardwareData)) {
    let hasTargets = false
    Object.keys(v).forEach(type => hasTargets |= type.startsWith(store.targetType))
    if (hasTargets && v.name) list.push({title: v.name, value: k})
  }
  list.sort((a, b) => a.title.localeCompare(b.title))
  return list
}

watchPostEffect(async () => {
  if (store.version) {
    store.folder = `./assets/${store.firmware}`

    const result = await fetchTargets()
    for (const {url, error} of result.errors) {
      trackListFailed('targets', error, {source: repoNameFromUrl(url), all_failed: !result.targets})
    }
    if (result.errors.length > 0) {
      const repos = result.errors.map(e => repoNameFromUrl(e.url)).join(', ')
      fetchFailedMessage.value = `Failed to fetch targets from ${repos}`
      fetchFailed.value = true
    }
    if (result.targets) {
      hardware.value = result.targets
      store.vendor = null
      vendors.value = buildVendorList(result.targets)
    } else {
      hardware.value = null
      store.vendor = null
      vendors.value = []
      fetchFailedMessage.value = 'Failed to fetch targets from all configured sources.'
      fetchFailed.value = true
    }
  }
})

const radioTitles = {
  'tx_2400': '2.4GHz Transmitter',
  'tx_900': '900MHz Transmitter',
  'tx_dual': 'Dual 2.4GHz/900MHz Transmitter',
  'rx_2400': '2.4GHz Receiver',
  'rx_900': '900MHz Receiver',
  'rx_dual': 'Dual 2.4GHz/900MHz Receiver',
}

watchPostEffect(() => {
  radios.value = []
  let keepTarget = false
  if (store.vendor && hardware.value) {
    Object.keys(hardware.value[store.vendor]).forEach(k => {
      if (k.startsWith(store.targetType)) radios.value.push({title: radioTitles[k], value: k})
      if (store.target && store.target.vendor === store.vendor && store.target.radio === k) keepTarget = true
    })
    if (radios.value.length === 1) {
      store.radio = radios.value[0].value
      keepTarget = true
    }
  }
  if (!keepTarget) store.radio = null
})

watchPostEffect(() => {
  targets.value = []
  let keepTarget = false
  if (store.version && hardware.value) {
    setTargetFromParams()
    const version = store.version
    for (const [vk, v] of Object.entries(hardware.value)) {
      if (vk === store.vendor || store.vendor === null) {
        for (const [rk, r] of Object.entries(v)) {
          if (rk.startsWith(store.targetType) && (rk === store.radio || store.radio === null)) {
            for (const [ck, c] of Object.entries(r)) {
              if (compareSemanticVersions(version, c.min_version) >= 0) {
                targets.value.push({title: c.product_name, value: {vendor: vk, radio: rk, target: ck, config: c}})
                if (store.target && store.target.vendor === vk && store.target.radio === rk && store.target.target === ck) {
                  store.target.config = c
                  keepTarget = true
                }
              }
            }
          }
        }
      }
    }
  }
  targets.value.sort((a, b) => a.title.localeCompare(b.title))
  if (!keepTarget) store.target = null
})


watchPostEffect(() => {
  quickSearchItems.value = []
  if (store.version && hardware.value) {
    const version = store.version
    for (const [vk, v] of Object.entries(hardware.value)) {
      const vendorName = v.name || vk
      for (const [rk, r] of Object.entries(v)) {
        if (!rk.startsWith(store.targetType)) continue
        const radioLabel = radioTitles[rk] || rk
        for (const [ck, c] of Object.entries(r)) {
          if (!version || compareSemanticVersions(version, c.min_version) >= 0) {
            quickSearchItems.value.push({
              title: `${c.product_name} (${radioLabel})`,
              vendorName,
              value: { vendor: vk, radio: rk, target: ck, config: c }
            })
          }
        }
      }
    }
    quickSearchItems.value.sort((a, b) => a.title.localeCompare(b.title))
  }
})

watch(quickSearch, (v) => {
  if (v) {
    store.vendor = v.vendor
    store.radio = v.radio
    store.target = v
  }
})

function onQuickSearchClear() {
  store.vendor = null
  store.radio = null
  store.target = null
}

watch(() => store.target, (v, _oldValue) => {
  if (v) {
    store.vendor = v.vendor
    store.radio = v.radio
  } else {
    quickSearch.value = null
  }
})

</script>

<template>
  <div class="hw-select">
    <div class="hw-select-title">
      <span class="td-h4">Hardware Selection</span>
      <span class="td-small td-dim">Choose the vendor specific hardware that you are flashing</span>
    </div>
    <div class="hw-row">
      <span class="hw-label">Firmware Version</span>
      <VSelect :items="versions" v-model="store.version" hide-details/>
    </div>
    <div class="hw-row">
      <span class="hw-label">Quick Search</span>
      <VAutocomplete
        :items="quickSearchItems"
        :filter-keys="['title', 'raw.vendorName']"
        v-model="quickSearch"
        placeholder="Device name, vendor, or frequency band…"
        clearable
        :disabled="!hardware || hasUrlParams"
        @click:clear="onQuickSearchClear"
        :menu-props="{ maxWidth: 'min-content', minWidth: '100%' }"
        hide-details
      />
    </div>
    <div class="hw-row">
      <span class="hw-label">Hardware Vendor</span>
      <VSelect :items="vendors" v-model="store.vendor" :disabled="!store.version || hasUrlParams" hide-details/>
    </div>
    <div class="hw-row">
      <span class="hw-label">Radio Frequency</span>
      <VSelect :items="radios" v-model="store.radio" :disabled="!store.vendor || hasUrlParams" hide-details/>
    </div>
    <div class="hw-row hw-row--last">
      <span class="hw-label">Hardware Target</span>
      <VAutocomplete :items="targets" v-model="store.target" :disabled="!store.version || hasUrlParams" hide-details/>
    </div>
  </div>

  <VSnackbar v-model="fetchFailed" vertical color="red-darken-3" content-class="td-error-snackbar">
    <div class="text-subtitle-1 pb-2">Fetch Failed</div>
    <p>{{ fetchFailedMessage }}</p>
    <template v-slot:actions>
      <VBtn variant="text" color="white" @click="fetchFailed = false">✕</VBtn>
    </template>
  </VSnackbar>
</template>

<style scoped>
</style>