#!/usr/bin/env node
// Behavioral tests for tools/build.mjs lints (intake-form#5):
//   1. Unencoded literal '#' in embedded-media data:image/svg+xml URIs fails build.
//   2. Relative sources[].url missing relative to --out emits a build warning without failing.
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SKILL_ROOT, validateSpec, lintRelativeSources } from './lib/build-form.mjs';

let passes = 0;
let failures = 0;
function check(ok, label, detail) {
  if (ok) { passes++; return; }
  failures++;
  console.error(`  FAIL ${label}${detail ? `\n       ${detail}` : ''}`);
}

const work = await mkdtemp(join(tmpdir(), 'if-build-lint-'));
const build = (specPath, outPath) => spawnSync(
  process.execPath,
  [join(SKILL_ROOT, 'tools', 'build.mjs'), specPath, '--out', outPath, '--no-record'],
  { encoding: 'utf8' },
);

// 1. SVG data URI with literal '#' fails validateSpec and tools/build.mjs
const badSvgSpec = {
  title: 'Bad SVG',
  sections: [{
    name: 'Media',
    questions: [{
      id: 'bad_svg',
      type: 'embedded-media',
      src: 'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg"><rect fill="#2f6df6"/></svg>',
      alt: 'Broken SVG',
    }],
  }],
};
const badVal = validateSpec(badSvgSpec);
check(!badVal.ok && badVal.errors.some((e) => e.includes('literal "#"') && e.includes('%23')),
  'validateSpec rejects unencoded "#" in data:image/svg+xml URI', JSON.stringify(badVal.errors));

const badSvgPath = join(work, 'bad-svg.json');
await writeFile(badSvgPath, JSON.stringify(badSvgSpec, null, 2));
const badRes = build(badSvgPath, join(work, 'out', 'bad-svg.html'));
check(badRes.status === 1 && /literal "#"/.test(badRes.stderr),
  'build.mjs exits non-zero with clear error on unencoded "#" in SVG data URI', badRes.stderr);

// 2. Properly percent-encoded SVG data URI passes cleanly
const goodSvgSpec = {
  title: 'Good SVG',
  sections: [{
    name: 'Media',
    questions: [{
      id: 'good_svg',
      type: 'embedded-media',
      src: 'data:image/svg+xml;utf8,%3Csvg%20xmlns=%22http://www.w3.org/2000/svg%22%3E%3Crect%20fill=%22%232f6df6%22/%3E%3C/svg%3E',
      alt: 'Valid SVG',
    }],
  }],
};
const goodSvgPath = join(work, 'good-svg.json');
await writeFile(goodSvgPath, JSON.stringify(goodSvgSpec, null, 2));
const goodSvgRes = build(goodSvgPath, join(work, 'out', 'good-svg.html'));
check(goodSvgRes.status === 0 && goodSvgRes.stderr.trim() === '',
  'build.mjs passes percent-encoded SVG data URI with no errors or warnings', goodSvgRes.stderr);

// 3. Relative sources[].url checks relative to --out
await mkdir(join(work, 'docs'), { recursive: true });
await writeFile(join(work, 'docs', 'existing brief.md'), '# Brief\n');

const sourcesSpec = {
  title: 'Sources lint',
  sources: [
    { url: './docs/existing%20brief.md', label: 'Existing encoded relative file' },
    { url: './docs/missing-root.md#sec', label: 'Missing relative file' },
    { url: 'https://example.com/nonexistent-remote', label: 'External URL ignored' },
    { url: '#in-page-anchor', label: 'Fragment ignored' },
  ],
  sections: [{
    name: 'Decisions',
    questions: [{
      id: 'q1',
      type: 'radio',
      label: 'Ship it?',
      sources: ['../nope.md', { url: 'docs/existing brief.md', label: 'Bare relative existing' }],
      options: [
        { value: 'yes', label: 'Yes', branch: { id: 'b1', type: 'text', label: 'Why?', sources: ['./branch-missing.md'] } },
        { value: 'no', label: 'No' },
      ],
    }],
  }],
};

const outHtml = join(work, 'form.html');
const lintWarnings = lintRelativeSources(sourcesSpec, outHtml);
check(lintWarnings.length === 3,
  'lintRelativeSources flags missing root, question, and branch relative links only', JSON.stringify(lintWarnings));
check(lintWarnings.some((w) => w.includes('spec.sources[1]') && w.includes('./docs/missing-root.md#sec')),
  'warns on missing root relative link with fragment stripped', JSON.stringify(lintWarnings));
check(lintWarnings.some((w) => w.includes('question "q1".sources[0]') && w.includes('../nope.md')),
  'warns on missing string-shorthand question relative link', JSON.stringify(lintWarnings));
check(lintWarnings.some((w) => w.includes('question "b1".sources[0]') && w.includes('./branch-missing.md')),
  'warns on missing branch question relative link', JSON.stringify(lintWarnings));

const sourcesPath = join(work, 'sources.json');
await writeFile(sourcesPath, JSON.stringify(sourcesSpec, null, 2));
const srcRes = build(sourcesPath, outHtml);
check(srcRes.status === 0, 'build.mjs succeeds (exit 0) when only relative source warnings occur', srcRes.stderr);
check(srcRes.stderr.includes('[build] warning:') && srcRes.stderr.includes('missing-root.md'),
  'build.mjs prints relative source warnings to stderr', srcRes.stderr);

await rm(work, { recursive: true, force: true });
console.log(`[build-lint-test] ${failures ? 'FAIL' : 'OK'}  checks=${passes + failures}  failures=${failures}`);
process.exit(failures ? 1 : 0);
