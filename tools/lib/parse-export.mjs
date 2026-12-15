// Parses the text export that ifbase.js produces back into structured answers.
//
// The export is human-first, so parsing needs the spec: keys map to questions,
// labels map back to option values, and the key column width tells continuation
// lines apart from new keys. Since v1.4.0 the format is unambiguous given the
// spec: every continuation line is indented to the value column, and the
// recommendation marker sits on the key's own line.
import { iterQuestions, DISPLAY_TYPES } from './build-form.mjs';

// Mirrors ifbase.js. tools/record-test.mjs fails if the two drift.
export const SKIP_REASONS = [
  { value: 'not_applicable', label: "Doesn't apply" },
  { value: 'dont_know',      label: "Don't know" },
  { value: 'prefer_not',     label: 'Prefer not to say' },
];
export const CRITIQUE_KINDS = [
  { value: 'wrong_level',    label: 'Wrong level of detail' },
  { value: 'too_specific',   label: 'Too specific / in the weeds' },
  { value: 'underspecified', label: 'Too vague to answer' },
  { value: 'missing_topic',  label: 'Missing the real question' },
  { value: 'irrelevant',     label: 'Not relevant to this work' },
];
export const OTHER_VALUE = '__other__';

const NON_ANSWER_TYPES = DISPLAY_TYPES;
const EMPTY_VALUES = new Set(['(not answered)', '(none)', '(no file)', '(not ranked)']);
const BLOCK_HEADER_RE = /^--- (.+?) ---$/;
const UNTOUCHED_RE = /\s+\[UNTOUCHED DEFAULT (?:\u2014|\u2013|\uFFFD+|--|-) not confirmed by respondent\]$/;
const FOLLOWED_MARKER_RE = /\s+\[=\s*recommended(?:,\s*(.+?))?\]$/i;
const DEPARTED_MARKER_RE = /\s+\[(?!=\s*recommended)[^\]]*?recommended:\s*(.+?)(?:\s*\(([^()]+)\))?\]$/i;
const ANY_REC_MARKER_RE = /\s+\[[^\]]*\brecommended\b[^\]]*\]$/i;

const UNICODE_ASCII_MAP = [
  [/\u2265/g, '>='],
  [/\u2264/g, '<='],
  [/\u2260/g, '!='],
  [/\u2248/g, '~='],
  [/\u2192/g, '->'],
  [/\u2190/g, '<-'],
  [/\u2194/g, '<->'],
  [/\u00D7/g, 'x'],
  [/[\u2212\u2013\u2014]/g, '-'],
  [/\u2026/g, '...'],
  [/[\u2018\u2019]/g, "'"],
  [/[\u201C\u201D]/g, '"'],
  [/\u00A0/g, ' '],
];

