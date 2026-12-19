import {store} from './state.js'
import {versionInfo} from './firmwareSource.js'

// PostHog project API key (phc_...). A public, write-only key: safe to ship in the site bundle.
const POSTHOG_KEY = 'phc_rMvDwzQBor78tQsiGdeBGfQ3zqKK72Jec9DpBUkALU2R'
// PostHog Cloud region of the project: US 'https://us.i.posthog.com', EU 'https://eu.i.posthog.com'.
const POSTHOG_HOST = 'https://us.i.posthog.com'

// Resolves with the started PostHog instance, or null if it failed to load.
let posthogReady = null

/**
 * Start PostHog
 */
export function initAnalytics() {
    posthogReady = import('posthog-js').then(({default: posthog}) => {
        posthog.init(POSTHOG_KEY, {
            api_host: POSTHOG_HOST,
            // Pinned set of PostHog's recommended settings, so a library update can't change behaviour.
            defaults: '2026-08-30',
            // No click tracking: nothing on the dashboards uses it.
            autocapture: false,
            rageclick: false,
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

// Never throws, so analytics can't break a flash.
function track(event, properties) {
    posthogReady?.then(posthog => posthog?.capture(event, properties)).catch(() => {})
}

/**
 * What is about to be installed
 */
export function describeInstall(deviceId = null) {
    const {vendor, config} = store.target
    const main = store.firmware === 'firmware'
    return {
        firmware: main ? 'main' : 'backpack',
        vendor,
        product: config.product_name,
        device_type: main ? store.targetType.toUpperCase() : store.targetType,  // 'TX', 'RX', 'txbp', ...
        version: store.version,
        commit: versionInfo(store.version).commit,  // master builds only
        method: store.options.flashMethod,          // 'download': saved to a file, to be flashed elsewhere
        device_id: deviceId,
    }
}

/** Firmware was written to a device, or downloaded. `install` is from describeInstall(). */
export function trackInstalled(install) {
    track('firmware_installed', install)
}

// Never send the binding phrase or WiFi credentials
const SECRET_KEY = /^uid$|phrase|ssid|password/i

/** Deep copy of a device document without its secrets. */
function withoutSecrets(value) {
    if (Array.isArray(value)) return value.map(withoutSecrets)
    if (value === null || typeof value !== 'object') return value
    return Object.fromEntries(Object.entries(value)
        .filter(([key]) => !SECRET_KEY.test(key))
        .map(([key, v]) => [key, withoutSecrets(v)]))
}

/**
 * The configurator opened a device
 */
export function trackConfiguratorOpened({hello, doc, demo}) {
    const {settings, options, config} = doc
    track('configurator_opened', {
        mode: demo ? 'demo' : 'device',
        product: settings?.product_name,
        device_type: hello['module-type'],
        version: hello.version,
        commit: hello['git-commit'],
        ...(demo ? {} : {device_config: withoutSecrets({settings, options, config})}),
    })
}
