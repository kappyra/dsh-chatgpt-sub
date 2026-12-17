// Reasoning effort: unit-level regression for the capability table, route mapping, and default level selection.
// These functions decide which levels appear in the DSH model menu and whether the default level can be safely written into the route.
import assert from 'node:assert/strict'
import {
  EFFORT_LEVELS, applicableDefaultEffort, effortLevelsForModel, offeredEffortLevels, reasoningEffortsForModel,
  validEffortMap,
} from '../src/host.js'

assert.deepEqual(EFFORT_LEVELS, ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'], 'the documented effort vocabulary')

// Families explicitly documented on the official model page (2026-11).
assert.deepEqual(effortLevelsForModel('gpt-6.1-sol'), ['low', 'medium', 'high', 'xhigh', 'max'])
assert.deepEqual(effortLevelsForModel('gpt-6.1-terra'), ['none', 'low', 'medium', 'high', 'xhigh', 'max'])
assert.deepEqual(effortLevelsForModel('gpt-6-astra'), ['low', 'medium', 'high', 'xhigh', 'max'])
assert.deepEqual(effortLevelsForModel('gpt-6-luna'), ['none', 'low', 'medium', 'high', 'xhigh', 'max'])
assert.deepEqual(effortLevelsForModel('gpt-6-sol'), ['none', 'low', 'medium', 'high', 'xhigh', 'max'])
assert.deepEqual(effortLevelsForModel('gpt-6.2-sol'), ['low', 'medium', 'high'], 'undocumented levels stay out of 6.2')
assert.deepEqual(effortLevelsForModel('gpt-5.6-sol'), ['none', 'low', 'medium', 'high', 'xhigh', 'max'])
assert.deepEqual(effortLevelsForModel('gpt-5.6-terra'), ['none', 'low', 'medium', 'high', 'xhigh', 'max'])
assert.deepEqual(effortLevelsForModel('gpt-5.5'), ['none', 'low', 'medium', 'high', 'xhigh'])
assert.deepEqual(effortLevelsForModel('gpt-5.3-codex'), ['low', 'medium', 'high', 'xhigh'])
assert.deepEqual(effortLevelsForModel('gpt-5-codex'), ['minimal', 'low', 'medium', 'high'])
assert.deepEqual(effortLevelsForModel('o3'), ['low', 'medium', 'high'])

// Non-reasoning models get no levels; an unfamiliar reasoning model falls back to the three generic levels.
assert.equal(effortLevelsForModel('gpt-4o'), null)
assert.equal(effortLevelsForModel('gpt-3.5-turbo'), null)
assert.equal(effortLevelsForModel('text-embedding-3-large'), null)
assert.deepEqual(effortLevelsForModel('gpt-9-nova'), ['low', 'medium', 'high'])

// Mapping in the route configuration: off may omit reasoning; other level names are used as wire values as-is.
assert.deepEqual(reasoningEffortsForModel('gpt-6.1-sol'), {
  off: null, low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max',
})
assert.equal(reasoningEffortsForModel('gpt-4o'), null)

const catalog = [{ id: 'gpt-6.1-sol' }, { id: 'gpt-6.2-sol' }]
assert.deepEqual(offeredEffortLevels(catalog), ['low', 'medium', 'high'], 'only the intersection is offered')
assert.deepEqual(offeredEffortLevels([{ id: 'gpt-4o' }]), [], 'non-reasoning routes offer nothing')
assert.equal(applicableDefaultEffort('high', catalog), 'high')
assert.equal(applicableDefaultEffort('max', catalog), null, 'max is not applicable to gpt-6.2-sol')
assert.equal(applicableDefaultEffort('none', catalog), null, 'none is not applicable to gpt-6.1-sol')
assert.equal(applicableDefaultEffort('auto', catalog), null, 'auto writes no route default')
assert.equal(applicableDefaultEffort('high', []), null, 'no models means nothing to apply')
assert.equal(applicableDefaultEffort('off', catalog), null, 'off is a chat-level choice, not a route default')

// Levels manually edited on the settings page: keep them only when valid; otherwise fall back to the capability table.
assert.deepEqual(validEffortMap({ off: null, low: 'low', high: 'high' }), { off: null, low: 'low', high: 'high' })
assert.equal(validEffortMap({ off: null }), null, 'off alone offers no thinking level')
assert.equal(validEffortMap({ off: null, low: '' }), null, 'empty wire value is invalid')
assert.equal(validEffortMap({ off: null, ultra: 'ultra' }), null, 'unknown level name is rejected')
assert.deepEqual(validEffortMap({ low: 'low' }), { low: 'low' }, 'off is optional')
assert.equal(validEffortMap(false), null)
assert.equal(validEffortMap([]), null)

console.log('reasoning effort capability + defaults: PASS')
