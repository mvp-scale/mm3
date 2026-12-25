/**
 * Our code as classifier evidence: each `where` entry ("path" or "path:start-end") becomes one evidence file,
 * redacted and size-capped. Paths must stay inside the project, symlinks resolved; a folder or a bad line range
 * is a Stop. This is the one place line ranges are checked — schema-check.ts already confirmed the shape; a range
 * that starts past the end or holds only blank lines is a Stop too, and one that overshoots the end gets a note.
 *
 * An oversized entry is a Stop by default (C-169, C-170), not the silent per-file/total truncation this used
 * to do: a `where:` entry the user typed is worth stopping on and asking them to narrow, rather than quietly
 * sending the classifier less than they think it saw. The one exception is `stopOnOversize: false` (C-171):
 * evidence MM3 itself chose, not the user — today, only drill.ts's flat one-subject proof of a sweep
 * item's own whole-file range — keeps the old truncate-with-a-note behavior, since there's no `where:` for
 * anyone to narrow.
 */
import { closeSync, fstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { DEFAULT_CONFIG } from '../config/defaults.ts';
import { redact } from '../ledger/redact.ts';
import { isOutside } from './paths.ts';
import { isBinary } from '../util/text.ts';

export const EVIDENCE_LIMITS = { perFileChars: DEFAULT_CONFIG.evidence.perItemChars, totalChars: DEFAULT_CONFIG.evidence.totalChars } as const;

/** What a project's `evidence.perItemChars` / `evidence.totalChars` pass in; omitted, EVIDENCE_LIMITS. */
export interface EvidenceCaps {
  perFileChars: number;
  totalChars: number;
}

export interface CodeEvidence {
  files: Record<string, string>;
  notes: string[];
  /** Some code asked for was not sent (over a cap): nothing judged on it passes. */
  cut?: boolean;
}

export type EvidenceResult = { ok: true; evidence: CodeEvidence } | { ok: false; errors: string[] };

export interface ReadCodeEvidenceOptions {
  /** Default true: an oversized entry stops instead of being truncated. Pass false only for a range MM3
   *  itself picked (never a user-typed `where:`), which keeps the old truncate-with-a-note behavior. */
  stopOnOversize?: boolean;
  /** The caps to apply (config's `evidence:`); default EVIDENCE_LIMITS. */
  limits?: EvidenceCaps;
}

const fmt = (n: number): string => n.toLocaleString('en-US');

const LINES = /^(\d+)(?:-(\d+))?$/;
const TAIL = /:(\d+(?:-\d+)?)$/u;

/** "start" or "start-end" with 1 ≤ start ≤ end, else undefined. */
function lineRange(lines: string): { start: number; end: number } | undefined {
  const m = LINES.exec(lines);
  if (!m) return undefined;
  const start = Number(m[1]);
  const end = m[2] === undefined ? start : Number(m[2]);
  return start >= 1 && start <= end ? { start, end } : undefined;
}

// A key block is the one secret spanning lines, and redact() folds it into one: a range inside it would miss the BEGIN
// line, and one after it would shift. So before cutting, each of its lines is blanked in place.
const KEY_BLOCK = /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----(?:[\s\S]*?-----END [A-Z ]{0,40}PRIVATE KEY-----|[\s\S]*)/g;

/** Lines start..end of `text`, redacted as part of the whole file, so a cut can't separate a secret from what marks it. */
function redactedRange(text: string, start: number, end: number): string {
  const blanked = text.replace(KEY_BLOCK, (block) => block.split('\n').map(() => '[redacted]').join('\n'));
  const whole = redact(blanked);
  const cut = (s: string): string => s.split('\n').slice(start - 1, end).join('\n');
  // Any other redaction that swallowed a line break would shift the numbering: fall back to redacting the cut itself.
  return whole.split('\n').length === text.split('\n').length ? cut(whole) : redact(cut(blanked));
}

/** "path" or "path:lines" (schema-check.ts already confirmed the path itself has no other ":"). */
function splitWhere(entry: string): { path: string; lines?: string } {
  const m = TAIL.exec(entry);
  return m ? { path: entry.slice(0, m.index), lines: m[1]! } : { path: entry };
}

export function readCodeEvidence(root: string, where: readonly string[], opts: ReadCodeEvidenceOptions = {}): EvidenceResult {
  const stopOnOversize = opts.stopOnOversize ?? true;
  const caps = opts.limits ?? EVIDENCE_LIMITS;
  const errors: string[] = [];
  const notes: string[] = [];
  const files: Record<string, string> = {};
  let total = 0;
  let cut = false;
  for (const entry of where) {
    const { path: rawPath, lines } = splitWhere(entry);
    const full = path.resolve(root, rawPath);
    const rel = path.relative(root, full);
    const outside = `✖ mak.where: "${rawPath}" is outside the project → use a path inside the project`;
    if (isOutside(rel)) {
      errors.push(outside);
      continue;
    }
    const range = lines ? lineRange(lines) : undefined;
    if (lines && !range) {
      errors.push(`✖ mak.where: "${entry}" has a bad line range → use start-end with 1 ≤ start ≤ end`);
      continue;
    }
    let text: string;
    let fd: number | undefined;
    try {
      // Resolve symlinks on both sides: a link inside the project that points outside it is still outside.
      if (isOutside(path.relative(realpathSync(root), realpathSync(full)))) {
        errors.push(outside);
        continue;
      }
      fd = openSync(full, 'r'); // open once, then look at that same file: no check-then-use gap
      if (fstatSync(fd).isDirectory()) {
        errors.push(`✖ mak.where: "${rawPath}" is a folder → name a file (scan covers folders)`);
        continue;
      }
      text = readFileSync(fd, 'utf8');
    } catch {
      errors.push(`✖ mak.where: cannot read "${rawPath}" → check the path`);
      continue;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    if (isBinary(text)) {
      errors.push(`✖ mak.where: "${rawPath}" is not text (a picture or another binary file) → name source files; MM3 can't read pictures yet`);
      continue;
    }
    const shown = `${rel.split(path.sep).join('/')}${lines ? `:${lines}` : ''}`;
    if (!range && !text.trim()) {
      errors.push(`✖ mak.where: "${rawPath}" is blank → name a file that holds code`);
      continue;
    }
    if (range) {
      const all = text.split('\n');
      const count = text.endsWith('\n') ? all.length - 1 : all.length;
      if (range.start > count) {
        errors.push(`✖ mak.where: "${entry}" starts past the end (the file has ${fmt(count)} lines) → name lines inside the file`);
        continue;
      }
      if (all.slice(range.start - 1, range.end).join('').trim() === '') {
        errors.push(`✖ mak.where: "${entry}" is blank → name lines that hold code`);
        continue;
      }
      // `all.length`, not `count`: a sweep's own whole-file range counts the empty piece after the last newline.
      if (range.end > all.length) notes.push(`${shown} goes past the end: the file has ${fmt(count)} lines`);
    }
    let body = range ? redactedRange(text, range.start, range.end) : redact(text);
    if (body.length > caps.perFileChars) {
      if (stopOnOversize) {
        // C-169: a whole file names its own line count and asks for a range; a range that's already this big
        // asks to be narrowed further — either way, the classifier never silently sees less than was asked for.
        if (range) {
          errors.push(`✖ mak.where: "${entry}" is ${fmt(range.end - range.start + 1)} lines, too big to send → narrow the range`);
        } else {
          errors.push(`✖ mak.where: "${rawPath}" is ${fmt(text.split('\n').length)} lines, too big to send whole → name a range (${rawPath}:start-end)`);
        }
        continue;
      }
      body = body.slice(0, caps.perFileChars);
      cut = true;
      notes.push(`${shown} truncated to ${caps.perFileChars} chars`);
    }
    const room = caps.totalChars - total;
    if (room <= 0) {
      // C-170: the same silent-cut problem, just across entries instead of within one — stop the same way.
      if (stopOnOversize) {
        errors.push(`✖ mak.where: "${shown}" doesn't fit — where: is over ${fmt(caps.totalChars)} chars total → send fewer paths or narrower ranges`);
        continue;
      }
      notes.push(`${shown} skipped: evidence limit reached`);
      cut = true;
      continue;
    }
    if (body.length > room) {
      if (stopOnOversize) {
        errors.push(`✖ mak.where: "${shown}" doesn't fit — where: is over ${fmt(caps.totalChars)} chars total → send fewer paths or narrower ranges`);
        continue;
      }
      body = body.slice(0, room);
      cut = true;
      notes.push(`${shown} truncated: evidence limit reached`);
    }
    total += body.length;
    files[shown] = body;
  }
  return errors.length ? { ok: false, errors } : { ok: true, evidence: { files, notes, ...(cut ? { cut } : {}) } };
}
