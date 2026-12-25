/**
 * Is a new Jev version safe to move to?
 *   npm run jev -- check                          free: what TypeSafe publishes now against src/classifier/typesafe/models.ts
 *   npm run jev -- trial --candidate jev-X.Y.Z    known answers: both versions on test/jev/cases.yaml
 *   npm run jev -- real --candidate jev-X.Y.Z --from <project> --out <file> --labels <file>
 *                                                 real work: replays that project's past runs on both, lists the answers that changed
 *   npm run jev -- score --out <file> --labels <file>   free: the decision for a real replay, once its changes are labelled
 *   npm run jev -- report [JEV-0001]              free: reads a recorded trial back
 * trial and real print their cost and send nothing without --yes. A trial appends one line to test/jev/ledger.jsonl. Real output
 * quotes project code, so it stays outside this repo; one labels file is shared by every replay, so no change is labelled twice.
 * Nothing here moves the pin. Never run in CI or npm test: trial and real cost real money.
 */
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import type { ClassifierAnswer, ClassifierQuestion } from '../src/classifier/port.ts';
import { createTypesafeAdapter } from '../src/classifier/typesafe/adapter.ts';
import { resolveJevConfig, routeLabel } from '../src/classifier/typesafe/client.ts';
import { JEV_MODELS, PINNED_MODEL } from '../src/classifier/typesafe/models.ts';
import { answerKey, goalQuestion, subjectEvidence, subjectQuestions, sweepKey, toClassifierQuestion } from '../src/contract/translate.ts';
import type { Category, Layer, Request } from '../src/contract/types.ts';
import { readCodeEvidence } from '../src/evidence/code.ts';
import { createCodeResolver } from '../src/evidence/units.ts';
import type { ContractRun } from '../src/ledger/log.ts';
import { pathsFor, type Mm3Paths } from '../src/ledger/paths.ts';
import { redact } from '../src/ledger/redact.ts';
import { resolveStoredKey } from '../src/setup/keystore.ts';
import { realRunner } from '../src/setup/runner.ts';
import { planSweep } from '../src/verbs/sweep.ts';
import { armNotes, armProblems, decide, decideReal, labelProblems, readCases, said, summarize, toLabel, verdictOf, type Arm, type Case, type Labels, type Moved, type QuestionResult, type Trial } from './jev-score.ts';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CASES = path.join(ROOT, 'test/jev/cases.yaml');
const LEDGER = path.join(ROOT, 'test/jev/ledger.jsonl');
const DOCS = 'https://docs.typesafe.ai';
const MAX_HTTP = 250; // counted in fetch itself, so the client's own retries count too
const MAX_USD = 0.1;
const REAL_RUNS = { class: 20, scan: 4 } as const;

// --- check -----------------------------------------------------------------------------------------------------

export interface Published { models: Array<{ id: string; inputPerMTok: number }>; aliases: Record<string, string>; notices: string[] }

/** Reads models.md's table. Throws when the page no longer has that table: silence would read as "nothing new". */
export function readModelsPage(md: string): Published {
  const row = (label: RegExp): string[] => md.split('\n').find((l) => l.startsWith('|') && label.test(l))?.split('|').slice(2, -1).map((c) => c.trim()) ?? [];
  const ids = row(/^\|\s*Model ID\s*\|/iu).map((c) => /jev-\d+\.\d+\.\d+/u.exec(c)?.[0]);
  const prices = row(/^\|\s*Standard price/iu).map((c) => Number(/\\?\$([\d.]+)\s*$/u.exec(c)?.[1]));
  if (ids.length === 0 || ids.length !== prices.length || ids.includes(undefined) || prices.some((p) => !(p > 0))) {
    throw new Error(`✖ ${DOCS}/models.md: the model table changed shape → read the page and fix readModelsPage in scripts/jev.ts`);
  }
  const aliases = Object.fromEntries([...md.matchAll(/^\|\s*`(jev-[a-z]+)`\s*\|\s*`(jev-[\d.]+)`/gmu)].map((m) => [m[1]!, m[2]!]));
  const notices = md.split('\n').filter((l) => /\d+% off|introductory|deprecat|retir(e|ing|ement)\b/iu.test(l)).map((l) => l.replace(/^[>*\s]+|\*\*|\\/gu, '').trim());
  return { models: ids.map((id, i) => ({ id: id!, inputPerMTok: prices[i]! })), aliases, notices };
}

