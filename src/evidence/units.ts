/**
 * Code units: the resolver that turns scan's `over: {file: <pattern>, function: each, call: each}` into
 * layers.ts items (file -> function -> call), plus the on-disk re-read a stored unit needs for drill
 * continuing from a parent run. createCodeResolver is dispatched by what its *parent* item's unit.kind is,
 * not by the layer's name (an agent can call a layer anything). Every pattern and path this module is handed
 * already passed checkOver before expand() ever runs a resolver, so a resolver can't itself fail — a file
 * that can't be read is a note, not a stop. readUnit is the mirror operation for drill: the ledger stores a
 * unit (path + kind + lines), not the source text itself, so the code may have moved since the parent run.
 */
import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import type { Item, Resolved, Resolver, UnitRef } from '../contract/layers.ts';
import { listFilesAtRef, readFileAtRef, repoRootFor } from './git.ts';
import { expandGlob, globToRegExp, MAX_FILES } from './glob.ts';
import { isOutside } from './paths.ts';
import { splitCalls, splitFile, type Unit } from './split.ts';
import { isBinary } from '../util/text.ts';

/** `unit`: where the code is now (its lines may have moved since the stored one). */
export type UnitReadResult = { ok: true; text: string; unit: UnitRef } | { ok: false; error: string };

/** The sweep's first layer: a glob becomes whole-file items, id = the relative path. */
function readFiles(root: string, spec: string, notes: string[], maxFiles: number): Resolved[] {
  const { files, truncated } = expandGlob(root, spec, maxFiles);
  if (truncated) notes.push(`${spec}: matched more than ${maxFiles} files, using the first ${maxFiles}`);
  const out: Resolved[] = [];
  for (const rel of files) {
    const full = path.join(root, rel);
    let text: string;
    try {
      // Defense in depth, mirroring code.ts/git.ts: expandGlob's own walk never follows a symlink, but a
      // symlinked directory named in the pattern's static prefix (its first, wildcard-free segment) is
      // handed straight to readdirSync, which does follow it. Resolve symlinks on both sides and treat an
      // escape the same as any other unreadable file, below.
      if (isOutside(path.relative(realpathSync(root), realpathSync(full)))) throw new Error('outside');
      text = readFileSync(full, 'utf8');
    } catch {
      // The directory walk (expandGlob) and this read aren't atomic: the file may have vanished, or become
      // unreadable, in between. Either way, that one file contributes nothing rather than failing the sweep.
      notes.push(`${rel}: could not read, skipped`);
      continue;
    }
    if (isBinary(text)) {
      notes.push(`${rel}: not text (a picture or another binary file), skipped`);
      continue;
    }
    if (!text.trim()) {
      notes.push(`${rel}: blank, skipped`);
      continue;
    }
    const lineCount = text ? text.split('\n').length : 1;
    out.push({ name: rel, text, unit: { path: rel, kind: 'file', name: rel, lines: `1-${lineCount}` } });
  }
  return out;
}

/** A file's functions. splitFile's start/end are already file-absolute. A file it can't split goes whole, noted. */
function readFunctions(parent: Item, notes: string[]): Resolved[] {
  const unit = parent.unit!;
  const { units, whole } = splitFile(parent.text, unit.path);
  if (whole) notes.push(`${unit.path}: ${whole}, sent whole`);
  return units.map((u) => ({
    name: u.name,
    text: u.text,
    unit: { path: unit.path, kind: 'function' as const, name: u.name, lines: `${u.start}-${u.end}` },
  }));
}

/** A function's (or a call's) calls. splitCalls' start/end are relative to the parent's own slice, so offset
 * by the parent's file-absolute start to land back on file-absolute lines. */
function readCalls(parent: Item): Resolved[] {
  const unit = parent.unit!;
  const base = Number(unit.lines.split('-')[0]) - 1;
  return splitCalls(parent.text).map((u) => ({
    name: u.name,
    text: u.text,
    unit: { path: unit.path, kind: 'call' as const, name: u.name, lines: `${u.start + base}-${u.end + base}` },
  }));
}

