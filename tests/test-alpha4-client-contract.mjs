import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const patchPath = join(root, pkg.dsh.bundle.patch)
const source = readFileSync(join(root, 'src', 'client-bundle.js'), 'utf8')
const artifact = readFileSync(join(root, 'lib', 'client.js'), 'utf8')

const retiredRuntime = ['@deepseek-ai', 'dsh-client-' + 'runtime'].join('/')
assert.deepEqual(pkg.dsh.client.inject, [], 'plugin-page configuration must not load legacy global-settings modules')
assert.ok(!pkg.dsh.client.inject.includes(retiredRuntime), 'retired client runtime must not be injected')
assert.ok(existsSync(patchPath), 'bundle patch must exist')
assert.ok(existsSync(join(root, pkg.main)), 'host entry must exist')
const patch = readFileSync(patchPath, 'utf8')
assert.match(patch, /- insert:/)
// Row id ≠ module name: DSH's plugin card gives "row id" and "module name" a line each (one is omitted only when it equals the title),
// so using the same string for both renders as a duplicated pair of lines in Components.
const patchRow = patch.match(/- id:\s*([^\s]+)\s*\n\s*name:\s*'?([^'\n]+)'?/)
assert.ok(patchRow, 'the bundle patch must declare exactly one row with id and name')
assert.notEqual(patchRow[1], patchRow[2], 'the row id must differ from the module name (identical values render as a duplicated line)')

