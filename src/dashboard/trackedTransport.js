/*
 * trackedTransport.js — analytics for what the panels do to the device.
 *
 * Wraps the session initDashboard() injects, so the copied panels stay unaware of analytics.
 * Reports which settings a save changed (names only, never values) and which RF tools were
 * started. Parameters-tab writes are raw CRSF frames here, so the panel announces those itself
 * (td-param-written).
 */

import {trackConfigurator} from '../js/analytics.js'

// Bookkeeping the panels add to every save, not something the user changed.
const IGNORED_KEYS = ['customised']

// PWM outputs are read as {config, pin, ...} objects but saved as their raw config values.
const comparable = (value) => JSON.stringify(
  Array.isArray(value) ? value.map((v) => v?.config ?? v) : value)

/** Names of the settings in `saved` that differ from `before`. */
function changedKeys(before, saved) {
  return Object.keys(saved ?? {}).filter((key) =>
    !IGNORED_KEYS.includes(key) && comparable(saved[key]) !== comparable(before?.[key]))
}

// Analytics must never turn a save that worked into an error.
function quietly(fn) {
  try { fn() } catch (error) { console.warn('[Analytics] configurator', error) }
}

export function trackedTransport(session) {
  // The device's settings as last read or saved. Copies: the panels may edit theirs in place.
  const known = {}
  const remember = (source, doc) => { if (doc) known[source] = JSON.parse(JSON.stringify(doc)) }
  let rfTool = 'off'

  const save = (source, method) => async (doc) => {
    const result = await session[method](doc)
    quietly(() => {
      const settings = changedKeys(known[source], doc)
      remember(source, doc)
      if (settings.length) trackConfigurator('settings_saved', {source, settings})
    })
    return result
  }

  const overrides = {
    async getConfig(...args) {
      const doc = await session.getConfig(...args)
      quietly(() => {
        remember('options', doc.options)
        remember('config', doc.config)
      })
      return doc
    },
    async getHardware() {
      const doc = await session.getHardware()
      quietly(() => remember('hardware', doc))
      return doc
    },
    saveOptions: save('options', 'saveOptions'),
    saveConfig: save('config', 'saveConfig'),
    saveHardware: save('hardware', 'saveHardware'),
    async importConfig(text) {
      const result = await session.importConfig(text)
      quietly(() => {
        const doc = JSON.parse(text)
        trackConfigurator('settings_saved', {source: 'import', settings: Object.keys(doc.config ?? doc)})
      })
      return result
    },
    async getRfDiag() {
      const info = await session.getRfDiag()
      rfTool = info?.state?.mode ?? rfTool
      return info
    },
    // Also called for every settings change while a tool runs; only a new tool is a start.
    async setRfDiag(settings) {
      const info = await session.setRfDiag(settings)
      quietly(() => {
        const {mode, band, hop} = info.state
        if (mode !== rfTool && mode !== 'off') trackConfigurator('rf_tool_started', {tool: mode, band, hop})
        rfTool = mode
      })
      return info
    },
  }

  return new Proxy(session, {
    get(target, key) {
      if (Object.hasOwn(overrides, key)) return overrides[key]
      const value = target[key]
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}