export function compareWithOurs(pub: Published, ours = JEV_MODELS, pin = PINNED_MODEL): string[] {
  const out: string[] = [];
  for (const m of pub.models) {
    const mine = ours.find((o) => o.id === m.id);
    if (!mine) out.push(`NEW      ${m.id} at $${m.inputPerMTok} per million tokens → add its row to src/classifier/typesafe/models.ts, then run a trial`);
    else if (mine.inputPerMTok !== m.inputPerMTok) out.push(`PRICE    ${m.id}: we record $${mine.inputPerMTok}, TypeSafe publishes $${m.inputPerMTok} → fix the row in models.ts`);
  }
  for (const o of ours) if (!pub.models.some((m) => m.id === o.id)) out.push(`GONE     ${o.id} is no longer listed${o.id === pin ? ' and it is our pin → move soon' : ''}`);
  return out;
}

async function check(): Promise<void> {
  const res = await fetch(`${DOCS}/models.md`, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`✖ ${DOCS}/models.md: HTTP ${res.status} → try again later`);
  const pub = readModelsPage(await res.text());
  const diffs = compareWithOurs(pub);
  console.log(`MM3 uses   ${PINNED_MODEL}`);
  console.log(`Published  ${pub.models.map((m) => `${m.id} $${m.inputPerMTok}/M`).join(' · ')}`);
  console.log(`Aliases    ${Object.entries(pub.aliases).map(([a, b]) => `${a} → ${b}`).join(' · ')}`);
  for (const n of pub.notices) console.log(`Notice     ${n}`);
  console.log(diffs.length ? diffs.join('\n') : 'Our version list matches the published one.');
  const tried = new Set(readLedger().map((t) => t.candidate.model));
  const untried = pub.models.filter((m) => newer(m.id, PINNED_MODEL) && !tried.has(m.id));
  for (const m of untried) console.log(`UNTRIED  ${m.id} is newer than our pin and has no trial → npm run jev -- trial --candidate ${m.id}`);
  console.log(`What changed in each version: ${DOCS}/changelog.md`);
}

const parts = (id: string): number[] => id.replace(/^jev-/u, '').split('.').map(Number);
export function newer(a: string, b: string): boolean {
  const [x, y] = [parts(a), parts(b)];
  const i = x.findIndex((v, k) => v !== y[k]);
  return i >= 0 && x[i]! > (y[i] ?? 0);
}

// --- trial -----------------------------------------------------------------------------------------------------

function readLedger(): Trial[] {
  return existsSync(LEDGER) ? readFileSync(LEDGER, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Trial) : [];
}

const KNOWN: Record<string, readonly string[]> = {
  body: ['model', 'answers', 'usage', 'provider_metadata'],
  usage: ['input_tokens', 'output_tokens'],
  answer: ['type', 'noul', 'choice', 'score', 'legend', 'probabilities', 'confidence'],
};
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Response fields MM3 does not read: harmless in a run, but how a new version's additions get noticed. */
export function unknownFields(body: unknown): string[] {
  if (!isRecord(body)) return ['(response is not an object)'];
  const extra = (o: unknown, known: readonly string[], at: string): string[] => (isRecord(o) ? Object.keys(o).filter((k) => !known.includes(k)).map((k) => at + k) : []);
  const answers = isRecord(body.answers) ? Object.values(body.answers) : [];
  return [...new Set([...extra(body, KNOWN.body!, ''), ...extra(body.usage, KNOWN.usage!, 'usage.'), ...answers.flatMap((a) => extra(a, KNOWN.answer!, 'answers.*.'))])];
}

