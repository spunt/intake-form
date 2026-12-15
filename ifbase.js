/* intake-form runtime — single-source-of-truth renderer
 *
 * The form HTML contains a single <script id="form-spec" type="application/json"> block.
 * On DOMContentLoaded this file:
 *   1. Reads the spec
 *   2. Builds BOTH the wizard layout and the grouped layout from it
 *   3. Wires native <input> form controls and syncs state across layouts
 *
 * Agents authoring forms only edit the spec block — never the layout HTML.
 */

(function () {
  'use strict';

  // ── Module state ──
  var state = {};
  var checkboxSets = {};
  var skipped = {};        // qId -> { reason: string }  — explicit skips (see § Skip)
  var flags = {};          // qId -> { kind: string, note: string } — per-question meta-feedback
  var reactions = {};      // display qId -> { stance: 'agree' | 'disagree' | null, note: string, noteOpen?: boolean }
  var formCritique = {};   // form-level meta-feedback: { kinds: [], note: '' }
  var includeFullContext = false; // Export toggle: compact (answers only) by default; opt-in for cold-agent handoff
  var currentQ = 1;
  var TOTAL_Q = 1;
  var SECTION_NAMES = ['Review'];
  var STEPS = [];          // flattened [{section, sectionIdx, question}] — drives the TOC
  var SPEC = null;
  var feedbackConfig = null; // Ephemeral #fc= bridge config; never leaked to window/SPEC/localStorage
  var fcSubmitting = false;
  var fcStatusElements = [];

  // Expose for inline handlers in template + custom export functions.
  window.state = state;
  window.checkboxSets = checkboxSets;
  window.skipped = skipped;
  window.flags = flags;
  window.reactions = reactions;

  // ── Ephemeral feedback-surface/v1 credential ingestion ──
  function decodeBase64UrlUtf8(b64u) {
    if (typeof b64u !== 'string' || !b64u) return null;
    var b64 = b64u.replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4) b64 += '=';
    var bin = atob(b64);
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    if (typeof TextDecoder !== 'undefined') {
      return new TextDecoder('utf-8').decode(bytes);
    }
    var pct = '';
    for (var j = 0; j < bytes.length; j++) {
      pct += '%' + (bytes[j] < 16 ? '0' : '') + bytes[j].toString(16);
    }
    return decodeURIComponent(pct);
  }

  function ingestFeedbackConfig() {
    if (typeof window === 'undefined' || !window.location) return null;
    var hash = typeof window.location.hash === 'string' ? window.location.hash : '';
    if (!hash) return null;
    var m = hash.match(/^#(?:.*&)?fc=([^&]+)/);
    if (!m) return null;
    var encoded = m[1];
    try {
      if (window.history && typeof window.history.replaceState === 'function') {
        window.history.replaceState(null, '', window.location.pathname + window.location.search);
      }
    } catch (_) {}
    try {
      var jsonText = decodeBase64UrlUtf8(encoded);
      if (!jsonText) return null;
      var parsed = JSON.parse(jsonText);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      var respondUrl = typeof parsed.respond_url === 'string' ? parsed.respond_url.trim() : '';
      var token = typeof parsed.token === 'string' ? parsed.token : '';
      if (!/^https?:\/\/\S+$/i.test(respondUrl) || !token) return null;
      return {
        respond_url: respondUrl,
        token: token,
        request_entry_id: parsed.request_entry_id !== undefined ? parsed.request_entry_id : null,
        item_ref: (typeof parsed.item_ref === 'string' && parsed.item_ref.trim()) ? parsed.item_ref.trim() : null,
        default_action: (typeof parsed.default_action === 'string' && parsed.default_action.trim()) ? parsed.default_action.trim() : 'decision'
      };
    } catch (_) {
      return null;
    }
  }

  feedbackConfig = ingestFeedbackConfig();

  // Skip reasons. The distinction matters: "not applicable" and "don't know" are
  // different signals to the consuming agent, and collapsing them loses information.
  var SKIP_REASONS = [
    { value: 'not_applicable', label: "Doesn't apply" },
    { value: 'dont_know',      label: "Don't know" },
    { value: 'prefer_not',     label: 'Prefer not to say' }
  ];

  // Form-level critique options — the "you're asking the wrong questions" escape hatch.
  var CRITIQUE_KINDS = [
    { value: 'wrong_level',     label: 'Wrong level of detail' },
    { value: 'too_specific',    label: 'Too specific / in the weeds' },
    { value: 'underspecified',  label: 'Too vague to answer' },
    { value: 'missing_topic',   label: 'Missing the real question' },
    { value: 'irrelevant',      label: 'Not relevant to this work' }
  ];

  // Non-input display blocks: rendered in the flow and listed in the TOC, but
  // excluded from answer counts, review rows, and export payloads.
  var DISPLAY_TYPES = {
    'narrative-card': true,
    'embedded-media': true,
    'table': true,
    'comparison-cards': true
  };
  function isDisplayType(type) { return !!DISPLAY_TYPES[type]; }

  // ── Entry point ──
  document.addEventListener('DOMContentLoaded', function () {
    var specEl = document.getElementById('form-spec');
    if (!specEl) {
      console.error('intake-form: <script id="form-spec"> not found');
      return;
    }
    try {
      SPEC = JSON.parse(specEl.textContent);
    } catch (e) {
      console.error('intake-form: spec JSON parse error', e);
      return;
    }
    applyTheme(SPEC);
    renderForm(SPEC);
    setLayout('wizard');
    updateProgress();
  });

  // ── Theme application ──
  // themeToCSSProps is a pure function: spec.theme -> { props, dataset, warns }.
  // applyTheme wires it onto <html> + emits warnings via console.warn.
  // Pure split exists so the verification harness can test theme translation
  // without driving a real DOM.
  var PALETTE_MAP = {
    accent:           '--if-color-accent',
    'accent-hover':   '--if-color-accent-hover',
    'accent-soft':    '--if-color-accent-soft',
    'accent-soft2':   '--if-color-accent-soft2',
    bg:               '--if-color-bg',
    surface:          '--if-color-surface',
    'surface-soft':   '--if-color-surface-soft',
    border:           '--if-color-border',
    'border-strong':  '--if-color-border-strong',
    text:             '--if-color-text',
    'text-muted':     '--if-color-text-muted',
    'text-dim':       '--if-color-text-dim',
    success:          '--if-color-success',
    warning:          '--if-color-warning',
    danger:           '--if-color-danger'
  };
  var FONT_MAP = {
    sans:  'var(--if-font-sans)',
    serif: 'var(--if-font-serif)',
    mono:  'var(--if-font-mono)'
  };
  var MOTION_PRESETS = {
    off:        { fast: '1ms',   base: '1ms',   slow: '1ms' },
    subtle:     { fast: '80ms',  base: '120ms', slow: '180ms' },
    default:    { fast: '120ms', base: '180ms', slow: '280ms' },
    expressive: { fast: '180ms', base: '260ms', slow: '420ms' }
  };
  var CURVE_MAP = {
    quart: 'cubic-bezier(0.25, 1, 0.5, 1)',
    quint: 'cubic-bezier(0.22, 1, 0.36, 1)',
    expo:  'cubic-bezier(0.16, 1, 0.3, 1)'
  };
  var DENSITY_MAP = { compact: 0.85, default: 1, airy: 1.15 };

  function themeToCSSProps(theme) {
    var props = {};
    var dataset = {};
    var warns = [];
    if (!theme || typeof theme !== 'object') return { props: props, dataset: dataset, warns: warns };

    if (theme.preset) dataset.theme = String(theme.preset);

    if (theme.hue != null) {
      var hue = Number(theme.hue);
      if (isFinite(hue)) props['--if-hue'] = String(((hue % 360) + 360) % 360);
      else warns.push('theme.hue: not a finite number (got ' + JSON.stringify(theme.hue) + ')');
    }

    if (theme.palette && typeof theme.palette === 'object') {
      Object.keys(theme.palette).forEach(function (k) {
        var tok = PALETTE_MAP[k];
        var v = theme.palette[k];
        if (!tok) warns.push('theme.palette: unknown key "' + k + '" (valid keys: ' + Object.keys(PALETTE_MAP).join(', ') + ')');
        else if (typeof v !== 'string') warns.push('theme.palette.' + k + ': not a string');
        else props[tok] = v;
      });
    }

    if (theme.typography && typeof theme.typography === 'object') {
      var ty = theme.typography;
      if (ty.display != null) {
        if (FONT_MAP[ty.display]) props['--if-font-display'] = FONT_MAP[ty.display];
        else warns.push('theme.typography.display: unknown value "' + ty.display + '" (valid: sans, serif, mono)');
      }
      if (ty.body != null) {
        if (FONT_MAP[ty.body]) {
          props['--if-font-body'] = FONT_MAP[ty.body];
          props['--if-font-sans'] = FONT_MAP[ty.body];
        } else warns.push('theme.typography.body: unknown value "' + ty.body + '" (valid: sans, serif, mono)');
      }
      if (ty.scale != null) {
        if (typeof ty.scale === 'number' && isFinite(ty.scale)) {
          var s = Math.max(0.85, Math.min(1.3, ty.scale));
          if (s !== ty.scale) warns.push('theme.typography.scale: clamped from ' + ty.scale + ' to ' + s);
          props['--if-type-scale'] = String(s);
        } else warns.push('theme.typography.scale: not a finite number (got ' + JSON.stringify(ty.scale) + ')');
      }
    }

    if (theme.motion && typeof theme.motion === 'object') {
      if (theme.motion.intensity != null) {
        var m = MOTION_PRESETS[theme.motion.intensity];
        if (m) {
          props['--if-duration-fast'] = m.fast;
          props['--if-duration-base'] = m.base;
          props['--if-duration-slow'] = m.slow;
        } else warns.push('theme.motion.intensity: unknown value "' + theme.motion.intensity + '" (valid: off, subtle, default, expressive)');
      }
      if (theme.motion.curve != null) {
        if (CURVE_MAP[theme.motion.curve]) props['--if-ease-out-primary'] = CURVE_MAP[theme.motion.curve];
        else warns.push('theme.motion.curve: unknown value "' + theme.motion.curve + '" (valid: quart, quint, expo)');
      }
    }

    if (theme.density != null) {
      var d = typeof theme.density === 'number' ? theme.density : DENSITY_MAP[theme.density];
      if (typeof d === 'number' && isFinite(d)) {
        var clamped = Math.max(0.7, Math.min(1.4, d));
        if (clamped !== d) warns.push('theme.density: clamped from ' + d + ' to ' + clamped);
        props['--if-density'] = String(clamped);
      } else warns.push('theme.density: unrecognized value ' + JSON.stringify(theme.density) + ' (valid: compact, default, airy, or 0.7–1.4 number)');
    }

    if (theme.voice) dataset.voice = String(theme.voice);

    return { props: props, dataset: dataset, warns: warns };
  }

  var PREFS_KEY = 'intake_form_prefs_v1';
  function loadPrefs() {
    try { return JSON.parse(localStorage.getItem(PREFS_KEY) || '{}') || {}; }
    catch (_) { return {}; }
  }
  function savePrefs(patch) {
    try {
      var cur = loadPrefs();
      Object.keys(patch).forEach(function (k) {
        if (patch[k] == null) delete cur[k]; else cur[k] = patch[k];
      });
      localStorage.setItem(PREFS_KEY, JSON.stringify(cur));
    } catch (_) {}
  }

  function applyTheme(spec) {
    var root = document.documentElement;
    if (spec && spec.theme) {
      var result = themeToCSSProps(spec.theme);
      Object.keys(result.props).forEach(function (k) { root.style.setProperty(k, result.props[k]); });
      Object.keys(result.dataset).forEach(function (k) { root.dataset[k] = result.dataset[k]; });
      if (spec.theme.mode === 'light' || spec.theme.mode === 'dark') root.dataset.mode = spec.theme.mode;
      if (spec.theme.font) root.dataset.font = String(spec.theme.font);
      result.warns.forEach(function (w) { console.warn('intake-form theme:', w); });
    }
    var prefs = loadPrefs();
    if (prefs.mode === 'light' || prefs.mode === 'dark') root.dataset.mode = prefs.mode;
    if (prefs.font) root.dataset.font = prefs.font;
    if (prefs.toc === 'closed') root.dataset.toc = 'closed';
  }

  // ── Settings popover (Appearance + Skin + Typeface) ──
  var THEME_PRESETS = [
    { value: 'slate',     label: 'Slate' },
    { value: 'paper',     label: 'Paper' },
    { value: 'studio',    label: 'Studio' },
    { value: 'copper',    label: 'Copper' },
    { value: 'nordic',    label: 'Nordic' },
    { value: 'default',   label: 'Default' },
    { value: 'editorial', label: 'Editorial' },
    { value: 'kraft',     label: 'Kraft' },
    { value: 'terminal',  label: 'Terminal' }
  ];

  var FONT_PAIRINGS = [
    { value: 'inter',     label: 'Inter (Clean UI)' },
    { value: 'jakarta',   label: 'Plus Jakarta + Inter' },
    { value: 'editorial', label: 'Newsreader Serif + Inter' },
    { value: 'plex',      label: 'IBM Plex Sans' },
    { value: 'system',    label: 'Apple System Native' }
  ];

  function setTocOpen(open) {
    var root = document.documentElement;
    if (open) delete root.dataset.toc;
    else root.dataset.toc = 'closed';
    var btn = document.getElementById('toc-toggle-btn');
    if (btn) {
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
      btn.classList.toggle('is-open', open);
    }
    savePrefs({ toc: open ? 'open' : 'closed' });
  }

  function buildThemeMenu() {
    var wrap = document.createElement('div');
    wrap.className = 'theme-menu-wrap';

    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'theme-menu-btn';
    btn.setAttribute('aria-haspopup', 'true');
    btn.setAttribute('aria-expanded', 'false');
    btn.setAttribute('aria-label', 'Display settings: appearance, skin, and typeface');
    btn.innerHTML = '<span class="theme-menu-icon" aria-hidden="true"></span>Settings';
    wrap.appendChild(btn);

    var dropdown = document.createElement('div');
    dropdown.className = 'theme-menu-dropdown';
    dropdown.setAttribute('role', 'menu');

    // 1. Appearance (Light / Dark)
    var modeGroup = document.createElement('div');
    modeGroup.className = 'settings-group';
    var modeLbl = document.createElement('div');
    modeLbl.className = 'settings-label';
    modeLbl.textContent = 'Appearance';
    modeGroup.appendChild(modeLbl);
    var modeRow = document.createElement('div');
    modeRow.className = 'settings-mode-row';
    ['light', 'dark'].forEach(function (m) {
      var mb = document.createElement('button');
      mb.type = 'button';
      mb.className = 'settings-mode-btn';
      mb.dataset.mode = m;
      mb.textContent = m === 'light' ? '☀ Light' : '◐ Dark';
      mb.addEventListener('click', function () {
        if (m === 'dark') document.documentElement.dataset.mode = 'dark';
        else delete document.documentElement.dataset.mode;
        savePrefs({ mode: m });
        syncMenuState();
      });
      modeRow.appendChild(mb);
    });
    modeGroup.appendChild(modeRow);
    dropdown.appendChild(modeGroup);

    // 2. Skin presets
    var skinGroup = document.createElement('div');
    skinGroup.className = 'settings-group';
    var skinLbl = document.createElement('div');
    skinLbl.className = 'settings-label';
    skinLbl.textContent = 'Skin';
    skinGroup.appendChild(skinLbl);
    var skinGrid = document.createElement('div');
    skinGrid.className = 'settings-skin-grid';
    THEME_PRESETS.forEach(function (preset) {
      var item = document.createElement('button');
      item.type = 'button';
      item.className = 'theme-menu-item';
      item.setAttribute('role', 'menuitem');
      item.dataset.preset = preset.value;
      var dot = document.createElement('span');
      dot.className = 'theme-menu-dot';
      dot.setAttribute('aria-hidden', 'true');
      item.appendChild(dot);
      item.appendChild(document.createTextNode(preset.label));
      item.addEventListener('click', function () {
        switchPreset(preset.value);
        syncMenuState();
      });
      skinGrid.appendChild(item);
    });
    skinGroup.appendChild(skinGrid);
    dropdown.appendChild(skinGroup);

    // 3. Typeface pairing
    var fontGroup = document.createElement('div');
    fontGroup.className = 'settings-group';
    var fontLbl = document.createElement('div');
    fontLbl.className = 'settings-label';
    fontLbl.textContent = 'Typeface';
    fontGroup.appendChild(fontLbl);
    var fontSel = document.createElement('select');
    fontSel.className = 'settings-font-select';
    fontSel.setAttribute('aria-label', 'Typeface pairing');
    FONT_PAIRINGS.forEach(function (fp) {
      var opt = document.createElement('option');
      opt.value = fp.value;
      opt.textContent = fp.label;
      fontSel.appendChild(opt);
    });
    fontSel.addEventListener('change', function () {
      document.documentElement.dataset.font = fontSel.value;
      savePrefs({ font: fontSel.value });
    });
    fontGroup.appendChild(fontSel);
    dropdown.appendChild(fontGroup);

    wrap.appendChild(dropdown);

    function syncMenuState() {
      var root = document.documentElement;
      var currentTheme = root.dataset.theme || 'default';
      var currentMode = root.dataset.mode === 'dark' ? 'dark' : 'light';
      dropdown.querySelectorAll('.theme-menu-item').forEach(function (el) {
        el.classList.toggle('active', el.dataset.preset === currentTheme);
      });
      dropdown.querySelectorAll('.settings-mode-btn').forEach(function (el) {
        el.classList.toggle('active', el.dataset.mode === currentMode);
      });
      fontSel.value = root.dataset.font || 'system';
    }

    function openMenu() {
      wrap.classList.add('open');
      btn.setAttribute('aria-expanded', 'true');
      syncMenuState();
    }
    function closeMenu() {
      wrap.classList.remove('open');
      btn.setAttribute('aria-expanded', 'false');
    }

    btn.addEventListener('click', function (e) {
      e.stopPropagation();
      wrap.classList.contains('open') ? closeMenu() : openMenu();
    });
    dropdown.addEventListener('click', function (e) { e.stopPropagation(); });
    document.addEventListener('click', closeMenu);
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeMenu(); });

    return wrap;
  }

  function switchPreset(preset) {
    var root = document.documentElement;
    if (!preset || preset === 'default') delete root.dataset.theme;
    else root.dataset.theme = preset;
  }

  // ── Top-level renderer ──
  function renderForm(spec) {
    fcStatusElements = [];
    document.getElementById('title-slot').textContent = spec.title || 'Intake';
    document.getElementById('topbar-title-slot').textContent = spec.title || '';
    document.getElementById('heading-slot').textContent = spec.heading || '';
    document.getElementById('subhead-slot').textContent = spec.subhead || '';

    if (spec.sources) {
      var hdr = document.querySelector('.header');
      var hsrc = buildSources(spec.sources, spec.sourcesLabel || 'Background material');
      if (hdr && hsrc) hdr.appendChild(hsrc);
    }

    // Inject theme switcher into topbar
    var topbar = document.querySelector('.topbar');
    var toggle = document.getElementById('layout-toggle');
    if (topbar && toggle) {
      var actions = document.createElement('div');
      actions.className = 'topbar-actions';
      topbar.insertBefore(actions, toggle);

      var tocInitiallyOpen = document.documentElement.dataset.toc !== 'closed';
      var tocBtn = document.createElement('button');
      tocBtn.type = 'button';
      tocBtn.className = 'topbar-btn' + (tocInitiallyOpen ? ' is-open' : '');
      tocBtn.id = 'toc-toggle-btn';
      tocBtn.setAttribute('aria-expanded', tocInitiallyOpen ? 'true' : 'false');
      tocBtn.setAttribute('aria-label', 'Toggle table of contents sidebar');
      tocBtn.innerHTML = '<span aria-hidden="true">☰</span>'
        + '<span class="topbar-btn-label">TOC</span>';
      tocBtn.addEventListener('click', function () {
        setTocOpen(document.documentElement.dataset.toc === 'closed');
      });
      actions.appendChild(tocBtn);

      actions.appendChild(toggle);

      var critiqueBtn = document.createElement('button');
      critiqueBtn.type = 'button';
      critiqueBtn.className = 'topbar-btn';
      critiqueBtn.id = 'toc-critique-btn';
      critiqueBtn.setAttribute('aria-label', 'Wrong questions? Give feedback on this form');
      critiqueBtn.innerHTML = '<span aria-hidden="true">⚑</span>'
        + '<span class="topbar-btn-label">Wrong questions?</span>';
      critiqueBtn.addEventListener('click', openCritique);
      actions.appendChild(critiqueBtn);

      var reviewBtn = document.createElement('button');
      reviewBtn.type = 'button';
      reviewBtn.className = 'topbar-btn topbar-btn-review';
      reviewBtn.id = 'topbar-review-btn';
      reviewBtn.setAttribute('aria-label', 'Review and export answers');
      reviewBtn.innerHTML = '<span class="topbar-btn-label">Review &amp; export</span>'
        + '<span aria-hidden="true">▸</span>';
      reviewBtn.addEventListener('click', function () { gotoStep(TOTAL_Q); });
      actions.appendChild(reviewBtn);

      actions.appendChild(buildThemeMenu());
    }

    var wizard = document.getElementById('layout-wizard');
    var grouped = document.getElementById('layout-grouped');

    // Flatten questions to wizard steps
    var steps = [];
    spec.sections.forEach(function (sec, sIdx) {
      sec.questions.forEach(function (q) {
        steps.push({ section: sec, sectionIdx: sIdx, question: q });
      });
    });

    TOTAL_Q = steps.length + 1; // +1 for review step
    SECTION_NAMES = steps.map(function (s) { return s.section.name; }).concat(['Review']);

    // Initialize state from spec defaults
    spec.sections.forEach(function (sec) {
      sec.questions.forEach(initStateFromQuestion);
    });

    // ── Build wizard layout ──
    steps.forEach(function (step, idx) {
      var stepNum = idx + 1;
      var isFirst = idx === 0;
      var stepEl = document.createElement('div');
      stepEl.className = 'wizard-question' + (isFirst ? ' active' : '');
      stepEl.id = 'q' + stepNum;

      stepEl.appendChild(buildSectionLabel(step.section.name));
      stepEl.appendChild(buildQuestion(step.question, 'w'));
      stepEl.appendChild(buildNavRow(!isFirst, true, false));
      wizard.appendChild(stepEl);
    });

    // Wizard review step
    var reviewStep = document.createElement('div');
    reviewStep.className = 'wizard-question';
    reviewStep.id = 'q' + TOTAL_Q;
    reviewStep.appendChild(buildSectionLabel('Review'));
    var reviewContent = document.createElement('div');
    reviewContent.id = 'wizard-review-content';
    reviewStep.appendChild(reviewContent);
    reviewStep.appendChild(buildHr());
    reviewStep.appendChild(buildExportBox('export-text', 'copy-fb-w'));
    reviewStep.appendChild(buildNavRow(true, false, true));
    wizard.appendChild(reviewStep);

    // ── Build grouped layout ──
    // "All sections" now means ALL sections, rendered as one continuous scroll.
    // The old tab strip contradicted its own label (it showed one section at a
    // time) and overflowed badly with more than ~7 sections; the sidebar TOC
    // replaces it as the navigation affordance.
    document.getElementById('layout-toggle').hidden = spec.sections.length <= 1;
    spec.sections.forEach(function (sec, sIdx) {
      var secEl = document.createElement('section');
      secEl.className = 'grouped-section';
      secEl.id = 'gs' + sIdx;

      var head = document.createElement('h2');
      head.className = 'grouped-section-head';
      head.textContent = sec.name;
      secEl.appendChild(head);

      sec.questions.forEach(function (q) {
        secEl.appendChild(buildQuestion(q, 'g'));
      });
      grouped.appendChild(secEl);
    });

    var exportSec = document.createElement('section');
    exportSec.className = 'grouped-section';
    exportSec.id = 'gs' + spec.sections.length;
    var exportHead = document.createElement('h2');
    exportHead.className = 'grouped-section-head';
    exportHead.textContent = 'Review & export';
    exportSec.appendChild(exportHead);
    var groupedReview = document.createElement('div');
    groupedReview.id = 'grouped-review-content';
    exportSec.appendChild(groupedReview);
    exportSec.appendChild(buildHr());
    exportSec.appendChild(buildExportBox('export-text-grouped', 'copy-fb-g'));
    grouped.appendChild(exportSec);

    // Keep grouped review & export live as the respondent interacts in All-sections view.
    ['input', 'change', 'click'].forEach(function (evName) {
      grouped.addEventListener(evName, function (e) {
        if (e.target && exportSec.contains(e.target)) return;
        scheduleGroupedRefresh();
      });
    });

    // ── Sidebar TOC + critique panel ──
    STEPS = steps;
    var shell = document.getElementById('if-shell') || document.body;
    var sidebar = buildSidebar(spec);
    shell.insertBefore(sidebar, shell.firstChild);
    document.body.appendChild(buildCritiquePanel());

    refreshTOC();
  }

  // ── Question builder ──
  function buildQuestion(q, layoutPrefix) {
    var wrap = document.createElement('div');
    wrap.className = 'question';
    wrap.dataset.questionId = q.id;
    wrap.dataset.layout = layoutPrefix;

    var isDisplay = isDisplayType(q.type);
    // Start with why: the reader learns why the decision matters before being asked
    // to make it, and before any mechanics.
    if (q.why && !isDisplay) wrap.appendChild(buildWhy(q.why));
    if (q.inferenceBox) wrap.appendChild(buildInferenceBox(q.inferenceBox));
    if (q.label && !isDisplay) {
      var lblWrap = document.createElement('div');
      lblWrap.className = 'question-label';
      var lbl = document.createElement('label');
      if (q.required) lbl.className = 'req';
      lbl.textContent = q.label;
      // Associate label with single-input types so axe can find the programmatic relationship
      if (q.type === 'textarea' || q.type === 'text') {
        lbl.htmlFor = 'if-input-' + layoutPrefix + '-' + q.id;
      }
      lblWrap.appendChild(lbl);
      wrap.appendChild(lblWrap);
    }
    if (q.hint && !isDisplay) {
      var hint = document.createElement('div');
      hint.className = 'question-hint';
      hint.textContent = q.hint;
      wrap.appendChild(hint);
    }

    if (!isDisplay && (q.stakes || q.recommendation)) {
      wrap.appendChild(buildDecisionBrief(q));
    }

    if (q.sources && !isDisplay) {
      var qsrc = buildSources(q.sources, q.sourcesLabel || 'Reference material');
      if (qsrc) wrap.appendChild(qsrc);
    }

    var body;
    switch (q.type) {
      case 'radio':    body = buildRadioGroup(q, layoutPrefix); break;
      case 'checkbox': body = buildCheckboxGroup(q, layoutPrefix); break;
      case 'textarea': body = buildTextarea(q, layoutPrefix); break;
      case 'text':     body = buildTextInput(q, layoutPrefix); break;
      case 'scale':         body = buildScale(q, layoutPrefix); break;
      case 'slider':        body = buildSlider(q, layoutPrefix); break;
      case 'segmented':     body = buildSegmented(q, layoutPrefix); break;
      case 'file-upload':   body = buildFileUpload(q, layoutPrefix); break;
      case 'narrative-card':   body = buildNarrativeCard(q); break;
      case 'embedded-media':   body = buildEmbeddedMedia(q); break;
      case 'table':            body = buildTable(q); break;
      case 'comparison-cards': body = buildComparisonCards(q); break;
      case 'priority-rank': body = buildPriorityRank(q, layoutPrefix); break;
      default:
        body = document.createElement('div');
        body.textContent = '[unknown question type: ' + q.type + ']';
    }
    wrap.appendChild(body);

    // Appended after the group (not inside it) so `.question > .radio-group`
    // selectors, e.g. the skipped-state dimming, keep matching.
    if (otherEnabled(q)) wrap.appendChild(buildOtherField(q, layoutPrefix));

    if (q.conditional) {
      var cond = document.createElement('div');
      cond.className = 'conditional';
      cond.id = layoutPrefix + '-' + q.conditional.id;
      cond.dataset.condFor = q.conditional.id;
      var condInput = q.conditional.type === 'textarea'
        ? buildTextarea({
            id: q.conditional.stateKey || (q.id + '_other'),
            placeholder: q.conditional.placeholder,
            maxLength: q.conditional.maxLength,
            maxLengthReason: q.conditional.maxLengthReason
          }, layoutPrefix)
        : buildTextInput({
            id: q.conditional.stateKey || (q.id + '_other'),
            placeholder: q.conditional.placeholder
          }, layoutPrefix);
      cond.appendChild(condInput);

      // Nothing is pre-selected (R1), so a conditional never starts visible.
      // It reveals on the user's own click via the radio change handler.

      wrap.appendChild(cond);
    }

    if (shouldAddCommentary(q)) {
      wrap.appendChild(buildCommentary(q, layoutPrefix));
    }

    // Baseline alignment (Agree / Disagree + note + quote-selection) for display blocks.
    if (shouldAddBaselineReaction(q)) {
      wrap.dataset.baselineRespondable = '1';
      wrap.appendChild(buildBaselineReaction(q, layoutPrefix));
      ensureBaselineQuoteChip();
    }

    // Skip + flag row. Display-only types have nothing to skip or answer.
    if (!isDisplay) {
      var meta = document.createElement('div');
      meta.className = 'question-meta';
      meta.appendChild(buildSkipControl(q));
      meta.appendChild(buildFlagControl(q));
      wrap.appendChild(meta);
      if (skipped[q.id]) wrap.classList.add('is-skipped');
      if (flags[q.id]) wrap.classList.add('is-flagged');
    }
    return wrap;
  }

  // ── Baseline alignment on display blocks (Agree / Disagree + note + quote chip) ──
  function shouldAddBaselineReaction(q) {
    if (!isDisplayType(q.type)) return false;
    if (q.respondable === false) return false;
    if (SPEC && SPEC.baselineReactions === false && q.respondable !== true) return false;
    return true;
  }

  function hasBaselineReaction(r) {
    return !!(r && (r.stance || (r.note && r.note.trim())));
  }

  function getBaselineReaction(qid) {
    if (!reactions[qid]) reactions[qid] = { stance: null, note: '', noteOpen: false };
    return reactions[qid];
  }

  function syncBaselineReaction(qid) {
    var r = reactions[qid] || { stance: null, note: '', noteOpen: false };
    var showNote = !!(r.stance === 'disagree' || (r.note && r.note.trim()) || r.noteOpen);
    document.querySelectorAll('.question[data-question-id="' + qid + '"]').forEach(function (w) {
      w.classList.toggle('is-baseline-agree', r.stance === 'agree');
      w.classList.toggle('is-baseline-disagree', r.stance === 'disagree');
      w.classList.toggle('is-baseline-noted', !!(r.note && r.note.trim()));

      var agreeBtn = w.querySelector('.baseline-btn-agree');
      var disagreeBtn = w.querySelector('.baseline-btn-disagree');
      if (agreeBtn) {
        agreeBtn.classList.toggle('active', r.stance === 'agree');
        agreeBtn.setAttribute('aria-pressed', r.stance === 'agree' ? 'true' : 'false');
      }
      if (disagreeBtn) {
        disagreeBtn.classList.toggle('active', r.stance === 'disagree');
        disagreeBtn.setAttribute('aria-pressed', r.stance === 'disagree' ? 'true' : 'false');
      }

      var noteBtn = w.querySelector('.baseline-note-btn');
      if (noteBtn) {
        var hasText = !!(r.note && r.note.trim());
        noteBtn.textContent = showNote ? (hasText ? 'Note' : 'Hide note') : 'Add note';
        noteBtn.classList.toggle('active', showNote || hasText);
        noteBtn.setAttribute('aria-expanded', showNote ? 'true' : 'false');
      }

      var noteWrap = w.querySelector('.baseline-note-wrap');
      if (noteWrap) {
        noteWrap.hidden = !showNote;
        var ta = noteWrap.querySelector('textarea.baseline-note-input');
        if (ta) {
          if (ta.value !== (r.note || '')) ta.value = r.note || '';
          if (showNote) autoGrow(ta);
        }
      }
    });
    refreshTOC();
    scheduleGroupedRefresh();
  }

  function focusVisibleBaselineNote(qid) {
    var tas = document.querySelectorAll('.question[data-question-id="' + qid + '"] textarea.baseline-note-input');
    for (var i = 0; i < tas.length; i++) {
      if (tas[i].getClientRects().length) {
        tas[i].focus();
        var len = tas[i].value.length;
        try { tas[i].setSelectionRange(len, len); } catch (_) {}
        autoGrow(tas[i]);
        return;
      }
    }
  }

  function buildBaselineReaction(q, layoutPrefix) {
    var r = getBaselineReaction(q.id);
    var box = document.createElement('div');
    box.className = 'baseline-reaction';
    box.dataset.baselineFor = q.id;

    var bar = document.createElement('div');
    bar.className = 'baseline-bar';

    var cue = document.createElement('span');
    cue.className = 'baseline-cue';
    cue.textContent = q.reactionPrompt || 'Alignment (optional — highlight text above to quote)';
    bar.appendChild(cue);

    var controls = document.createElement('div');
    controls.className = 'baseline-controls';

    var toggle = document.createElement('div');
    toggle.className = 'baseline-toggle';
    toggle.setAttribute('role', 'group');
    toggle.setAttribute('aria-label', 'Alignment with ' + (q.title || q.tocLabel || q.id));

    var agreeBtn = document.createElement('button');
    agreeBtn.type = 'button';
    agreeBtn.className = 'baseline-btn baseline-btn-agree' + (r.stance === 'agree' ? ' active' : '');
    agreeBtn.textContent = 'Agree';
    agreeBtn.setAttribute('aria-pressed', r.stance === 'agree' ? 'true' : 'false');
    agreeBtn.addEventListener('click', function () {
      var cur = getBaselineReaction(q.id);
      cur.stance = cur.stance === 'agree' ? null : 'agree';
      syncBaselineReaction(q.id);
    });

    var disagreeBtn = document.createElement('button');
    disagreeBtn.type = 'button';
    disagreeBtn.className = 'baseline-btn baseline-btn-disagree' + (r.stance === 'disagree' ? ' active' : '');
    disagreeBtn.textContent = 'Disagree';
    disagreeBtn.setAttribute('aria-pressed', r.stance === 'disagree' ? 'true' : 'false');
    disagreeBtn.addEventListener('click', function () {
      var cur = getBaselineReaction(q.id);
      var turningOn = cur.stance !== 'disagree';
      cur.stance = turningOn ? 'disagree' : null;
      if (turningOn) cur.noteOpen = true;
      syncBaselineReaction(q.id);
      if (turningOn) focusVisibleBaselineNote(q.id);
    });

    toggle.appendChild(agreeBtn);
    toggle.appendChild(disagreeBtn);
    controls.appendChild(toggle);

    var noteBtn = document.createElement('button');
    noteBtn.type = 'button';
    noteBtn.className = 'baseline-note-btn';
    noteBtn.textContent = 'Add note';
    noteBtn.setAttribute('aria-expanded', 'false');
    noteBtn.addEventListener('click', function () {
      var cur = getBaselineReaction(q.id);
      var isOpen = !!(cur.stance === 'disagree' || (cur.note && cur.note.trim()) || cur.noteOpen);
      if (isOpen && !(cur.note && cur.note.trim()) && cur.stance !== 'disagree') {
        cur.noteOpen = false;
        syncBaselineReaction(q.id);
      } else {
        cur.noteOpen = true;
        syncBaselineReaction(q.id);
        focusVisibleBaselineNote(q.id);
      }
    });
    controls.appendChild(noteBtn);

    bar.appendChild(controls);
    box.appendChild(bar);

    var noteWrap = document.createElement('div');
    noteWrap.className = 'baseline-note-wrap';
    noteWrap.hidden = !(r.stance === 'disagree' || (r.note && r.note.trim()) || r.noteOpen);

    var ta = document.createElement('textarea');
    ta.className = 'baseline-note-input commentary-input';
    ta.rows = 2;
    ta.placeholder = "What's off, missing, or needs clarification? (Highlight any text above to quote it)";
    ta.setAttribute('aria-label', 'Baseline comment for ' + (q.title || q.tocLabel || q.id));
    ta.dataset.baselineQid = q.id;
    ta.dataset.layout = layoutPrefix || '';
    ta.value = r.note || '';
    ta.addEventListener('input', function () {
      var cur = getBaselineReaction(q.id);
      cur.note = ta.value;
      syncBaselineReaction(q.id);
    });
    noteWrap.appendChild(ta);
    box.appendChild(noteWrap);

    return box;
  }

  // Shared floating "Quote in comment" chip for text selections inside respondable display blocks.
  var baselineQuoteChip = null;
  var pendingBaselineQuote = null;

  function hideBaselineQuoteChip() {
    pendingBaselineQuote = null;
    if (baselineQuoteChip) {
      baselineQuoteChip.hidden = true;
      baselineQuoteChip.setAttribute('aria-hidden', 'true');
    }
  }

  function findRespondableBlock(node) {
    var el = node && node.nodeType === 3 ? node.parentElement : node;
    if (!el || typeof el.closest !== 'function') return null;
    if (el.closest('.baseline-reaction')) return null;
    var qWrap = el.closest('.question[data-baseline-respondable="1"]');
    return qWrap || null;
  }

  // On triple-click (paragraph selection), browsers often place range.endContainer at
  // offset 0 of the following sibling (e.g. .baseline-reaction or the next block).
  // Walk back to the actual last node included in the range.
  function effectiveRangeEndNode(range) {
    var node = range.endContainer;
    if (range.endOffset > 0) {
      if (node.nodeType === 1 && node.childNodes && range.endOffset <= node.childNodes.length) {
        return node.childNodes[range.endOffset - 1] || node;
      }
      return node;
    }
    var cur = node;
    while (cur && cur !== range.commonAncestorContainer) {
      if (cur.previousSibling) {
        cur = cur.previousSibling;
        while (cur.lastChild) cur = cur.lastChild;
        return cur;
      }
      cur = cur.parentNode;
    }
    return range.startContainer;
  }

  function updateBaselineQuoteChip() {
    if (!baselineQuoteChip) return;
    var sel = window.getSelection ? window.getSelection() : null;
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      hideBaselineQuoteChip();
      return;
    }
    var raw = String(sel.toString() || '').replace(/\s+/g, ' ').trim();
    if (raw.length < 3) {
      hideBaselineQuoteChip();
      return;
    }
    var range = sel.getRangeAt(0);
    var b1 = findRespondableBlock(range.startContainer);
    var b2 = findRespondableBlock(effectiveRangeEndNode(range));
    if (!b1 || b1 !== b2) {
      hideBaselineQuoteChip();
      return;
    }
    var qid = b1.dataset.questionId;
    if (!qid) { hideBaselineQuoteChip(); return; }

    var rect = range.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) {
      var rects = range.getClientRects();
      rect = rects && rects.length ? rects[0] : null;
    }
    if (!rect || (rect.width === 0 && rect.height === 0)) {
      hideBaselineQuoteChip();
      return;
    }
    var quote = raw.length > 280 ? raw.slice(0, 277).trimEnd() + '…' : raw;
    pendingBaselineQuote = { qid: qid, quote: quote };

    baselineQuoteChip.hidden = false;
    baselineQuoteChip.setAttribute('aria-hidden', 'false');
    var chipW = baselineQuoteChip.offsetWidth || 140;
    var chipH = baselineQuoteChip.offsetHeight || 30;
    var left = Math.max(12, Math.min(window.innerWidth - chipW - 12, rect.left + (rect.width / 2) - (chipW / 2)));
    var top = rect.top - chipH - 8;
    if (top < 12) top = rect.bottom + 8;
    baselineQuoteChip.style.left = Math.round(left) + 'px';
    baselineQuoteChip.style.top = Math.round(top) + 'px';
  }

  function ensureBaselineQuoteChip() {
    if (baselineQuoteChip) return;
    var chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'baseline-quote-chip';
    chip.textContent = 'Quote in comment';
    chip.hidden = true;
    chip.setAttribute('aria-hidden', 'true');
    chip.addEventListener('mousedown', function (e) {
      // Keep the browser selection alive until click fires.
      e.preventDefault();
    });
    chip.addEventListener('click', function () {
      if (!pendingBaselineQuote) return;
      var qid = pendingBaselineQuote.qid;
      var quotedLine = '> "' + pendingBaselineQuote.quote + '"\n';
      var cur = getBaselineReaction(qid);
      var existing = cur.note || '';
      if (existing && !existing.endsWith('\n')) existing += '\n\n';
      else if (existing && !existing.endsWith('\n\n')) existing += '\n';
      cur.note = existing + quotedLine;
      cur.noteOpen = true;
      hideBaselineQuoteChip();
      try { if (window.getSelection) window.getSelection().removeAllRanges(); } catch (_) {}
      syncBaselineReaction(qid);
      focusVisibleBaselineNote(qid);
    });
    document.body.appendChild(chip);
    baselineQuoteChip = chip;

    var quoteMouseDown = false;
    var selChangeTimer = null;
    function scheduleQuoteChipUpdate(delay) {
      if (selChangeTimer) clearTimeout(selChangeTimer);
      selChangeTimer = setTimeout(function () {
        selChangeTimer = null;
        if (!quoteMouseDown) updateBaselineQuoteChip();
      }, delay || 0);
    }

    document.addEventListener('mousedown', function (e) {
      if (e.target === baselineQuoteChip) return;
      quoteMouseDown = true;
      hideBaselineQuoteChip();
    });
    document.addEventListener('mouseup', function (e) {
      quoteMouseDown = false;
      if (e.target === baselineQuoteChip) return;
      scheduleQuoteChipUpdate(10);
    });
    document.addEventListener('dblclick', function (e) {
      if (e.target === baselineQuoteChip) return;
      scheduleQuoteChipUpdate(20);
    });
    document.addEventListener('selectionchange', function () {
      if (quoteMouseDown) return;
      scheduleQuoteChipUpdate(40);
    });
    document.addEventListener('keyup', function (e) {
      if (e.key === 'Escape') { hideBaselineQuoteChip(); return; }
      if (e.shiftKey || e.key === 'Shift') scheduleQuoteChipUpdate(10);
    });
    window.addEventListener('scroll', hideBaselineQuoteChip, true);
    window.addEventListener('resize', hideBaselineQuoteChip);
  }

  // ── Commentary (auto-attached to non-open-ended questions) ──
  function shouldAddCommentary(q) {
    if (q.type === 'text' || q.type === 'textarea' || isDisplayType(q.type)) return false;
    if (q.commentary === false) return false;
    if (SPEC && SPEC.commentary === false && q.commentary !== true) return false;
    return true;
  }

  function buildCommentary(q, layoutPrefix) {
    var ckey = q.id + '_commentary';
    var wrap = document.createElement('div');
    wrap.className = 'commentary';

    var ta = document.createElement('textarea');
    ta.className = 'commentary-input';
    ta.rows = 1;
    ta.placeholder = q.commentaryPlaceholder || (SPEC && SPEC.commentaryPlaceholder) || 'Add commentary (optional)';
    // No character cap: commentary is the highest-signal field in the export, and
    // a cap tells the respondent to say less exactly where saying more helps.
    ta.dataset.qid = ckey;
    ta.dataset.layout = layoutPrefix || '';
    ta.value = state[ckey] || '';
    autoGrow(ta);
    ta.addEventListener('input', function () {
      state[ckey] = ta.value;
      document.querySelectorAll('textarea[data-qid="' + ckey + '"]').forEach(function (t) {
        if (t !== ta) {
          t.value = ta.value;
          autoGrow(t);
        }
      });
      autoGrow(ta);
    });
    wrap.appendChild(ta);
    return wrap;
  }

  function autoGrow(ta) {
    // A hidden copy (the other layout, or an inactive wizard step) has no layout box,
    // so measuring it would collapse it to the minimum height and clip the answer.
    // Skip it; regrowVisible() re-measures it once it is shown.
    if (!ta.getClientRects().length) return;
    ta.style.height = 'auto';
    ta.style.height = (ta.scrollHeight ? ta.scrollHeight : 28) + 'px';
  }

  function regrowVisible(root) {
    if (!root) return;
    root.querySelectorAll('textarea.other-input, textarea.commentary-input, textarea.baseline-note-input').forEach(autoGrow);
  }

  // Factual questions get an explicit "Not sure" escape hatch, because a user can
  // genuinely not know the answer and a forced guess becomes a false constraint.
  // Judgment questions do not: the user does have a preference, and an escape hatch
  // there invites satisficing (Krosnick et al. 2002). Authors declare intent via
  // q.kind; the renderer applies the rule so nobody has to remember it.
  function resolveOptions(q) {
    var opts = withOther(q, (q.options || []).slice());
    if (q.kind !== 'factual') return opts;
    var hasEscape = opts.some(function (o) { return o.unsure; });
    if (!hasEscape) opts.push({ value: 'not_sure', label: 'Not sure', unsure: true });
    return opts;
  }

  // ── "Other — none of these fit" ──
  // Every closed question gets a way out of its own options. Respondents
  // repeatedly describe, in notes, answers the options never offered ("fix it in
  // place before reverting"); a first-class Other turns those into answers instead
  // of annotations on the nearest wrong box. Opt out with "other": false.
  var OTHER_VALUE = '__other__';

  function otherEnabled(q) {
    if (q.type !== 'radio' && q.type !== 'checkbox' && q.type !== 'segmented') return false;
    if (q.other === false) return false;
    if (SPEC && SPEC.other === false && q.other !== true) return false;
    // A spec that already offers its own "Other" keeps it, and gets no second one.
    return !(q.options || []).some(function (o) {
      return o && (o.other === true || String(o.value).toLowerCase() === 'other');
    });
  }

  function withOther(q, opts) {
    if (!otherEnabled(q)) return opts;
    // Type-aware default: on a multi-select, "none of these fit" would contradict
    // the options the respondent did tick; on a pill row, a long label wraps.
    var fallback = q.type === 'checkbox' ? 'Something else'
      : q.type === 'segmented' ? 'Other' : 'Other — none of these fit';
    var other = {
      value: OTHER_VALUE,
      label: q.otherLabel || (SPEC && SPEC.otherLabel) || fallback,
      isOther: true
    };
    // Substantive options, then Other, then any "Not sure" escape hatch.
    var firstUnsure = -1;
    opts.forEach(function (o, i) { if (firstUnsure === -1 && o.unsure) firstUnsure = i; });
    if (firstUnsure === -1) opts.push(other); else opts.splice(firstUnsure, 0, other);
    return opts;
  }

  function isOtherSelected(q) {
    var v = state[q.id];
    return Array.isArray(v) ? v.indexOf(OTHER_VALUE) !== -1 : v === OTHER_VALUE;
  }

  function otherAnswer(q) {
    var text = (state[q.id + '__other'] || '').trim();
    return text ? 'Other: ' + text : 'Other (no details given)';
  }

  function buildOtherField(q, layoutPrefix) {
    var key = q.id + '__other';
    var wrap = document.createElement('div');
    wrap.className = 'other-field' + (isOtherSelected(q) ? ' visible' : '');
    wrap.dataset.otherFor = q.id;
    var ta = document.createElement('textarea');
    ta.className = 'other-input';
    ta.rows = 2;
    ta.id = 'if-other-' + layoutPrefix + '-' + q.id;
    ta.placeholder = q.type === 'checkbox' ? 'What else applies, and why?' : 'What would you choose instead, and why?';
    ta.setAttribute('aria-label', 'Your own answer: ' + (q.label || q.id));
    ta.dataset.qid = key;
    ta.value = state[key] || '';
    ta.addEventListener('input', function () {
      state[key] = ta.value;
      document.querySelectorAll('textarea[data-qid="' + key + '"]').forEach(function (t) {
        if (t !== ta) { t.value = ta.value; autoGrow(t); }
      });
      autoGrow(ta);
    });
    wrap.appendChild(ta);
    return wrap;
  }

  function syncOtherField(q) {
    var show = isOtherSelected(q);
    document.querySelectorAll('.other-field[data-other-for="' + q.id + '"]').forEach(function (el) {
      el.classList.toggle('visible', show);
      if (show) el.querySelectorAll('textarea').forEach(autoGrow);
    });
  }

  // ── Recommendation ──
  var CONFIDENCE_LABELS = { high: 'High confidence', medium: 'Medium confidence', low: 'Low confidence' };

  function recommendedValues(q) {
    var r = q.recommendation;
    if (!r || r.value === undefined || r.value === null) return [];
    return (Array.isArray(r.value) ? r.value : [r.value]).map(String);
  }

  function optionLabel(q, value) {
    var o = (q.options || []).find(function (oo) { return String(oo.value) === String(value); });
    return o ? o.label : String(value);
  }

  function recommendationBadge(q, opt) {
    if (!q.recommendation || recommendedValues(q).indexOf(String(opt.value)) === -1) return null;
    var c = CONFIDENCE_LABELS[q.recommendation.confidence];
    return 'Recommended' + (c ? ' · ' + c.toLowerCase() : '');
  }

  function buildRadioGroup(q, layoutPrefix) {
    var opts = resolveOptions(q);
    var hasBranches = opts.some(function (o) { return o.branch; });
    var group = document.createElement('div');
    group.className = 'radio-group';
    group.setAttribute('role', 'radiogroup');

    opts.forEach(function (opt) {
      var item = document.createElement('label');
      item.className = 'choice-item' + (opt.unsure ? ' unsure' : '');

      var input = document.createElement('input');
      input.type = 'radio';
      input.name = layoutPrefix + '-' + q.id;
      input.value = opt.value;
      // No pre-selection: a waved-through guess is indistinguishable from an
      // endorsed answer in the export, which defeats the point of asking (R1).
      // The agent's hypothesis is surfaced as a badge/inferenceBox instead.
      input.checked = state[q.id] != null && state[q.id] === opt.value;
      input.dataset.qid = q.id;
      input.addEventListener('change', function () {
        if (!input.checked) return;
        state[q.id] = input.value;
        clearSkip(q.id);
        document.querySelectorAll('input[type="radio"][data-qid="' + q.id + '"]').forEach(function (r) {
          r.checked = (r.value === input.value);
        });
        if (q.conditional) {
          var matchOpt = opts.find(function (o) { return o.value === input.value; });
          var show = !!(matchOpt && matchOpt.reveals);
          document.querySelectorAll('[data-cond-for="' + q.conditional.id + '"]').forEach(function (c) {
            c.classList.toggle('visible', show);
          });
        }
        if (hasBranches) {
          document.querySelectorAll('.branch-conditional[data-branch-for^="' + q.id + '__"]').forEach(function (bc) {
            bc.classList.toggle('visible', bc.dataset.branchFor === q.id + '__' + input.value);
          });
        }
        syncOtherField(q);
      });
      item.appendChild(input);

      var dot = document.createElement('span');
      dot.className = 'choice-dot';
      item.appendChild(dot);

      item.appendChild(buildChoiceText(opt, recommendationBadge(q, opt)));
      group.appendChild(item);
    });

    if (!hasBranches) return group;

    var wrap = document.createElement('div');
    wrap.appendChild(group);
    opts.forEach(function (opt) {
      if (!opt.branch) return;
      initStateFromQuestion(opt.branch);
      var bc = document.createElement('div');
      bc.className = 'branch-conditional';
      bc.dataset.branchFor = q.id + '__' + opt.value;
      if (state[q.id] === opt.value) bc.classList.add('visible');
      bc.appendChild(buildQuestion(opt.branch, layoutPrefix));
      wrap.appendChild(bc);
    });
    return wrap;
  }

  function buildCheckboxGroup(q, layoutPrefix) {
    if (q.decidedForYou) return buildDecidedForYouGroup(q, layoutPrefix);
    var group = document.createElement('div');
    group.className = 'checkbox-group';
    withOther(q, (q.options || []).slice()).forEach(function (opt) {
      var item = document.createElement('label');
      item.className = 'choice-item' + (opt.unsure ? ' unsure' : '');

      var input = document.createElement('input');
      input.type = 'checkbox';
      input.name = layoutPrefix + '-' + q.id;
      input.value = opt.value;
      input.checked = (checkboxSets[q.id] || new Set()).has(opt.value);
      input.dataset.qid = q.id;
      input.addEventListener('change', function () {
        clearSkip(q.id);
        // Sync the matching value across layouts
        document.querySelectorAll('input[type="checkbox"][data-qid="' + q.id + '"][value="' + input.value + '"]').forEach(function (c) {
          c.checked = input.checked;
        });
        // Recompute set from any one layout
        var set = new Set();
        document.querySelectorAll('input[type="checkbox"][data-qid="' + q.id + '"][name="w-' + q.id + '"]:checked').forEach(function (c) {
          set.add(c.value);
        });
        // If wizard layout absent (single section), fall back to grouped
        if (!set.size) {
          document.querySelectorAll('input[type="checkbox"][data-qid="' + q.id + '"]:checked').forEach(function (c) {
            set.add(c.value);
          });
        }
        checkboxSets[q.id] = set;
        state[q.id] = Array.from(set);
        syncOtherField(q);
      });
      item.appendChild(input);

      var check = document.createElement('span');
      check.className = 'choice-check';
      item.appendChild(check);

      item.appendChild(buildChoiceText(opt, recommendationBadge(q, opt)));
      group.appendChild(item);
    });
    return group;
  }

  // Explicit Stand / Revisit toggle list for decidedForYou questions. Eliminates
  // the inverted checkbox trap where ticking meant "revisit" instead of "approve".
  function syncDecidedForYou(q) {
    var set = checkboxSets[q.id] || new Set();
    var opts = q.options || [];
    var total = opts.length;
    var revisitCount = opts.filter(function (o) { return set.has(o.value); }).length;
    var standCount = total - revisitCount;
    var summaryText = standCount + ' stand · ' + revisitCount + ' to revisit';

    document.querySelectorAll('.decided-summary[data-qid="' + q.id + '"]').forEach(function (el) {
      el.textContent = summaryText;
    });
    document.querySelectorAll('.decided-item[data-qid="' + q.id + '"]').forEach(function (row) {
      var isRevisit = set.has(row.dataset.value);
      row.classList.toggle('is-revisit', isRevisit);
      var standBtn = row.querySelector('.decided-btn-stand');
      var revisitBtn = row.querySelector('.decided-btn-revisit');
      if (standBtn) {
        standBtn.classList.toggle('active', !isRevisit);
        standBtn.setAttribute('aria-pressed', String(!isRevisit));
      }
      if (revisitBtn) {
        revisitBtn.classList.toggle('active', isRevisit);
        revisitBtn.setAttribute('aria-pressed', String(isRevisit));
      }
    });
    document.querySelectorAll('input[type="checkbox"][data-qid="' + q.id + '"][value="' + OTHER_VALUE + '"]').forEach(function (c) {
      c.checked = set.has(OTHER_VALUE);
    });
    syncOtherField(q);
    refreshTOC();
  }

  function buildDecidedForYouGroup(q, layoutPrefix) {
    var group = document.createElement('div');
    group.className = 'decided-group';
    group.dataset.qid = q.id;

    var opts = q.options || [];
    var set = checkboxSets[q.id] || new Set();

    var header = document.createElement('div');
    header.className = 'decided-header';
    var summary = document.createElement('span');
    summary.className = 'decided-summary';
    summary.dataset.qid = q.id;
    summary.setAttribute('aria-live', 'polite');
    var initRevisit = opts.filter(function (o) { return set.has(o.value); }).length;
    summary.textContent = (opts.length - initRevisit) + ' stand · ' + initRevisit + ' to revisit';
    header.appendChild(summary);
    var cue = document.createElement('span');
    cue.className = 'decided-cue';
    cue.textContent = 'Default is Stands — switch any item to Revisit to reopen it.';
    header.appendChild(cue);
    group.appendChild(header);

    opts.forEach(function (opt) {
      var isRevisit = set.has(opt.value);
      var row = document.createElement('div');
      row.className = 'decided-item' + (isRevisit ? ' is-revisit' : '');
      row.dataset.qid = q.id;
      row.dataset.value = opt.value;

      row.appendChild(buildChoiceText(opt, recommendationBadge(q, opt)));

      var toggle = document.createElement('div');
      toggle.className = 'decided-toggle';
      toggle.setAttribute('role', 'group');
      toggle.setAttribute('aria-label', 'Decision for ' + opt.label);

      function makeBtn(action, label, active) {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'decided-btn decided-btn-' + action + (active ? ' active' : '');
        btn.dataset.qid = q.id;
        btn.dataset.value = opt.value;
        btn.dataset.action = action;
        btn.setAttribute('aria-pressed', String(active));
        btn.textContent = label;
        btn.addEventListener('click', function () {
          clearSkip(q.id);
          var cur = checkboxSets[q.id] || new Set();
          if (action === 'revisit') cur.add(opt.value);
          else cur.delete(opt.value);
          checkboxSets[q.id] = cur;
          state[q.id] = Array.from(cur);
          syncDecidedForYou(q);
        });
        return btn;
      }

      toggle.appendChild(makeBtn('stand', 'Stands', !isRevisit));
      toggle.appendChild(makeBtn('revisit', 'Revisit', isRevisit));
      row.appendChild(toggle);
      group.appendChild(row);
    });

    if (otherEnabled(q)) {
      var otherItem = document.createElement('label');
      otherItem.className = 'choice-item decided-other';

      var input = document.createElement('input');
      input.type = 'checkbox';
      input.name = layoutPrefix + '-' + q.id;
      input.value = OTHER_VALUE;
      input.checked = set.has(OTHER_VALUE);
      input.dataset.qid = q.id;
      input.addEventListener('change', function () {
        clearSkip(q.id);
        var cur = checkboxSets[q.id] || new Set();
        if (input.checked) cur.add(OTHER_VALUE);
        else cur.delete(OTHER_VALUE);
        checkboxSets[q.id] = cur;
        state[q.id] = Array.from(cur);
        syncDecidedForYou(q);
      });
      otherItem.appendChild(input);

      var check = document.createElement('span');
      check.className = 'choice-check';
      otherItem.appendChild(check);

      otherItem.appendChild(buildChoiceText({
        value: OTHER_VALUE,
        label: q.otherLabel || SPEC.otherLabel || 'Flag something else to revisit'
      }, null));
      group.appendChild(otherItem);
    }

    return group;
  }

  // autoBadge (the recommendation badge) yields to a badge the author wrote.
  function buildChoiceText(opt, autoBadge) {
    var text = document.createElement('div');
    text.className = 'choice-text';
    var strong = document.createElement('strong');
    strong.textContent = opt.label;
    text.appendChild(strong);
    if (opt.description) {
      var span = document.createElement('span');
      span.textContent = opt.description;
      text.appendChild(span);
    }
    var badgeText = opt.badge || autoBadge;
    if (badgeText) {
      var badge = document.createElement('div');
      badge.className = 'badge-inferred';
      badge.textContent = badgeText;
      text.appendChild(badge);
    }
    return text;
  }

  // Open answers are uncapped. A spec may still impose a limit, but only together
  // with maxLengthReason, which is shown to the respondent: an unexplained counter
  // reads as "say less" and costs the detail the agent most needs.
  function buildTextarea(q, layoutPrefix) {
    var wrap = document.createElement('div');
    var ta = document.createElement('textarea');
    var limit = (q.maxLength && q.maxLengthReason) ? Number(q.maxLength) : 0;
    if (limit) ta.maxLength = limit;
    ta.id = 'if-input-' + layoutPrefix + '-' + q.id;
    ta.placeholder = q.placeholder || '';
    ta.dataset.qid = q.id;
    ta.dataset.layout = layoutPrefix || '';
    ta.value = state[q.id] || '';
    var counter = null;
    var count = null;
    if (limit) {
      counter = document.createElement('div');
      counter.className = 'char-counter';
      var reason = document.createElement('span');
      reason.className = 'char-limit-reason';
      reason.textContent = q.maxLengthReason;
      counter.appendChild(reason);
      count = document.createElement('span');
      count.className = 'char-count';
      count.textContent = ta.value.length + ' / ' + limit;
      counter.appendChild(count);
    }
    ta.addEventListener('input', function () {
      state[q.id] = ta.value;
      // Sync sibling textareas
      document.querySelectorAll('textarea[data-qid="' + q.id + '"]').forEach(function (t) {
        if (t !== ta) t.value = ta.value;
      });
      if (counter) {
        var n = ta.value.length;
        count.textContent = n + ' / ' + limit;
        counter.className = 'char-counter' + (n > limit * 0.85 ? ' near' : '');
      }
    });
    wrap.appendChild(ta);
    if (counter) wrap.appendChild(counter);
    return wrap;
  }

  function buildTextInput(q, layoutPrefix) {
    var inp = document.createElement('input');
    inp.type = 'text';
    inp.id = 'if-input-' + layoutPrefix + '-' + q.id;
    inp.placeholder = q.placeholder || '';
    inp.dataset.qid = q.id;
    inp.dataset.layout = layoutPrefix || '';
    inp.value = state[q.id] || '';
    inp.addEventListener('input', function () {
      state[q.id] = inp.value;
      document.querySelectorAll('input[type="text"][data-qid="' + q.id + '"]').forEach(function (t) {
        if (t !== inp) t.value = inp.value;
      });
    });
    return inp;
  }

  // Scale implements the APG rating-radio-group pattern: role=radiogroup on the
  // container, role=radio + aria-checked per point, roving tabindex, and arrow-key
  // navigation. Plain <button>s pass axe individually but do not announce as a
  // single-choice group, so screen-reader users cannot tell how many points exist
  // or which is selected.
  //
  // q.labels (one string per point) renders a fully labeled scale, which yields
  // higher reliability than endpoint-only anchors. q.anchors stays supported.
  function buildScale(q, layoutPrefix) {
    var wrap = document.createElement('div');
    var points = Array.isArray(q.labels) && q.labels.length ? q.labels.length : (q.points || 5);
    var labeled = Array.isArray(q.labels) && q.labels.length === points;

    var row = document.createElement('div');
    row.className = 'scale-row' + (labeled ? ' scale-row-labeled' : '');
    row.setAttribute('role', 'radiogroup');
    if (q.label) row.setAttribute('aria-label', q.label);

    function select(n) {
      state[q.id] = n;
      clearSkip(q.id);
      document.querySelectorAll('.scale-btn[data-qid="' + q.id + '"]').forEach(function (b) {
        var on = parseInt(b.dataset.scaleVal, 10) === n;
        b.classList.toggle('active', on);
        b.setAttribute('aria-checked', on ? 'true' : 'false');
        b.tabIndex = on ? 0 : -1;
      });
      refreshTOC();
    }

    for (var i = 1; i <= points; i++) {
      (function (n) {
        var isOn = state[q.id] === n;
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'scale-btn' + (isOn ? ' active' : '');
        btn.setAttribute('role', 'radio');
        btn.setAttribute('aria-checked', isOn ? 'true' : 'false');
        // Roving tabindex: with nothing selected the first point is the tab stop.
        btn.tabIndex = isOn || (state[q.id] == null && n === 1) ? 0 : -1;
        btn.dataset.qid = q.id;
        btn.dataset.scaleVal = n;

        if (labeled) {
          var num = document.createElement('span');
          num.className = 'scale-btn-num';
          num.textContent = n;
          btn.appendChild(num);
          var txt = document.createElement('span');
          txt.className = 'scale-btn-label';
          txt.textContent = q.labels[n - 1];
          btn.appendChild(txt);
          btn.setAttribute('aria-label', n + ' — ' + q.labels[n - 1]);
        } else {
          btn.textContent = n;
        }

        btn.addEventListener('click', function () { select(n); });
        btn.addEventListener('keydown', function (e) {
          var delta = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1
                    : e.key === 'ArrowLeft'  || e.key === 'ArrowUp'   ? -1 : 0;
          if (!delta) return;
          e.preventDefault();
          var next = n + delta;
          if (next < 1) next = points;
          if (next > points) next = 1;
          select(next);
          var sel = row.querySelector('.scale-btn[data-scale-val="' + next + '"]');
          if (sel) sel.focus();
        });
        row.appendChild(btn);
      })(i);
    }
    wrap.appendChild(row);

    if (!labeled && q.anchors && q.anchors.length === 2) {
      var labels = document.createElement('div');
      labels.className = 'scale-labels';
      var left = document.createElement('span'); left.textContent = q.anchors[0];
      var right = document.createElement('span'); right.textContent = q.anchors[1];
      labels.appendChild(left); labels.appendChild(right);
      wrap.appendChild(labels);
    }
    return wrap;
  }

  // ── Narrative Card ──
  function buildNarrativeCard(q) {
    var card = document.createElement('div');
    card.className = 'narrative-card';
    card.setAttribute('aria-label', q.title || 'Note');
    if (q.icon) {
      var icon = document.createElement('div');
      icon.className = 'narrative-card-icon';
      icon.setAttribute('aria-hidden', 'true');
      icon.textContent = q.icon;
      card.appendChild(icon);
    }
    if (q.title) {
      var title = document.createElement('div');
      title.className = 'narrative-card-title';
      title.textContent = q.title;
      card.appendChild(title);
    }
    if (q.body) {
      var body = document.createElement('div');
      body.className = 'narrative-card-body';
      body.textContent = q.body;
      card.appendChild(body);
    }
    return card;
  }

  // ── Embedded Media ──
  function buildEmbeddedMedia(q) {
    var fig = document.createElement('figure');
    fig.className = 'embedded-media';
    var src = q.src || '';
    var isVideo = q.mediaType === 'video' || /\.(mp4|webm|ogg)(\?|$)/i.test(src);
    if (src) {
      if (isVideo) {
        var vid = document.createElement('video');
        vid.className = 'embedded-media-asset';
        vid.src = src;
        vid.controls = true;
        vid.setAttribute('aria-label', q.alt || q.caption || 'Video');
        fig.appendChild(vid);
      } else {
        var img = document.createElement('img');
        img.className = 'embedded-media-asset';
        img.src = src;
        img.alt = q.alt || '';
        img.addEventListener('error', function () {
          img.style.display = 'none';
          var ph = document.createElement('div');
          ph.className = 'embedded-media-placeholder';
          ph.textContent = 'Media unavailable';
          fig.insertBefore(ph, img.nextSibling);
        });
        fig.appendChild(img);
      }
    }
    if (q.caption) {
      var cap = document.createElement('figcaption');
      cap.className = 'embedded-media-caption';
      cap.textContent = q.caption;
      fig.appendChild(cap);
    }
    return fig;
  }

  // ── Table (non-input scorecard / structured comparison) ──
  function buildTable(q) {
    var fig = document.createElement('figure');
    fig.className = 'data-table-block';
    if (q.title) {
      var title = document.createElement('div');
      title.className = 'data-table-title';
      title.textContent = q.title;
      fig.appendChild(title);
    }
    if (q.lead) {
      var lead = document.createElement('div');
      lead.className = 'data-table-lead';
      lead.textContent = q.lead;
      fig.appendChild(lead);
    }
    var cols = Array.isArray(q.columns) ? q.columns : [];
    var rows = Array.isArray(q.rows) ? q.rows : [];
    var scroll = document.createElement('div');
    scroll.className = 'data-table-scroll';
    scroll.tabIndex = 0;
    scroll.setAttribute('role', 'region');
    scroll.setAttribute('aria-label', q.title || q.caption || 'Data table');

    var tbl = document.createElement('table');
    tbl.className = 'data-table';

    if (cols.length) {
      var thead = document.createElement('thead');
      var tr = document.createElement('tr');
      cols.forEach(function (col) {
        var c = (col && typeof col === 'object') ? col : { label: String(col == null ? '' : col) };
        var th = document.createElement('th');
        th.scope = 'col';
        th.textContent = c.label || '';
        if (c.align === 'center' || c.align === 'right') th.classList.add('align-' + c.align);
        if (c.highlight) th.classList.add('is-highlight');
        tr.appendChild(th);
      });
      thead.appendChild(tr);
      tbl.appendChild(thead);
    }

    var tbody = document.createElement('tbody');
    rows.forEach(function (row) {
      var isObj = row && typeof row === 'object' && !Array.isArray(row);
      var cells = isObj ? (Array.isArray(row.cells) ? row.cells : []) : (Array.isArray(row) ? row : []);
      var tr = document.createElement('tr');
      if (isObj && row.highlight) tr.classList.add('is-highlight');
      cells.forEach(function (cell, idx) {
        var col = cols[idx];
        var colObj = (col && typeof col === 'object') ? col : {};
        var td = document.createElement(idx === 0 ? 'th' : 'td');
        if (idx === 0) td.scope = 'row';
        if (colObj.align === 'center' || colObj.align === 'right') td.classList.add('align-' + colObj.align);
        if (colObj.highlight) td.classList.add('is-highlight');

        if (cell && typeof cell === 'object') {
          var txt = document.createElement('span');
          txt.textContent = cell.text != null ? String(cell.text) : '';
          td.appendChild(txt);
          if (cell.badge) {
            var badge = document.createElement('span');
            badge.className = 'data-table-badge' + (cell.tone ? ' tone-' + cell.tone : '');
            badge.textContent = String(cell.badge);
            td.appendChild(badge);
          }
          if (cell.tone) td.classList.add('tone-' + cell.tone);
        } else {
          td.textContent = cell != null ? String(cell) : '';
        }
        tr.appendChild(td);
      });
      tbody.appendChild(tr);
    });
    tbl.appendChild(tbody);
    scroll.appendChild(tbl);
    fig.appendChild(scroll);

    var tblFoot = q.footnote || q.caption;
    if (tblFoot) {
      var cap = document.createElement('figcaption');
      cap.className = 'data-table-caption';
      cap.textContent = tblFoot;
      fig.appendChild(cap);
    }
    return fig;
  }

  // ── Comparison Cards (non-input multi-column comparison) ──
  function buildComparisonCards(q) {
    var wrap = document.createElement('div');
    wrap.className = 'comparison-block';
    wrap.setAttribute('role', 'region');
    wrap.setAttribute('aria-label', q.title || q.lead || q.caption || 'Comparison');

    if (q.title || q.lead) {
      var cHead = document.createElement('div');
      cHead.className = 'comparison-header';
      if (q.title) {
        var title = document.createElement('div');
        title.className = 'comparison-title';
        title.textContent = q.title;
        cHead.appendChild(title);
      }
      if (q.lead) {
        var lead = document.createElement('div');
        lead.className = 'comparison-lead';
        lead.textContent = q.lead;
        cHead.appendChild(lead);
      }
      wrap.appendChild(cHead);
    }

    var grid = document.createElement('div');
    grid.className = 'comparison-grid';
    var cards = Array.isArray(q.cards) ? q.cards : [];
    cards.forEach(function (card) {
      if (!card || typeof card !== 'object') return;
      var el = document.createElement('div');
      el.className = 'comparison-card' + (card.highlight ? ' is-highlighted' : '');

      var head = document.createElement('div');
      head.className = 'comparison-card-head';
      var hTitle = document.createElement('div');
      hTitle.className = 'comparison-card-title';
      hTitle.textContent = card.title || '';
      head.appendChild(hTitle);
      if (card.badge) {
        var badge = document.createElement('span');
        badge.className = 'comparison-card-badge';
        badge.textContent = card.badge;
        head.appendChild(badge);
      }
      el.appendChild(head);

      if (card.body) {
        var body = document.createElement('p');
        body.className = 'comparison-card-body';
        body.textContent = card.body;
        el.appendChild(body);
      }

      if (Array.isArray(card.items) && card.items.length) {
        var ul = document.createElement('ul');
        ul.className = 'comparison-card-list';
        card.items.forEach(function (item) {
          var li = document.createElement('li');
          if (item && typeof item === 'object' && ('label' in item || 'value' in item)) {
            li.className = 'is-kv';
            if (item.label) {
              var k = document.createElement('span');
              k.className = 'comparison-kv-label';
              k.textContent = String(item.label);
              li.appendChild(k);
            }
            var v = document.createElement('span');
            v.className = 'comparison-kv-value';
            v.textContent = item.value != null ? String(item.value) : '';
            li.appendChild(v);
          } else {
            li.textContent = item != null ? String(item) : '';
          }
          ul.appendChild(li);
        });
        el.appendChild(ul);
      }
      grid.appendChild(el);
    });
    wrap.appendChild(grid);

    var cmpFoot = q.footnote || q.caption;
    if (cmpFoot) {
      var cap = document.createElement('div');
      cap.className = 'comparison-caption';
      cap.textContent = cmpFoot;
      wrap.appendChild(cap);
    }
    return wrap;
  }

  // ── File Upload ──
  function buildFileUpload(q, layoutPrefix) {
    var maxKb = q.maxSizeKb != null ? Number(q.maxSizeKb) : 2048;
    var wrap = document.createElement('div');

    var hiddenInput = document.createElement('input');
    hiddenInput.type = 'file';
    hiddenInput.accept = q.accept || '';
    hiddenInput.style.display = 'none';
    hiddenInput.dataset.qid = q.id;
    hiddenInput.dataset.layout = layoutPrefix || '';

    var zone = document.createElement('div');
    zone.className = 'file-upload-zone';
    zone.setAttribute('role', 'button');
    zone.setAttribute('tabindex', '0');
    zone.setAttribute('aria-label', (q.label || 'Upload file') + '. Drop a file here or press Enter to browse.');

    var icon = document.createElement('div');
    icon.className = 'file-upload-icon';
    icon.setAttribute('aria-hidden', 'true');

    var prompt = document.createElement('p');
    prompt.className = 'file-upload-prompt';
    prompt.innerHTML = 'Drop a file here or <strong>click to browse</strong>';

    var limit = document.createElement('p');
    limit.className = 'file-upload-limit';
    limit.textContent = 'Max ' + (maxKb >= 1024 ? (maxKb / 1024).toFixed(0) + ' MB' : maxKb + ' KB');
    if (q.accept) limit.textContent += ' · ' + q.accept;

    zone.appendChild(icon);
    zone.appendChild(prompt);
    zone.appendChild(limit);

    var preview = document.createElement('div');
    preview.className = 'file-upload-preview';

    var filename = document.createElement('span');
    filename.className = 'file-upload-filename';

    var size = document.createElement('span');
    size.className = 'file-upload-size';

    var clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.className = 'file-upload-clear';
    clearBtn.setAttribute('aria-label', 'Remove file');
    clearBtn.textContent = '✕';

    preview.appendChild(filename);
    preview.appendChild(size);
    preview.appendChild(clearBtn);

    var errorEl = document.createElement('div');
    errorEl.className = 'file-upload-error';
    errorEl.setAttribute('role', 'alert');

    function formatBytes(bytes) {
      if (bytes < 1024) return bytes + ' B';
      if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
      return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
    }

    function syncFileDisplay(dataUrl, fname, fsize) {
      document.querySelectorAll('[data-file-qid="' + q.id + '"]').forEach(function (p) {
        var fn = p.querySelector('.file-upload-filename');
        var fs = p.querySelector('.file-upload-size');
        if (fn) fn.textContent = fname || '';
        if (fs) fs.textContent = fsize || '';
        p.classList.toggle('has-file', !!dataUrl);
      });
    }

    function applyFile(file) {
      errorEl.textContent = '';
      if (file.size > maxKb * 1024) {
        errorEl.textContent = 'File too large (' + formatBytes(file.size) + '). Max is ' + (maxKb >= 1024 ? (maxKb / 1024).toFixed(0) + ' MB' : maxKb + ' KB') + '.';
        return;
      }
      var reader = new FileReader();
      reader.onload = function () {
        var dataUrl = reader.result;
        var meta = '[' + file.name + ' | ' + file.type + ' | ' + formatBytes(file.size) + ']';
        state[q.id] = meta + '\n' + dataUrl;
        syncFileDisplay(dataUrl, file.name, formatBytes(file.size));
      };
      reader.readAsDataURL(file);
    }

    function clearFile() {
      state[q.id] = '';
      hiddenInput.value = '';
      syncFileDisplay('', '', '');
      errorEl.textContent = '';
    }

    zone.addEventListener('click', function () { hiddenInput.click(); });
    zone.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); hiddenInput.click(); }
    });
    zone.addEventListener('dragover', function (e) { e.preventDefault(); zone.classList.add('drag-active'); });
    zone.addEventListener('dragleave', function () { zone.classList.remove('drag-active'); });
    zone.addEventListener('drop', function (e) {
      e.preventDefault(); zone.classList.remove('drag-active');
      if (e.dataTransfer.files.length) applyFile(e.dataTransfer.files[0]);
    });

    hiddenInput.addEventListener('change', function () {
      if (hiddenInput.files.length) applyFile(hiddenInput.files[0]);
    });

    clearBtn.addEventListener('click', function (e) { e.stopPropagation(); clearFile(); });

    preview.setAttribute('data-file-qid', q.id);

    // Restore state if already set (grouped view rebuild)
    if (state[q.id]) {
      var parts = state[q.id].split('\n');
      var metaMatch = parts[0] ? parts[0].match(/^\[(.+) \| .+ \| (.+)\]$/) : null;
      if (metaMatch) {
        syncFileDisplay(parts[1], metaMatch[1], metaMatch[2]);
      }
    }

    wrap.appendChild(hiddenInput);
    wrap.appendChild(zone);
    wrap.appendChild(preview);
    wrap.appendChild(errorEl);
    return wrap;
  }

  // ── Segmented ──
  function buildSegmented(q, layoutPrefix) {
    var opts = withOther(q, (q.options || []).slice());
    var grp = document.createElement('div');
    grp.className = 'segmented-group';
    grp.setAttribute('role', 'group');
    grp.setAttribute('aria-label', q.label || 'Options');

    opts.forEach(function (opt) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'segmented-btn' + (state[q.id] === opt.value ? ' active' : '');
      btn.textContent = opt.label;
      btn.dataset.value = opt.value;
      btn.dataset.qid = q.id;
      btn.dataset.layout = layoutPrefix || '';
      btn.setAttribute('aria-pressed', state[q.id] === opt.value ? 'true' : 'false');
      btn.addEventListener('click', function () {
        state[q.id] = opt.value;
        clearSkip(q.id);
        document.querySelectorAll('.segmented-btn[data-qid="' + q.id + '"]').forEach(function (b) {
          var active = b.dataset.value === opt.value;
          b.classList.toggle('active', active);
          b.setAttribute('aria-pressed', active ? 'true' : 'false');
        });
        syncOtherField(q);
      });
      grp.appendChild(btn);
    });

    return grp;
  }

  // ── Slider ──
  function buildSlider(q, layoutPrefix) {
    var min  = q.min  != null ? Number(q.min)  : 0;
    var max  = q.max  != null ? Number(q.max)  : 100;
    var step = q.step != null ? Number(q.step) : 1;
    var val  = state[q.id] != null ? Number(state[q.id]) : min;

    var wrap = document.createElement('div');
    wrap.className = 'slider-wrap';

    var input = document.createElement('input');
    input.type = 'range';
    input.className = 'slider-input';
    input.min = String(min);
    input.max = String(max);
    input.step = String(step);
    input.value = String(val);
    input.dataset.qid = q.id;
    input.dataset.layout = layoutPrefix || '';
    if (q.label) input.setAttribute('aria-label', q.label);
    input.setAttribute('aria-valuemin', String(min));
    input.setAttribute('aria-valuemax', String(max));
    input.setAttribute('aria-valuenow', String(val));
    if (q.anchors && q.anchors.length) {
      input.setAttribute('aria-valuetext', nearestAnchorLabel(val, q.anchors) + ' (' + val + ')');
    }
    sliderFill(input, val, min, max);

    var valueEl = document.createElement('span');
    valueEl.className = 'slider-value';
    valueEl.setAttribute('aria-hidden', 'true');
    valueEl.textContent = String(val);

    var row = document.createElement('div');
    row.className = 'slider-row';
    row.appendChild(input);
    row.appendChild(valueEl);

    var anchorsEl = null;
    if (q.anchors && q.anchors.length) {
      anchorsEl = document.createElement('div');
      anchorsEl.className = 'slider-anchors';
      q.anchors.forEach(function (anchor) {
        var at = Math.max(min, Math.min(max, Number(anchor.at)));
        var pct = max > min ? ((at - min) / (max - min)) * 100 : 0;
        var lbl = document.createElement('span');
        lbl.className = 'slider-anchor';
        lbl.textContent = anchor.label;
        lbl.dataset.at = String(at);
        lbl.style.left = pct + '%';
        anchorsEl.appendChild(lbl);
      });
      updateSliderAnchors(anchorsEl, val, q.anchors);
    }

    input.addEventListener('input', function () {
      touched[q.id] = true;
      clearSkip(q.id);
      var v = Number(input.value);
      state[q.id] = v;
      sliderFill(input, v, min, max);
      valueEl.textContent = String(v);
      input.setAttribute('aria-valuenow', String(v));
      if (q.anchors && q.anchors.length) {
        input.setAttribute('aria-valuetext', nearestAnchorLabel(v, q.anchors) + ' (' + v + ')');
        updateSliderAnchors(anchorsEl, v, q.anchors);
      }
      document.querySelectorAll('input[type="range"][data-qid="' + q.id + '"]').forEach(function (r) {
        if (r === input) return;
        r.value = String(v);
        r.setAttribute('aria-valuenow', String(v));
        sliderFill(r, v, min, max);
        var sibWrap = r.closest('.slider-wrap');
        if (sibWrap) {
          var sibVal = sibWrap.querySelector('.slider-value');
          if (sibVal) sibVal.textContent = String(v);
          if (q.anchors && q.anchors.length) {
            r.setAttribute('aria-valuetext', nearestAnchorLabel(v, q.anchors) + ' (' + v + ')');
            var sibAnchors = sibWrap.querySelector('.slider-anchors');
            if (sibAnchors) updateSliderAnchors(sibAnchors, v, q.anchors);
          }
        }
      });
    });

    wrap.appendChild(row);
    if (anchorsEl) wrap.appendChild(anchorsEl);
    return wrap;
  }

  function sliderFill(input, val, min, max) {
    var pct = max > min ? Math.max(0, Math.min(100, ((val - min) / (max - min)) * 100)) : 0;
    input.style.background = 'linear-gradient(to right, var(--if-color-accent) 0%, var(--if-color-accent) ' + pct + '%, var(--if-color-border) ' + pct + '%, var(--if-color-border) 100%)';
  }

  function updateSliderAnchors(anchorsEl, val, anchors) {
    if (!anchorsEl || !anchors || !anchors.length) return;
    var bestAt = null;
    var bestDist = Infinity;
    anchors.forEach(function (anchor) {
      var d = Math.abs(val - Number(anchor.at));
      if (d < bestDist) { bestDist = d; bestAt = Number(anchor.at); }
    });
    anchorsEl.querySelectorAll('.slider-anchor').forEach(function (el) {
      el.classList.toggle('active', Number(el.dataset.at) === bestAt);
    });
  }

  function nearestAnchorLabel(val, anchors) {
    if (!anchors || !anchors.length) return String(val);
    var best = null;
    var bestDist = Infinity;
    anchors.forEach(function (anchor) {
      var d = Math.abs(Number(val) - Number(anchor.at));
      if (d < bestDist) { bestDist = d; best = anchor; }
    });
    return best ? best.label : String(val);
  }

  // ── Priority rank (drag-reorder) ──
  function buildPriorityRank(q, layoutPrefix) {
    if (!Array.isArray(q.options) || !q.options.length) {
      console.error('intake-form priority-rank "' + q.id + '": options array is required');
      var err = document.createElement('div');
      err.textContent = '[priority-rank: options array required]';
      return err;
    }

    var listEl = document.createElement('div');
    listEl.className = 'priority-rank-list';
    listEl.setAttribute('role', 'list');
    listEl.setAttribute('aria-label', q.label || 'Priority ranking');
    listEl.dataset.qid = q.id;

    function renderItems() {
      while (listEl.firstChild) listEl.removeChild(listEl.firstChild);
      var order = Array.isArray(state[q.id]) ? state[q.id] : [];
      order.forEach(function (val, idx) {
        var opt = (q.options || []).find(function (o) { return o.value === val; });
        if (!opt) return;

        var item = document.createElement('div');
        item.className = 'priority-rank-item';
        item.setAttribute('role', 'listitem');
        item.setAttribute('draggable', 'true');
        item.dataset.val = val;
        item.dataset.idx = String(idx);

        var rank = document.createElement('span');
        rank.className = 'priority-rank-number';
        rank.setAttribute('aria-hidden', 'true');
        rank.textContent = String(idx + 1);
        item.appendChild(rank);

        var handle = document.createElement('span');
        handle.className = 'priority-rank-handle';
        handle.setAttribute('aria-hidden', 'true');
        item.appendChild(handle);

        var text = document.createElement('div');
        text.className = 'priority-rank-text';
        var strong = document.createElement('strong');
        strong.textContent = opt.label;
        text.appendChild(strong);
        if (opt.description) {
          var descEl = document.createElement('span');
          descEl.textContent = opt.description;
          text.appendChild(descEl);
        }
        item.appendChild(text);

        var moves = document.createElement('div');
        moves.className = 'priority-rank-moves';

        var upBtn = document.createElement('button');
        upBtn.type = 'button';
        upBtn.className = 'priority-rank-move';
        upBtn.setAttribute('aria-label', 'Move ' + opt.label + ' up');
        upBtn.disabled = idx === 0;
        upBtn.textContent = '↑';
        (function (i) {
          upBtn.addEventListener('click', function (e) {
            e.stopPropagation();
            moveRankItem(q.id, i, i - 1);
            focusRankBtn(listEl, i - 1, 0);
          });
          upBtn.addEventListener('keydown', function (e) {
            if (e.key === 'ArrowUp' && i > 0) {
              e.preventDefault();
              moveRankItem(q.id, i, i - 1);
              focusRankBtn(listEl, i - 1, 0);
            }
          });
        })(idx);
        moves.appendChild(upBtn);

        var downBtn = document.createElement('button');
        downBtn.type = 'button';
        downBtn.className = 'priority-rank-move';
        downBtn.setAttribute('aria-label', 'Move ' + opt.label + ' down');
        downBtn.disabled = idx === order.length - 1;
        downBtn.textContent = '↓';
        (function (i, len) {
          downBtn.addEventListener('click', function (e) {
            e.stopPropagation();
            moveRankItem(q.id, i, i + 1);
            focusRankBtn(listEl, i + 1, 1);
          });
          downBtn.addEventListener('keydown', function (e) {
            if (e.key === 'ArrowDown' && i < len - 1) {
              e.preventDefault();
              moveRankItem(q.id, i, i + 1);
              focusRankBtn(listEl, i + 1, 1);
            }
          });
        })(idx, order.length);
        moves.appendChild(downBtn);

        item.appendChild(moves);

        // Drag-and-drop (mouse/pointer progressive enhancement)
        item.addEventListener('dragstart', function (e) {
          listEl.dataset.dragFrom = String(idx);
          item.classList.add('dragging');
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', String(idx));
        });
        item.addEventListener('dragend', function () {
          item.classList.remove('dragging');
          listEl.querySelectorAll('.priority-rank-item').forEach(function (el) {
            el.classList.remove('drag-over');
          });
        });
        item.addEventListener('dragover', function (e) {
          e.preventDefault();
          e.dataTransfer.dropEffect = 'move';
          listEl.querySelectorAll('.priority-rank-item').forEach(function (el) {
            el.classList.remove('drag-over');
          });
          item.classList.add('drag-over');
        });
        item.addEventListener('drop', function (e) {
          e.preventDefault();
          var fromIdx = parseInt(listEl.dataset.dragFrom, 10);
          if (isFinite(fromIdx) && fromIdx !== idx) {
            moveRankItem(q.id, fromIdx, idx);
          }
          listEl.querySelectorAll('.priority-rank-item').forEach(function (el) {
            el.classList.remove('drag-over');
          });
        });

        listEl.appendChild(item);
      });
    }

    listEl._renderItems = renderItems;
    renderItems();
    return listEl;
  }

  function focusRankBtn(listEl, itemIdx, btnIdx) {
    setTimeout(function () {
      var items = listEl.querySelectorAll('.priority-rank-item');
      if (!items[itemIdx]) return;
      var btns = items[itemIdx].querySelectorAll('.priority-rank-move');
      var btn = btns[btnIdx] || btns[0];
      if (btn && !btn.disabled) btn.focus();
      else if (btns[1 - btnIdx] && !btns[1 - btnIdx].disabled) btns[1 - btnIdx].focus();
    }, 0);
  }

  function moveRankItem(qId, fromIdx, toIdx) {
    touched[qId] = true;
    clearSkip(qId);
    var ord = Array.isArray(state[qId]) ? state[qId].slice() : [];
    if (fromIdx < 0 || fromIdx >= ord.length || toIdx < 0 || toIdx >= ord.length || fromIdx === toIdx) return;
    var moved = ord.splice(fromIdx, 1)[0];
    ord.splice(toIdx, 0, moved);
    state[qId] = ord;
    document.querySelectorAll('.priority-rank-list[data-qid="' + qId + '"]').forEach(function (el) {
      if (typeof el._renderItems === 'function') el._renderItems();
    });
  }

  // ── Skip ──
  // Every question can be skipped, including required ones: "required" is advisory
  // here, because a blocked user abandons the form and the agent learns nothing.
  // A recorded skip is positive information — it says the question missed.
  function clearSkip(qId) {
    if (skipped[qId]) {
      delete skipped[qId];
      document.querySelectorAll('.question[data-question-id="' + qId + '"]').forEach(function (el) {
        el.classList.remove('is-skipped');
        var b = el.querySelector('.skip-btn');
        if (b) { b.textContent = 'Skip'; b.setAttribute('aria-pressed', 'false'); }
        var r = el.querySelector('.skip-reasons');
        if (r) r.classList.remove('visible');
      });
      refreshTOC();
    }
  }

  function setSkip(qId, reason) {
    skipped[qId] = { reason: reason || '' };
    document.querySelectorAll('.question[data-question-id="' + qId + '"]').forEach(function (el) {
      el.classList.add('is-skipped');
      var b = el.querySelector('.skip-btn');
      if (b) { b.textContent = 'Skipped — undo'; b.setAttribute('aria-pressed', 'true'); }
      var r = el.querySelector('.skip-reasons');
      if (r) r.classList.toggle('visible', true);
      el.querySelectorAll('.skip-reason-btn').forEach(function (rb) {
        rb.classList.toggle('active', rb.dataset.reason === reason);
      });
    });
    refreshTOC();
  }

  function buildSkipControl(q) {
    var wrap = document.createElement('div');
    wrap.className = 'skip-control';

    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'skip-btn';
    btn.textContent = skipped[q.id] ? 'Skipped — undo' : 'Skip';
    btn.setAttribute('aria-pressed', skipped[q.id] ? 'true' : 'false');
    btn.addEventListener('click', function () {
      if (skipped[q.id]) clearSkip(q.id);
      else setSkip(q.id, '');
    });
    wrap.appendChild(btn);

    var reasons = document.createElement('div');
    reasons.className = 'skip-reasons' + (skipped[q.id] ? ' visible' : '');
    var lbl = document.createElement('span');
    lbl.className = 'skip-reasons-label';
    lbl.textContent = 'Why?';
    reasons.appendChild(lbl);
    SKIP_REASONS.forEach(function (r) {
      var rb = document.createElement('button');
      rb.type = 'button';
      rb.className = 'skip-reason-btn' + (skipped[q.id] && skipped[q.id].reason === r.value ? ' active' : '');
      rb.textContent = r.label;
      rb.dataset.reason = r.value;
      rb.addEventListener('click', function () { setSkip(q.id, r.value); });
      reasons.appendChild(rb);
    });
    wrap.appendChild(reasons);
    return wrap;
  }

  // ── Per-question flag ──
  // Granular counterpart to the form-level critique: "this specific question is
  // wrong", as distinct from "this whole form is pitched wrong".
  function buildFlagControl(q) {
    var wrap = document.createElement('div');
    wrap.className = 'flag-control';

    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'flag-btn';
    btn.textContent = '⚑ Flag this question';
    btn.setAttribute('aria-expanded', 'false');

    var panel = document.createElement('div');
    panel.className = 'flag-panel';

    btn.addEventListener('click', function () {
      var open = panel.classList.toggle('visible');
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    });

    var kinds = document.createElement('div');
    kinds.className = 'flag-kinds';
    CRITIQUE_KINDS.forEach(function (k) {
      var kb = document.createElement('button');
      kb.type = 'button';
      kb.className = 'flag-kind-btn';
      kb.textContent = k.label;
      kb.dataset.kind = k.value;
      kb.addEventListener('click', function () {
        var cur = flags[q.id] || {};
        var on = cur.kind === k.value;
        flags[q.id] = { kind: on ? '' : k.value, note: cur.note || '' };
        if (!flags[q.id].kind && !flags[q.id].note) delete flags[q.id];
        panel.querySelectorAll('.flag-kind-btn').forEach(function (b) {
          b.classList.toggle('active', !on && b.dataset.kind === k.value);
        });
        document.querySelectorAll('.question[data-question-id="' + q.id + '"]').forEach(function (el) {
          el.classList.toggle('is-flagged', !!flags[q.id]);
        });
        refreshTOC();
      });
      kinds.appendChild(kb);
    });
    panel.appendChild(kinds);

    var note = document.createElement('textarea');
    note.className = 'flag-note';
    note.rows = 2;
    note.placeholder = 'What should we have asked instead? (optional)';
    note.addEventListener('input', function () {
      var cur = flags[q.id] || { kind: '' };
      cur.note = note.value;
      flags[q.id] = cur;
      if (!cur.kind && !cur.note) delete flags[q.id];
      document.querySelectorAll('.question[data-question-id="' + q.id + '"]').forEach(function (el) {
        el.classList.toggle('is-flagged', !!flags[q.id]);
      });
      refreshTOC();
    });
    panel.appendChild(note);

    wrap.appendChild(btn);
    wrap.appendChild(panel);
    return wrap;
  }

  // ── Question status (drives the TOC markers) ──
  // Slider and priority-rank cannot represent "empty" (a range input always has a
  // thumb; a list always has an order), so they carry a default. That default must
  // NOT count as an answer — an untouched control the user never looked at would
  // otherwise read as endorsed, which is the bias R1 removes everywhere else.
  // touched[] records real interaction instead.
  var touched = {};
  window.touched = touched;

  function questionStatus(q) {
    if (skipped[q.id]) return 'skipped';
    if (q.type === 'slider' || q.type === 'priority-rank') {
      return touched[q.id] ? 'answered' : 'unanswered';
    }
    var v = state[q.id];
    var answered = Array.isArray(v) ? v.length > 0 : (v !== null && v !== undefined && v !== '');
    return answered ? 'answered' : 'unanswered';
  }

  var STATUS_MARK = { answered: '✓', skipped: '⊘', unanswered: '○' };

  // ── Sidebar table of contents ──
  // Persistent hierarchical nav: sections -> questions, with per-question status.
  // Collapsible, and hidden below 1100px so the mobile layout is unaffected.
  function buildSidebar(spec) {
    var aside = document.createElement('aside');
    aside.className = 'if-sidebar';
    aside.id = 'if-sidebar';
    aside.setAttribute('aria-label', 'Form contents');

    var tocHead = document.createElement('div');
    tocHead.className = 'toc-header';
    var tocTitle = document.createElement('span');
    tocTitle.className = 'toc-header-title';
    tocTitle.textContent = 'Contents';
    tocHead.appendChild(tocTitle);
    var hideBtn = document.createElement('button');
    hideBtn.type = 'button';
    hideBtn.className = 'toc-hide-btn';
    hideBtn.setAttribute('aria-label', 'Collapse table of contents');
    hideBtn.textContent = '← Hide';
    hideBtn.addEventListener('click', function () { setTocOpen(false); });
    tocHead.appendChild(hideBtn);
    aside.appendChild(tocHead);

    var nav = document.createElement('nav');
    nav.className = 'toc';
    nav.id = 'toc-body';
    aside.appendChild(nav);

    return aside;
  }

  function refreshTOC() {
    var nav = document.getElementById('toc-body');
    if (!nav || !SPEC) return;
    while (nav.firstChild) nav.removeChild(nav.firstChild);

    var stepIdx = 0;
    SPEC.sections.forEach(function (sec) {
      var inputs = sec.questions.filter(function (q) {
        return !isDisplayType(q.type);
      });
      var done = inputs.filter(function (q) { return questionStatus(q) !== 'unanswered'; }).length;

      var group = document.createElement('div');
      group.className = 'toc-group';

      var head = document.createElement('div');
      head.className = 'toc-section';
      var nameEl = document.createElement('span');
      nameEl.className = 'toc-section-name';
      nameEl.textContent = sec.name;
      head.appendChild(nameEl);
      var count = document.createElement('span');
      count.className = 'toc-count';
      count.textContent = done + '/' + inputs.length;
      head.appendChild(count);
      group.appendChild(head);

      sec.questions.forEach(function (q) {
        stepIdx++;
        var myStep = stepIdx;

        // Display-only types (narrative-card, embedded-media, table, comparison-cards)
        // are steps the reader passes through but cannot answer, so they carry no
        // status and are excluded from the section's done/total count. They still get
        // a TOC entry so they are reachable directly from the sidebar.
        if (isDisplayType(q.type)) {
          var br = reactions[q.id];
          var dItem = document.createElement('button');
          dItem.type = 'button';
          dItem.className = 'toc-item is-display'
            + (myStep === currentQ ? ' current' : '')
            + (br && br.stance === 'disagree' ? ' is-flagged' : '')
            + (br && br.stance === 'agree' ? ' is-agreed' : '');
          if (myStep === currentQ) dItem.setAttribute('aria-current', 'step');

          var dMark = document.createElement('span');
          dMark.className = 'toc-mark';
          var displayMarks = { 'embedded-media': '▣', 'table': '▦', 'comparison-cards': '▥' };
          dMark.textContent = (br && br.stance === 'agree') ? '✓' : (displayMarks[q.type] || '▤');
          dMark.setAttribute('aria-hidden', 'true');
          dItem.appendChild(dMark);

          var dTxt = document.createElement('span');
          dTxt.className = 'toc-item-label';
          var displayFallbacks = { 'embedded-media': 'Reference image', 'table': 'Table', 'comparison-cards': 'Comparison' };
          dTxt.textContent = q.tocLabel || q.label || q.title || q.caption || q.alt
            || displayFallbacks[q.type] || 'Context';
          dItem.appendChild(dTxt);

          if (br && (br.stance === 'disagree' || (br.note && br.note.trim()))) {
            var dFlag = document.createElement('span');
            dFlag.className = 'toc-flag';
            dFlag.textContent = br.stance === 'disagree' ? '≠' : '✎';
            dFlag.setAttribute('aria-hidden', 'true');
            dItem.appendChild(dFlag);
          }

          var dSr = document.createElement('span');
          dSr.className = 'sr-only';
          dSr.textContent = (br && br.stance === 'disagree') ? ' — disagreed'
            : (br && br.stance === 'agree') ? ' — agreed'
            : (br && br.note && br.note.trim()) ? ' — commented'
            : ' — reference material';
          dItem.appendChild(dSr);

          dItem.addEventListener('click', function () { gotoStep(myStep); });
          group.appendChild(dItem);
          return;
        }

        var status = questionStatus(q);
        var item = document.createElement('button');
        item.type = 'button';
        item.className = 'toc-item is-' + status
          + (myStep === currentQ ? ' current' : '')
          + (flags[q.id] ? ' is-flagged' : '');
        if (myStep === currentQ) item.setAttribute('aria-current', 'step');

        var mark = document.createElement('span');
        mark.className = 'toc-mark';
        mark.textContent = STATUS_MARK[status];
        mark.setAttribute('aria-hidden', 'true');
        item.appendChild(mark);

        var txt = document.createElement('span');
        txt.className = 'toc-item-label';
        txt.textContent = q.tocLabel || q.label || q.id;
        item.appendChild(txt);

        if (flags[q.id]) {
          var fl = document.createElement('span');
          fl.className = 'toc-flag';
          fl.textContent = '⚑';
          item.appendChild(fl);
        }

        var srStatus = document.createElement('span');
        srStatus.className = 'sr-only';
        srStatus.textContent = ' — ' + status;
        item.appendChild(srStatus);

        item.addEventListener('click', function () { gotoStep(myStep); });
        group.appendChild(item);
      });
      nav.appendChild(group);
    });

    // Final TOC section: Review & export (always reachable from the sidebar).
    var revGroup = document.createElement('div');
    revGroup.className = 'toc-group is-review';

    var revHead = document.createElement('div');
    revHead.className = 'toc-section';
    var revName = document.createElement('span');
    revName.className = 'toc-section-name';
    revName.textContent = 'Review & export';
    revHead.appendChild(revName);
    revGroup.appendChild(revHead);

    var revItem = document.createElement('button');
    revItem.type = 'button';
    revItem.className = 'toc-item is-review' + (currentQ === TOTAL_Q ? ' current' : '');
    if (currentQ === TOTAL_Q) revItem.setAttribute('aria-current', 'step');

    var revMark = document.createElement('span');
    revMark.className = 'toc-mark';
    revMark.textContent = '↗';
    revMark.setAttribute('aria-hidden', 'true');
    revItem.appendChild(revMark);

    var revTxt = document.createElement('span');
    revTxt.className = 'toc-item-label';
    revTxt.textContent = 'Review & export';
    revItem.appendChild(revTxt);

    revItem.addEventListener('click', function () { gotoStep(TOTAL_Q); });
    revGroup.appendChild(revItem);
    nav.appendChild(revGroup);
  }

  // Jump to a wizard step from the TOC. In grouped view, scroll to the question.
  function gotoStep(n) {
    var groupedVisible = document.getElementById('layout-grouped').style.display !== 'none';
    if (groupedVisible) {
      if (n === TOTAL_Q && SPEC) {
        groupedNav(SPEC.sections.length);
        currentQ = n;
        refreshTOC();
        return;
      }
      var step = STEPS[n - 1];
      if (step) {
        var target = document.querySelector('#layout-grouped .question[data-question-id="'
          + step.question.id + '"]');
        if (target) {
          target.scrollIntoView({ behavior: 'smooth', block: 'center' });
          target.classList.add('flash');
          setTimeout(function () { target.classList.remove('flash'); }, 900);
        }
      }
      currentQ = n;
      refreshTOC();
      return;
    }
    if (n < 1 || n > TOTAL_Q) return;
    var prev = document.getElementById('q' + currentQ);
    if (prev) prev.classList.remove('active', 'fade-in');
    var nxt = document.getElementById('q' + n);
    if (nxt) nxt.classList.add('active');
    currentQ = n;
    regrowVisible(nxt);
    if (n === TOTAL_Q) {
      buildReview('wizard-review-content');
      buildExport('export-text');
    }
    updateProgress();
    refreshTOC();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  // ── Form-level critique panel ──
  // The "this form is asking the wrong things" escape hatch, reachable from every
  // question rather than only at the end — a user must not have to complete a
  // mis-targeted form in order to report that it is mis-targeted.
  function openCritique() {
    var dlg = document.getElementById('critique-panel');
    if (dlg) { dlg.classList.add('visible'); var f = dlg.querySelector('.critique-note'); if (f) f.focus(); }
  }
  function closeCritique() {
    var dlg = document.getElementById('critique-panel');
    if (dlg) dlg.classList.remove('visible');
    scheduleGroupedRefresh();
  }

  function buildCritiquePanel() {
    var overlay = document.createElement('div');
    overlay.className = 'critique-overlay';
    overlay.id = 'critique-panel';

    var panel = document.createElement('div');
    panel.className = 'critique-card';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'true');
    panel.setAttribute('aria-labelledby', 'critique-title');

    var h = document.createElement('h2');
    h.id = 'critique-title';
    h.className = 'critique-title';
    h.textContent = 'Is this form asking the right things?';
    panel.appendChild(h);

    var sub = document.createElement('p');
    sub.className = 'critique-sub';
    sub.textContent = 'Tell us what is off. This goes back to the agent as a signal to '
      + 'rebuild the form — you do not have to finish it first.';
    panel.appendChild(sub);

    formCritique.kinds = formCritique.kinds || [];
    var kinds = document.createElement('div');
    kinds.className = 'critique-kinds';
    CRITIQUE_KINDS.forEach(function (k) {
      var kb = document.createElement('button');
      kb.type = 'button';
      kb.className = 'critique-kind-btn';
      kb.textContent = k.label;
      kb.setAttribute('aria-pressed', 'false');
      kb.addEventListener('click', function () {
        var i = formCritique.kinds.indexOf(k.value);
        if (i >= 0) formCritique.kinds.splice(i, 1);
        else formCritique.kinds.push(k.value);
        var on = formCritique.kinds.indexOf(k.value) >= 0;
        kb.classList.toggle('active', on);
        kb.setAttribute('aria-pressed', on ? 'true' : 'false');
        markCritiqueActive();
      });
      kinds.appendChild(kb);
    });
    panel.appendChild(kinds);

    var note = document.createElement('textarea');
    note.className = 'critique-note';
    note.rows = 5;
    note.placeholder = 'What should we be asking instead? What level is right?';
    note.value = formCritique.note || '';
    note.addEventListener('input', function () {
      formCritique.note = note.value;
      markCritiqueActive();
    });
    panel.appendChild(note);

    var actions = document.createElement('div');
    actions.className = 'critique-actions';
    var done = document.createElement('button');
    done.type = 'button';
    done.className = 'btn btn-primary';
    done.textContent = 'Save feedback';
    done.addEventListener('click', closeCritique);
    actions.appendChild(done);
    var cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'btn btn-ghost';
    cancel.textContent = 'Close';
    cancel.addEventListener('click', closeCritique);
    actions.appendChild(cancel);
    panel.appendChild(actions);

    overlay.appendChild(panel);
    overlay.addEventListener('click', function (e) { if (e.target === overlay) closeCritique(); });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') closeCritique();
    });
    return overlay;
  }

  function markCritiqueActive() {
    var has = (formCritique.kinds && formCritique.kinds.length) || formCritique.note;
    var btn = document.getElementById('toc-critique-btn');
    if (btn) btn.classList.toggle('active', !!has);
  }

  function buildSectionLabel(text) {
    var lbl = document.createElement('div');
    lbl.className = 'wizard-section-label';
    lbl.textContent = text;
    return lbl;
  }

  // ── Cited materials ──
  // Renders q.sources / SPEC.sources as real links that open in a new tab, so a
  // reviewer never loses form state to follow a citation. rel="noopener noreferrer"
  // is mandatory with target=_blank. Only http(s) and file URLs are linked;
  // anything else renders as plain text rather than becoming a javascript: vector.
  function safeHref(url) {
    if (typeof url !== 'string') return null;
    var u = url.trim();
    return /^(https?:|file:|\.{0,2}\/)/i.test(u) ? u : null;
  }

  function buildSources(list, label) {
    var items = (list || []).filter(Boolean);
    if (!items.length) return null;
    var collapsible = items.length >= 3;
    var wrap = document.createElement(collapsible ? 'details' : 'div');
    wrap.className = 'sources';
    if (collapsible) {
      var sum = document.createElement('summary');
      var sumLbl = document.createElement('span');
      sumLbl.textContent = (label || 'Reference material') + ' (' + items.length + ')';
      sum.appendChild(sumLbl);
      var sumHint = document.createElement('span');
      sumHint.textContent = 'Expand ▾';
      sum.appendChild(sumHint);
      wrap.appendChild(sum);
    } else {
      var head = document.createElement('div');
      head.className = 'sources-label';
      head.textContent = label || 'Reference material';
      wrap.appendChild(head);
    }
    var ul = document.createElement('ul');
    ul.className = 'sources-list';
    items.forEach(function (src) {
      var obj = typeof src === 'string' ? { url: src } : (src || {});
      var href = safeHref(obj.url);
      var li = document.createElement('li');
      if (href) {
        var a = document.createElement('a');
        a.className = 'source-link';
        a.href = href;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = obj.label || obj.title || obj.url;
        var sr = document.createElement('span');
        sr.className = 'sr-only';
        sr.textContent = ' (opens in a new tab)';
        a.appendChild(sr);
        li.appendChild(a);
      } else {
        li.textContent = obj.label || obj.title || String(obj.url || src);
      }
      if (obj.note) {
        var n = document.createElement('span');
        n.className = 'source-note';
        n.textContent = ' — ' + obj.note;
        li.appendChild(n);
      }
      ul.appendChild(li);
    });
    wrap.appendChild(ul);
    return wrap;
  }

  function buildInferenceBox(text) {
    var box = document.createElement('div');
    box.className = 'inference-box';
    var strong = document.createElement('strong');
    strong.textContent = "What I'm seeing: ";
    box.appendChild(strong);
    box.appendChild(document.createTextNode(text));
    return box;
  }

  function buildBriefLabel(text) {
    var lab = document.createElement('span');
    lab.className = 'brief-label';
    lab.textContent = text;
    return lab;
  }

  function buildWhy(text) {
    var el = document.createElement('div');
    el.className = 'brief-why';
    el.appendChild(buildBriefLabel('Why it matters'));
    var p = document.createElement('p');
    p.textContent = text;
    el.appendChild(p);
    return el;
  }

  // What's at stake + the agent's recommendation, in one block between the question
  // and its options. Rendered at body size and color, not as a muted hint: this is
  // the context a reader needs in order to decide, not a footnote.
  function buildDecisionBrief(q) {
    var box = document.createElement('div');
    box.className = 'decision-brief';
    if (q.stakes) {
      var s = document.createElement('div');
      s.className = 'brief-row brief-stakes';
      s.appendChild(buildBriefLabel("What's at stake"));
      var sp = document.createElement('p');
      sp.textContent = q.stakes;
      s.appendChild(sp);
      box.appendChild(s);
    }
    var r = q.recommendation;
    if (r && typeof r === 'object') {
      var row = document.createElement('div');
      row.className = 'brief-row brief-recommendation';
      row.appendChild(buildBriefLabel('Recommended'));
      var head = document.createElement('p');
      var recVals = recommendedValues(q);
      if (recVals.length) {
        var opt = document.createElement('strong');
        opt.className = 'recommendation-option';
        opt.textContent = recVals.map(function (v) { return optionLabel(q, v); }).join(', ');
        head.appendChild(opt);
      }
      if (CONFIDENCE_LABELS[r.confidence]) {
        var chip = document.createElement('span');
        chip.className = 'confidence-chip';
        chip.dataset.confidence = r.confidence;
        chip.textContent = CONFIDENCE_LABELS[r.confidence];
        head.appendChild(chip);
      }
      row.appendChild(head);
      if (r.because) {
        var because = document.createElement('p');
        because.className = 'recommendation-because';
        because.textContent = r.because;
        row.appendChild(because);
      }
      if (r.risk) {
        var risk = document.createElement('p');
        risk.className = 'recommendation-risk';
        var rl = document.createElement('strong');
        rl.textContent = 'Risk: ';
        risk.appendChild(rl);
        risk.appendChild(document.createTextNode(r.risk));
        row.appendChild(risk);
      }
      box.appendChild(row);
    }
    return box;
  }

  function buildHr() {
    var hr = document.createElement('hr');
    hr.className = 'divider';
    return hr;
  }

  function buildNavRow(hasBack, hasNext, isReview) {
    var row = document.createElement('div');
    row.className = 'nav-row';
    if (hasBack) {
      var back = document.createElement('button');
      back.type = 'button';
      back.className = 'btn btn-ghost';
      back.textContent = 'Back';
      back.onclick = function () { wizardNav(-1); };
      row.appendChild(back);
    } else {
      row.appendChild(document.createElement('span'));
    }
    if (hasNext) {
      var next = document.createElement('button');
      next.type = 'button';
      next.className = 'btn btn-primary';
      next.textContent = 'Next';
      next.onclick = function () { wizardNav(1); };
      row.appendChild(next);
    } else {
      row.appendChild(document.createElement('span'));
    }
    return row;
  }

  function fnv1aDualHex(str) {
    var bytes;
    if (typeof TextEncoder !== 'undefined') {
      bytes = new TextEncoder().encode(str);
    } else {
      var utf8 = unescape(encodeURIComponent(str));
      bytes = new Array(utf8.length);
      for (var i = 0; i < utf8.length; i++) bytes[i] = utf8.charCodeAt(i);
    }
    var h1 = 0x811c9dc5;
    var h2 = 0x9e3779b9;
    for (var j = 0; j < bytes.length; j++) {
      h1 ^= bytes[j];
      h1 = Math.imul(h1, 0x01000193);
      h2 ^= bytes[bytes.length - 1 - j];
      h2 = Math.imul(h2, 0x01000193);
    }
    return 'fnv1a:'
      + ('00000000' + (h1 >>> 0).toString(16)).slice(-8)
      + ('00000000' + (h2 >>> 0).toString(16)).slice(-8);
  }

  function computeContentHash(text) {
    var input = String(text || '');
    if (typeof crypto !== 'undefined' && crypto.subtle && typeof crypto.subtle.digest === 'function' && typeof TextEncoder !== 'undefined') {
      try {
        var bytes = new TextEncoder().encode(input);
        return crypto.subtle.digest('SHA-256', bytes).then(function (buf) {
          var arr = new Uint8Array(buf);
          var hex = '';
          for (var i = 0; i < arr.length; i++) {
            hex += (arr[i] < 16 ? '0' : '') + arr[i].toString(16);
          }
          return 'sha256:' + hex;
        }).catch(function () {
          return fnv1aDualHex(input);
        });
      } catch (_) {
        return Promise.resolve(fnv1aDualHex(input));
      }
    }
    return Promise.resolve(fnv1aDualHex(input));
  }

  function buildFormCritiqueText() {
    var kinds = Array.isArray(formCritique.kinds) ? formCritique.kinds.filter(Boolean) : [];
    var note = typeof formCritique.note === 'string' ? formCritique.note.trim() : '';
    if (!kinds.length && !note) return '';
    var parts = [];
    if (kinds.length) {
      parts.push(kinds.map(function (k) {
        var m = CRITIQUE_KINDS.find(function (c) { return c.value === k; });
        return m ? m.label : k;
      }).join(' | '));
    }
    if (note) parts.push(note);
    return parts.join('\n');
  }

  function setFeedbackSubmitStatus(kind, text, busy) {
    fcSubmitting = !!busy;
    fcStatusElements.forEach(function (entry) {
      if (entry.submitBtn) entry.submitBtn.disabled = fcSubmitting;
      if (entry.statusEl) {
        entry.statusEl.className = 'fc-submit-status' + (kind ? ' is-' + kind : '') + (text ? ' visible' : '');
        entry.statusEl.textContent = text || '';
      }
    });
  }

  function submitToFeedbackCore(textId) {
    if (!feedbackConfig || fcSubmitting) return;
    setFeedbackSubmitStatus('submitting', 'Submitting…', true);

    var exportText = '';
    try {
      var ret = typeof window.buildExport === 'function' ? window.buildExport(textId) : buildExport(textId);
      exportText = typeof ret === 'string'
        ? ret
        : ((document.getElementById(textId) && document.getElementById(textId).textContent) || '');
    } catch (_) {
      exportText = (document.getElementById(textId) && document.getElementById(textId).textContent) || '';
    }

    var formCritiqueText = buildFormCritiqueText();
    var turnAction = formCritiqueText ? 'send_back' : (feedbackConfig.default_action || 'decision');
    var structured = {
      formId: (SPEC && SPEC.record && SPEC.record.id) || null,
      state: state,
      skipped: skipped,
      flags: flags,
      reactions: reactions,
      touched: touched,
      formCritique: formCritiqueText
    };

    var hashInput = JSON.stringify({
      request_entry_id: feedbackConfig.request_entry_id,
      turn_action: turnAction,
      summary: exportText,
      structured: structured
    });

    computeContentHash(hashInput).then(function (contentHash) {
      var body = {
        protocol: 'feedback-surface/v1',
        surface: 'intake-form',
        schema_version: '1',
        request_entry_id: feedbackConfig.request_entry_id,
        idempotency_key: contentHash,
        turn_action: turnAction,
        summary: exportText,
        structured: structured
      };
      return fetch(feedbackConfig.respond_url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Feedback-Token': feedbackConfig.token
        },
        body: JSON.stringify(body)
      });
    }).then(function (resp) {
      if (!resp.ok) {
        return resp.text().then(function (txt) {
          var msg = 'HTTP ' + resp.status;
          try {
            var parsed = JSON.parse(txt);
            if (parsed && (parsed.error || parsed.detail || parsed.message)) {
              msg += ': ' + (parsed.error || parsed.detail || parsed.message);
            }
          } catch (_) {}
          throw new Error(msg);
        });
      }
      return resp.json().catch(function () { return {}; });
    }).then(function (data) {
      var msg = 'Submitted ✓';
      if (data && data.decisions_path) {
        msg += ' — ' + String(data.decisions_path);
      }
      setFeedbackSubmitStatus('success', msg, false);
    }).catch(function (err) {
      var detail = err && err.message ? ' (' + err.message + ')' : '';
      setFeedbackSubmitStatus('error', 'Error — use Copy/Download below' + detail, false);
    });
  }

  function buildExportBox(textId, copyFbId) {
    var wrap = document.createElement('div');
    var box = document.createElement('div');
    box.className = 'export-box';
    box.id = textId;
    // The box scrolls (max-height 300px), so it needs to be keyboard-reachable
    // and announced; otherwise keyboard users cannot read past the fold.
    box.tabIndex = 0;
    box.setAttribute('role', 'region');
    box.setAttribute('aria-label', 'Export payload');
    wrap.appendChild(box);
    var actions = document.createElement('div');
    actions.className = 'export-actions';
    actions.style.marginTop = '10px';
    if (feedbackConfig) {
      var submitBtn = document.createElement('button');
      submitBtn.type = 'button';
      submitBtn.className = 'btn btn-primary fc-submit-btn';
      submitBtn.appendChild(document.createTextNode('Submit to feedback-core'));
      if (feedbackConfig.item_ref) {
        var refSpan = document.createElement('span');
        refSpan.className = 'fc-item-ref';
        refSpan.textContent = feedbackConfig.item_ref;
        submitBtn.appendChild(refSpan);
        submitBtn.setAttribute('aria-label', 'Submit to feedback-core (' + feedbackConfig.item_ref + ')');
      }
      submitBtn.onclick = function () { submitToFeedbackCore(textId); };
      actions.appendChild(submitBtn);

      var copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'btn btn-ghost';
      copyBtn.textContent = 'Copy Responses';
      copyBtn.onclick = function () { copyExport(textId, copyFbId); };
      actions.appendChild(copyBtn);

      var fb = document.createElement('span');
      fb.className = 'copy-feedback';
      fb.id = copyFbId;
      fb.textContent = 'Copied!';
      actions.appendChild(fb);

      var statusPill = document.createElement('span');
      statusPill.className = 'fc-submit-status';
      statusPill.setAttribute('role', 'status');
      statusPill.setAttribute('aria-live', 'polite');
      actions.appendChild(statusPill);

      fcStatusElements.push({ submitBtn: submitBtn, statusEl: statusPill });
    } else {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn btn-primary';
      btn.textContent = 'Copy Responses';
      btn.onclick = function () { copyExport(textId, copyFbId); };
      actions.appendChild(btn);
      var fb = document.createElement('span');
      fb.className = 'copy-feedback';
      fb.id = copyFbId;
      fb.textContent = 'Copied!';
      actions.appendChild(fb);
    }

    // Opt-in toggle for full cold-agent handoff context (off by default to save tokens).
    var ctxLabel = document.createElement('label');
    ctxLabel.className = 'export-context-toggle';
    var ctxInput = document.createElement('input');
    ctxInput.type = 'checkbox';
    ctxInput.className = 'export-context-checkbox';
    ctxInput.checked = includeFullContext;
    ctxInput.addEventListener('change', function () {
      includeFullContext = !!ctxInput.checked;
      document.querySelectorAll('input.export-context-checkbox').forEach(function (el) {
        if (el !== ctxInput) el.checked = includeFullContext;
      });
      buildExport('export-text');
      buildExport('export-text-grouped');
    });
    ctxLabel.appendChild(ctxInput);
    var ctxSpan = document.createElement('span');
    ctxSpan.textContent = 'Include full context';
    ctxLabel.appendChild(ctxSpan);
    actions.appendChild(ctxLabel);

    wrap.appendChild(actions);
    return wrap;
  }

  function initStateFromQuestion(q) {
    if (isDisplayType(q.type)) return;
    // Closed-choice types start EMPTY regardless of spec defaults (R1). Pre-selecting
    // an answer anchors the respondent and makes an unreviewed default look endorsed.
    // options[].selected and default are deliberately ignored for radio/checkbox/
    // scale/segmented; authors surface a hypothesis via badge or inferenceBox instead.
    if (q.type === 'radio') {
      state[q.id] = null;
    } else if (q.type === 'checkbox') {
      state[q.id] = [];
      checkboxSets[q.id] = new Set();
    } else if (q.type === 'scale') {
      state[q.id] = null;
    } else if (q.type === 'file-upload') {
      state[q.id] = q.default || '';
    } else if (q.type === 'segmented') {
      state[q.id] = null;
    } else if (q.type === 'slider') {
      // Sliders keep their default: an unset range input still renders a thumb
      // somewhere, so there is no "empty" state to represent honestly.
      var slMin = q.min != null ? Number(q.min) : 0;
      state[q.id] = q.default != null ? Number(q.default) : slMin;
    } else if (q.type === 'priority-rank') {
      state[q.id] = Array.isArray(q.default) ? q.default.slice() : (q.options || []).map(function (o) { return o.value; });
    } else {
      state[q.id] = q.default || '';
    }
    if (q.conditional) {
      var ckey = q.conditional.stateKey || (q.id + '_other');
      if (state[ckey] === undefined) state[ckey] = '';
    }
    if (shouldAddCommentary(q)) {
      var commKey = q.id + '_commentary';
      if (state[commKey] === undefined) state[commKey] = '';
    }
    if (otherEnabled(q)) {
      var otherKey = q.id + '__other';
      if (state[otherKey] === undefined) state[otherKey] = '';
    }
  }

  // ── Wizard navigation ──
  function wizardNav(dir) {
    var next = currentQ + dir;
    if (next < 1 || next > TOTAL_Q) return;
    var prev = document.getElementById('q' + currentQ);
    if (prev) prev.classList.remove('active', 'fade-in');
    var nxt = document.getElementById('q' + next);
    if (nxt) {
      nxt.classList.add('active', 'fade-in');
      nxt.addEventListener('animationend', function () { nxt.classList.remove('fade-in'); }, { once: true });
    }
    currentQ = next;
    regrowVisible(nxt);
    if (next === TOTAL_Q) {
      buildReview('wizard-review-content');
      buildExport('export-text');
    }
    updateProgress();
    refreshTOC();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  // ── Layout toggle ──
  function setLayout(mode) {
    document.getElementById('layout-wizard').style.display = mode === 'wizard' ? 'block' : 'none';
    document.getElementById('layout-grouped').style.display = mode === 'grouped' ? 'block' : 'none';
    regrowVisible(document.getElementById(mode === 'wizard' ? 'layout-wizard' : 'layout-grouped'));
    document.getElementById('btn-wizard').classList.toggle('active', mode === 'wizard');
    document.getElementById('btn-grouped').classList.toggle('active', mode === 'grouped');
    document.getElementById('progress-bar-wrap').style.display = mode === 'wizard' ? '' : 'none';
    if (mode === 'grouped') {
      buildReview('grouped-review-content');
      buildExport('export-text-grouped');
    }
    refreshTOC();
  }

  // ── Grouped section nav (all sections are always visible; this scrolls) ──
  function groupedNav(idx) {
    var sec = document.getElementById('gs' + idx);
    if (sec) sec.scrollIntoView({ behavior: 'smooth', block: 'start' });
    if (sec && sec.querySelector('.export-box')) {
      buildReview('grouped-review-content');
      buildExport('export-text-grouped');
    }
  }

  // ── Position indicator ──
  // Deliberately NOT a completion percentage. A meta-analysis of 32 experiments
  // (Villar, Callegaro & Yang 2013) found constant progress indicators give no
  // completion benefit, and slow-to-fast ones raise drop-off odds ×1.56. A plain
  // section-position statement orients the user without implying a rate.
  function updateProgress() {
    var label = document.getElementById('progress-section-label');
    var pct = document.getElementById('progress-pct');
    if (!label || !SPEC) return;

    if (currentQ === TOTAL_Q) {
      label.textContent = 'Review & export';
      if (pct) pct.textContent = '';
      return;
    }
    var step = STEPS[currentQ - 1];
    var secIdx = step ? step.sectionIdx : 0;
    label.textContent = step ? step.section.name : '';
    if (pct) pct.textContent = 'Section ' + (secIdx + 1) + ' of ' + SPEC.sections.length;
  }

  // ── Default review/export builders (spec-driven) ──
  function buildReview(containerId) {
    var c = document.getElementById(containerId);
    if (!c || !SPEC) return;
    while (c.firstChild) c.removeChild(c.firstChild);
    var stepIdx = 0;
    SPEC.sections.forEach(function (sec) {
      sec.questions.forEach(function (q) {
        stepIdx++;
        if (isDisplayType(q.type)) {
          var br = reactions[q.id];
          if (hasBaselineReaction(br)) {
            var bTitle = q.title || q.tocLabel || q.label || q.id;
            var bStance = br.stance ? br.stance.toUpperCase() : 'NOTE';
            reviewRow(c, 'Baseline · ' + bTitle, bStance, stepIdx);
            if (br.note && br.note.trim()) {
              reviewRow(c, '↳ comment', br.note.trim());
            }
          }
          return;
        }
        var shown = skipped[q.id] ? '(skipped)' : displayValue(q);
        // Jump-to-edit: the review list is only useful if it affords correction.
        reviewRow(c, q.label || q.id, shown, stepIdx);
        var commKey = q.id + '_commentary';
        if (shouldAddCommentary(q) && state[commKey]) {
          reviewRow(c, '↳ commentary', state[commKey]);
        }
        if (flags[q.id]) {
          var fk = CRITIQUE_KINDS.find(function (cc) { return cc.value === flags[q.id].kind; });
          reviewRow(c, '⚑ flagged', (fk ? fk.label : 'flagged')
            + (flags[q.id].note ? ' — ' + flags[q.id].note : ''));
        }
        // Multi-branch: if selected option has a branch, emit it
        if (q.type === 'radio' && state[q.id]) {
          var selOpt = (q.options || []).find(function (o) { return o.value === state[q.id] && o.branch; });
          if (selOpt) {
            reviewRow(c, selOpt.branch.label || selOpt.branch.id, displayValue(selOpt.branch));
          }
        }
      });
    });
  }

  function buildExport(boxId, opts) {
    if (!SPEC) return '';
    var fullContext = (opts && typeof opts.fullContext === 'boolean') ? opts.fullContext : includeFullContext;
    var el = boxId ? document.getElementById(boxId) : null;
    var lines = ['=== ' + (SPEC.exportTitle || 'INTAKE EXPORT') + ' ==='];
    // Set by tools/build.mjs when it registers the form, so tools/record.mjs can
    // match this export to its spec.
    var record = SPEC.record && typeof SPEC.record === 'object' ? SPEC.record : null;
    if (record && record.id) lines.push('Form id: ' + record.id);
    var sourcePath = '';
    if (typeof window !== 'undefined' && window.location) {
      if (window.location.protocol === 'file:' && window.location.pathname) {
        try { sourcePath = decodeURIComponent(window.location.pathname); }
        catch (_) { sourcePath = window.location.pathname; }
      } else if (window.location.href && window.location.href !== 'about:blank') {
        sourcePath = window.location.href;
      }
    }
    if (sourcePath) lines.push('Source: ' + sourcePath);
    lines.push('');
    // Pad to the longest key so values stay column-aligned even with long ids
    // (a fixed 16 made long keys collide with their own value).
    var keyWidth = 16;
    SPEC.sections.forEach(function (sec) {
      sec.questions.forEach(function (q) {
        if (isDisplayType(q.type)) return;
        var k = (q.exportKey || q.id).toUpperCase();
        keyWidth = Math.max(keyWidth, k.length + 7);
      });
    });

    // Reading instructions for the consuming agent. The form cannot enforce how
    // its output is weighted, so it states the intended weighting explicitly.
    var skipCount = Object.keys(skipped).length;
    var flagCount = Object.keys(flags).length;
    var hasCritique = (formCritique.kinds && formCritique.kinds.length) || formCritique.note;
    var baselineEntries = [];
    var baselineWidth = 16;
    SPEC.sections.forEach(function (sec) {
      sec.questions.forEach(function (q) {
        if (!isDisplayType(q.type)) return;
        var k = (q.exportKey || q.id).toUpperCase();
        baselineWidth = Math.max(baselineWidth, k.length + 7);
        var br = reactions[q.id];
        if (hasBaselineReaction(br)) baselineEntries.push({ q: q, key: k, r: br });
      });
    });

    if (fullContext) {
      lines.push('--- How to read this ---');
      lines.push('1. Free-text NOTE lines carry more signal than the selections they');
      lines.push('   annotate. Where a note and a selection conflict, trust the note.');
      lines.push('2. SKIPPED is information, not absence. It means the question missed —');
      lines.push('   do not re-ask it verbatim. Check the reason.');
      lines.push('3. FLAGGED questions were judged wrong by the respondent.');
      var readNum = 4;
      var hasRecommendations = SPEC.sections.some(function (sec) {
        return sec.questions.some(function (q) {
          return !!q.recommendation || (q.options || []).some(function (o) {
            return o && o.branch && o.branch.recommendation;
          });
        });
      });
      if (hasRecommendations) {
        lines.push(readNum++ + '. [= recommended] / [≠ recommended] compare an answer with the');
        lines.push('   recommendation the form offered. A departure from a high-confidence');
        lines.push('   recommendation means the recommender misjudged something: find out');
        lines.push('   what before relying on its other assumptions.');
      }
      if (baselineEntries.length) {
        lines.push(readNum++ + '. BASELINE_ALIGNMENT records reactions to the orientation/baseline');
        lines.push('   blocks. Treat any DISAGREE or quoted comment as a disputed assumption');
        lines.push('   — reconcile it before acting on downstream answers.');
      }
      if (hasCritique) {
        lines.push(readNum + '. FORM_CRITIQUE is present. The respondent says this form asked the');
        lines.push('   wrong things. Do NOT treat it as one more answer: REGENERATE the form');
        lines.push('   at the corrected altitude, or re-scope, before acting on anything below.');
      }
      lines.push('');
    }

    if (hasCritique) {
      lines.push('--- FORM_CRITIQUE (read first) ---');
      if (formCritique.kinds && formCritique.kinds.length) {
        lines.push(padRight('PROBLEM:', keyWidth) + formCritique.kinds.map(function (k) {
          var m = CRITIQUE_KINDS.find(function (c) { return c.value === k; });
          return m ? m.label : k;
        }).join(' | '));
      }
      if (formCritique.note) {
        lines.push(padRight('DETAIL:', keyWidth) + indentLines(formCritique.note, keyWidth));
      }
      lines.push('');
    }

    if (baselineEntries.length) {
      lines.push('--- BASELINE_ALIGNMENT ---');
      baselineEntries.forEach(function (entry) {
        var stanceText = entry.r.stance ? entry.r.stance.toUpperCase() : 'NOTE';
        lines.push(padRight(entry.key + ':', baselineWidth) + stanceText);
        if (entry.r.note && entry.r.note.trim()) {
          lines.push(padRight(entry.key + '_NOTE:', baselineWidth) + indentLines(entry.r.note, baselineWidth));
        }
      });
      lines.push('');
    }

    SPEC.sections.forEach(function (sec) {
      sec.questions.forEach(function (q) {
        if (isDisplayType(q.type)) return;
        var keyBase = (q.exportKey || q.id).toUpperCase();
        if (skipped[q.id]) {
          var reason = skipped[q.id].reason;
          var rLabel = SKIP_REASONS.find(function (r) { return r.value === reason; });
          lines.push(padRight(keyBase + ':', keyWidth) + 'SKIPPED'
            + (rLabel ? ' (' + rLabel.label + ')' : ''));
        } else if ((q.type === 'slider' || q.type === 'priority-rank') && !touched[q.id]) {
          // Untouched default: report the value but mark it unconfirmed, so the
          // agent does not read an initial position as a deliberate choice.
          lines.push(padRight(keyBase + ':', keyWidth) + displayValue(q, true)
            + '   [UNTOUCHED DEFAULT — not confirmed by respondent]');
        } else {
          lines.push(padRight(keyBase + ':', keyWidth) + answerText(q, keyWidth));
        }
        var commKey = q.id + '_commentary';
        if (shouldAddCommentary(q) && state[commKey]) {
          lines.push(padRight(keyBase + '_NOTE:', keyWidth) + indentLines(state[commKey], keyWidth));
        }
        if (flags[q.id]) {
          var fk = CRITIQUE_KINDS.find(function (c) { return c.value === flags[q.id].kind; });
          lines.push(padRight(keyBase + '_FLAG:', keyWidth)
            + (fk ? fk.label : 'flagged')
            + (flags[q.id].note ? ' — ' + indentLines(flags[q.id].note, keyWidth) : ''));
        }
        // Multi-branch: if selected option has a branch, emit it
        if (q.type === 'radio' && state[q.id]) {
          var branchOpt = (q.options || []).find(function (o) { return o.value === state[q.id] && o.branch; });
          if (branchOpt) {
            var bq = branchOpt.branch;
            lines.push(padRight((bq.exportKey || bq.id).toUpperCase() + ':', keyWidth) + answerText(bq, keyWidth));
          }
        }
      });
    });
    if (fullContext && SPEC.knownContext && SPEC.knownContext.length) {
      lines.push('', '--- Context already known ---');
      SPEC.knownContext.forEach(function (l) { lines.push(l); });
    }
    if (fullContext && SPEC.routing && Object.keys(SPEC.routing).length) {
      lines.push('', '--- Routing suggestion ---');
      Object.keys(SPEC.routing).forEach(function (k) {
        lines.push(padRight(k, 22) + '-> ' + SPEC.routing[k]);
      });
    }
    if (skipCount || flagCount) {
      lines.push('', '--- Response quality ---');
      if (skipCount) lines.push(skipCount + ' question(s) skipped.');
      if (flagCount) lines.push(flagCount + ' question(s) flagged as mis-targeted.');
      lines.push('Treat these as evidence about the form, not only about the respondent.');
    }
    if (fullContext && record && record.id && record.command) {
      lines.push('', '--- Record this before acting ---');
      lines.push('Save this whole export to a file, then run:');
      lines.push('  ' + record.command + ' <saved-export-file>');
      lines.push("It files the answers in the project's .decisions/ and in the local");
      lines.push('intake-form record, so later forms do not re-ask what is decided.');
    }
    var out = lines.join('\n');
    if (el) el.textContent = out;
    return out;
  }

  function displayValue(q, forExport) {
    var val = state[q.id];
    if (q.type === 'radio') {
      if (!val) return '(not answered)';
      if (val === OTHER_VALUE) return otherAnswer(q);
      // resolveOptions, not q.options: the renderer-added "Not sure" has a label too.
      var opt = resolveOptions(q).find(function (o) { return o.value === val; });
      var base = opt ? opt.label : val;
      // Append conditional if "reveals" option is selected
      if (opt && opt.reveals && q.conditional) {
        var ckey = q.conditional.stateKey || (q.id + '_other');
        if (state[ckey]) base += ' — ' + state[ckey];
      }
      return base;
    }
    if (q.type === 'checkbox') {
      if (!Array.isArray(val) || !val.length) {
        return (q.decidedForYou && !forExport) ? 'All stand (none reopened)' : '(none)';
      }
      var joined = val.map(function (v) {
        if (v === OTHER_VALUE) return otherAnswer(q);
        var o = (q.options || []).find(function (oo) { return oo.value === v; });
        return o ? o.label : v;
      }).join(forExport ? ' | ' : ', ');
      return (q.decidedForYou && !forExport) ? 'Revisit: ' + joined : joined;
    }
    if (q.type === 'scale') {
      return val == null ? '(not answered)' : String(val);
    }
    if (q.type === 'file-upload') {
      if (!val) return '(no file)';
      if (forExport) return val;
      var metaLine = val.split('\n')[0] || '';
      var mMatch = metaLine.match(/^\[(.+) \| .+ \| (.+)\]$/);
      return mMatch ? mMatch[1] + ' (' + mMatch[2] + ')' : '(file attached)';
    }
    if (q.type === 'segmented') {
      if (!val) return '(not answered)';
      if (val === OTHER_VALUE) return otherAnswer(q);
      var segOpt = (q.options || []).find(function (o) { return o.value === val; });
      return segOpt ? segOpt.label : val;
    }
    if (q.type === 'slider') {
      if (val == null) return '(not answered)';
      if (!forExport && q.anchors && q.anchors.length) {
        return String(val) + ' — ' + nearestAnchorLabel(val, q.anchors);
      }
      return String(val);
    }
    if (q.type === 'priority-rank') {
      if (!Array.isArray(val) || !val.length) return '(not ranked)';
      return val.map(function (v) {
        var o = (q.options || []).find(function (oo) { return oo.value === v; });
        return o ? o.label : v;
      }).join(' > ');
    }
    return val || '(not answered)';
  }

  function padRight(s, n) {
    while (s.length < n) s += ' ';
    return s;
  }

  // Multi-line answers stay visibly attached to their key: continuation lines are
  // indented to the value column, so a paragraph break in a note can't pass for a
  // new entry.
  function indentLines(text, width) {
    return String(text).replace(/\n/g, '\n' + padRight('', width));
  }

  // An answer plus its recommendation marker. The marker goes on the key's own line,
  // so it stays next to the key however many lines the answer runs to. File uploads
  // keep their two-line "[name | type | size]" + data-URL format unchanged.
  function answerText(q, width) {
    var value = displayValue(q, true);
    var marker = recommendationMarker(q);
    if (q.type === 'file-upload') return value + marker;
    var nl = value.indexOf('\n');
    var withMarker = nl === -1 ? value + marker : value.slice(0, nl) + marker + value.slice(nl);
    return indentLines(withMarker, width);
  }

  // Marks whether an answer followed the form's recommendation, so the consuming
  // agent sees where the respondent departed from it without re-reading the spec.
  function recommendationMarker(q) {
    var recVals = recommendedValues(q);
    if (!recVals.length) return '';
    var v = state[q.id];
    var chosen = Array.isArray(v) ? v.map(String) : (v === null || v === undefined || v === '' ? [] : [String(v)]);
    if (!chosen.length) return '';
    var conf = CONFIDENCE_LABELS[q.recommendation.confidence];
    conf = conf ? conf.toLowerCase() : 'confidence not stated';
    var same = chosen.length === recVals.length && chosen.every(function (c) { return recVals.indexOf(c) !== -1; });
    if (same) return '   [= recommended, ' + conf + ']';
    return '   [≠ recommended: ' + recVals.map(function (x) { return optionLabel(q, x); }).join(' | ') + ' (' + conf + ')]';
  }

  // ── Review row helper (XSS-safe; also exported) ──
  function reviewRow(container, q, a, jumpStep) {
    var isEmpty = !a || a === '(not answered)' || a === '(none)' || a === '(skipped)';
    var item = document.createElement('div'); item.className = 'review-item';
    var qEl = document.createElement('div'); qEl.className = 'review-q'; qEl.textContent = q;
    item.appendChild(qEl);
    var aEl = document.createElement('div'); aEl.className = 'review-a' + (isEmpty ? ' empty' : '');
    aEl.textContent = Array.isArray(a) ? (a.length ? a.join(', ') : '(not answered)') : (a || '(not answered)');
    item.appendChild(aEl);
    if (jumpStep) {
      var chg = document.createElement('button');
      chg.type = 'button';
      chg.className = 'review-change';
      chg.textContent = 'Change';
      chg.setAttribute('aria-label', 'Change answer: ' + q);
      chg.addEventListener('click', function () { gotoStep(jumpStep); });
      item.appendChild(chg);
    }
    container.appendChild(item);
  }

  // ── Live refresh for grouped ("All sections") review + export ──
  var groupedRefreshTimer = null;
  function scheduleGroupedRefresh() {
    var groupedEl = document.getElementById('layout-grouped');
    if (!groupedEl || groupedEl.style.display === 'none') return;
    if (groupedRefreshTimer) clearTimeout(groupedRefreshTimer);
    groupedRefreshTimer = setTimeout(function () {
      groupedRefreshTimer = null;
      buildReview('grouped-review-content');
      buildExport('export-text-grouped');
    }, 0);
  }

  // ── Clipboard (file:// safe) ──
  function copyExport(boxId, feedbackId) {
    if (boxId === 'export-text-grouped') buildReview('grouped-review-content');
    else if (boxId === 'export-text') buildReview('wizard-review-content');
    if (typeof window.buildExport === 'function') window.buildExport(boxId);
    else buildExport(boxId);
    var text = document.getElementById(boxId).textContent;
    var feedback = document.getElementById(feedbackId);
    function show() { feedback.classList.add('visible'); setTimeout(function () { feedback.classList.remove('visible'); }, 2000); }
    function fallbackCopy() {
      var ta = document.createElement('textarea');
      ta.value = text; ta.style.cssText = 'position:fixed;opacity:0';
      document.body.appendChild(ta); ta.select(); document.execCommand('copy');
      document.body.removeChild(ta); show();
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(show).catch(fallbackCopy);
    } else {
      fallbackCopy();
    }
  }

  // ── Public surface (inline handlers + custom override hooks) ──
  window.wizardNav = wizardNav;
  window.setLayout = setLayout;
  window.groupedNav = groupedNav;
  window.copyExport = copyExport;
  window.reviewRow = reviewRow;
  window.buildReview = buildReview;
  window.buildExport = buildExport;
  window.gotoStep = gotoStep;
  window.openCritique = openCritique;
  window.formCritique = formCritique;
})();
