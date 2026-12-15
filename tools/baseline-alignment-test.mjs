#!/usr/bin/env node
// Focused verification for Baseline Alignment on display blocks:
//   1. Default-on Agree/Disagree + Add note on display types; respondable: false opts out.
//   2. Wizard <-> grouped sync for stance and notes, plus TOC indicators.
//   3. Text selection inside a display block reveals "Quote in comment" chip and inserts > "quote".
//   4. Export emits --- BASELINE_ALIGNMENT --- with reading rule; untouched blocks stay silent.
//   5. parseExport + record.mjs round-trip cleanly (0 warnings, CRLF/trimmed paste safe, .decisions/ section).
//   6. axe-core WCAG 2.2 AA audit passes across all 5 theme presets with active Agree/Disagree/Note/Chip.
import { chromium } from 'playwright';
import AxeBuilder from '@axe-core/playwright';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { execFileSync, spawnSync } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { SKILL_ROOT } from './lib/build-form.mjs';
import { parseExport } from './lib/parse-export.mjs';

let passes = 0;
let failures = 0;
function check(ok, label, detail) {
  if (ok) { passes++; return; }
  failures++;
  console.error(`  FAIL ${label}${detail ? `\n       ${detail}` : ''}`);
}

async function findFallbackExecutable() {
  const cacheDir = join(homedir(), 'Library', 'Caches', 'ms-playwright');
  if (existsSync(cacheDir)) {
    const dirs = (await readdir(cacheDir)).sort().reverse();
    for (const d of dirs) {
      if (d.startsWith('chromium_headless_shell-')) {
        const p = join(cacheDir, d, 'chrome-headless-shell-mac-arm64', 'chrome-headless-shell');
        if (existsSync(p)) return p;
      }
      if (d.startsWith('chromium-')) {
        const p = join(cacheDir, d, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing');
        if (existsSync(p)) return p;
      }
    }
  }
  const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  return existsSync(chrome) ? chrome : null;
}

async function launchChromium() {
  try {
    return await chromium.launch();
  } catch (err) {
    const executablePath = await findFallbackExecutable();
    if (!executablePath) throw err;
    return await chromium.launch({ executablePath });
  }
}

const work = await mkdtemp(join(tmpdir(), 'if-baseline-'));
const store = join(work, 'store');
const project = join(work, 'project');
await mkdir(project, { recursive: true });
const git = (cwd, ...a) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
git(project, 'init', '-q');
git(project, 'config', 'user.email', 't@example.com');
git(project, 'config', 'user.name', 't');
const env = { ...process.env, INTAKE_FORM_RECORDS: store };
const node = (args, opts = {}) => spawnSync(process.execPath, args, { encoding: 'utf8', env, ...opts });

const spec = {
  title: 'Baseline Alignment Test',
  heading: 'Orientation & Decisions',
  subhead: 'Verifies baseline alignment on display blocks.',
  exportTitle: 'BASELINE ALIGNMENT TEST EXPORT',
  theme: { preset: 'editorial' },
  sections: [
    {
      name: '1 · Baseline',
      questions: [
        {
          id: 'tensions',
          type: 'comparison-cards',
          title: 'Core tensions',
          cards: [
            { title: 'Reuse vs rebuild', body: 'Legacy Turn contains proven mechanisms worth keeping.' },
            { title: 'Parsimony', body: 'Every construct must earn its keep on real backlog cases.' },
          ],
        },
        {
          id: 'assets_and_gaps',
          type: 'table',
          title: 'Assets vs gaps',
          columns: ['Area', 'Observed', 'Provisional gap'],
          rows: [
            ['Telemetry', 'Local otelcol-contrib config exists on disk', 'No OTLP export from feedback-core yet'],
            ['Intent', 'Projects and items exist', 'Items currently anchor to one project slug'],
          ],
        },
        {
          id: 'silent_note',
          type: 'narrative-card',
          title: 'Untouched reference',
          body: 'This block is left blank and should stay out of the export.',
        },
        {
          id: 'non_respondable',
          type: 'narrative-card',
          title: 'Decorative block',
          body: 'This block opts out of baseline reactions.',
          respondable: false,
        },
      ],
    },
    {
      name: '2 · Decisions',
      questions: [
        {
          id: 'proceed',
          type: 'radio',
          kind: 'judgment',
          label: 'Proceed with Stage 1?',
          options: [
            { value: 'yes', label: 'Yes' },
            { value: 'no', label: 'No' },
          ],
        },
      ],
    },
  ],
};

const specPath = join(work, 'spec.json');
const formPath = join(project, 'form.html');
await writeFile(specPath, JSON.stringify(spec, null, 2));

let browser = null;
try {
  let r = node([join(SKILL_ROOT, 'tools', 'build.mjs'), specPath, '--out', formPath]);
  check(r.status === 0, 'build.mjs succeeds', r.stderr);

  browser = await launchChromium();
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

  await page.goto(pathToFileURL(formPath).href);
  await page.waitForFunction(() => !!window.reactions && document.querySelectorAll('.wizard-question').length > 0);

  // 1. Default-on vs respondable: false
  const hasTensionsBar = await page.locator('#layout-wizard .question[data-question-id="tensions"] .baseline-reaction').count();
  const hasOptOutBar = await page.locator('#layout-wizard .question[data-question-id="non_respondable"] .baseline-reaction').count();
  check(hasTensionsBar === 1, 'display block gets baseline reaction bar by default');
  check(hasOptOutBar === 0, 'respondable: false suppresses baseline reaction bar');

  // 2. Click Agree in wizard view, then switch to grouped view and verify sync
  await page.locator('#layout-wizard .question[data-question-id="tensions"] .baseline-btn-agree').click();
  await page.click('#btn-grouped');
  const groupedAgreePressed = await page.locator('#layout-grouped .question[data-question-id="tensions"] .baseline-btn-agree').getAttribute('aria-pressed');
  check(groupedAgreePressed === 'true', 'Agree stance syncs from wizard to grouped view', String(groupedAgreePressed));

  // 3. Select text inside table cell -> "Quote in comment" chip -> inserts quote
  await page.evaluate(() => {
    const td = document.querySelector('#layout-grouped .question[data-question-id="assets_and_gaps"] tbody tr:first-child td:nth-child(3)');
    const range = document.createRange();
    range.selectNodeContents(td);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    td.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  });
  await page.waitForSelector('.baseline-quote-chip:not([hidden])');
  await page.locator('.baseline-quote-chip').click();

  const noteAfterQuote = await page.locator('#layout-grouped .question[data-question-id="assets_and_gaps"] textarea.baseline-note-input').inputValue();
  check(noteAfterQuote === '> "No OTLP export from feedback-core yet"\n', 'Quote chip inserts quoted text', JSON.stringify(noteAfterQuote));

  // 3b. Triple-click / paragraph selection whose endContainer lands on .baseline-reaction at offset 0
  await page.evaluate(() => {
    const q = document.querySelector('#layout-grouped .question[data-question-id="tensions"]');
    const body = q.querySelector('.comparison-card-body');
    const bar = q.querySelector('.baseline-reaction');
    const range = document.createRange();
    range.setStart(body.firstChild, 0);
    range.setEnd(bar, 0);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    body.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  });
  await page.waitForSelector('.baseline-quote-chip:not([hidden])');
  const tripleClickChipVisible = await page.locator('.baseline-quote-chip').isVisible();
  check(tripleClickChipVisible, 'Quote chip appears on triple-click paragraph selection ending at .baseline-reaction offset 0');
  await page.evaluate(() => window.getSelection().removeAllRanges());
  await page.waitForTimeout(60);

  // Mark Disagree and append explanation
  await page.locator('#layout-grouped .question[data-question-id="assets_and_gaps"] .baseline-btn-disagree').click();
  await page.locator('#layout-grouped .question[data-question-id="assets_and_gaps"] textarea.baseline-note-input')
    .fill(noteAfterQuote + 'Check collector health first.\n\nSecond paragraph.');

  // Answer the radio question (in grouped view, without toggling layout)
  await page.locator('#layout-grouped .question[data-question-id="proceed"] label.choice-item:has(input[value="yes"])').click();
  await page.waitForTimeout(30);

  // Regression check for intake-form#8: grouped review & export must refresh live
  // without toggling layout or manually calling buildExport().
  const liveGroupedExport = await page.locator('#export-text-grouped').textContent();
  check(liveGroupedExport.includes('PROCEED:') && liveGroupedExport.includes('Yes') && !liveGroupedExport.includes('(not answered)'),
    'grouped export refreshes live when answering in All-sections view (intake-form#8)', liveGroupedExport.slice(0, 300));
  const liveReviewText = await page.locator('#grouped-review-content').textContent();
  check(liveReviewText.includes('Yes') && liveReviewText.includes('DISAGREE'),
    'grouped review summary refreshes live in All-sections view');

  // Clicking Copy Responses must rebuild export even if window.state changed programmatically
  await page.evaluate(() => { document.getElementById('export-text-grouped').textContent = 'STALE'; });
  await page.locator('#layout-grouped .export-actions button', { hasText: 'Copy Responses' }).click();
  const afterCopyText = await page.locator('#export-text-grouped').textContent();
  check(afterCopyText.includes('PROCEED:') && afterCopyText.includes('Yes') && afterCopyText !== 'STALE',
    'copyExport rebuilds export before copying (intake-form#8)');

  // Check TOC shows disagreed indicator for assets_and_gaps and ends with Review & export
  const tocText = await page.locator('.toc-item.is-display.is-flagged').textContent();
  check(tocText && tocText.includes('Assets vs gaps') && tocText.includes('≠'), 'TOC flags disagreed display block', String(tocText));
  const lastTocLabel = await page.locator('.toc-group').last().locator('.toc-item-label').textContent();
  check(lastTocLabel === 'Review & export', 'Review & export is the final TOC section', String(lastTocLabel));
  await page.locator('.toc-item.is-review').click();
  const exportVisibleInGrouped = await page.locator('#export-text-grouped').isVisible();
  check(exportVisibleInGrouped, 'clicking Review & export in TOC shows export in grouped view');

  // 4. Export & verify structure (compact by default; full context behind opt-in toggle)
  const exportText = await page.evaluate(() => window.buildExport('export-text-grouped'));
  check(exportText.includes(`Source: ${formPath}`), 'compact export includes local form path for provenance', exportText.split('\n').slice(0, 4).join(' | '));
  check(exportText.includes('--- BASELINE_ALIGNMENT ---'), 'compact export includes BASELINE_ALIGNMENT block');
  check(!exportText.includes('--- How to read this ---'), 'compact export omits How to read this boilerplate by default');
  check(!exportText.includes('--- Record this before acting ---'), 'compact export omits record footer boilerplate by default');
  check(exportText.includes('TENSIONS:') && exportText.includes('AGREE'), 'export includes AGREE stance');
  check(exportText.includes('ASSETS_AND_GAPS:') && exportText.includes('DISAGREE'), 'export includes DISAGREE stance');
  check(!exportText.includes('SILENT_NOTE:'), 'untouched display block stays out of export');
  check(exportText.indexOf('--- BASELINE_ALIGNMENT ---') < exportText.indexOf('PROCEED:'), 'BASELINE_ALIGNMENT precedes question answers');

  // Toggle "Include full context" on -> adds reading rule & record footer, syncs both views
  await page.locator('#layout-grouped input.export-context-checkbox').check();
  const fullExportText = await page.locator('#export-text-grouped').textContent();
  check(fullExportText.includes('--- How to read this ---') && fullExportText.includes('BASELINE_ALIGNMENT records reactions'),
    'toggling Include full context adds reading rule');
  check(fullExportText.includes('--- Record this before acting ---'), 'toggling Include full context adds record footer');
  const wizardCtxChecked = await page.locator('#layout-wizard input.export-context-checkbox').isChecked();
  check(wizardCtxChecked, 'Include full context toggle syncs across grouped and wizard views');
  await page.locator('#layout-grouped input.export-context-checkbox').uncheck();

  // 5. parseExport + record.mjs round-trip
  const parsed = parseExport(exportText, spec);
  check(parsed.warnings.length === 0, 'parseExport raises zero warnings', parsed.warnings.join(' | '));
  check(parsed.baseline.tensions?.stance === 'agree', 'tensions parsed as agree', JSON.stringify(parsed.baseline.tensions));
  check(parsed.baseline.assets_and_gaps?.stance === 'disagree', 'assets_and_gaps parsed as disagree', JSON.stringify(parsed.baseline.assets_and_gaps));
  check(
    parsed.baseline.assets_and_gaps?.note === '> "No OTLP export from feedback-core yet"\nCheck collector health first.\n\nSecond paragraph.',
    'multi-line quoted baseline note round-trips verbatim',
    JSON.stringify(parsed.baseline.assets_and_gaps?.note),
  );
  check(!parsed.baseline.silent_note, 'untouched block absent from parsed.baseline');

  // Damaged paste (CRLF + trailing space stripped)
  const crlf = exportText.split('\n').map((l) => l.replace(/\s+$/, '')).join('\r\n');
  const parsedCrlf = parseExport(crlf, spec);
  check(isDeepStrictEqual(parsedCrlf.baseline, parsed.baseline), 'CRLF/trimmed paste parses identically');

  // record.mjs writes ## Baseline alignment to .decisions/*.md
  const exportFile = join(work, 'export.txt');
  await writeFile(exportFile, exportText);
  r = node([join(SKILL_ROOT, 'tools', 'record.mjs'), exportFile], { cwd: work });
  check(r.status === 0, 'record.mjs succeeds', r.stderr);
  const decFiles = (await readdir(join(project, '.decisions'))).filter((f) => f.endsWith('.md'));
  const decMd = decFiles.length ? await readFile(join(project, '.decisions', decFiles[0]), 'utf8') : '';
  check(decMd.includes('## Baseline alignment') && decMd.includes('`ASSETS_AND_GAPS`') && decMd.includes('DISAGREE'),
    '.decisions/*.md records baseline alignment', decMd.slice(0, 600));

  // 6. Axe-core WCAG 2.2 AA check across all 5 themes with active controls
  await page.emulateMedia({ reducedMotion: 'reduce' });
  for (const preset of ['default', 'editorial', 'terminal', 'kraft', 'studio']) {
    await page.evaluate((p) => { document.documentElement.dataset.theme = p; }, preset);
    await page.waitForTimeout(450);
    const axe = await new AxeBuilder({ page })
      .include('.baseline-reaction')
      .withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'])
      .analyze();
    check(axe.violations.length === 0, `axe WCAG 2.2 AA clean on theme "${preset}"`,
      axe.violations.map((v) => `${v.id}: ${v.nodes.map((n) => `${n.target.join(' ')} (${n.failureSummary})`).join(' | ')}`).join('; '));
  }

  check(errors.length === 0, 'zero console/page errors', errors.join(' | '));
} finally {
  if (browser) await browser.close();
  await rm(work, { recursive: true, force: true });
}

if (failures > 0) {
  console.error(`[baseline-alignment-test] FAILED  checks=${passes + failures}  failures=${failures}`);
  process.exit(1);
}
console.log(`[baseline-alignment-test] OK  checks=${passes}  failures=0`);