/** What a run sends: one subject's state, or a sweep's items with structured {item, question} instructions. */
export function requestOf(c: Case): { state: Record<string, unknown>; questions: ClassifierQuestion[] } {
  const questions = c.questions.map((q): ClassifierQuestion => {
    const base = { id: q.id, ask: q.text, ...(q.item === undefined ? {} : { item: q.item }) };
    if (q.kind === 'yesno') return { type: 'noul', ...base };
    if (q.kind === 'scale') return { type: 'score', ...base, levels: q.levels! };
    return { type: 'choice', ...base, options: Object.fromEntries(q.options!.map((o) => [o, o])) };
  });
  return { state: c.questions.some((q) => q.item !== undefined) ? { items: c.files } : { goal: `Review: ${Object.keys(c.files).join(', ')}`, code: c.files }, questions };
}

/** The probability the version put on the right answer; for an undecidable question, its raw P(yes). */
export function rightP(q: Case['questions'][number], a: ClassifierAnswer): number {
  if (a.type === 'noul') return q.answer === 'no' ? 1 - a.probability : a.probability;
  if (a.type === 'score') return q.levels!.reduce((s, l, i) => s + (q.accept!.includes(l) ? a.distribution[i]! : 0), 0);
  return q.accept!.reduce((s, o) => s + (a.probabilities[o] ?? 0), 0);
}

interface Job { id: string; state: Record<string, unknown>; questions: ClassifierQuestion[] }
type Pair = { baseline: Array<Record<string, ClassifierAnswer>>; candidate: Array<Record<string, ClassifierAnswer>> };

function rateOf(id: string): number {
  const r = JEV_MODELS.find((m) => m.id === id)?.inputPerMTok;
  if (r === undefined) throw new Error(`✖ ${id}: no row in src/classifier/typesafe/models.ts, so its cost can't be capped → add it (npm run jev -- check shows the price)`);
  return r;
}

/** Says what a run will cost at most. True when the owner's --yes is there. */
function planned(what: string, jobs: readonly Job[], models: readonly string[], yes: boolean): boolean {
  const tokens = jobs.reduce((s, j) => s + JSON.stringify(j).length / 3, 0); // chars/3 errs high for code
  const usd = tokens / 1e6 * models.reduce((s, m) => s + rateOf(m), 0);
  console.log(`${what}: ${jobs.length * 2} paid calls, about $${usd.toFixed(4)}, at most double if everything is re-asked. Stops at ${MAX_HTTP} calls or $${MAX_USD}.`);
  if (jobs.length * 2 > MAX_HTTP) throw new Error(`✖ that is over the ${MAX_HTTP} call limit → ask fewer`);
  if (!yes) console.log('Nothing was sent. Add --yes to run it.');
  return yes;
}