assert.match(source, /inject:\s*\['slots',\s*'locale'\]/, 'client must declare the slots and locale services it reads')
assert.doesNotMatch(source, /slots\.inject\('settings\.section'/, 'global settings section must not be registered')
assert.match(source, /slots\.inject\('plugins\.bundle\.config'/, 'plugin configuration slot must remain registered')
assert.match(source, /key:\s*'dsh-chatgpt-sub'/, 'plugin configuration key must match bundle name')
assert.match(source, /require\('react'\)/, 'React must stay an external client module')
assert.match(artifact, /window\.__ModuleLoader__\.load/, 'built client must use the DSH module loader')
assert.match(artifact, /require\('react'\)/, 'built client must retain external React loading')

console.log('alpha.4 client contract OK (plugin configuration + React)')

// ---------- Plugin configuration page style: DSH 0.2.2 settings-form card grammar (2026-11-13 design-system migration) ----------
// Conventions (migrated in sync with dsh-bottom-info-bar; regressions are locked out):
//   every settings block is a settings-card: fill/stroke come from --dsw-alias-settings-card-fill /
//   settings-card-stroke, radius var(--dsw-radius-xl)=20px, padding 12px 14px, 8px gap between cards.
//   no separator of any kind inside a card (border-bottom / hr) — hierarchy within a block is whitespace only (24px section gap).
//   every card needs a level-1 card head at the same level: title + one-line description (the description may be a dynamic summary).
//   row grammar: 8px radius + --dsw-alias-interactive-bg-hover fill on hover, 120ms ease transition;
//   inside a row, "title + description" stack on two lines on the left, the control sits vertically centered and right-aligned; rows use a negative inline margin so text lands on
//   the same indent line as the card head (text flush with the line, fill extends outward).
//   group collapse is uniformly a disclosure: "expand/collapse" text + arrow on the right, animated with grid.
//   status badges are soft-filled pills: inline-flex, 16px tall, 7px inline padding, 999px radius,
//   background a 14%-opacity mix of currentColor, font weight 600; no solid fill, no outlined chips.
//   select/input use DSH's native styling (background bg-layer-1, 32px tall), consistent size on the page, right edges aligned.
assert.match(source, /function installStyles\(\)/, 'client must install a stylesheet instead of inline card styles')
assert.match(source, /style\.dataset\.pluginCss = id/, 'stylesheet injection must be idempotent via data-plugin-css')
// Width rule: the width cap belongs to the host (.X_2TxG_page > * already pins content at min(100%, 960px))
assert.match(source, /\.cgpt-page \{[^}]*max-width: 100%;/, 'page width cap must be left to the host (.X_2TxG_page > * already pins min(100%, 960px))')
assert.doesNotMatch(source, /\.cgpt-page \{[^}]*max-width: 760px/, 'page must not hard-cap its width at 760px')
// Card grammar: token-layer definitions + the settings-card surface
assert.match(source, /--cgpt-card-gap: 8px;/, 'cards are separated by an 8px gap (native settings rows rhythm)')
assert.match(source, /--cgpt-section-gap: 24px;/, 'sections inside a card separate by whitespace only (24px)')
assert.match(source, /--cgpt-card-fill: var\(--dsw-alias-settings-card-fill/, 'card fill must come from the DSH settings-card token')
assert.match(source, /--cgpt-card-stroke: var\(--dsw-alias-settings-card-stroke/, 'card stroke must come from the DSH settings-card token')
assert.match(source, /--cgpt-card-radius: var\(--dsw-radius-xl, 20px\);/, 'card radius must follow radius-xl (20px)')
assert.match(source, /--cgpt-card-pad-block: 12px; --cgpt-card-pad-inline: 14px;/, 'card padding must follow the native rowCard inset (12px 14px)')
assert.match(source, /\.cgpt-card \{[^}]*border: 0\.5px solid var\(--cgpt-card-stroke\); background: var\(--cgpt-card-fill\); border-radius: var\(--cgpt-card-radius\); padding: var\(--cgpt-card-pad-block\) var\(--cgpt-card-pad-inline\);/, 'a settings card carries fill + stroke + radius-xl + 12px 14px inset')
// Level-1 card head: every card's title + description sit at the same level
assert.match(source, /\.cgpt-cardHead \{ display: flex; flex-direction: column;/, 'every card opens with a level-1 card head')
assert.match(source, /\.cgpt-cardTitle \{ margin: 0; font-size: var\(--cgpt-title-size\); font-weight: var\(--cgpt-title-weight\); line-height: var\(--cgpt-title-line\);/, 'card title inherits the 14/500/20 native scale')
assert.match(source, /'cgpt-binding-title'[\s\S]{0,600}?t\('ui\.bindingCardTitle'\)[\s\S]{0,600}?bindingHeadDesc/, 'the binding card head carries a title plus a dynamic summary')
// Separator ban: no border-bottom / hr anywhere inside a card
assert.doesNotMatch(source, /\.cgpt-row \{[^}]*border-bottom/, 'rows must not draw any separator rule (whitespace only)')
assert.doesNotMatch(source, /<hr|border-top: 1px/, 'no hr or 1px top rules anywhere in the page')
assert.doesNotMatch(source, /cgpt-list|cgpt-sectionHead|cgpt-sectionTitle|cgpt-sectionDesc|cgpt-updates \{/, 'the retired flat-list classes must be gone, not kept as dead code')
// Row grammar: 8px radius + hover fill 120ms ease + negative margin on the line + flex:1 text block
assert.match(source, /--cgpt-control-radius: 8px;/, 'row hover surfaces use the 8px shape')
assert.match(source, /\.cgpt-row \{[^}]*border-radius: var\(--cgpt-control-radius\); transition: background-color 120ms ease; \}/, 'rows transition their hover fill in 120ms ease')
assert.match(source, /\.cgpt-row:hover \{ background: var\(--dsw-alias-interactive-bg-hover/, 'hover fill must use the host interactive token')
assert.match(source, /\.cgpt-row \{[^}]*margin-inline: calc\(-1 \* var\(--cgpt-row-pad-inline\)\);/, 'rows use a negative horizontal margin so text sits on the card inset line')
assert.match(source, /\.cgpt-rowText \{[^}]*flex: 1; gap: 2px; min-width: 0;/, 'the row text block must grow (title + description stacked)')
assert.doesNotMatch(source, /\.cgpt-row \{[^}]*justify-content: space-between/, 'rows must not push controls with space-between')
// Collapse is uniformly a disclosure: "expand/collapse" + arrow on the right, grid animation
assert.match(source, /className: 'cgpt-cardDisclosure',\s*\n\s*'aria-expanded': open,\s*\n\s*'aria-controls': 'cgpt-updates-content',/, 'the update card head is a disclosure button wired with aria-expanded/aria-controls')
assert.match(source, /open \? t\('ui\.collapse'\) : t\('ui\.expand'\)/, 'the disclosure action reads Expand/Collapse, not a bare arrow')
assert.match(source, /cgptChevron\(\{ expanded: open/, 'the disclosure carries a rotating chevron')
assert.match(source, /\.cgpt-collapse \{ display: grid; grid-template-rows: 0fr;/, 'collapsing animates grid-template-rows 0fr→1fr (height itself participates)')
assert.match(source, /grid-template-rows: 1fr; opacity: 1; visibility: visible;/, 'the expanded state restores height, opacity and visibility')
assert.doesNotMatch(source, /max-height:\s*\d{3,}px/, 'collapsing must not use the max-height megaval trick')
// Status badges: soft-filled pills, no solid fill and no outlined chips
assert.match(source, /\.cgpt-pill \{ display: inline-flex; align-items: center; flex: none; height: 16px; padding: 0 7px; border: 0; border-radius: 999px; background: color-mix\(in srgb, currentColor 14%, transparent\); color: var\(--dsw-alias-label-secondary\); font-size: 11px; font-weight: 600;/, 'status badges are soft pills: 16px tall, 7px inline padding, currentColor 14% fill, weight 600')
assert.match(source, /function cgptPill\(props\)/, 'status badges must be rendered by the pill helper')
assert.doesNotMatch(source, /var NativeTag|var NativeStateDot|cgpt-status/, 'host Tag/StateDot superseded by the soft-pill language (no 10%/500 residue)')
// Controls: native first + the fallback uses the same metrics (32px / bg-layer-1)
assert.match(source, /require\('@deepseek-ai\/dsh-client-ui-primitives'\)/, 'client must try to load the host primitives')
assert.match(source, /var NativeButton = native\('Button'\)/, 'native Button must be resolved through a safety-checked accessor')
assert.match(source, /var NativeMenu = native\('Menu'\)/, 'the language picker must use the host Menu atom')
assert.match(source, /var NativeSegmentedControl = native\('SegmentedControl'\)/, 'the update-mode switch must use the host SegmentedControl atom')
assert.match(source, /function cgptPill\(props\)[\s\S]{0,400}function cgptChevron\(props\)/, 'pill and chevron helpers live beside the other native-first controls')
assert.match(source, /\.cgpt-language \{[^}]*height: var\(--cgpt-input-height\);[^}]*background: var\(--cgpt-input-bg\);/, 'the fallback select must use the unified 32px input metrics')
assert.match(source, /--cgpt-input-bg: var\(--dsw-alias-bg-layer-1\);/, 'inputs and selects sit on bg-layer-1 like the native settings form')
assert.match(source, /cgptSelect\(\{\s*\n\s*id: 'cgpt-language',/, 'the language row must render through cgptSelect')
// Destructive confirmation and result notices: native RiskConfirmation / Toast first, window.confirm / alert only as fallback
assert.match(source, /var NativeRiskConfirmation = native\('RiskConfirmation'\)/, 'destructive actions must use the host RiskConfirmation atom')
assert.match(source, /var NativeToast = native\('Toast'\)/, 'failure notices must use the host Toast atom')
assert.match(source, /if \(NativeRiskConfirmation\) \{ setUnbindAck\(false\); setUnbindOpen\(true\); return; \}/, 'unbind must ask through the native dialog, with window.confirm only as a fallback')
assert.match(source, /if \(NativeRiskConfirmation\) \{ setInstallAck\(false\); setPendingInstall\(/, 'install must ask through the native dialog, with window.confirm only as a fallback')
assert.match(source, /if \(NativeToast\) setToast\(\{ id: Date\.now\(\), text: text \}\);\s*\n\s*else alert\(text\);/, 'failure notices must go through the native Toast, with alert only as a fallback')
assert.equal((source.match(/alert\(/g) || []).length, 1, 'alert must survive only as the Toast fallback')
assert.equal((source.match(/(?:^|[^.\w])confirm\(t\('/g) || []).length, 2, 'confirm() must survive only as the two RiskConfirmation fallbacks')
// Drop every unused style; no inline style objects
assert.doesNotMatch(source, /cardStyle|btnPrimary|btnSecondary|btnDanger/, 'the inline card style objects must be gone')
assert.doesNotMatch(source, /style:\s*\{/, 'no inline style props may remain in the page component')
assert.doesNotMatch(source, /React\.createElement\(PRIMITIVES\./, 'primitives members must never be passed to createElement unguarded (React #130)')
assert.match(source, /@media \(prefers-reduced-motion: reduce\)/, 'motion must respect the reduced-motion preference')
// The native Button carries only the danger variant class, not the fallback geometry
assert.match(source, /className: danger \|\| undefined,/, 'the native Button must receive only the danger class')
assert.doesNotMatch(source, /className: className,/, 'the native Button must not receive the fallback .cgpt-btn class')
// The segmented control's tablist structure is preserved
assert.match(source, /id: 'cgpt-update-mode-' \+ value \+ '-panel'/, 'each segmented tab needs its matching tabpanel id')
assert.match(source, /'aria-labelledby': 'cgpt-update-mode-' \+ value/, 'each tabpanel must point back at its tab')
assert.match(source, /hidden: value !== modeValue/, 'only the selected option panel stays visible')
// The shipped artifact must contain the same stylesheet (lib is committed, so the build must not lag behind)
assert.match(artifact, /cgpt-card \{/, 'built client must carry the settings-card rule')
assert.match(artifact, /cgpt-pill \{/, 'built client must carry the soft-pill rule')

console.log('plugin page style contract OK (native detail-page metrics + host primitives)')