function normalizeUnicode(s) {
  let out = String(s).normalize('NFKC');
  for (const [re, rep] of UNICODE_ASCII_MAP) out = out.replace(re, rep);
  return out.replace(/\s+/g, ' ').trim();
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Build a regex for an option label containing non-ASCII characters so copy/paste
// mangling (e.g. ≥ -> \uFFFD, ?, >=, or mojibake bytes) still matches uniquely.
function mangledLabelRegex(label) {
  if (!/[^\x00-\x7F]/.test(label)) return null;
  const parts = label.split(/([^\x00-\x7F]+)/);
  const pattern = parts.map((part, idx) => {
    if (!part) return '';
    if (idx % 2 === 0) {
      return escapeRe(part).replace(/\\ /g, '\\s+').replace(/ +/g, '\\s+');
    }
    const alts = new Set([escapeRe(part), '\\uFFFD+', '\\?', '[^\\x00-\\x7F]+']);
    const norm = normalizeUnicode(part);
    if (norm && norm !== part) alts.add(escapeRe(norm));
    return `(?:${[...alts].join('|')})`;
  }).join('');
  return new RegExp(`^${pattern}$`);
}

// Same formula as buildExport: top-level questions only, branches excluded.
export function keyWidthFor(spec) {
  let w = 16;
  for (const sec of spec.sections || []) {
    for (const q of sec.questions || []) {
      if (NON_ANSWER_TYPES.has(q.type)) continue;
      w = Math.max(w, String(q.exportKey || q.id).toUpperCase().length + 7);
    }
  }
  return w;
}

export function baselineKeyWidthFor(spec) {
  let w = 16;
  for (const sec of spec.sections || []) {
    for (const q of sec.questions || []) {
      if (!NON_ANSWER_TYPES.has(q.type)) continue;
      w = Math.max(w, String(q.exportKey || q.id).toUpperCase().length + 7);
    }
  }
  return w;
}

function exportKey(q) {
  return String(q.exportKey || q.id).toUpperCase();
}

function stripIndent(line, width) {
  let n = 0;
  while (n < width && (line[n] === ' ' || line[n] === '\t' || line[n] === '\u00A0')) n++;
  return line.slice(n);
}

function otherEnabled(spec, q) {
  if (!['radio', 'checkbox', 'segmented'].includes(q.type)) return false;
  if (q.other === false) return false;
  if (spec.other === false && q.other !== true) return false;
  return !(q.options || []).some((o) => o && (o.other === true || String(o.value).toLowerCase() === 'other'));
}

function matchOption(q, text) {
  const opts = q.options || [];
  const byLabel = opts.find((o) => o && o.label === text);
  if (byLabel) return String(byLabel.value);
  const byValue = opts.find((o) => o && String(o.value) === text);
  if (byValue) return String(byValue.value);
  // Unicode comparison / punctuation normalization (e.g. ≥ <-> >=, — <-> -).
  const normText = normalizeUnicode(text);
  const normMatches = opts.filter((o) => o && o.label && normalizeUnicode(o.label) === normText);
  if (normMatches.length === 1) return String(normMatches[0].value);
  // Replacement-character / mangled non-ASCII fallback (require a unique match so
  // two options differing only in the mangled symbol are never guessed ambiguously).
  const mangledMatches = opts.filter((o) => {
    if (!o || !o.label) return false;
    const re = mangledLabelRegex(o.label);
    return re && re.test(text.trim());
  });
  if (mangledMatches.length === 1) return String(mangledMatches[0].value);
  // The renderer adds "Not sure" to factual questions (exported as its value before v1.5.0).
  if (q.kind === 'factual' && !opts.some((o) => o && o.unsure) && (text === 'Not sure' || text === 'not_sure')) return 'not_sure';
  return null;
}

function parseOther(text) {
  if (text === 'Other (no details given)') return { other: '' };
  if (text.startsWith('Other: ')) return { other: text.slice('Other: '.length) };
  return null;
}

// Split "a | b | c" back into option values. A label may itself contain the
// separator, so prefer the longest run of tokens that is a known label.
function splitLabels(spec, q, text, sep) {
  const tokens = text.split(sep);
  const values = [];
  let other = null;
  const unknown = [];
  let i = 0;
  const longestMatch = (from) => {
    for (let j = tokens.length; j > from; j--) {
      const v = matchOption(q, tokens.slice(from, j).join(sep));
      if (v !== null) return { v, next: j };
    }
    return null;
  };
  while (i < tokens.length) {
    const m = longestMatch(i);
    if (m) { values.push(m.v); i = m.next; continue; }
    if (otherEnabled(spec, q) && parseOther(tokens[i]) && other === null) {
      // Other text runs until the next token that starts a known label.
      let j = i + 1;
      while (j < tokens.length && !longestMatch(j)) j++;
      other = parseOther(tokens.slice(i, j).join(sep)).other;
      values.push(OTHER_VALUE);
      i = j;
      continue;
    }
    unknown.push(tokens[i]);
    i++;
  }
  return { values, other, unknown };
}

function parseValue(spec, q, text, warnings) {
  const key = exportKey(q);
  switch (q.type) {
    case 'radio':
    case 'segmented': {
      const v = matchOption(q, text);
      if (v !== null) return { value: v };
      if (otherEnabled(spec, q)) {
        const o = parseOther(text);
        if (o) return { value: OTHER_VALUE, other: o.other };
      }
      // "Label — conditional text" when a reveals option was chosen.
      if (q.type === 'radio' && q.conditional) {
        const condSep = / (?:\u2014|\u2013|\uFFFD+|--|-) /;
        for (const opt of q.options || []) {
          if (!opt || !opt.reveals) continue;
          if (text.startsWith(opt.label + ' — ')) {
            return { value: String(opt.value), conditional: text.slice(opt.label.length + 3) };
          }
          const sepMatch = text.match(condSep);
          if (sepMatch) {
            const head = text.slice(0, sepMatch.index);
            if (matchOption({ options: [opt] }, head) === String(opt.value)) {
              return { value: String(opt.value), conditional: text.slice(sepMatch.index + sepMatch[0].length) };
            }
          }
        }
      }
      warnings.push(`${key}: answer ${JSON.stringify(text)} matches no option; kept as text`);
      return { value: text, unmatched: true };
    }
    case 'checkbox': {
      const { values, other, unknown } = splitLabels(spec, q, text, ' | ');
      if (unknown.length) warnings.push(`${key}: ${unknown.length} item(s) match no option: ${JSON.stringify(unknown)}`);
      const out = { value: values };
      if (other !== null) out.other = other;
      if (unknown.length) out.unmatched = unknown;
      return out;
    }
    case 'priority-rank': {
      const { values, unknown } = splitLabels(spec, q, text, ' > ');
      if (unknown.length) warnings.push(`${key}: ${unknown.length} ranked item(s) match no option`);
      return unknown.length ? { value: values, unmatched: unknown } : { value: values };
    }
    case 'scale':
    case 'slider': {
      const n = Number(text);
      if (!Number.isFinite(n)) {
        warnings.push(`${key}: expected a number, got ${JSON.stringify(text)}`);
        return { value: text, unmatched: true };
      }
      return { value: n };
    }
    case 'file-upload': {
      const [head, ...rest] = text.split('\n');
      const m = head.match(/^\[(.+) \| (.+) \| (.+)\]$/);
      const dataUrl = rest.join('\n');
      return { value: m ? { name: m[1], mime: m[2], size: m[3], dataUrlLength: dataUrl.length } : head };
    }
    default:
      return { value: text };
  }
}

function questionIndex(spec) {
  const byKey = new Map();
  for (const { question: q, sectionName, viaBranch } of iterQuestions(spec)) {
    if (!q || NON_ANSWER_TYPES.has(q.type)) continue;
    byKey.set(exportKey(q), { q, section: sectionName, viaBranch });
  }
  return byKey;
}

function displayIndex(spec) {
  const byKey = new Map();
  for (const { question: q, sectionName } of iterQuestions(spec)) {
    if (!q || !NON_ANSWER_TYPES.has(q.type)) continue;
    byKey.set(exportKey(q), { q, section: sectionName });
  }
  return byKey;
}

function readMarker(line) {
  let m = line.match(FOLLOWED_MARKER_RE);
  if (m) {
    return {
      line: line.slice(0, m.index),
      marker: { followed: true, confidence: m[1] || null },
    };
  }
  m = line.match(DEPARTED_MARKER_RE);
  if (m) {
    return {
      line: line.slice(0, m.index),
      marker: { followed: false, recommendedLabels: m[1], confidence: m[2] || null },
    };
  }
  m = line.match(ANY_REC_MARKER_RE);
  if (m) {
    return {
      line: line.slice(0, m.index),
      marker: { followed: null, raw: m[0].trim() },
    };
  }
  return { line, marker: null };
}

// Read "KEY: value" entries plus their continuation lines. A line at column 0
// starts an entry only if its key is one we expect; everything else at column 0
// ends the block. An empty line is a paragraph break inside an entry when the
// next non-empty line is indented (pasting can strip the indent's spaces).
// Lenient mode is for exports from before v1.4.0, whose continuation lines were
// not indented: an unknown column-0 line joins the entry above it.
function readEntries(lines, start, width, isKnownKey, lenient = false, warnings = [], isFileKey = () => false) {
  const entries = [];
  const keyOf = (l) => { const m = l.match(/^([^\s:][^:]*):(.*)$/); return m && isKnownKey(m[1]) ? m : null; };
  const absorbable = (l) => lenient && entries.length > 0 && l.trim() !== '' && !BLOCK_HEADER_RE.test(l.trim()) && !keyOf(l);
  const isIndented = (l) => l.startsWith(' ') || l.startsWith('\t') || l.startsWith('\u00A0');
  let i = start;
  for (; i < lines.length; i++) {
    const line = lines[i];
    if (line === '' || /^\s+$/.test(line)) {
      let j = i + 1;
      while (j < lines.length && lines[j].trim() === '') j++;
      if (entries.length && j < lines.length && (isIndented(lines[j]) || absorbable(lines[j]))) {
        for (let k = i; k < j; k++) entries[entries.length - 1].lines.push('');
        i = j - 1;
        continue;
      }
      // An answer that ends in a newline leaves one indent-only line before the
      // next key; keep the newline and read on.
      if (entries.length && j === i + 1 && j < lines.length && keyOf(lines[j])) {
        entries[entries.length - 1].lines.push('');
        continue;
      }
      break;
    }
    if (isIndented(line)) {
      if (entries.length) entries[entries.length - 1].lines.push(stripIndent(line, width));
      continue;
    }
    const m = keyOf(line);
    if (!m && absorbable(line)) {
      entries[entries.length - 1].lines.push(line);
      warnings.push(`line ${i + 1}: unindented continuation joined to ${entries[entries.length - 1].key} (pre-v1.4 export)`);
      continue;
    }
    if (!m) break;
    // Strip at most the column padding of actual whitespace after `:`. Keeps
    // intentional leading spaces on intact exports while never clipping answer
    // text when a paste medium collapses spaces after `KEY:`.
    const pad = Math.max(1, width - (m[1].length + 1));
    const first = stripIndent(m[2], pad);
    entries.push({ key: m[1], lines: [first] });
    // A file upload exports "[name | mime | size]" and then its data URL flush left.
    if (isFileKey(m[1]) && /^\[.+ \| .+ \| .+\]$/.test(first) && i + 1 < lines.length) {
      entries[entries.length - 1].lines.push(lines[++i]);
    }
  }
  return { entries, next: i };
}

export function parseExport(text, spec) {
  const warnings = [];
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
  const width = keyWidthFor(spec);
  const bWidth = baselineKeyWidthFor(spec);
  const index = questionIndex(spec);
  const dIndex = displayIndex(spec);
  const result = {
    title: null, formId: null, source: null, critique: null, baseline: {}, answers: {}, order: [],
    knownContext: [], routing: {}, recordFooter: false, warnings,
  };

  let i = lines.findIndex((l) => /^=== .* ===$/.test(l.trim()));
  if (i === -1) throw new Error('not an intake-form export: no "=== … ===" header line');
  result.title = lines[i].trim().replace(/^=== /, '').replace(/ ===$/, '');
  i++;
  const idLine = (lines[i] || '').match(/^Form id: (\S+)\s*$/);
  if (idLine) { result.formId = idLine[1]; i++; }
  const srcLine = (lines[i] || '').match(/^Source:\s*(.+?)\s*$/);
  if (srcLine) { result.source = srcLine[1]; i++; }

  const knownKey = (k) => {
    if (index.has(k)) return true;
    const base = k.replace(/_(NOTE|FLAG)$/, '');
    return base !== k && index.has(base);
  };
  const knownBaselineKey = (k) => {
    if (dIndex.has(k)) return true;
    const base = k.replace(/_NOTE$/, '');
    return base !== k && dIndex.has(base);
  };

  let sawAnswers = false;
  while (i < lines.length) {
    const line = lines[i].replace(/\s+$/, '');
    const header = line.match(BLOCK_HEADER_RE);
    if (line === '') { i++; continue; }
    if (header) {
      const name = header[1];
      i++;
      if (name === 'How to read this') {
        while (i < lines.length && lines[i].trim() !== '') i++;
      } else if (name === 'FORM_CRITIQUE (read first)') {
        const { entries, next } = readEntries(lines, i, width, (k) => k === 'PROBLEM' || k === 'DETAIL');
        result.critique = { problems: [], detail: null };
        for (const e of entries) {
          const v = e.lines.join('\n');
          if (e.key === 'PROBLEM') {
            result.critique.problems = v.split(' | ').map((label) => {
              const k = CRITIQUE_KINDS.find((c) => c.label === label);
              return k ? k.value : label;
            });
          } else result.critique.detail = v;
        }
        i = next;
      } else if (name === 'BASELINE_ALIGNMENT') {
        const { entries, next } = readEntries(lines, i, bWidth, knownBaselineKey, false, warnings);
        for (const e of entries) {
          const textVal = e.lines.join('\n');
          if (dIndex.has(e.key)) {
            const { q, section } = dIndex.get(e.key);
            const rawStance = textVal.trim().toLowerCase();
            const stance = rawStance === 'agree' || rawStance === 'disagree' ? rawStance : null;
            result.baseline[q.id] = result.baseline[q.id] || {
              id: q.id, key: e.key, type: q.type,
              label: q.title || q.tocLabel || q.label || q.id,
              section, stance: null, note: null,
            };
            result.baseline[q.id].stance = stance;
          } else if (e.key.endsWith('_NOTE')) {
            const base = e.key.slice(0, -5);
            const info = dIndex.get(base);
            if (info) {
              const { q, section } = info;
              result.baseline[q.id] = result.baseline[q.id] || {
                id: q.id, key: base, type: q.type,
                label: q.title || q.tocLabel || q.label || q.id,
                section, stance: null, note: null,
              };
              result.baseline[q.id].note = textVal;
            }
          }
        }
        i = next;
      } else if (name === 'Context already known') {
        while (i < lines.length && lines[i].trim() !== '' && !BLOCK_HEADER_RE.test(lines[i])) {
          result.knownContext.push(lines[i]);
          i++;
        }
      } else if (name === 'Routing suggestion') {
        while (i < lines.length && lines[i].trim() !== '' && !BLOCK_HEADER_RE.test(lines[i])) {
          const m = lines[i].match(/^(.*?)\s*-> (.*)$/);
          if (m) result.routing[m[1]] = m[2];
          i++;
        }
      } else {
        if (name === 'Record this before acting') result.recordFooter = true;
        while (i < lines.length && lines[i].trim() !== '' && !BLOCK_HEADER_RE.test(lines[i])) i++;
      }
      continue;
    }
    if (!sawAnswers) {
      const isFileKey = (k) => index.has(k) && index.get(k).q.type === 'file-upload';
      const { entries, next } = readEntries(lines, i, width, knownKey, !result.formId, warnings, isFileKey);
      if (entries.length) {
        sawAnswers = true;
        applyEntries(entries, spec, index, result);
        i = next;
        continue;
      }
    }
    warnings.push(`line ${i + 1} not understood: ${JSON.stringify(line.slice(0, 80))}`);
    i++;
  }

  // Questions the export never mentions: branch follow-ups that were not shown.
  for (const [key, { q, section, viaBranch }] of index) {
    if (!result.answers[q.id]) {
      result.answers[q.id] = baseAnswer(q, key, section, viaBranch, viaBranch ? 'not_shown' : 'missing');
      if (!viaBranch) warnings.push(`${key}: missing from the export`);
    }
  }
  return result;
}

function baseAnswer(q, key, section, viaBranch, status) {
  return {
    id: q.id, key, type: q.type, label: q.label || q.title || q.id, section,
    viaBranch, status, value: null,
  };
}

function applyEntries(entries, spec, index, result) {
  for (const e of entries) {
    const text = e.lines.join('\n');
    if (index.has(e.key) && !result.answers[index.get(e.key).q.id]) {
      const { q, section, viaBranch } = index.get(e.key);
      result.answers[q.id] = interpretAnswer(spec, q, e.key, section, viaBranch, text, result.warnings);
      result.order.push(q.id);
      continue;
    }
    const sfx = e.key.match(/^(.*)_(NOTE|FLAG)$/);
    const target = sfx && index.get(sfx[1]);
    if (!target) { result.warnings.push(`${e.key}: unexpected key`); continue; }
    const a = result.answers[target.q.id];
    if (!a) { result.warnings.push(`${e.key}: appears before its question`); continue; }
    if (sfx[2] === 'NOTE') a.note = text;
    else {
      const sepMatch = text.match(/ (?:\u2014|\u2013|\uFFFD+|--|-) /);
      const label = sepMatch ? text.slice(0, sepMatch.index) : text;
      const kind = CRITIQUE_KINDS.find((c) => c.label === label);
      a.flag = {
        kind: kind ? kind.value : label,
        note: sepMatch ? text.slice(sepMatch.index + sepMatch[0].length) : '',
      };
    }
  }
}

function interpretAnswer(spec, q, key, section, viaBranch, text, warnings) {
  const a = baseAnswer(q, key, section, viaBranch, 'answered');
  a.raw = text;
  const lines = text.split('\n');
  const skip = lines.length === 1 && text.match(/^SKIPPED(?: \((.+)\))?$/);
  if (skip) {
    a.status = 'skipped';
    const r = SKIP_REASONS.find((s) => s.label === skip[1]);
    a.skipReason = r ? r.value : (skip[1] || null);
    return a;
  }
  let body = text;
  if (UNTOUCHED_RE.test(lines[0])) {
    a.status = 'untouched';
    body = [lines[0].replace(UNTOUCHED_RE, ''), ...lines.slice(1)].join('\n');
  }
  // The marker is on the key's line; a file upload appends it after its data URL.
  // Only strip recommendation markers on questions that actually have one, so
  // free-text answers ending in "[...recommended...]" are preserved verbatim.
  let marker = null;
  if (q.recommendation) {
    const markerLineIdx = q.type === 'file-upload' ? lines.length - 1 : 0;
    const bodyLines = body.split('\n');
    const stripped = readMarker(bodyLines[markerLineIdx]);
    bodyLines[markerLineIdx] = stripped.line;
    marker = stripped.marker;
    body = bodyLines.join('\n');
  }
  if (EMPTY_VALUES.has(body)) {
    a.status = 'unanswered';
    return a;
  }
  Object.assign(a, parseValue(spec, q, body, warnings));
  if (q.recommendation) {
    const rv = q.recommendation.value;
    const recVals = Array.isArray(rv) ? rv.map(String) : [String(rv)];
    a.recommendation = {
      value: Array.isArray(rv) ? recVals : String(rv),
      confidence: q.recommendation.confidence || null,
      because: q.recommendation.because || null,
    };
    if (marker && typeof marker.followed === 'boolean') {
      a.followed = marker.followed;
    } else if (!a.unmatched && a.status === 'answered') {
      const chosen = Array.isArray(a.value) ? a.value.map(String) : (a.value == null ? [] : [String(a.value)]);
      a.followed = chosen.length > 0
        ? (chosen.length === recVals.length && chosen.every((c) => recVals.includes(c)))
        : null;
    } else {
      a.followed = null;
    }
  }
  return a;
}