/** Asks both versions every job once, one call at a time, alternating who goes first; then re-asks both only where `differs`. */
async function askBoth(jobs: readonly Job[], baseline: string, candidate: string, differs: (job: Job, p: Pair) => boolean): Promise<{ arms: Record<'baseline' | 'candidate', Arm>; pairs: Map<string, Pair> }> {
  let http = 0;
  let usd = 0;
  let stopped = false;
  const make = (model: string): { arm: Arm; ask: (j: Job) => Promise<Record<string, ClassifierAnswer>> } => {
    const env = { ...process.env, JEV_MODEL: model, MM3_PROVIDER: 'typesafe' };
    const deps = { resolveStored: () => resolveStoredKey(realRunner, process.platform, process.env) };
    const route = routeLabel(resolveJevConfig(env, deps));
    if (route !== 'direct') throw new Error(`✖ route is ${route}: only the direct TypeSafe route can pin a version → set TYPESAFE_API_KEY`);
    const arm: Arm = { model, calls: 0, retries: 0, inputTokens: 0, usd: 0, ms: [], echoed: [], unknownFields: [], incomplete: 0, failures: [] };
    const metered: typeof fetch = async (url, init) => {
      if (http >= MAX_HTTP || usd >= MAX_USD) {
        stopped = true;
        throw new Error(`stopped at the limit: ${http} calls, $${usd.toFixed(4)}`);
      }
      http++;
      const t0 = performance.now();
      const res = await fetch(url, init);
      const body = await res.clone().json().catch(() => undefined) as unknown;
      if (res.ok && isRecord(body)) {
        arm.ms.push(Math.round(performance.now() - t0));
        const tokens = isRecord(body.usage) && typeof body.usage.input_tokens === 'number' ? body.usage.input_tokens : 0;
        if (tokens === 0 || typeof body.model !== 'string') arm.incomplete = (arm.incomplete ?? 0) + 1;
        arm.inputTokens += tokens;
        arm.usd += (tokens / 1e6) * rateOf(model);
        usd += (tokens / 1e6) * rateOf(model);
        if (typeof body.model === 'string' && !arm.echoed.includes(body.model)) arm.echoed.push(body.model);
        for (const f of unknownFields(body)) if (!arm.unknownFields.includes(f)) arm.unknownFields.push(f);
      }
      return res;
    };
    const port = createTypesafeAdapter(env, { ...deps, fetch: metered });
    return { arm, ask: async (j) => {
      const r = await port.ask(j.questions, j.state);
      arm.calls++;
      arm.retries += r.retries ?? 0;
      return r.answers;
    } };
  };
  const sides = { baseline: make(baseline), candidate: make(candidate) };
  const pairs = new Map<string, Pair>(jobs.map((j) => [j.id, { baseline: [], candidate: [] }]));
  const pass = async (list: readonly Job[], flip: number): Promise<void> => {
    for (const [i, j] of list.entries()) {
      for (const which of (i + flip) % 2 ? (['candidate', 'baseline'] as const) : (['baseline', 'candidate'] as const)) {
        if (stopped) return;
        try {
          pairs.get(j.id)![which].push(await sides[which].ask(j));
        } catch (e) {
          sides[which].arm.failures.push(redact(`${j.id}: ${e instanceof Error ? e.message : String(e)}`));
        }
      }
    }
  };
  await pass(jobs, 0);
  await pass(jobs.filter((j) => { const p = pairs.get(j.id)!; return p.baseline.length > 0 && p.candidate.length > 0 && differs(j, p); }), 1);
  return { arms: { baseline: sides.baseline.arm, candidate: sides.candidate.arm }, pairs };
}

async function trial(candidate: string, baseline: string, yes: boolean): Promise<void> {
  const text = readFileSync(CASES, 'utf8');
  const cases = readCases(parse(text));
  const byId = new Map(cases.map((c) => [c.id, c]));
  const jobs = cases.map((c) => ({ id: c.id, ...requestOf(c) }));
  if (!planned(`${baseline} (now) against ${candidate}, ${cases.length} cases, ${cases.reduce((s, c) => s + c.questions.length, 0)} questions with known answers`, jobs, [baseline, candidate], yes)) return;
  const resultsOf = (c: Case, p: Pair): QuestionResult[] => c.questions.map((q) => ({
    case: c.id, group: c.group, q: q.id, kind: q.kind, undecidable: q.answer === 'unsure', ...(q.must_catch ? { mustCatch: true } : {}),
    baseline: p.baseline.map((a) => Number(rightP(q, a[q.id]!).toFixed(4))), candidate: p.candidate.map((a) => Number(rightP(q, a[q.id]!).toFixed(4))),
  }));
  const { arms, pairs } = await askBoth(jobs, baseline, candidate, (j, p) => resultsOf(byId.get(j.id)!, p).some((r) => verdictOf(r, r.baseline[0]!) !== verdictOf(r, r.candidate[0]!)));
  const t: Trial = {
    id: `JEV-${String(readLedger().length + 1).padStart(4, '0')}`,
    ts: new Date().toISOString(),
    casesSha: createHash('sha256').update(text).digest('hex').slice(0, 16),
    ...arms,
    questions: cases.flatMap((c) => resultsOf(c, pairs.get(c.id)!)),
  };
  appendFileSync(LEDGER, JSON.stringify(t) + '\n');
  report(t);
}