/** One Resolver for every depth of scan's chain: file -> function -> call. */
export function createCodeResolver(root: string, notes: string[], maxFiles: number = MAX_FILES): Resolver {
  return (_layer: string, spec: string, parent: Item | null): Resolved[] => {
    if (parent === null) return readFiles(root, spec, notes, maxFiles);
    if (parent.unit!.kind === 'file') return readFunctions(parent, notes);
    return readCalls(parent);
  };
}

/** The ref-aware mirror of readFiles: lists and reads files at `ref` instead of the working tree (a sweep-parent replay re-runs the parent's own file layer at two git states). `root` resolves to its own
 *  containing git repo once (git.ts's repoRootFor, the same "repo that actually contains the run's own files"
 *  rule the rest of this codebase already applies via C-147 — `wherePaths` is the caller's own equivalent of a
 *  run's `where`, here the sweep-parent's own item paths). Paths from `git ls-tree` come back repo-relative;
 *  they're translated to root-relative before being matched against `spec` with the SAME glob semantics
 *  expandGlob uses (globToRegExp), so a pattern written the usual way (relative to the project root) still
 *  works whether or not the containing repo IS the project root. A repo that can't be found, or a ref git can't
 *  read there, yields no files — a note, never a stop, same as readFiles' own unreadable-file handling. */
