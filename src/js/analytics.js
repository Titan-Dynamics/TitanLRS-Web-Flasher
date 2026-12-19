import {store} from './state.js'
import {versionInfo} from './firmwareSource.js'

// PostHog project API key (phc_...). A public, write-only key: safe to ship in the site bundle.
const POSTHOG_KEY = 'phc_rMvDwzQBor78tQsiGdeBGfQ3zqKK72Jec9DpBUkALU2R'
// PostHog Cloud region of the project: US 'https://us.i.posthog.com', EU 'https://eu.i.posthog.com'.
const POSTHOG_HOST = 'https://us.i.posthog.com'

const TITAN_VENDOR = 'titan_dynamics'

/**
 * The radio chip a target uses, e.g. 'LR2021'. Not generateFirmware()'s radioType, which is the
 * firmware's options family and calls every dual-band target 'lr1121'. The firmware target name
 * says it when the board family has more than one chip (Unified_STM32H743_LR2021_RX); otherwise the
 * band decides it (Unified_ESP32_2400_TX is SX1280).
 */
function radioChip(firmware, radio) {
    const named = /LR2021|LR1121|SX128\d|SX127\d|LLCC68/i.exec(firmware ?? '')
    if (named) return named[0].toUpperCase()
    if (radio?.endsWith('_2400')) return 'SX1280'
    if (radio?.endsWith('_900')) return 'SX127X'
    if (radio?.endsWith('_dual')) return 'LR1121'
    return null
}

// Resolves with the started PostHog instance, or null if it failed to load.
let posthogReady = null

/**
 * Start PostHog (pageviews + autocapture). posthog-js is loaded on demand (its own chunk,
 * ~130 kB gzipped), so it never delays the app starting.
 */
export function initAnalytics() {
    posthogReady = import('posthog-js').then(({default: posthog}) => {
        posthog.init(POSTHOG_KEY, {
            api_host: POSTHOG_HOST,
            // Pinned set of PostHog's recommended settings, so a library update can't change behaviour.
            defaults: '2026-08-30',
            // Anonymous visitors only; no person profiles unless someone is identified.
            person_profiles: 'identified_only',
        })
        return posthog
    }).catch(error => {
        console.warn('[Analytics] PostHog failed to load', error)
        return null
    })
    return posthogReady
}

/** Send a custom event. Never throws, so analytics can't break a flash. */
export function track(event, properties) {
    posthogReady?.then(posthog => posthog?.capture(event, properties)).catch(() => {})
}

/** The hardware and firmware version chosen on the Hardware step. */
function targetProperties() {
    const target = store.target ?? {}
    const config = target.config ?? {}
    const {channel, commit} = versionInfo(store.version)
    const props = {
        firmware_version: store.version,
        firmware_channel: channel,  // 'release' | 'master'
        firmware_commit: commit,    // master builds only
        vendor: target.vendor,
        target_id: [target.vendor, target.radio, target.target].join('.'),
        product_name: config.product_name,
        titan_hardware: target.vendor === TITAN_VENDOR,
        platform: config.platform,
        firmware_target: config.firmware,
    }
    if (store.firmware === 'firmware') {
        Object.assign(props, {
            radio: target.radio,       // e.g. 'tx_2400', 'rx_dual'
            radio_chip: radioChip(config.firmware, target.radio),
        })
    }
    return props
}

/**
 * What was flashed, onto what, and how. Deliberately never the binding phrase (or its UID) or
 * WiFi credentials: only whether they were set.
 * @param files the flash page's `files` (the generateFirmware() result)
 */
function flashProperties(files) {
    const config = store.target?.config ?? {}
    const props = {
        ...targetProperties(),
        device_type: files.deviceType,
        flash_method: store.options.flashMethod,
    }
    if (store.firmware === 'firmware') {
        Object.assign(props, {
            rx_as_tx: files.txType ?? null,
            region: store.options.region,
            domain: store.radio?.endsWith('_900') || store.radio?.endsWith('_dual') ? store.options.domain : null,
            binding_phrase_set: Boolean(store.options.uid),
            wifi_credentials_set: config.platform !== 'stm32' && Boolean(store.options.ssid),
        })
    }
    return props
}

/** An error as event properties. */
function errorProperties(error) {
    if (error == null) return {}
    // DeviceUnreachableError's message is the on-screen help text; its cause says what happened.
    const source = error.name === 'DeviceUnreachableError' ? error.cause ?? error : error
    return {error: String(source?.message ?? source).slice(0, 300), error_type: error.name}
}

// tlrs_* for TitanLRS TX/RX firmware, backpack_* for backpack firmware.
const eventName = (action) => `${store.firmware === 'firmware' ? 'tlrs' : 'backpack'}_${action}`