// --- real ------------------------------------------------------------------------------------------------------

/** A past run rebuilt as the calls MM3 makes for it today, or nothing when its evidence changed since (its saved keys no longer match). */
function rebuild(run: ContractRun, root: string, empty: Mm3Paths): Job[] {
  const ask = run.ask as unknown as { categories: Category[]; layers: Layer[] };
  const saved = new Set(Object.values(run.keys));
  if (run.verb === 'class') {
    const ev = readCodeEvidence(root, run.where);
    if (!ev.ok) return [];
    const qs = [goalQuestion(run.goal), ...subjectQuestions(ask.categories)];
    if (!qs.every((q) => saved.has(answerKey(subjectEvidence(ev.evidence.files), q)))) return [];
    return [{ id: run.id, state: { goal: redact(run.goal), code: ev.evidence.files }, questions: qs.map(toClassifierQuestion) }];
  }
  const mak = { verb: 'scan', goal: run.goal, depth: run.depth, where: run.where, categories: [], layers: ask.layers, over: run.over } as unknown as Request['mak'];
  const plan = planSweep({ mak, mdl: null }, { adapter: 'none', model: 'none' }, empty, true, { resolve: createCodeResolver(root, []) });
  const calls = plan.planned.flatMap((l) => (l.call ? [l.call, ...l.extraCalls] : []));
  const text = new Map(plan.items.map((it) => [it.id, it.text]));
  const asked = calls.flatMap((c) => c.questions).filter((q) => q.item !== undefined);
  // answerKey: how sweeps were keyed before 0.1.6. Those runs still name their questions and code exactly.
  if (asked.length === 0 || !asked.every((q) => saved.has(sweepKey(text.get(q.item!)!, q)) || saved.has(answerKey(text.get(q.item!)!, q)))) return [];
  return calls.map((c, i) => ({ id: i ? `${run.id}.${i + 1}` : run.id, state: c.state, questions: c.questions.map(toClassifierQuestion) }));
}

interface RealOut { ts: string; arms: Record<'baseline' | 'candidate', Arm>; runs: string[]; total: number; moved: Array<Moved & { run: string; question: string; choices: string[]; evidence: unknown }> }
const readJson = <T>(file: string): T => JSON.parse(readFileSync(file, 'utf8')) as T;
const readLabels = (file: string): Labels => (existsSync(file) ? readJson<Labels>(file) : {});