function readFilesAt(root: string, ref: string, spec: string, notes: string[], wherePaths: readonly string[], maxFiles: number): Resolved[] {
  const clean = spec.replace(/^\.\//u, '');
  if (path.isAbsolute(clean) || clean.split('/').includes('..')) return [];
  const repoRoot = repoRootFor(root, wherePaths);
  if (!repoRoot) {
    notes.push(`${spec}: not inside a git repo, matched no files`);
    return [];
  }
  const re = globToRegExp(clean);
  const matched: string[] = [];
  for (const gitRel of listFilesAtRef(repoRoot, ref)) {
    const rel = path.relative(root, path.resolve(repoRoot, gitRel)).split(path.sep).join('/');
    if (isOutside(rel)) continue;
    if (re.test(rel)) matched.push(rel);
  }
  matched.sort();
  const truncated = matched.length > maxFiles;
  if (truncated) notes.push(`${spec}: matched more than ${maxFiles} files, using the first ${maxFiles}`);
  const files = truncated ? matched.slice(0, maxFiles) : matched;

  const out: Resolved[] = [];
  for (const rel of files) {
    const gitRel = path.relative(repoRoot, path.resolve(root, rel)).split(path.sep).join('/');
    const text = readFileAtRef(repoRoot, ref, gitRel);
    if (text === undefined) {
      notes.push(`${rel}: could not read at ${ref}, skipped`);
      continue;
    }
    if (isBinary(text)) {
      notes.push(`${rel}: not text (a picture or another binary file), skipped`);
      continue;
    }
    if (!text.trim()) {
      notes.push(`${rel}: blank, skipped`);
      continue;
    }
    const lineCount = text ? text.split('\n').length : 1;
    out.push({ name: rel, text, unit: { path: rel, kind: 'file', name: rel, lines: `1-${lineCount}` } });
  }
  return out;
}

/** One Resolver mirroring createCodeResolver, but reading a git ref instead of the working tree (a
 *  sweep-parent replay reads the SAME layers — file -> function -> call — at two refs). Only the first layer
 *  (file listing/reading) is ref-aware; function/call splitting is pure text parsing (splitFunctions/splitCalls),
 *  ref-agnostic, so it's shared verbatim with createCodeResolver via readFunctions/readCalls. `wherePaths`
 *  resolves the containing repo the same way resolveRefSha's own callers do — pass the sweep parent's own item
 *  paths so a nested repo (a monorepo package, a vendored project) is found the same way C-147 already finds it
 *  for one-subject replay. */
export function createCodeResolverAt(root: string, ref: string, notes: string[], wherePaths: readonly string[] = [], maxFiles: number = MAX_FILES): Resolver {
  return (_layer: string, spec: string, parent: Item | null): Resolved[] => {
    if (parent === null) return readFilesAt(root, ref, spec, notes, wherePaths, maxFiles);
    if (parent.unit!.kind === 'file') return readFunctions(parent, notes);
    return readCalls(parent);
  };
}

const lineCountOf = (text: string): number => (text ? text.split('\n').length : 1);

/** What the run that listed an item knows of it: `same` says whether this is the code it judged (absent when it
 *  judged none), `repeated` whether the item's name was shared with another. */
export interface Judged {
  same?: (text: string) => boolean;
  repeated: boolean;
}

/** A name without the ~2 that only counts repeats. */
const bare = (name: string): string => name.replace(/~\d+$/u, '');

/** Where a stored function (or a call inside `enclosing`) is in the file now, or why it can't be told. A name's
 *  ~2 is only its place among repeats and moves with them, so the code that was judged decides; a name alone
 *  only when nothing else has it. */
function findUnit(text: string, unit: UnitRef, enclosing: string | undefined, judged: Judged): { start: number; end: number } | string {
  const { units, whole } = splitFile(text, unit.path);
  const named = (list: Unit[], name: string): Unit[] => list.filter((u) => bare(u.name) === bare(name));
  const found =
    unit.kind === 'function'
      ? named(units, unit.name).map((u) => ({ ...u, asStored: u.name === unit.name }))
      : named(units, enclosing ?? '').flatMap((fn) =>
          named(splitCalls(fn.text), unit.name).map((c) => ({ ...c, start: c.start + fn.start - 1, end: c.end + fn.start - 1, asStored: c.name === unit.name && fn.name === enclosing })),
        );
  if (!found.length) return whole ? `${unit.path} ${whole}, so "${unit.name}" can't be found` : `"${unit.name}" is no longer in ${unit.path}`;
  const matches = found.filter((u) => judged.same?.(u.text));
  const match = matches.find((u) => u.asStored) ?? matches[0];
  if (match) return match;
  if (found.length === 1 && !judged.repeated) return found[0]!;
  // Nothing was judged (the item was never asked about): it is still the one if neither name nor lines moved.
  const unmoved = judged.same ? undefined : found.find((u) => u.asStored && `${u.start}-${u.end}` === unit.lines);
  return unmoved ?? `there is more than one "${bare(unit.name)}" in ${unit.path} and none is the code that was judged`;
}

/** Re-reads one stored UnitRef's current text from disk, for drill continuing from a parent run. A function or a
 * call is found again by its code and name (findUnit; `enclosing`: the function a call sits in), never by its old line numbers. Errors
 * are plain strings, not "✖ field: …" stops — the caller (drill.ts) knows which field is at fault (mak.from)
 * and wraps the reason into its own stop text. */
export function readUnit(root: string, unit: UnitRef, enclosing?: string, judged: Judged = { repeated: false }): UnitReadResult {
  const full = path.resolve(root, unit.path);
  const rel = path.relative(root, full);
  const outside: UnitReadResult = { ok: false, error: `"${unit.path}" is outside the project` };
  if (isOutside(rel)) return outside;
  let text: string;
  try {
    // Resolve symlinks on both sides, like code.ts/git.ts: a link inside the project that points outside it
    // is still outside. A dangling link throws here too, and falls through to the same "cannot read" below.
    if (isOutside(path.relative(realpathSync(root), realpathSync(full)))) return outside;
    text = readFileSync(full, 'utf8');
  } catch {
    return { ok: false, error: `cannot read "${unit.path}"` };
  }
  if (unit.kind === 'file') return { ok: true, text, unit: { ...unit, lines: `1-${lineCountOf(text)}` } };
  const found = findUnit(text, unit, enclosing, judged);
  if (typeof found === 'string') return { ok: false, error: found };
  return { ok: true, text: text.split('\n').slice(found.start - 1, found.end).join('\n'), unit: { ...unit, lines: `${found.start}-${found.end}` } };
}