/**
 * Firmware was written to a device.
 * @param files the flash page's `files`
 * @param extra e.g. {duration_s, full_erase, previous_version}
 */
export function trackFlashed(files, extra = {}) {
    track(eventName('flashed'), {...flashProperties(files), ...extra})
}

/**
 * Fetching the firmware or writing it failed.
 * @param stage 'fetch' (getting the firmware files) or 'flash' (writing them)
 */
export function trackFlashFailed(files, stage, error, extra = {}) {
    track(eventName('flash_failed'), {
        ...flashProperties(files),
        stage,
        ...errorProperties(error),
        ...extra,
    })
}

/**
 * Flashing never got as far as a device that is ready to flash.
 * @param files the flash page's `files`
 * @param reason e.g. 'no_device_picked', 'no_device_found', 'webusb_unsupported', 'device_armed'
 */
export function trackConnectFailed(files, reason, error = null, extra = {}) {
    track(eventName('flash_connect_failed'), {
        ...flashProperties(files),
        reason,
        ...errorProperties(error),
        ...extra,
    })
}

/** trackConnectFailed() reason for a rejected WebUSB / Web Serial device chooser. */
export function chooserFailure(error) {
    return error?.name === 'NotFoundError' ? 'no_device_picked' : 'device_request_failed'
}

/** Firmware was saved to a file, to be flashed outside the flasher (Local Download or WiFi). */
export function trackDownloaded(files, extra = {}) {
    track(eventName('downloaded'), {...flashProperties(files), ...extra})
}

/** The user moved on from the Hardware step with this hardware and version. */
export function trackHardwareSelected() {
    const main = store.firmware === 'firmware'
    track('hardware_selected', {
        ...targetProperties(),
        firmware_type: main ? 'main' : 'backpack',
        device_type: main ? store.targetType?.toUpperCase() : store.targetType,
    })
}

/**
 * The Hardware step could not load one of its lists.
 * @param list 'versions' or 'targets'
 * @param extra e.g. {source, all_failed}
 */
export function trackListFailed(list, error, extra = {}) {
    track('list_load_failed', {
        list,
        firmware_type: store.firmware === 'firmware' ? 'main' : 'backpack',
        ...errorProperties(error),
        ...extra,
    })
}

// ---- Configurator -----------------------------------------------------------

// Never sent: the binding phrase, the UID derived from it, and WiFi credentials.
const SECRET_KEY = /^uid$|phrase|ssid|password/i

/** Deep copy of a device document without its secrets. */
function withoutSecrets(value) {
    if (Array.isArray(value)) return value.map(withoutSecrets)
    if (value === null || typeof value !== 'object') return value
    return Object.fromEntries(Object.entries(value)
        .filter(([key]) => !SECRET_KEY.test(key))
        .map(([key, v]) => [key, withoutSecrets(v)]))
}

// The connected device, sent with every configurator event.
let configuratorDevice = {}

/** Send a configurator_* event about the connected device. */
export function trackConfigurator(event, properties = {}) {
    track(`configurator_${event}`, {...configuratorDevice, ...properties})
}

/**
 * The configurator opened a device.
 * @param hello the device's /hello
 * @param doc its config document: {settings, options, config}
 * @param demo it is the simulated demo device
 * @param reconnect it is the same device coming back, e.g. after a save and reboot
 */
export function trackConfiguratorConnected({hello, doc, demo, reconnect}) {
    const settings = doc.settings ?? {}
    configuratorDevice = {
        demo,
        device_type: hello?.['module-type'],
        product_name: settings.product_name ?? hello?.['product-name'],
        firmware_version: hello?.version,
        firmware_commit: hello?.['git-commit'],
        firmware_target: hello?.target,
        radio_chip: hello?.['radio-type'],
    }
    const {settings: s, options, config} = doc
    trackConfigurator('connected', {reconnect, device_config: withoutSecrets({settings: s, options, config})})
}

/**
 * The user pressed Connect and no device was found, or a device that was found could not be opened.
 * Not sent when the page's own searches (on opening, or once local network access is allowed) find
 * nothing.
 * @param trigger 'auto' (opening the page), 'button', 'permission_granted' or 'reconnect'
 * @param reason 'no_device_found', 'permission_denied' or 'connect_failed'
 */
export function trackConfiguratorConnectFailed({trigger, reason, demo, permission, error = null}) {
    track('configurator_connect_failed', {
        trigger,
        reason,
        demo,
        local_network_permission: permission,   // 'granted' | 'prompt' | 'denied' | null (unknown)
        ...errorProperties(error),
    })
}