async function real(candidate: string, baseline: string, from: string, out: string, labelsFile: string, yes: boolean): Promise<void> {
  if (!path.relative(ROOT, path.resolve(out)).startsWith('..')) throw new Error('✖ --out: inside this repo → name a private file outside it (the output quotes real project code)');
  const root = path.resolve(from);
  const log = path.join(root, '.mm3/log.jsonl');
  if (!existsSync(log)) throw new Error(`✖ --from ${from}: no .mm3/log.jsonl there → name a project MM3 has run in`);
  const empty = pathsFor(mkdtempSync(path.join(os.tmpdir(), 'mm3-jev-')));
  const runs = readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as ContractRun).filter((r) => (r as { kind?: string }).kind === 'run' && r.adapter === 'typesafe' && Object.keys(r.reusedFrom ?? {}).length === 0);
  const jobs: Job[] = [];
  for (const verb of ['class', 'scan'] as const) {
    const seen = new Set<string>();
    const pool = runs.filter((r) => { const k = JSON.stringify([r.goal, r.where]); return r.verb === verb && !seen.has(k) && seen.add(k); });
    const ok = pool.map((r) => { try { return rebuild(r, root, empty); } catch { return []; } }).filter((calls) => calls.length > 0);
    const want = Math.min(REAL_RUNS[verb], ok.length); // spread evenly over the project's history, never hand-picked
    jobs.push(...Array.from({ length: want }, (_, i) => ok[Math.floor((i * ok.length) / want)]!).flat());
    console.log(`${verb}: ${pool.length} distinct past runs, ${ok.length} still rebuild exactly, using ${want}`);
  }
  rmSync(empty.root, { recursive: true });
  if (jobs.length === 0) throw new Error('✖ no past run rebuilds exactly (the code moved on) → check out the commit they ran on, or use another project');
  if (!planned(`${baseline} (now) against ${candidate} on real past runs, ${jobs.reduce((s, j) => s + j.questions.length, 0)} questions`, jobs, [baseline, candidate], yes)) return;
  const say = (q: ClassifierQuestion, a: Record<string, ClassifierAnswer>): string => said({ kind: q.type, ...(q.type === 'score' ? { levels: [...q.levels] } : {}) }, a[q.id]!);
  const { arms, pairs } = await askBoth(jobs, baseline, candidate, (j, p) => j.questions.some((q) => say(q, p.baseline[0]!) !== say(q, p.candidate[0]!)));
  const moved = jobs.flatMap((j) => {
    const p = pairs.get(j.id)!;
    if (p.baseline.length < 2 || p.candidate.length < 2) return [];
    return j.questions.flatMap((q) => {
      const [b, b2, c, c2] = [say(q, p.baseline[0]!), say(q, p.baseline[1]!), say(q, p.candidate[0]!), say(q, p.candidate[1]!)];
      if (b === c || b !== b2 || c !== c2) return [];
      const evidence = q.item === undefined ? j.state : (j.state.items as Record<string, string>)[q.item];
      const key = createHash('sha256').update(JSON.stringify([q.ask, evidence])).digest('hex').slice(0, 12);
      return [{ key, run: j.id, question: q.ask, choices: q.type === 'noul' ? ['yes', 'no'] : q.type === 'score' ? [...q.levels] : Object.keys(q.options), baseline: b, candidate: c, evidence }];
    });
  });
  const total = jobs.filter((j) => pairs.get(j.id)!.baseline.length && pairs.get(j.id)!.candidate.length).reduce((s, j) => s + j.questions.length, 0);
  writeFileSync(out, JSON.stringify({ ts: new Date().toISOString(), arms, runs: jobs.map((j) => j.id), total, moved } satisfies RealOut, null, 1), { mode: 0o600 });
  console.log(`\n${total} real questions: ${moved.length} changed and stayed changed on a second ask`);
  console.log(`  unsure → an answer: ${moved.filter((m) => m.baseline === 'unsure').length} · an answer → unsure: ${moved.filter((m) => m.candidate === 'unsure').length} · reversed: ${moved.filter((m) => m.baseline !== 'unsure' && m.candidate !== 'unsure').length}`);
  for (const a of [arms.baseline, arms.candidate]) console.log(`  ${a.model}: ${a.calls} calls, ${a.inputTokens} tokens, $${a.usd.toFixed(4)}, slowest ${Math.max(0, ...a.ms)} ms, answered by ${a.echoed.join(', ')}, ${a.failures.length} failed${a.failures[0] ? ` (${a.failures[0]})` : ''}, new fields: ${a.unknownFields.join(', ') || 'none'}`);
  // What the labeller gets: the question and its evidence, never which version said what.
  const have = readLabels(labelsFile);
  const ask = toLabel(moved).filter((m) => have[m.key] === undefined);
  const blind = `${out.replace(/\.json$/u, '')}.to-label.json`;
  const byCode = new Map<string, { evidence: unknown; questions: unknown[] }>();
  for (const { key, question, choices, evidence } of ask) {
    const id = JSON.stringify(evidence);
    byCode.set(id, { evidence, questions: [...(byCode.get(id)?.questions ?? []), { key, question, choices: [...choices, 'unsure'] }] });
  }
  writeFileSync(blind, JSON.stringify([...byCode.values()], null, 1), { mode: 0o600 });
  console.log(ask.length ? `  ${ask.length} need a label → have someone answer ${blind} blind, add {"<key>": {"answer", "why"}} to ${labelsFile}, then npm run jev -- score` : '  every change already has a label → npm run jev -- score');
}

