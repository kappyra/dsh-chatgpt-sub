// dsh-chatgpt-sub — client half: subscription settings on the plugin detail page
// All copy lives in the bundled language dictionaries; once registered with DSH's locale service it follows the UI language.
// Iron rule: fetching copy must never make rendering throw. The settings page vanished once because it accessed
// ctx.locale without declaring locale in inject (cordis throws cannot get property "locale" without inject).
const LOCALE_NAMESPACE = 'dsh-chatgpt-sub';
const LOCALES = /*__LOCALES__*/{};
/*__LANGUAGE_RUNTIME__*/
module.exports = {
  // slots: settings-page slot; locale: page copy follows the host (ctx.locale is unusable without declaring it)
  inject: ['slots', 'locale'],
  async apply(ctx) {
    // wait for the slots service (at most 18s)
    let slots = ctx.slots || ctx.get('slots');
    for (let i = 0; slots === undefined && i < 60; i++) {
      await new Promise(function (resolve) { window.setTimeout(resolve, 300); });
      slots = ctx.slots || ctx.get('slots');
    }
    if (slots === undefined) {
      console.warn('[dsh-chatgpt-sub] slots service is not ready; the plugin settings page was not registered');
      return;
    }

    // RPC wrapper (webServer HTTP)
    const PREFIX = '/_dsh/dsh-chatgpt-sub';
    // DSH 0.1.7 desktop host enforces POST for state-changing RPCs, even
    // when the call has no JSON arguments. Keep read-only status polling GET.
    const MUTATING_RPC = { startCodexOAuth: true, refreshModels: true, unbindCodex: true, checkUpdate: true, enterUpdatePage: true, installUpdate: true, runUpdateCheck: true, setUpdateAuto: true, rollbackUpdate: true, setProxyConfig: true };
    function rpc(method, args) {
      const url = PREFIX + '/' + method;
      const controller = new AbortController();
      const timeout = window.setTimeout(function () { controller.abort(); }, 15000);
      const mutating = Object.hasOwn(MUTATING_RPC, method);
      return fetch(url, {
        method: mutating ? 'POST' : 'GET',
        // The custom header is the host's CSRF check: a cross-origin page
        // cannot set it without a CORS preflight, which the host never allows.
        headers: { 'content-type': 'application/json', 'x-dsh-chatgpt-sub': '1' },
        credentials: 'same-origin',
        body: mutating ? JSON.stringify(args || {}) : undefined,
        signal: controller.signal,
      }).then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (body) {
          if (!r.ok) throw new Error(body.error || ('HTTP ' + r.status));
          return body;
        });
      }).finally(function () { window.clearTimeout(timeout); });
    }

    // React is provided by the bundle's require('react') (seed module, same mechanism as official client packages)
    var React = require('react');
    // Host native component library (same source as dsh-bottom-info-bar). When unavailable, every member falls back to an equivalent local implementation,
    // and no member may reach React.createElement as undefined (that is the React #130 white screen).
    var PRIMITIVES = null;
    try {
      PRIMITIVES = require('@deepseek-ai/dsh-client-ui-primitives') || null;
    } catch (err) { PRIMITIVES = null; }
    function native(name) {
      if (!PRIMITIVES) return null;
      var member = PRIMITIVES[name];
      return typeof member === 'function' || (member && typeof member === 'object') ? member : null;
    }
    var NativeButton = native('Button');
    // Auto/manual is a two-way choice, so the host uses SegmentedControl (tablist + sliding indicator + arrow-key navigation).
    var NativeSegmentedControl = native('SegmentedControl');
    // Dropdown: the browser's native <select> is an ancient OS control (grey square frame + system menu)
    // that does not match DSH's look, so prefer the host's native Menu (anchor = native Button, list = native menu card)
    // and fall back to <select> only when Menu is unavailable. Same precedent as the sibling plugin's (dsh-bottom-info-bar) timezone picker.
    var NativeMenu = native('Menu');
    // Destructive actions confirm through the host's native RiskConfirmation (a dialog whose confirm button unlocks after a checkbox),
    // falling back to window.confirm; both paths guarantee "no action without confirmation".
    var NativeRiskConfirmation = native('RiskConfirmation');
    // Result notices (bind failed, unbind failed) use the host's native Toast, falling back to alert.
    var NativeToast = native('Toast');
    // The collapse/dropdown arrow comes from primitives; export names changed across host versions (Regular/Medium sizes vs the old 14),
    // and a CSS-drawn arrow is the last fallback. Never hand undefined to React.createElement.
    var NativeChevron = PRIMITIVES
      ? (PRIMITIVES.IconChevronDownOutlineRegular || PRIMITIVES.IconChevronDownOutlineMedium || null)
      : null;
    // h must support multiple children (React.createElement takes variadic arguments; components pass several children in places)
    function h(tag, props) {
      var args = [tag, props];
      for (var i = 2; i < arguments.length; i++) args.push(arguments[i]);
      return React.createElement.apply(React, args);
    }
    // Like h, but children are given as an array: spread them into variadic arguments
    // instead of passing the array as the only child (that would require a key on every element and add an implicit-key warning).
    function hList(tag, props, children) {
      var args = [tag, props];
      for (var i = 0; i < children.length; i++) {
        if (children[i]) args.push(children[i]);
      }
      return React.createElement.apply(React, args);
    }

    // Copy lookup: dictionaries are registered with DSH's locale service (one zh / one en, same source as locale/*.json meta),
    // with the browser language as fallback when registration fails. The whole block is wrapped in try/catch: missing copy is minor, a broken render is not.
    var localeService = null;
    try { localeService = ctx.locale; } catch (err) { localeService = null; }
    if (!localeService && typeof ctx.get === 'function') {
      try { localeService = ctx.get('locale'); } catch (err) { localeService = null; }
    }
    if (localeService && typeof localeService.register === 'function') {
      try {
        var disposeDictionaries = localeService.register(LOCALE_NAMESPACE, LOCALES);
        if (typeof ctx.effect === 'function') ctx.effect(function () { return disposeDictionaries; }, 'dsh-chatgpt-sub: dictionaries');
      } catch (err) { /* registration failed: fall back to the browser language */ }
    }
    var languageRuntime = createLanguageRuntime(LOCALE_NAMESPACE, LOCALES, localeService);
    var t = languageRuntime.t;
    if (typeof ctx.effect === 'function') ctx.effect(function () { return function () { languageRuntime.dispose(); }; }, 'dsh-chatgpt-sub: language preference');
    // Host errors: a code is looked up in the dictionary (zh/en), otherwise the host's own text is shown.
    function errorText(error) {
      if (!error) return '';
      if (error.code) {
        var key = 'error.' + error.code;
        var localized = t(key, error.params);
        if (localized !== key) return localized;
      }
      return error.message || '';
    }

    // ---------- Styles ----------
    // 2026-11-13 design-system migration: the typographic baseline moved from the host plugin page's flat row list to
    // the card grammar of DSH 0.2.2 settings-form (in sync with dsh-bottom-info-bar):
    //   rowCard  { fill/stroke + radius-xl + 12px 14px inset }  -> .cgpt-card (one card per section)
    //   rows     { column gap: 8px, no separators }             -> card rhythm in .cgpt-page
    //   card row { 8px radius + hover interactive-bg-hover + 120ms ease } -> .cgpt-row
    //   collapse { right-side Expand/Collapse + arrow, grid 0fr->1fr } -> .cgpt-cardDisclosure/.cgpt-collapse
    //   status badge { soft pill 16px/7px/999/currentColor 14%/600 } -> .cgpt-pill
    //   field    { 32px / r12 / bg-layer-1 }                    -> .cgpt-language (select fallback)
    // [Horizontal alignment rule] a card row's 10px inline inset only lets the hover fill extend; text always uses a negative margin
    // to return to the card's 14px inset line, so titles and row text share one indentation and the rhythm stops looking broken.
    // Everything uses --dsw-alias-* tokens, so dark/light themes follow automatically.
    function installStyles() {
      var id = 'dsh-chatgpt-sub-page';
      if (document.querySelector('style[data-plugin-css="' + id + '"]') !== null) return;
      var style = document.createElement('style');
      style.dataset.plugin = 'dsh-chatgpt-sub';
      style.dataset.pluginCss = id;
      style.textContent = `
        /* ============================================================================
           2026-11-13 design-system migration (DSH 0.2.2 settings-form card grammar, in sync with dsh-bottom-info-bar):
           the native settings form is card-based: rowCard { .5px settings-card-stroke / settings-card-fill /
           radius-xl(20px) / 12px 14px inset }, 8px gap between cards; inside a card, rows and sections are separated
           **by whitespace only, with no separator lines at all** (24px between sections). This page moved to that grammar
           and dropped every .5px hairline. Metrics are extracted into --cgpt-* variables and rules only reference them.
           [Row grammar] a row is an interactive surface: 8px radius + light hover fill (--dsw-alias-interactive-bg-hover,
           120ms ease transition); the row has a 10px inline inset cancelled by a negative margin, so text still sits on
           the card's 14px inset line and the hover fill is wider than the text (text on the line, fill extending outward).
           [Width rule] the host's .X_2TxG_page > * already pins content to min(100%, 960px); this page must not add a px max-width. */
        .cgpt-page {
          --cgpt-card-fill: var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-2, rgba(128,128,128,0.05)));
          --cgpt-card-stroke: var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l4, rgba(128,128,128,0.22)));
          --cgpt-card-radius: var(--dsw-radius-xl, 20px);
          --cgpt-card-pad-block: 12px; --cgpt-card-pad-inline: 14px;
          --cgpt-card-gap: 8px; --cgpt-section-gap: 24px; --cgpt-inner-gap: 12px;
          --cgpt-control-radius: 8px;
          --cgpt-row-pad-block: 8px; --cgpt-row-pad-inline: 10px;
          --cgpt-row-gap: 16px;
          --cgpt-title-size: 14px; --cgpt-title-weight: 500; --cgpt-title-line: 20px;
          --cgpt-desc-size: 13px; --cgpt-desc-line: 18px;
          --cgpt-row-label-size: 13.5px; --cgpt-row-label-weight: 500; --cgpt-row-label-line: 20px;
          --cgpt-row-hint-size: 11.5px; --cgpt-row-hint-line: 16px;
          --cgpt-input-height: 32px; --cgpt-input-radius: var(--dsw-radius-md, 12px); --cgpt-input-pad-inline: 10px;
          --cgpt-input-bg: var(--dsw-alias-bg-layer-1);
          box-sizing: border-box; display: flex; flex-direction: column; gap: var(--cgpt-card-gap);
          width: 100%; max-width: 100%; min-width: 0; color: var(--dsw-alias-label-primary);
        }
        .cgpt-page, .cgpt-page * { box-sizing: border-box; }
        /* Settings card: surface/stroke/radius/inset all use the host rowCard tokens. No lines are drawn inside a card. */
        .cgpt-card { display: flex; flex-direction: column; gap: var(--cgpt-inner-gap); width: 100%; max-width: 100%; min-width: 0; border: 0.5px solid var(--cgpt-card-stroke); background: var(--cgpt-card-fill); border-radius: var(--cgpt-card-radius); padding: var(--cgpt-card-pad-block) var(--cgpt-card-pad-inline); }
        /* Level-1 card head (static): title + one-line description (the description may be a dynamic summary, e.g. the connected account). */
        .cgpt-cardHead { display: flex; flex-direction: column; gap: 0; width: 100%; min-width: 0; }
        .cgpt-cardTitle { margin: 0; font-size: var(--cgpt-title-size); font-weight: var(--cgpt-title-weight); line-height: var(--cgpt-title-line); color: var(--dsw-alias-label-primary); }
        .cgpt-cardDesc { margin: 0; padding-top: 2px; font-size: var(--cgpt-desc-size); line-height: var(--cgpt-desc-line); color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
        /* Collapsible card head: a "title + description" text block on the left, Expand/Collapse + arrow on the right; the whole block is clickable.
           The inline inset only lets hover extend; text uses a negative margin to return to the card's 14px inset line (same rule as rows). */
        .cgpt-cardDisclosure { appearance: none; display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; column-gap: var(--cgpt-row-gap); width: 100%; min-width: 0; margin: 0; margin-inline: calc(-1 * var(--cgpt-row-pad-inline)); padding: var(--cgpt-row-pad-block) var(--cgpt-row-pad-inline); border: 0; border-radius: var(--cgpt-control-radius); background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer; transition: background-color 120ms ease; }
        .cgpt-cardDisclosure:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.06)); }
        .cgpt-cardDisclosure:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: -2px; }
        .cgpt-cardDisclosureText { display: flex; flex-direction: column; gap: 0; min-width: 0; }
        .cgpt-cardAction { display: inline-flex; align-items: center; gap: 4px; flex: none; color: var(--dsw-alias-label-secondary); font-size: 13px; font-weight: 500; line-height: 20px; white-space: nowrap; }
        .cgpt-cardDisclosure:hover .cgpt-cardAction { color: var(--dsw-alias-label-primary); }
        /* Collapse body: grid-template-rows 0fr->1fr participates in the transition (the height itself animates) and the content stays mounted;
           the collapsed state combines 0fr (no height) + opacity (fade out) + visibility (invisible and unfocusable). */
        .cgpt-collapse { display: grid; grid-template-rows: 0fr; width: 100%; min-width: 0; overflow: hidden; opacity: 0; visibility: hidden; contain: layout paint; transition: grid-template-rows 150ms cubic-bezier(0.4, 0, 0.2, 1), opacity 120ms ease, visibility 0s linear 150ms; }
        .cgpt-collapse--expanded { grid-template-rows: 1fr; opacity: 1; visibility: visible; transition: grid-template-rows 150ms cubic-bezier(0.4, 0, 0.2, 1), opacity 120ms ease 30ms, visibility 0s linear 0s; }
        .cgpt-collapseInner { min-width: 0; min-height: 0; overflow: visible; }
        /* Card body: sections are separated by whitespace only (24px); row groups inside a section have no separators. */
        .cgpt-body { display: flex; flex-direction: column; gap: var(--cgpt-section-gap); width: 100%; min-width: 0; }
        .cgpt-rows { display: flex; flex-direction: column; gap: 0; width: 100%; min-width: 0; }
        /* A row is the standard row inside a settings card: title + description stacked on the left (text block flex:1), the control vertically centred
           and right-aligned; rows are separated only by their own 8px vertical padding (two adjacent rows = 16px of breathing room). */
        .cgpt-row { display: flex; flex-wrap: wrap; align-items: center; gap: var(--cgpt-row-gap); width: 100%; min-width: 0; margin: 0; margin-inline: calc(-1 * var(--cgpt-row-pad-inline)); padding: var(--cgpt-row-pad-block) var(--cgpt-row-pad-inline); border: 0; border-radius: var(--cgpt-control-radius); transition: background-color 120ms ease; }
        .cgpt-row:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.06)); }
        .cgpt-rowText { display: flex; flex-direction: column; flex: 1; gap: 2px; min-width: 0; }
        .cgpt-rowTitle { display: flex; align-items: center; gap: 6px; font-size: var(--cgpt-row-label-size); font-weight: var(--cgpt-row-label-weight); line-height: var(--cgpt-row-label-line); color: var(--dsw-alias-label-primary); }
        .cgpt-rowDesc { margin: 0; font-size: var(--cgpt-row-hint-size); line-height: var(--cgpt-row-hint-line); color: var(--dsw-alias-label-tertiary); overflow-wrap: anywhere; }
        .cgpt-controls { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 8px; min-width: 0; }
        /* Status badge (connected / needs attention / restart pending / update failed): a soft pill whose fill is derived from the text colour
           (color-mix currentColor 14%), so changing the colour means changing one property; 16px tall, aligned with the row text baseline.
           Solid fills and outlined blocks are forbidden. */
        .cgpt-pill { display: inline-flex; align-items: center; flex: none; height: 16px; padding: 0 7px; border: 0; border-radius: 999px; background: color-mix(in srgb, currentColor 14%, transparent); color: var(--dsw-alias-label-secondary); font-size: 11px; font-weight: 600; line-height: 1; white-space: nowrap; }
        .cgpt-pill--success { color: var(--dsw-alias-state-success-primary, #087f5b); }
        .cgpt-pill--danger { color: var(--dsw-alias-state-error-primary, #d92d20); }
        /* Fallback button geometry = the host primitives' Button.module.css .sm + .outline (not applied on the native path).
           On the native path only .cgpt-btn--danger is added (the host has no danger variant); never stack the fallback geometry. */
        .cgpt-btn { appearance: none; font: inherit; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; gap: 4px; height: 28px; border: 0.5px solid var(--dsw-alias-border-l3); color: var(--dsw-alias-label-primary); background: transparent; border-radius: var(--dsw-radius-sm, 8px); padding: 0 10px; font-size: 12px; font-weight: 400; line-height: 18px; transition: background-color 120ms ease, border-color 120ms ease; }
        .cgpt-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.08)); }
        .cgpt-btn:disabled { opacity: 0.4; cursor: not-allowed; }
        /* Danger button colours follow the native .X_2TxG_danger: error-colour text + 30% error stroke + 8% error hover fill. */
        .cgpt-btn--danger { color: var(--dsw-alias-state-error-primary, #d92d20); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #d92d20) 30%, transparent); }
        .cgpt-btn--danger:hover:not(:disabled) { background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #d92d20) 8%, transparent); }
        /* Language picker: the host's native Menu popup (anchor = native outline button). The rules below only do layout;
           appearance (border/radius/hover/focus/disabled) is maintained by the host Button. */
        .cgpt-selectTrigger { max-width: 100%; }
        .cgpt-selectTrigger--open { background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.08)); }
        .cgpt-selectLabel { display: inline-flex; align-items: center; gap: 6px; min-width: 0; }
        .cgpt-selectValue { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .cgpt-selectChevron { flex: none; color: var(--dsw-alias-label-tertiary); }
        .cgpt-selectChevronGlyph { flex: none; width: 0; height: 0; border-left: 4px solid transparent; border-right: 4px solid transparent; border-top: 5px solid currentColor; color: var(--dsw-alias-label-tertiary); }
        /* Fallback (when the host has no Menu): the browser <select>, with metrics from the host 0.2.2 settings-form fields.module.css
           .input: 32px / r12 / bg-layer-1; every select/input on the page has the same size and right edge. */
        .cgpt-language { max-width: 100%; min-width: 0; height: var(--cgpt-input-height); padding: 0 var(--cgpt-input-pad-inline); font: inherit; font-size: 14px; line-height: 1.5; color: var(--dsw-alias-label-primary); background: var(--cgpt-input-bg); border: 0.5px solid var(--dsw-alias-border-l4); border-radius: var(--cgpt-input-radius); }
        .cgpt-language:focus-visible { outline: none; border-color: var(--dsw-alias-state-business-primary); }
        .cgpt-input { min-width: 0; height: var(--cgpt-input-height); padding: 0 var(--cgpt-input-pad-inline); font: inherit; font-size: 14px; line-height: 1.5; color: var(--dsw-alias-label-primary); background: var(--cgpt-input-bg); border: 0.5px solid var(--dsw-alias-border-l4); border-radius: var(--cgpt-input-radius); }
        .cgpt-input:focus-visible { outline: none; border-color: var(--dsw-alias-state-business-primary); }
        .cgpt-input::placeholder { color: var(--dsw-alias-label-tertiary); }
        .cgpt-input--host { width: 168px; max-width: 100%; }
        .cgpt-input--port { width: 96px; }
        /* Disclosure arrow: the host icon rotates the SVG itself when expanded; when neither is available, fall back to a CSS-drawn arrow.
           Never hand undefined to React.createElement. */
        .cgpt-chevron { display: inline-flex; align-items: center; justify-content: center; width: 14px; height: 14px; flex: none; color: currentColor; pointer-events: none; }
        .cgpt-chevronIcon { display: block; width: 14px; height: 14px; transform-box: fill-box; transform-origin: center; transition: transform 160ms cubic-bezier(0.32, 0.72, 0, 1); }
        .cgpt-chevronIcon--expanded { transform: rotate(180deg); }
        .cgpt-chevronGlyph { display: block; width: 6px; height: 6px; margin-top: -3px; border-right: 1.6px solid currentColor; border-bottom: 1.6px solid currentColor; transform: rotate(45deg); transition: transform 160ms cubic-bezier(0.32, 0.72, 0, 1); }
        .cgpt-chevron[data-expanded="true"] .cgpt-chevronGlyph { transform: rotate(225deg); }
        /* Error/notice: errors follow the native failure/reason shape (inline flex + error colour + free wrapping). */
        .cgpt-alert { width: 100%; min-width: 0; margin: 0; font-size: 12px; line-height: 18px; }
        .cgpt-alert--error { display: flex; align-items: center; gap: 10px; color: var(--dsw-alias-state-error-primary, #d92d20); overflow-wrap: anywhere; white-space: pre-wrap; }
        .cgpt-alertText { flex: 1 1 auto; min-width: 0; }
        /* Page-level fact (privacy note): quiet small text that follows the account card instead of being its own section. */
        .cgpt-note { width: 100%; margin: 0; padding: 0; color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 18px; overflow-wrap: anywhere; }
        .cgpt-loading { margin: 0; padding: 0; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; }
        /* Update-mode fallback (two role=radio buttons when the host has no SegmentedControl). */
        .cgpt-mode { display: flex; flex-wrap: wrap; gap: 4px; }
        .cgpt-mode .cgpt-btn[aria-checked="true"] { background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.08)); border-color: var(--dsw-alias-brand-primary); }
        @media (max-width: 600px) { .cgpt-row { align-items: flex-start; } .cgpt-controls { justify-content: flex-start; margin-left: 0; } }
        @media (prefers-reduced-motion: reduce) { .cgpt-btn, .cgpt-row, .cgpt-cardDisclosure, .cgpt-collapse, .cgpt-chevronIcon, .cgpt-chevronGlyph { transition: none; } }
      `;
      document.head.appendChild(style);
    }
    installStyles();

    // Button: prefer the host's native Button (.sm + .outline, same geometry as the plugin page's Uninstall).
    // [Do not override native geometry] on the native path only .cgpt-btn--danger is added (the host has no danger variant);
    // never stack .cgpt-btn's fallback geometry on a native button: its border-radius 14px would replace
    // Button.module.css .sm's var(--dsw-radius-sm) 8px and the same page would have two radii.
    function cgptButton(props) {
      var danger = props.className ? props.className : '';
      if (NativeButton) {
        return h(NativeButton, {
          type: 'button',
          variant: props.variant || 'outline',
          size: 'sm',
          className: danger || undefined,
          role: props.role,
          'aria-checked': props.checked,
          'aria-label': props.ariaLabel,
          title: props.title,
          disabled: props.disabled,
          onClick: props.onClick,
          key: props.key,
        }, props.children);
      }
      return h('button', {
        type: 'button',
        className: ('cgpt-btn' + (danger ? ' ' + danger : '')),
        role: props.role,
        'aria-checked': props.checked,
        'aria-label': props.ariaLabel,
        title: props.title,
        disabled: props.disabled,
        onClick: props.onClick,
        key: props.key,
      }, props.children);
    }

    // Status badge: soft pill (DSH 0.2.2 status-badge grammar, synced with dsh-bottom-info-bar on 2026-11-13).
    // The fill is derived from the text colour (color-mix currentColor 14%): tone only changes color, and light/dark themes
    // add no new foreground/background pair. The host Tag is no longer used: its 500 weight / 10% fill / non-16px height
    // differ from this page's badge spec (600 weight, 16px tall, 14% fill).
    function cgptPill(props) {
      return h('span', {
        className: 'cgpt-pill cgpt-pill--' + props.tone,
        key: props.key,
      }, props.children);
    }

    // Disclosure arrow: native chevron first, CSS-drawn fallback last; never
    // hand undefined to React.createElement (React #130 white screen).
    function cgptChevron(props) {
      var glyph = NativeChevron
        ? h(NativeChevron, { size: 14, className: 'cgpt-chevronIcon' + (props.expanded ? ' cgpt-chevronIcon--expanded' : '') })
        : h('span', { className: 'cgpt-chevronGlyph', 'aria-hidden': 'true' });
      return h('span', {
        className: 'cgpt-chevron',
        'data-expanded': props.expanded ? 'true' : 'false',
        'aria-hidden': 'true',
      }, glyph);
    }

    // Two-way control: the host's native SegmentedControl; when unavailable, fall back to a group of role=radio buttons
    // (the fallback follows the same .cgpt-mode contract and keeps the semantics "selected = aria-checked=true").
    function cgptMode(props) {
      if (NativeSegmentedControl) {
        return h(NativeSegmentedControl, {
          id: props.id,
          value: props.value,
          options: props.options,
          onChange: props.onChange,
          label: props.label,
          disabled: props.disabled,
          key: props.key,
        });
      }
      return hList('div', { className: 'cgpt-mode', role: 'radiogroup', 'aria-label': props.label, key: props.key }, props.options.map(function (option) {
          return cgptButton({
            key: option.value,
            role: 'radio',
            checked: option.value === props.value,
            disabled: props.disabled,
            onClick: function () { props.onChange(option.value); },
            children: option.label,
          });
        }));
    }

    // Dropdown: the host's native Menu popup (anchor = native outline button, list = native menu card).
    // Fall back to the browser <select> only when Menu is unavailable: it is an OS control, kept for usability, not as a design goal.
    function cgptSelect(props) {
      var openPair = React.useState(false), open = openPair[0], setOpen = openPair[1];
      if (!NativeMenu) {
        return h('select', {
          id: props.id,
          className: 'cgpt-language',
          value: props.value,
          'aria-label': props.label,
          onChange: function (event) { props.onChange(event.target.value); },
          key: props.key,
        }, props.options.map(function (option) {
          return h('option', { key: option.value, value: option.value }, option.label);
        }));
      }
      var current = null;
      for (var i = 0; i < props.options.length; i++) {
        if (props.options[i].value === props.value) current = props.options[i];
      }
      var trigger = cgptButton({
        variant: 'outline',
        className: 'cgpt-selectTrigger' + (open ? ' cgpt-selectTrigger--open' : ''),
        ariaLabel: props.label,
        title: props.label,
        onClick: function () { setOpen(!open); },
        children: hList('span', { className: 'cgpt-selectLabel' }, [
          h('span', { className: 'cgpt-selectValue', key: 'v' }, current ? current.label : props.value),
          NativeChevron
            ? h(NativeChevron, { key: 'c', size: 14, className: 'cgpt-selectChevron' })
            : h('span', { key: 'c', className: 'cgpt-selectChevronGlyph', 'aria-hidden': 'true' }),
        ]),
      });
      return h(NativeMenu, {
        open: open,
        anchor: trigger,
        items: props.options.map(function (option) { return { id: option.value, label: option.label }; }),
        selectedId: props.value,
        onSelect: function (id) { setOpen(false); props.onChange(id); },
        onClose: function () { setOpen(false); },
        align: 'start',
        portal: true,
        className: 'cgpt-select',
        key: props.key,
      });
    }

    function SubscriptionUpdates() {
      var statePair = React.useState(null), state = statePair[0], setState = statePair[1];
      var phasePair = React.useState(null), phase = phasePair[0], setPhase = phasePair[1];
      var errorPair = React.useState(null), error = errorPair[0], setError = errorPair[1];
      var active = React.useRef(false);
      var busy = React.useRef(false);
      var requestSequence = React.useRef(0);
      function load() {
        var sequence = ++requestSequence.current;
        return rpc('getUpdateState').then(function (result) {
          if (active.current && sequence === requestSequence.current) { setState(result); setError(null); }
          return result;
        }).catch(function () {
          if (active.current && sequence === requestSequence.current) setError('ui.updateHostOutdated');
          return null;
        });
      }
      React.useEffect(function () {
        active.current = true;
        rpc('enterUpdatePage').catch(function () {});
        load();
        var timer = setInterval(function () { if (!busy.current) load(); }, 15000);
        return function () { active.current = false; clearInterval(timer); };
      }, []);
      function action(method, args, nextPhase) {
        if (!active.current || busy.current) return Promise.resolve(null);
        requestSequence.current++;
        busy.current = true; setPhase(nextPhase); setError(null);
        return rpc(method, args).then(function (result) {
          if (active.current) {
            setState(result);
            if (result.rollback && result.rollback.restored !== true) setError('ui.updateRollbackFailed');
          }
          return result;
        }).catch(function () {
          if (active.current) setError('ui.updateFailed');
          return null;
        }).finally(function () { busy.current = false; if (active.current) setPhase(null); });
      }
      var pendingPair = React.useState(null), pendingInstall = pendingPair[0], setPendingInstall = pendingPair[1];
      var ackPair = React.useState(false), installAck = ackPair[0], setInstallAck = ackPair[1];
      function runInstall(version, force) {
        return action('installUpdate', force ? { force: true } : null, 'install');
      }
      // Confirm before install: use the host's native RiskConfirmation when available (confirm unlocks after a checkbox),
      // otherwise fall back to window.confirm; both paths guarantee "no install without confirmation".
      function confirmInstall(version, force) {
        if (typeof version !== 'string' || version.length === 0) return false;
        if (NativeRiskConfirmation) { setInstallAck(false); setPendingInstall({ version: version, force: !!force }); return false; }
        if (!confirm(t('ui.updateConfirm', { version: version }))) return false;
        runInstall(version, force);
        return true;
      }
      function check() {
        action('checkUpdate', null, 'check').then(function (result) {
          if (active.current && result && result.available && !result.pendingRestart && result.holdVersion !== result.latest) {
            confirmInstall(result.latest, false);
          }
        });
      }
      // Restart direction: prefer the host's three-way restartKind ('update' / 'rollback' / 'downgrade').
      // An older host (files replaced, DSH not restarted - the window where this usually breaks) has no such field,
      // so judge once from the rollback record: string equality only, no version comparison (the host is the single place for that).
      // Without proof that the user rolled back, state the facts neutrally and never invent an action the user did not take.
      function cgptRestartKind(state) {
        if (!state) return null;
        if (state.restartKind === 'update' || state.restartKind === 'rollback' || state.restartKind === 'downgrade') return state.restartKind;
        if (state.restartDirection === 'update') return 'update';
        if (state.restartDirection !== 'rollback') return null;
        return typeof state.holdVersion === 'string' && state.holdVersion.length > 0 && state.holdVersion === state.runningVersion
          ? 'rollback' : 'downgrade';
      }
      var content = [];
      // Row = the host's .rowLine/.rowMain equivalent: a title + description text column on the left (flex:1), the control on the right.
      // descriptionNodes serves rows where the description is the tabpanel (segmented control): it stays in the text column,
      // does not start a new line, and leaves no dangling aria-controls.
      function row(key, title, description, controls, descriptionNodes) {
        return h('div', { className: 'cgpt-row', key: key },
          hList('div', { className: 'cgpt-rowText' }, [
            title ? h('div', { className: 'cgpt-rowTitle' }, title) : null,
            descriptionNodes || (description ? h('div', { className: 'cgpt-rowDesc' }, description) : null),
          ]),
          controls ? hList('div', { className: 'cgpt-controls' }, controls) : null);
      }
      var shown = function (version) { return version || t('ui.versionUnknown'); };
      // Collapse state: the update card is a disclosure - Expand/Collapse + arrow on the right of the head, grid animation; open by default.
      var openState = React.useState(true), open = openState[0], setOpen = openState[1];
      if (state) {
        var latest = state.latest;
        var held = state.holdVersion && state.holdVersion === latest;
        // When the package manager owns the version (the profile spec pins a source/exact version/tag), self-update only reports
        // and does not write; clicking Install would do nothing - say so in the head and hide the install button.
        var managed = state.installOwner && state.installOwner.selfUpdateAllowed === false;
        var managedSpec = managed && state.installOwner.spec ? state.installOwner.spec : '';
        // Direction is decided by the host (see updateStatePayload): update = disk is newer, restart pending; rollback = the user rolled back and
        // disk is older than the running version; downgrade = disk is older but not from a user rollback (something else installed an old version).
        // All three only take effect after a restart, but they must be worded differently: calling an external downgrade a rollback blames the user and confuses.
        var restartKind = cgptRestartKind(state);
        // Head summary = the status conclusion in one line (the level-1 description slot); the body only adds facts and actions, never repeats it.
        var summary = t(latest ? 'ui.updateUpToDate' : 'ui.updateErrorCheckFailed');
        if (state.disabled) summary = t('ui.updateDisabled');
        else if (phase === 'install') summary = t('ui.updateInstalling', { version: shown(latest) });
        else if (restartKind === 'update') summary = t('ui.updatePendingRestart', { version: shown(state.diskVersion) });
        else if (restartKind === 'rollback') summary = t('ui.updateRolledBack', { version: shown(state.diskVersion) });
        else if (restartKind === 'downgrade') summary = t('ui.updateDowngradePending', { version: shown(state.diskVersion), running: shown(state.runningVersion) });
        else if (state.lastError) summary = t('ui.updateFailed');
        else if (held) summary = t('ui.updateHeld', { version: state.holdVersion });
        else if (managed && latest) summary = t('ui.updateManagedByPackageManager', { spec: managedSpec });
        else if (state.available && latest) summary = t('ui.updateAvailableNow', { version: latest });
        var facts = [t('ui.versionRunning', { version: shown(state.runningVersion) }), t('ui.versionLatest', { version: shown(latest) })];
        if (state.lastCheckAt) {
          var minutes = Math.max(0, Math.floor((Date.now() - state.lastCheckAt) / 60000));
          var relative = minutes < 1 ? t('ui.timeJustNow') : minutes < 60 ? t('ui.timeMinutesAgo', { n: minutes }) : minutes < 1440 ? t('ui.timeHoursAgo', { n: Math.floor(minutes / 60) }) : t('ui.timeDaysAgo', { n: Math.floor(minutes / 1440) });
          facts.push(t('ui.versionLastCheck', { time: relative }));
        }
        // Notices appear as pills inside the relevant row (no separate notice block): restart-pending is expected (neutral pill),
        // only update failure uses the danger pill. The fill derives from the text colour, so tone changes color only.
        var badges = [];
        if (!state.disabled && state.lastError) badges.push(cgptPill({ key: 'pill-failed', tone: 'danger', children: t('ui.updateFailedBadge') }));
        else if (!state.disabled && state.pendingRestart) badges.push(cgptPill({ key: 'pill-restart', tone: 'neutral', children: t('ui.updateRestartBadge') }));
        var buttons = state.disabled ? null : [cgptButton({ key: 'check', disabled: !!phase, onClick: check, children: t(phase === 'check' ? 'ui.updateChecking' : 'ui.updateCheckNow') })];
        if (buttons && state.available && latest && !held && !managed && !state.pendingRestart) buttons.push(cgptButton({ key: 'install', disabled: !!phase, onClick: function () { confirmInstall(latest, false); }, children: t('ui.updateInstallNow', { version: latest }) }));
        // Status-row description = page-level fact (updates do not touch sign-in data) + the version fact list; after a failure
        // the error detail follows the facts (native failure/reason shape) instead of taking its own line.
        var stateDescNodes = [];
        if (!state.disabled) stateDescNodes.push(h('div', { className: 'cgpt-rowDesc', key: 'intro' }, t('ui.versionAndUpdateDesc')));
        stateDescNodes.push(h('div', { className: 'cgpt-rowDesc', key: 'facts' }, facts.join(' · ')));
        if (!state.disabled && managed) stateDescNodes.push(h('div', { className: 'cgpt-rowDesc', key: 'managed' }, t('ui.updateManagedByPackageManagerWhy', { spec: managedSpec })));
        if (state.disabled) stateDescNodes.push(h('div', { className: 'cgpt-rowDesc', key: 'why' }, t(state.forkBuild ? 'ui.updateDisabledForkWhy' : 'ui.updateDisabledWhy')));
        if (!state.disabled && state.lastError) {
          var failureKeys = { 'incomplete-download': 'ui.updateErrorIncompleteDownload', 'integrity-mismatch': 'ui.updateErrorIntegrityMismatch', 'download-failed': 'ui.updateErrorDownloadFailed', 'too-large': 'ui.updateErrorTooLarge', 'payload-mismatch': 'ui.updateErrorPayloadMismatch', 'payload-unsafe': 'ui.updateErrorPayloadUnsafe', 'check-failed': 'ui.updateErrorCheckFailed' };
          stateDescNodes.push(h('div', { className: 'cgpt-alert cgpt-alert--error', role: 'alert', key: 'failure' }, h('span', { className: 'cgpt-alertText' }, t(failureKeys[state.lastErrorKind] || 'ui.updateErrorUnknown'))));
        }
        content.push(row('state', t('ui.updateStateTitle'), null, badges.concat(buttons), stateDescNodes));
        if (!state.disabled) {
          // The native segmented control is a tablist: each tab's aria-controls points at <id>-<value>-panel.
          // The description itself is the panel (inside the row's text column, hidden when unselected), so no reference dangles.
          var modeValue = state.autoUpdate === false ? 'manual' : 'auto';
          var modePanels = ['auto', 'manual'].map(function (value) {
            return h('div', {
              key: value,
              id: 'cgpt-update-mode-' + value + '-panel',
              role: 'tabpanel',
              'aria-labelledby': 'cgpt-update-mode-' + value,
              className: 'cgpt-rowDesc',
              hidden: value !== modeValue,
            }, t(value === 'manual' ? 'ui.updateModeManualDesc' : 'ui.updateModeAutoDesc'));
          });
          content.push(row('mode', t('ui.autoUpdateTitle'), null, [
            cgptMode({
              key: 'modes',
              id: 'cgpt-update-mode',
              label: t('ui.autoUpdateTitle'),
              value: modeValue,
              disabled: !!phase,
              options: [
                { value: 'auto', label: t('ui.updateModeAuto') },
                { value: 'manual', label: t('ui.updateModeManual') },
              ],
              onChange: function (mode) { action('setUpdateAuto', { enabled: mode === 'auto' }, 'mode'); },
            })
          ], modePanels));
          // The escape hatch appears only when the new version is on disk but not restarted (restartKind === 'update', where rolling back is easiest) or the last update failed.
          // It is hidden when disk is older than running ('rollback' / 'downgrade'): a rollback clears pendingVersion,
          // and an external downgrade has nothing to roll back to. The title says why; the action button sits on the right.
          var rollback = restartKind === 'update' || !!state.lastError;
          if (rollback || held) content.push(row('fallback', t(rollback ? 'ui.updateFallbackWhy' : 'ui.updateHoldWhy'), null, [
            rollback ? cgptButton({ key: 'rollback', disabled: !!phase, onClick: function () { action('rollbackUpdate', null, 'rollback'); }, children: t('ui.updateRollback') }) : null,
            held ? cgptButton({ key: 'force', disabled: !!phase, onClick: function () { confirmInstall(state.holdVersion, true); }, children: t('ui.updateAllowHeld', { version: state.holdVersion }) }) : null,
          ]));
        }
      } else content.push(h('p', { className: 'cgpt-loading', key: 'loading' }, t(error ? 'ui.versionUnavailable' : 'ui.loading')));
      if (error) content.push(h('p', { className: 'cgpt-alert cgpt-alert--error', role: 'alert', key: 'error' }, t(error)));
      // Install confirmation dialog: the host's native RiskConfirmation (confirm is disabled until the checkbox is ticked).
      var installDialog = pendingInstall && NativeRiskConfirmation ? h(NativeRiskConfirmation, {
        open: true,
        title: t('ui.updateConfirmTitle'),
        description: t('ui.updateConfirm', { version: pendingInstall.version }),
        acknowledgeLabel: t('ui.acknowledgeLabel'),
        cancelLabel: t('ui.dialogCancel'),
        closeLabel: t('ui.dialogCancel'),
        confirmLabel: t('ui.dialogConfirm'),
        acknowledged: installAck,
        disabled: !!phase,
        onAcknowledgedChange: setInstallAck,
        onCancel: function () { setPendingInstall(null); },
        onConfirm: function () { var requested = pendingInstall; setPendingInstall(null); runInstall(requested.version, requested.force); },
      }) : null;
      // Update card = a settings card: a collapsible level-1 head (title + dynamic summary) + a grid-animated body.
      // The collapsed state combines 0fr (no height) + visibility (invisible and unfocusable) + aria-hidden (hidden from screen readers).
      var headDesc = state ? summary : t(error ? 'ui.versionUnavailable' : 'ui.loading');
      return hList('section', { className: 'cgpt-card', 'aria-labelledby': 'cgpt-update-title' }, [
        hList('button', {
          type: 'button',
          className: 'cgpt-cardDisclosure',
          'aria-expanded': open,
          'aria-controls': 'cgpt-updates-content',
          onClick: function () { setOpen(!open); },
          key: 'head',
        }, [
          hList('span', { className: 'cgpt-cardDisclosureText' }, [
            h('span', { id: 'cgpt-update-title', className: 'cgpt-cardTitle', role: 'heading', 'aria-level': 2, key: 'title' }, t('ui.versionAndUpdateTitle')),
            h('span', { className: 'cgpt-cardDesc', key: 'desc' }, headDesc),
          ]),
          hList('span', { className: 'cgpt-cardAction', key: 'action' }, [
            open ? t('ui.collapse') : t('ui.expand'),
            cgptChevron({ expanded: open, key: 'chevron' }),
          ]),
        ]),
        h('div', {
          id: 'cgpt-updates-content',
          className: 'cgpt-collapse' + (open ? ' cgpt-collapse--expanded' : ''),
          'aria-hidden': open ? undefined : 'true',
          key: 'body',
        }, h('div', { className: 'cgpt-collapseInner' }, h('div', { className: 'cgpt-body' }, content))),
        installDialog,
      ]);
    }

    // ---------- Plugin settings page components ----------
    // ---------- Network proxy card ----------
    function proxyWarningText(code) {
      var keys = {
        'pac-unsupported': 'proxy.warn.pac-unsupported',
        'socks-unsupported': 'proxy.warn.socks-unsupported',
        'wpad-unsupported': 'proxy.warn.wpad-unsupported',
        'detect-failed': 'proxy.warn.detect-failed',
        'env-invalid': 'proxy.warn.env-invalid',
      };
      return t(keys[code] || 'proxy.warn.unknown');
    }

    function ProxyCard() {
      var proxyStatePair = React.useState(null);
      var proxyState = proxyStatePair[0], setProxyState = proxyStatePair[1];
      var formPair = React.useState(null);
      var form = formPair[0], setForm = formPair[1];
      var errorPair = React.useState(null);
      var proxyError = errorPair[0], setProxyError = errorPair[1];
      var busyPair = React.useState(false);
      var busy = busyPair[0], setBusy = busyPair[1];
      var alive = React.useRef(true);
      function applyServerState(next) {
        setProxyState(next);
        if (next && next.config) {
          setForm({
            mode: next.config.mode,
            host: next.config.host || '127.0.0.1',
            port: next.config.port === null || next.config.port === undefined ? '' : String(next.config.port),
          });
        }
        return next;
      }
      function loadProxy() {
        rpc('getProxyState').then(function (result) {
          if (alive.current) applyServerState(result);
        }).catch(function () {
          if (alive.current) setProxyState({ loadFailed: true });
        });
      }
      React.useEffect(function () {
        alive.current = true;
        loadProxy();
        return function () { alive.current = false; };
      }, []);
      function saveProxy(nextForm, optimistic) {
        if (busy) return;
        if (optimistic) setForm(nextForm);
        setProxyError(null);
        setBusy(true);
        var payload = { mode: nextForm.mode };
        if (nextForm.mode === 'custom') {
          payload.host = String(nextForm.host || '').trim();
          payload.port = String(nextForm.port || '').trim();
        }
        rpc('setProxyConfig', payload).then(function (result) {
          if (!alive.current) return;
          if (result && result.ok) {
            applyServerState(result);
            setProxyError(null);
          } else {
            setProxyError(result && result.error ? result.error : { code: 'proxy.save-failed', message: t('error.proxy.save-failed') });
          }
        }).catch(function () {
          if (alive.current) setProxyError({ code: 'proxy.save-failed', message: t('error.proxy.save-failed') });
        }).finally(function () {
          if (alive.current) setBusy(false);
        });
      }
      var cfg = form || { mode: 'system', host: '127.0.0.1', port: '' };
      var status = proxyState && proxyState.status ? proxyState.status : null;
      var statusText = null;
      if (status) {
        if (status.kind === 'proxy' && status.url) {
          var statusKey = status.source === 'system' ? 'proxy.statusSystem' : status.source === 'environment' ? 'proxy.statusEnvironment' : 'proxy.statusCustom';
          statusText = t(statusKey, { url: status.url });
        } else if (status.kind === 'direct') {
          statusText = t('proxy.statusDirect');
        }
      }
      var loaded = !!(proxyState && !proxyState.loadFailed);
      var headDesc = !proxyState
        ? t('ui.loading')
        : proxyState.loadFailed
          ? t('ui.loadFailed')
          : (busy ? t('proxy.saving') : (statusText || t('proxy.description')));
      var warnings = status && Array.isArray(status.warnings) ? status.warnings : [];
      var modeRowText = [
        h('div', { className: 'cgpt-rowTitle' }, t('proxy.modeTitle')),
        h('div', { className: 'cgpt-rowDesc', key: 'desc' }, t('proxy.modeDesc')),
      ];
      if (warnings.length > 0) {
        modeRowText.push(h('div', { className: 'cgpt-alert cgpt-alert--error', role: 'alert', key: 'warn' },
          h('span', { className: 'cgpt-alertText' }, warnings.map(function (code) { return proxyWarningText(code); }).join(' '))));
      }
      var rows = [
        hList('div', { className: 'cgpt-row', key: 'proxy-mode' }, [
          hList('div', { className: 'cgpt-rowText' }, modeRowText),
          h('div', { className: 'cgpt-controls' }, cgptMode({
            id: 'cgpt-proxy-mode',
            value: cfg.mode,
            label: t('proxy.modeTitle'),
            disabled: busy,
            options: [
              { value: 'direct', label: t('proxy.modeDirect') },
              { value: 'system', label: t('proxy.modeSystem') },
              { value: 'custom', label: t('proxy.modeCustom') },
            ],
            onChange: function (value) {
              var next = { mode: value, host: cfg.host, port: cfg.port };
              if (value === 'custom') { setForm(next); setProxyError(null); }
              else saveProxy(next, true);
            },
          })),
        ]),
      ];
      if (cfg.mode === 'custom') {
        rows.push(hList('div', { className: 'cgpt-row', key: 'proxy-custom' }, [
          hList('div', { className: 'cgpt-rowText' }, [
            h('div', { className: 'cgpt-rowTitle' }, t('proxy.customTitle')),
            h('div', { className: 'cgpt-rowDesc' }, t('proxy.customDesc')),
          ]),
          hList('div', { className: 'cgpt-controls' }, [
            h('input', {
              key: 'host',
              type: 'text',
              className: 'cgpt-input cgpt-input--host',
              value: cfg.host,
              placeholder: '127.0.0.1',
              'aria-label': t('proxy.hostLabel'),
              disabled: busy,
              onChange: function (event) { setForm({ mode: 'custom', host: event.target.value, port: cfg.port }); },
            }),
            h('input', {
              key: 'port',
              type: 'text',
              inputMode: 'numeric',
              className: 'cgpt-input cgpt-input--port',
              value: cfg.port,
              placeholder: '7890',
              'aria-label': t('proxy.portLabel'),
              disabled: busy,
              onChange: function (event) { setForm({ mode: 'custom', host: cfg.host, port: event.target.value }); },
              onKeyDown: function (event) { if (event.key === 'Enter' && !busy) saveProxy(cfg, false); },
            }),
            cgptButton({
              key: 'save',
              disabled: busy,
              onClick: function () { saveProxy(cfg, false); },
              children: busy ? t('proxy.saving') : t('proxy.save'),
            }),
          ]),
        ]));
      }
      if (proxyError) {
        rows.push(hList('div', { className: 'cgpt-row', key: 'proxy-error' }, [
          h('div', { className: 'cgpt-alert cgpt-alert--error', role: 'alert' }, h('span', { className: 'cgpt-alertText' }, errorText(proxyError))),
        ]));
      }
      return hList('section', { className: 'cgpt-card', 'aria-labelledby': 'cgpt-proxy-title', key: 'proxy-card' }, [
        hList('div', { className: 'cgpt-cardHead' }, [
          h('span', { id: 'cgpt-proxy-title', className: 'cgpt-cardTitle', role: 'heading', 'aria-level': 2 }, t('proxy.title')),
          h('div', { className: 'cgpt-cardDesc' }, headDesc),
        ]),
        loaded ? hList('div', { className: 'cgpt-body' }, [
          hList('div', { className: 'cgpt-rows' }, rows),
        ]) : (proxyState && proxyState.loadFailed ? hList('div', { className: 'cgpt-body' }, [
          hList('div', { className: 'cgpt-rows' }, [
            hList('div', { className: 'cgpt-row', key: 'proxy-retry' }, [
              hList('div', { className: 'cgpt-rowText' }, [
                h('div', { className: 'cgpt-rowDesc' }, t('ui.loadFailed')),
              ]),
              h('div', { className: 'cgpt-controls' }, cgptButton({
                key: 'retry',
                onClick: function () { setProxyState(null); loadProxy(); },
                children: t('ui.retry'),
              })),
            ]),
          ]),
        ]) : null),
      ]);
    }

    function SubscriptionPage(props) {
      var _React$useState = React.useState(null),
          status = _React$useState[0],
          setStatus = _React$useState[1];
      var _React$useState2 = React.useState(false),
          authorizing = _React$useState2[0],
          setAuthorizing = _React$useState2[1];
      var _React$useState3 = React.useState(false),
          refreshingModels = _React$useState3[0],
          setRefreshingModels = _React$useState3[1];
      var pollRef = React.useRef(null);
      var languageState = React.useState(0);
      var languageErrorState = React.useState(null);
      var toastPair = React.useState(null);
      var toast = toastPair[0], setToast = toastPair[1];
      var unbindPair = React.useState(false);
      var unbindOpen = unbindPair[0], setUnbindOpen = unbindPair[1];
      var unbindAckPair = React.useState(false);
      var unbindAck = unbindAckPair[0], setUnbindAck = unbindAckPair[1];
      // Result notice: the host's native Toast (failure copy carries its own warning icon); fall back to alert only when unavailable.
      var notify = React.useCallback(function (text) {
        if (NativeToast) setToast({ id: Date.now(), text: text });
        else alert(text);
      }, []);
      React.useEffect(function () {
        return languageRuntime.subscribe(function () { languageState[1](function (value) { return value + 1; }); });
      }, []);


      // Loading state + polling
      var load = React.useCallback(function () {
        rpc('getCodexBridgeStatus').then(function (s) { setStatus(s); }).catch(function (e) { setStatus({ ok: false, loadFailed: true, error: { message: t('ui.loadFailed') } }); });
      }, []);

      React.useEffect(function () {
        load();
        var timer = window.setInterval(load, 5000); // refresh every 5s (faster feedback while authorizing)
        return function () {
          window.clearInterval(timer);
          if (pollRef.current !== null) {
            window.clearInterval(pollRef.current);
            pollRef.current = null;
          }
        };
      }, [load]);

      // Authorize button handler
      var handleAuthorize = React.useCallback(function () {
        if (authorizing) return;
        setAuthorizing(true);
        rpc('startCodexOAuth', { language: languageRuntime.locale() }).then(function (res) {
          if (!res.ok) {
            notify(t('ui.startFailed') + (errorText(res.error) || t('ui.unknownReason')));
            setAuthorizing(false);
            return;
          }
          // Open the authorization page (window.open fallback; the host also tries to open a shell)
          // Only the official authorization endpoint is opened, and without a
          // window handle back into this page.
          if (res.authorizeUrl && /^https:\/\/auth\.openai\.com\//.test(res.authorizeUrl)) window.open(res.authorizeUrl, '_blank', 'noopener,noreferrer');
          // Poll until done; the timer must be cleared on unmount or when authorization ends
          if (pollRef.current !== null) window.clearInterval(pollRef.current);
          pollRef.current = window.setInterval(function () {
            rpc('getCodexBridgeStatus').then(function (s) {
              setStatus(s);
              if (s.bound || !s.oauthInFlight) {
                window.clearInterval(pollRef.current);
                pollRef.current = null;
                setAuthorizing(false);
              }
            }).catch(function () {
              window.clearInterval(pollRef.current);
              pollRef.current = null;
              setAuthorizing(false);
            });
          }, 2000);
        }).catch(function (e) {
          notify(t('ui.startError') + e.message);
          setAuthorizing(false);
        });
      }, [authorizing, notify]);

      // Re-read the account's model catalog so models launched after the last
      // sign-in appear in the picker without unbinding.
      var handleRefreshModels = React.useCallback(function () {
        if (refreshingModels) return;
        setRefreshingModels(true);
        rpc('refreshModels', {}).then(function (res) {
          if (res && res.ok) setStatus(res);
          else notify(t('ui.refreshModelsFailed') + (errorText(res && res.error) || ''));
        }).catch(function (e) {
          notify(t('ui.refreshModelsFailed') + e.message);
        }).finally(function () { setRefreshingModels(false); });
      }, [refreshingModels, notify]);

      // Unbind: use the host's native RiskConfirmation when available (confirm unlocks after a checkbox),
      // otherwise fall back to window.confirm; both paths guarantee "no unbind without confirmation".
      var runUnbind = React.useCallback(function () {
        rpc('unbindCodex').then(function (res) {
          if (res.ok) { load(); } else { notify(t('ui.unbindFailed') + (errorText(res.error) || t('ui.retry'))); }
        });
      }, [load, notify]);
      var handleUnbind = React.useCallback(function () {
        if (NativeRiskConfirmation) { setUnbindAck(false); setUnbindOpen(true); return; }
        if (confirm(t('ui.unbindConfirm'))) runUnbind();
      }, [runUnbind]);

      // Format timestamps
      function fmtTime(ms) {
        if (!ms) return '—';
        var d = new Date(ms);
        return new Intl.DateTimeFormat(languageRuntime.locale(), { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(d);
      }
      function fmtCountdown(ms) {
        if (!ms || ms <= 0) return t('ui.expired');
        var totalSec = Math.floor(ms / 1000);
        var h = Math.floor(totalSec / 3600);
        var m = Math.floor((totalSec % 3600) / 60);
        var s = totalSec % 60;
        var p = function (x) { return String(x).padStart(2, '0'); };
        return h > 0 ? h + 'h' + p(m) + 'm' : p(m) + ':' + p(s);
      }

      // No title inside the page: the detail page already shows the plugin name and description, so repeating them is noise.
      // The page = three settings cards (account and binding / language / version and updates), 8px apart; inside a card, hierarchy is whitespace only.
      // Page-level facts (privacy) follow the account card as quiet small text instead of becoming a section.
      var note = h('p', { className: 'cgpt-note' }, t('ui.privacyNote'));
      var languageChoices = [{ value: 'auto', label: t('language.auto') }].concat(languageRuntime.options().map(function (language) {
        return { value: language.id, label: language.label };
      }));
      // Card 2 "Language": the head explains the follow policy, the row has "Interface language" on the left and the dropdown on the right;
      // a save failure is shown as inline red text, not a separate notice block.
      var languageCard = hList('section', { className: 'cgpt-card', 'aria-labelledby': 'cgpt-language-title', key: 'language-card' }, [
        hList('div', { className: 'cgpt-cardHead' }, [
          h('span', { id: 'cgpt-language-title', className: 'cgpt-cardTitle', role: 'heading', 'aria-level': 2 }, t('language.title')),
          h('div', { className: 'cgpt-cardDesc' }, t('language.description')),
        ]),
        hList('div', { className: 'cgpt-body' }, [
          hList('div', { className: 'cgpt-rows' }, [
            hList('div', { className: 'cgpt-row' }, [
              hList('div', { className: 'cgpt-rowText' }, [
                h('div', { className: 'cgpt-rowTitle' }, t('ui.interfaceLanguage')),
                languageErrorState[0] ? h('div', { className: 'cgpt-alert cgpt-alert--error', role: 'alert' }, languageErrorState[0]) : null,
              ]),
              h('div', { className: 'cgpt-controls' },
                cgptSelect({
                  id: 'cgpt-language',
                  value: languageRuntime.preference(),
                  label: t('language.title'),
                  options: languageChoices,
                  onChange: function (value) {
                    try { languageRuntime.setPreference(value); languageErrorState[1](null); }
                    catch { languageErrorState[1](t('language.saveFailed')); }
                  },
                })),
            ]),
          ]),
        ]),
      ]);

      // Card 3 "Reasoning effort": the default level is written into the route's reasoning field and new sessions start from it;
      // a per-session temporary level is chosen in the model menu, and the two never overwrite each other.
      var effortInfo = status && status.effort ? status.effort : null;
      var effortLevels = effortInfo && Array.isArray(effortInfo.levels) ? effortInfo.levels : [];
      var effortNotApplied = !!(effortInfo && effortInfo.preference !== 'auto' && effortInfo.applied === null);
      var effortChoices = [{ value: 'auto', label: t('ui.effortAuto') }].concat(effortLevels.map(function (level) {
        return { value: level, label: t('effort.' + level) };
      }));
      var handleEffortChange = function (value) {
        rpc('setDefaultEffort', { effort: value }).then(function (res) {
          if (res && res.ok) setStatus(res);
          else notify(t('ui.effortSaveFailed'));
        }).catch(function () { notify(t('ui.effortSaveFailed')); });
      };
      var effortCard = effortLevels.length > 0 ? hList('section', { className: 'cgpt-card', 'aria-labelledby': 'cgpt-effort-title', key: 'effort-card' }, [
        hList('div', { className: 'cgpt-cardHead' }, [
          h('span', { id: 'cgpt-effort-title', className: 'cgpt-cardTitle', role: 'heading', 'aria-level': 2 }, t('ui.effortCardTitle')),
          h('div', { className: 'cgpt-cardDesc' }, t('ui.effortCardDesc')),
        ]),
        hList('div', { className: 'cgpt-body' }, [
          hList('div', { className: 'cgpt-rows' }, [
            hList('div', { className: 'cgpt-row' }, [
              hList('div', { className: 'cgpt-rowText' }, [
                h('div', { className: 'cgpt-rowTitle' }, t('ui.effortDefault')),
                effortNotApplied
                  ? h('div', { className: 'cgpt-alert cgpt-alert--error', role: 'alert' }, t('ui.effortNotApplied'))
                  : h('div', { className: 'cgpt-rowDesc' }, t('ui.effortDefaultHint')),
              ]),
              h('div', { className: 'cgpt-controls' }, cgptSelect({
                id: 'cgpt-effort',
                value: effortInfo.preference,
                label: t('ui.effortDefault'),
                options: effortChoices,
                onChange: handleEffortChange,
              })),
            ]),
          ]),
        ]),
      ]) : null;

      // Three states: unbound (neutral guidance) / connected (green) / needs attention (red: bound but the state is unhealthy).
      // Unbound never shows red text: that is not an error, it is the normal starting point.
      var bound = !!(status && status.bound);
      var errorMsg = status ? errorText(status.error) : '';
      var needsAttention = bound && !!errorMsg;
      var bindLabel = authorizing ? t('ui.openingBrowser') : t('ui.bind');

      var accountDesc = null;
      if (status && bound && status.account) {
        var parts = [];
        if (status.account.email) parts.push(status.account.email);
        if (status.account.plan) parts.push(t('ui.accountPlan', { plan: status.account.plan }));
        accountDesc = parts.length > 0 ? parts.join(' · ') : t('ui.accountUnavailable');
      }

      // Card 1 "Account and binding": the level-1 description holds a dynamic summary (current state in one line + account info);
      // body rows only add details and actions and never repeat the head's conclusion.
      // "Cannot read status" is a synthetic state for a failed RPC (loadFailed), not part of the binding lifecycle.
      var bindingHeadDesc = !status
        ? t('ui.loading')
        : status.loadFailed
          ? t('ui.loadFailed')
          : !bound
            ? t('ui.statusUnbound')
            : [needsAttention ? t('ui.needsAttention') : t('ui.connected')].concat(accountDesc ? [accountDesc] : []).join(' · ');

      // The pill already says connected / needs attention; on error the red text sits in the status row's description slot, without repeating either.
      var statusDesc = !bound
        ? null
        : needsAttention
          ? null
          : (status && status.expiresAt
            ? t('ui.statusExpires', { time: fmtTime(status.expiresAt), left: fmtCountdown(status.expiresAt - Date.now()) })
            : null);

      // The pill travels with the account row (status belongs to the account); the status row's right side holds only action buttons, so one screen never repeats a conclusion.
      var statusControls = !bound
        ? [cgptButton({ key: 'auth', onClick: handleAuthorize, disabled: authorizing, children: bindLabel })]
        : [
          cgptButton({ key: 'refresh', onClick: handleRefreshModels, disabled: refreshingModels, children: refreshingModels ? t('ui.loading') : t('ui.refreshModels') }),
          cgptButton({ key: 'reauth', onClick: handleAuthorize, disabled: authorizing, children: authorizing ? t('ui.openingBrowser') : t('ui.rebind') }),
          cgptButton({ key: 'unbind', className: 'cgpt-btn--danger', onClick: handleUnbind, children: t('ui.unbind') }),
        ];

      var bindingRows = [];
      if (status && accountDesc) {
        bindingRows.push(hList('div', { className: 'cgpt-row', key: 'account' }, [
          hList('div', { className: 'cgpt-rowText' }, [
            h('div', { className: 'cgpt-rowTitle' }, t('ui.account')),
            h('div', { className: 'cgpt-rowDesc' }, accountDesc),
          ]),
          h('div', { className: 'cgpt-controls' }, cgptPill({
            key: 'account-pill',
            tone: needsAttention ? 'danger' : 'success',
            children: needsAttention ? t('ui.needsAttention') : t('ui.connected'),
          })),
        ]));
      }
      // Red text only explains what happened: the button that fixes it is on the same row, so no duplicate button appears on screen.
      bindingRows.push(hList('div', { className: 'cgpt-row', key: 'status' }, [
        hList('div', { className: 'cgpt-rowText' }, [
          h('div', { className: 'cgpt-rowTitle' }, t('ui.status')),
          needsAttention
            ? h('div', { className: 'cgpt-alert cgpt-alert--error', role: 'alert' }, h('span', { className: 'cgpt-alertText' }, errorMsg))
            : (statusDesc ? h('div', { className: 'cgpt-rowDesc' }, statusDesc) : null),
        ]),
        hList('div', { className: 'cgpt-controls' }, statusControls),
      ]));
      // While loading, the account card renders only its head (description = loading); unknown status is never faked as body content.
      var bindingCard = hList('section', { className: 'cgpt-card', 'aria-labelledby': 'cgpt-binding-title', key: 'binding-card' }, [
        hList('div', { className: 'cgpt-cardHead' }, [
          h('span', { id: 'cgpt-binding-title', className: 'cgpt-cardTitle', role: 'heading', 'aria-level': 2 }, t('ui.bindingCardTitle')),
          h('div', { className: 'cgpt-cardDesc' }, bindingHeadDesc),
        ]),
        status ? hList('div', { className: 'cgpt-body' }, [
          hList('div', { className: 'cgpt-rows' }, bindingRows),
          note,
        ]) : null,
      ]);

      var unbindDialog = unbindOpen && NativeRiskConfirmation ? h(NativeRiskConfirmation, {
        open: true,
        title: t('ui.unbindConfirmTitle'),
        description: t('ui.unbindConfirm'),
        acknowledgeLabel: t('ui.acknowledgeLabel'),
        cancelLabel: t('ui.dialogCancel'),
        closeLabel: t('ui.dialogCancel'),
        confirmLabel: t('ui.dialogConfirm'),
        acknowledged: unbindAck,
        onAcknowledgedChange: setUnbindAck,
        onCancel: function () { setUnbindOpen(false); },
        onConfirm: function () { setUnbindOpen(false); runUnbind(); },
      }) : null;
      var toastNode = toast && NativeToast ? h(NativeToast, {
        key: toast.id,
        text: toast.text,
        onDone: function () { setToast(null); },
      }) : null;

      return hList('div', { className: 'cgpt-page' }, [
        bindingCard,
        h(ProxyCard, { key: 'proxy-card' }),
        languageCard,
        effortCard,
        h(SubscriptionUpdates),
        unbindDialog,
        toastNode,
      ]);
    }

    // The description used at the top of the detail page and in the plugin list is the summary view here, in Chinese/English per DSH's language.
    function SubscriptionBundleConfig(props) {
      if (props && props.view === 'summary') {
        return h('span', { className: 'dshChatGPTBundleSummary' }, t('meta.description'));
      }
      return h(SubscriptionPage, props);
    }

    // The current DSH plugin page is the only configuration entry for an external bundle; key must equal the bundle package name.
    var dispose = slots.inject('plugins.bundle.config', function () {
      return slots.register(
        {
          name: 'plugins.bundle.config',
          key: 'dsh-chatgpt-sub',
          label: function () { return t('meta.title'); },
        },
        SubscriptionBundleConfig
      );
    });

    return function () { if (dispose) dispose(); };
  },
};
