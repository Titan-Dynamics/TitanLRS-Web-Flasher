<script setup>
import {computed, ref, watchEffect} from "vue";
import * as zip from "@zip.js/zip.js";
import FileSaver from "file-saver";
import pako from 'pako';
import {store} from "../js/state.js";
import {generateFirmware} from "../js/firmware.js";
import {trackDownloaded, trackFlashFailed} from "../js/analytics.js";
import {versionInfo} from "../js/firmwareSource.js";

const DOWNLOAD_LOG_PREFIX = '[Download]'

const TYPE_SUFFIXES = {txbp: 'backpack'}

function slugify(value) {
  return String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
}

// Version as it appears in the filename: the release tag (e.g. "4.4.0-TD") with anything
// filename-unsafe replaced, or "master-<short sha>" for a master build.
function versionLabel(version) {
  if (!version) return ''
  const {channel, commit} = versionInfo(version)
  const label = channel === 'master' && commit ? `master-${commit.slice(0, 7)}` : String(version)
  return label.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
}

// Download filename stem: "tlrs", the firmware version, then the chosen target, e.g. version
// "4.4.0-TD", vendor "radiomaster", target "nomad", type "tx" -> "tlrs-4.4.0-TD-radiomaster-nomad-tx".
const fileStem = computed(() => {
  const vendor = slugify(store.target?.vendor)
  let target = slugify(store.target?.target)
  const suffix = slugify(TYPE_SUFFIXES[store.targetType] ?? store.targetType)
  if (target) {
    if (vendor && target !== vendor && !target.startsWith(`${vendor}-`)) target = `${vendor}-${target}`
    if (suffix && target !== suffix && !target.endsWith(`-${suffix}`)) target = `${target}-${suffix}`
  }
  return ['tlrs', versionLabel(store.version), target || 'firmware'].filter(Boolean).join('-')
})

watchEffect(buildFirmware)

let zipped = ref(false)
let fetchFailed = ref(false)
let fetchFailedMessage = ref('')

const files = {
  firmwareFiles: [],
  config: null,
  firmwareUrl: '',
  options: {},
  deviceType: null,
  radioType: undefined,
  txType: undefined
}

async function buildFirmware() {
  if (store.currentStep === 3) {
    console.info(`${DOWNLOAD_LOG_PREFIX} buildFirmware:start`, {
      target: store.target?.target,
      platform: store.target?.config?.platform,
      version: store.version
    })
    try {
      const [binary, {config, firmwareUrl, options, deviceType, radioType, txType}] = await generateFirmware()

      files.firmwareFiles = binary
      files.firmwareUrl = firmwareUrl
      files.config = config
      files.options = options
      files.deviceType = deviceType
      files.radioType = radioType
      files.txType = txType

      if (store.target.config.upload_methods.includes('zip') ||
          (store.targetType === 'vrx' && (store.vendor === 'hdzero-goggle' || store.vendor === 'hdzero-boxpro'))) { // or HDZero Goggles
        zipped.value = true
      }
      console.info(`${DOWNLOAD_LOG_PREFIX} buildFirmware:complete`, {
        fileCount: binary.length,
        firmwareUrl,
        zipped: zipped.value
      })
    } catch (error) {
      console.error(`${DOWNLOAD_LOG_PREFIX} buildFirmware:failed`, error)
      trackFlashFailed(files, 'fetch', error)
      fetchFailedMessage.value = `Failed to fetch firmware files: ${error?.message ?? error}`
      fetchFailed.value = true
    }
  }
}

async function downloadFirmware() {
  console.info(`${DOWNLOAD_LOG_PREFIX} download:start`, {
    platform: store.target?.config?.platform,
    zipped: zipped.value,
    fileCount: files.firmwareFiles.length
  })
  if (store.target.config.platform === 'esp8285') {
    const bin = pako.gzip(files.firmwareFiles[files.firmwareFiles.length - 1].data)
    const data = new Blob([bin], {type: 'application/octet-stream'})
    const output = `${fileStem.value}.bin.gz`
    FileSaver.saveAs(data, output)
    console.info(`${DOWNLOAD_LOG_PREFIX} download:complete`, {output})
    trackDownloaded(files, {output})
  } else if (zipped.value) {
    // create zip file
    const zipper = new zip.ZipWriter(new zip.BlobWriter("application/zip"), {bufferedWrite: true})
    await zipper.add('bootloader.bin', new Blob([files.firmwareFiles[0].data.buffer], {type: 'application/octet-stream'}).stream())
    await zipper.add('partitions.bin', new Blob([files.firmwareFiles[1].data.buffer], {type: 'application/octet-stream'}).stream())
    await zipper.add('boot_app0.bin', new Blob([files.firmwareFiles[2].data.buffer], {type: 'application/octet-stream'}).stream())
    await zipper.add('firmware.bin', new Blob([files.firmwareFiles[3].data.buffer], {type: 'application/octet-stream'}).stream())
    const output = `${fileStem.value}.zip`
    FileSaver.saveAs(await zipper.close(), output)
    console.info(`${DOWNLOAD_LOG_PREFIX} download:complete`, {output})
    trackDownloaded(files, {output})
  } else {
    const bin = files.firmwareFiles[files.firmwareFiles.length - 1].data.buffer
    const data = new Blob([bin], {type: 'application/octet-stream'})
    const output = `${fileStem.value}.bin`
    FileSaver.saveAs(data, output)
    console.info(`${DOWNLOAD_LOG_PREFIX} download:complete`, {output})
    trackDownloaded(files, {output})
  }
}
</script>

<template>
  <div class="hw-select">
    <div class="hw-select-title">
      <span class="td-h4">Download Firmware File(s)</span>
      <span class="td-small td-dim">The firmware file(s) have been configured for your <b>{{ store.target?.config?.product_name }}</b> with the specified options.</span>
    </div>
    <p class="td-body td-mute" style="margin: 0 0 var(--td-s-3)">
      To flash the firmware file to your device, put it into WiFi mode and connect to it via the browser
      then upload the <b>{{ zipped ? 'firmware' : fileStem }}.bin{{ store.target.config.platform === 'esp8285' ? '.gz' : '' }}</b> file on the
      <b>Update</b> tab.
    </p>
    <p class="td-body td-mute" style="margin: 0 0 var(--td-s-3)" v-if="store.target.config.platform === 'esp8285'">
      The firmware file <b>{{ fileStem }}.bin.gz</b> should be flashed as-is, do NOT decompress or unzip the file or you <i>will</i>
      receive an error.
    </p>
    <p class="td-body td-mute" style="margin: 0 0 var(--td-s-3)" v-else-if="zipped">
      The firmware files are contained in the <b>{{ fileStem }}.zip</b> file and should be extracted before being uploaded to
      the device for flashing.
    </p>
    <VBtn color="primary" @click="downloadFirmware()">Download</VBtn>

    <VSnackbar v-model="fetchFailed" vertical color="red-darken-3" content-class="td-error-snackbar">
      <div class="text-subtitle-1 pb-2">Firmware Fetch Failed</div>
      <p>{{ fetchFailedMessage }}</p>
      <template v-slot:actions>
        <VBtn variant="text" color="white" @click="fetchFailed = false">✕</VBtn>
      </template>
    </VSnackbar>
  </div>
</template>