function score(out: string, labelsFile: string): void {
  const r = readJson<RealOut>(out);
  const labels = readLabels(labelsFile);
  const bad = [...armProblems([r.arms.baseline, r.arms.candidate]), ...labelProblems(r.moved, labels)];
  const d = bad.length ? { verdict: 'INVALID', reasons: bad } : decideReal(r.total, r.moved, labels);
  if (!bad.length) d.reasons.push(...armNotes(r.arms.baseline, r.arms.candidate));
  console.log(`${r.arms.baseline.model} against ${r.arms.candidate.model} on real past runs, ${r.ts.slice(0, 10)}\n\n${d.verdict}\n${d.reasons.map((x) => `  - ${x}`).join('\n')}`);
}

// --- report ----------------------------------------------------------------------------------------------------

function report(t: Trial): void {
  const s = summarize(t);
  const d = decide(t);
  console.log(`\n${t.id} · ${t.ts.slice(0, 10)} · ${t.baseline.model} against ${t.candidate.model}\n`);
  console.log(s.table);
  if (s.moved.length) console.log(`\nQuestions whose verdict moved, twice in a row (probability on the right answer, each ask):\n${s.moved.join('\n')}`);
  console.log(`\n${d.verdict}\n${d.reasons.map((r) => `  - ${r}`).join('\n')}`);
}

async function main(argv: string[]): Promise<void> {
  const [cmd, ...rest] = argv;
  const flag = (n: string): string | undefined => (rest.includes(n) ? rest[rest.indexOf(n) + 1] : undefined);
  if (flag('--candidate') !== undefined && flag('--candidate') === (flag('--baseline') ?? PINNED_MODEL)) throw new Error(`✖ --candidate: ${flag('--candidate')} is what it would be compared with → name another version, or --baseline <id>`);
  if (cmd === 'check') return check();
  if (cmd === 'trial') {
    const candidate = flag('--candidate');
    if (!candidate) throw new Error('✖ --candidate: missing → npm run jev -- trial --candidate jev-X.Y.Z');
    return trial(candidate, flag('--baseline') ?? PINNED_MODEL, rest.includes('--yes'));
  }
  if (cmd === 'real' || cmd === 'score') {
    const [candidate, from, out, labels] = [flag('--candidate'), flag('--from'), flag('--out'), flag('--labels')];
    if (!out || !labels) throw new Error(`✖ ${cmd}: needs --out <file> --labels <file>`);
    if (cmd === 'score') return score(out, labels);
    if (!candidate || !from) throw new Error('✖ real: needs --candidate <id> --from <project>');
    return real(candidate, flag('--baseline') ?? PINNED_MODEL, from, out, labels, rest.includes('--yes'));
  }
  if (cmd === 'report') {
    const all = readLedger();
    const t = rest[0] ? all.find((x) => x.id === rest[0]) : all.at(-1);
    if (!t) throw new Error(`✖ ${rest[0] ?? 'report'}: no such trial → recorded: ${all.map((x) => x.id).join(', ') || 'none yet'}`);
    return report(t);
  }
  throw new Error('✖ jev: say check, trial, real, score or report → npm run jev -- check');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((e: unknown) => {
    console.error(redact(e instanceof Error ? e.message : String(e)));
    process.exitCode = 1;
  });
}
