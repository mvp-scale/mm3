/**
 * The scoring half of scripts/jev.ts, kept pure (no network, no files) so the pass mark is a tested function that
 * exists before any paid run. A question is graded the way MM3 grades it: right at P >= 0.70 on the right answer,
 * wrong at P <= 0.30 (a confident wrong answer), unsure between. When the evidence can't decide it, unsure is right.
 */
import type { ClassifierAnswer } from '../src/classifier/port.ts';
import { markOf } from '../src/contract/grade.ts';

export interface CaseQuestion {
  id: string;
  kind: 'yesno' | 'scale' | 'choice';
  text: string;
  /** yesno only. `unsure`: the evidence can't decide it. */
  answer?: 'yes' | 'no' | 'unsure';
  levels?: string[];
  options?: string[];
  /** scale and choice: the levels or options that count as right. */
  accept?: string[];
  /** A sweep-style question: which file it is about. */
  item?: string;
  /** A flaw MM3 must not miss: if today's version catches it and the candidate confidently calls it clean, that alone is a HOLD. */
  must_catch?: boolean;
  why: string;
}
export interface Case { id: string; group: string; files: Record<string, string>; questions: CaseQuestion[] }

export interface Arm {
  model: string;
  calls: number;
  retries: number;
  inputTokens: number;
  usd: number;
  /** Per HTTP response, in ms. */
  ms: number[];
  /** Model ids the server said answered. */
  echoed: string[];
  unknownFields: string[];
  /** Good responses that named no model, or no token count: MM3 would record the wrong thing or no cost. */
  incomplete?: number;
  failures: string[];
}
export interface QuestionResult { case: string; group: string; q: string; kind: string; undecidable: boolean; mustCatch?: boolean; baseline: number[]; candidate: number[] }
export interface Trial { id: string; ts: string; casesSha: string; baseline: Arm; candidate: Arm; questions: QuestionResult[] }

export function readCases(raw: unknown): Case[] {
  const cases = (raw as { cases?: Case[] } | null)?.cases;
  const bad = (where: string, what: string): never => { throw new Error(`✖ test/jev/cases.yaml ${where}: ${what}`); };
  if (!Array.isArray(cases)) return bad('', 'no cases: list');
  const ids = new Set<string>();
  for (const c of cases) {
    if (!c.id || ids.has(c.id)) bad(String(c.id), 'id missing or repeated');
    ids.add(c.id);
    if (!c.group || !c.files || Object.keys(c.files).length === 0 || !c.questions?.length) bad(c.id, 'needs group, files and questions');
    const qs = new Set<string>();
    for (const q of c.questions) {
      const at = `${c.id}/${q.id}`;
      if (!q.id || qs.has(q.id)) bad(at, 'question id missing or repeated');
      qs.add(q.id);
      if (!q.text || !q.why) bad(at, 'needs text and why');
      if (q.item !== undefined && !(q.item in c.files)) bad(at, `item ${q.item} is not one of its files`);
      if (q.kind === 'yesno') {
        if (!['yes', 'no', 'unsure'].includes(q.answer as string)) bad(at, 'answer must be a quoted "yes", "no" or "unsure"');
        continue;
      }
      const from = q.kind === 'scale' ? q.levels : q.kind === 'choice' ? q.options : bad(at, 'kind must be yesno, scale or choice');
      if (!from || from.length < 2 || !q.accept?.length || q.accept.length >= from.length || q.accept.some((a) => !from.includes(a))) bad(at, 'accept must name some, not all, of its levels or options');
    }
    if (c.questions.some((q) => q.item) && !c.questions.every((q) => q.item)) bad(c.id, 'either every question names an item or none does');
  }
  return cases;
}

export type Verdict = 'right' | 'wrong' | 'unsure';
export function verdictOf(q: Pick<QuestionResult, 'undecidable'>, p: number): Verdict {
  const mark = markOf(p);
  if (q.undecidable) return mark === 'mid' ? 'right' : 'wrong';
  return mark === 'pass' ? 'right' : mark === 'miss' ? 'wrong' : 'unsure';
}
const median = (xs: readonly number[]): number => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? 0;

/** Every question is asked once; a case where any verdict differs is asked again on both versions, and the difference
 *  counts only if it repeats. Otherwise it was wobble, and both versions keep today's verdict. */
export function graded(t: Trial): Array<QuestionResult & { b: Verdict; c: Verdict; wobbled: boolean }> {
  return t.questions.filter((q) => q.baseline.length && q.candidate.length).map((q) => {
    const at = (i: number): [Verdict, Verdict] => [verdictOf(q, q.baseline[i]!), verdictOf(q, q.candidate[i]!)];
    const [b, c] = at(0);
    if (b === c || q.baseline.length < 2 || q.candidate.length < 2) return { ...q, b, c, wobbled: false };
    const [b2, c2] = at(1);
    return b2 === b && c2 === c ? { ...q, b, c, wobbled: false } : { ...q, b, c: b, wobbled: true };
  });
}

interface Tally { n: number; right: number; wrong: number; unsure: number }
const tally = (vs: readonly Verdict[]): Tally => ({ n: vs.length, right: vs.filter((v) => v === 'right').length, wrong: vs.filter((v) => v === 'wrong').length, unsure: vs.filter((v) => v === 'unsure').length });

export function summarize(t: Trial): { table: string; moved: string[] } {
  const qs = graded(t);
  const line = (name: string, sub: typeof qs): string => {
    const [b, c] = [tally(sub.map((q) => q.b)), tally(sub.map((q) => q.c))];
    return `${name.padEnd(20)}${String(b.n).padStart(5)}   ${`${b.right} → ${c.right}`.padEnd(13)}${`${b.wrong} → ${c.wrong}`.padEnd(18)}${b.unsure} → ${c.unsure}`;
  };
  const own = qs.filter((q) => !VENDOR_GROUPS.includes(q.group));
  const both = (name: string, f: (a: Arm) => string | number): string => `${name.padEnd(46)}${f(t.baseline)} → ${f(t.candidate)}`;
  return {
    table: [
      `${'group'.padEnd(20)}${'asked'.padStart(5)}   ${'right'.padEnd(13)}${'confident wrong'.padEnd(18)}unsure`,
      ...[...new Set(qs.map((q) => q.group))].map((g) => line(VENDOR_GROUPS.includes(g) ? `${g} *` : g, qs.filter((q) => q.group === g))),
      line('COUNTED (not *)', own),
      '',
      `differences that did not repeat (wobble)      ${qs.filter((q) => q.wobbled).length}`,
      both('median time per call, ms', (a) => median(a.ms)),
      both('input tokens', (a) => a.inputTokens),
      both('cost at the standard rate', (a) => `$${a.usd.toFixed(4)}`),
      both('failed calls / retries', (a) => `${a.failures.length} / ${a.retries}`),
      both('model that answered', (a) => a.echoed.join(', ')),
      both('response fields MM3 does not read', (a) => a.unknownFields.join(', ') || 'none'),
    ].join('\n'),
    moved: qs.filter((q) => q.b !== q.c).map((q) => `  ${q.b} → ${q.c}`.padEnd(20) + `${q.group}  ${q.case}/${q.q}  [${q.baseline.join(', ')}] → [${q.candidate.join(', ')}]`),
  };
}

/** Groups built around TypeSafe's own claims for 1.16. Shown, never counted: a gain there must not hide a loss in ordinary use. */
const VENDOR_GROUPS: readonly string[] = ['injection', 'long-list'];

/** The pass mark, fixed 2026-12-25 before the first paid run. "Broke": newly confident-wrong. "Fixed": the reverse. About
 *  110 counted questions can't show a change under roughly 4 points, so ADOPT means "no visible harm", not "better".
 *  The real* limits are the same ones as a share of all real questions asked (2, 5, 4 and 10 of about 110). */
export const RULE = { adoptBroke: 2, adoptLost: 4, holdBroke: 5, holdLost: 10, tooEasy: 0.95, realAdopt: 0.018, realHold: 0.045, realAdoptLost: 0.036, realHoldLost: 0.09 } as const;

/** Why a run can't be judged at all: a failed call, another model answering, or no cost. */
export function armProblems(arms: readonly Arm[]): string[] {
  return arms.flatMap((a) => [
    ...(a.failures.length ? [`${a.model}: ${a.failures.length} call(s) failed: ${a.failures[0]}`] : []),
    ...(a.echoed.some((m) => m !== a.model) || a.echoed.length === 0 ? [`asked for ${a.model}, answered by ${a.echoed.join(', ') || 'nothing'}`] : []),
    ...(a.usd > 0 ? [] : [`${a.model}: no cost measured`]),
    ...(a.incomplete ? [`${a.model}: ${a.incomplete} answer(s) came back without a model name or a token count`] : []),
  ]);
}

/** What a run should tell the owner although it doesn't decide anything. */
export function armNotes(now: Arm, next: Arm): string[] {
  return [
    ...(next.unknownFields.length ? [`${next.model} sends fields MM3 does not read: ${next.unknownFields.join(', ')}`] : []),
    ...(next.retries > next.calls / 10 ? [`${next.model} needed ${next.retries} retries over ${next.calls} calls`] : []),
    ...(median(next.ms) > 3 * median(now.ms) ? [`${next.model} is slower: ${median(now.ms)} → ${median(next.ms)} ms per call`] : []),
  ];
}

export interface Decision { verdict: 'ADOPT' | 'HOLD' | 'OWNER DECIDES' | 'INVALID'; reasons: string[] }
export function decide(t: Trial): Decision {
  const invalid = armProblems([t.baseline, t.candidate]);
  const all = graded(t);
  const qs = all.filter((q) => !VENDOR_GROUPS.includes(q.group));
  const n = (f: (q: (typeof qs)[number]) => boolean): number => qs.filter(f).length;
  if (invalid.length) return { verdict: 'INVALID', reasons: invalid };

  const broke = n((q) => q.c === 'wrong' && q.b !== 'wrong');
  const fixed = n((q) => q.b === 'wrong' && q.c !== 'wrong');
  const lost = n((q) => q.b === 'right') - n((q) => q.c === 'right');
  const missed = all.filter((q) => q.mustCatch && q.b === 'right' && q.c === 'wrong');
  const reasons = [
    `confident wrong answers: ${broke} new, ${fixed} fixed (adopt needs new minus fixed at most ${RULE.adoptBroke}; ${RULE.holdBroke} or more is a hold)`,
    `right answers: ${lost > 0 ? `${lost} fewer` : `${-lost} more`} (adopt allows up to ${RULE.adoptLost} fewer; ${RULE.holdLost} is a hold)`,
    ...armNotes(t.baseline, t.candidate),
    missed.length ? `must-catch flaws now missed: ${missed.map((q) => `${q.case}/${q.q}`).join(', ')}` : 'no must-catch flaw newly missed',
  ];
  const share = n((q) => q.b === 'right') / qs.length;
  if (share > RULE.tooEasy) reasons.push(`${t.baseline.model} already gets ${Math.round(share * 100)}% right, so this set can show a loss but not a gain: the real runs decide`);
  if (missed.length || broke - fixed >= RULE.holdBroke || lost >= RULE.holdLost) return { verdict: 'HOLD', reasons };
  return { verdict: broke - fixed <= RULE.adoptBroke && lost <= RULE.adoptLost ? 'ADOPT' : 'OWNER DECIDES', reasons };
}

/** What a version said to a question with no known answer: yes / no / its top option, or unsure under MM3's bar. */
export function said(q: { kind: string; levels?: string[] }, a: ClassifierAnswer): string {
  if (a.type === 'noul') return { pass: 'yes', miss: 'no', mid: 'unsure' }[markOf(a.probability)];
  const [top, p] = (a.type === 'score' ? a.distribution.map((v, i): [string, number] => [q.levels![i]!, v]) : Object.entries(a.probabilities)).reduce((x, y) => (y[1] > x[1] ? y : x));
  return markOf(p) === 'pass' ? top : 'unsure';
}

/** One real question whose answer changed. `key` names the question and its evidence, so a label made once is never paid for again. */
export interface Moved { key: string; baseline: string; candidate: string; choices?: string[] }
export type Labels = Record<string, { answer: string; why?: string }>;

/** Changes come in three directions, and each is right at its own rate, so each is sampled and scaled up on its own. */
const directions = <T extends Moved>(moved: readonly T[]): T[][] => [moved.filter((m) => m.baseline === 'unsure'), moved.filter((m) => m.candidate === 'unsure'), moved.filter((m) => m.baseline !== 'unsure' && m.candidate !== 'unsure')];

/** How many of a direction to label: every flat reversal, and `cap` shared by the other two in proportion. */
const wanted = (moved: readonly Moved[], cap: number): number[] => {
  const [gained, dropped, reversed] = directions(moved).map((d) => d.length) as [number, number, number];
  const part = (n: number): number => (gained + dropped <= cap ? n : Math.round((cap * n) / (gained + dropped)));
  return [part(gained), part(dropped), reversed];
};

/** Which changes a labeller needs to see, spread evenly over each direction's list. */
export function toLabel<T extends Moved>(moved: readonly T[], cap = 100): T[] {
  const want = wanted(moved, cap);
  return directions(moved).flatMap((d, k) => Array.from({ length: want[k]! }, (_, i) => d[Math.floor((i * d.length) / want[k]!)]!));
}

/** Each direction needs as many labels as `toLabel` would ask for, and a label must be one of its choices: a few missing or mistyped ones can flip the result. */
export function labelProblems(moved: readonly Moved[], labels: Labels, cap = 100): string[] {
  const want = wanted(moved, cap);
  const missing = directions(moved).reduce((s, d, k) => s + Math.max(0, want[k]! - d.filter((m) => labels[m.key] !== undefined).length), 0);
  const wrong = moved.filter((m) => labels[m.key] !== undefined && m.choices !== undefined && ![...m.choices, 'unsure'].includes(labels[m.key]!.answer));
  return [...(missing ? [`${missing} changed answers have no label yet`] : []), ...wrong.map((m) => `label ${m.key}: "${labels[m.key]!.answer}" is not one of ${m.choices!.join(', ')}, unsure`)];
}

/** Real runs, as shares of every question asked: new minus fixed confident wrong answers, and right answers lost. */
export function decideReal(total: number, moved: readonly Moved[], labels: Labels): Decision {
  const sum = { broke: 0, fixed: 0, wasRight: 0, nowRight: 0, labelled: 0 };
  for (const d of directions(moved)) {
    const known = d.filter((m) => labels[m.key] !== undefined);
    if (d.length && !known.length) return { verdict: 'INVALID', reasons: [`${d.length} changed answers have no labels yet`] };
    const scale = known.length ? d.length / known.length : 0;
    for (const m of known) {
      const truth = labels[m.key]!.answer;
      const v = (x: string): Verdict => (x === truth ? 'right' : x === 'unsure' ? 'unsure' : 'wrong');
      const [b, c] = [v(m.baseline), v(m.candidate)];
      if (c === 'wrong' && b !== 'wrong') sum.broke += scale;
      if (b === 'wrong' && c !== 'wrong') sum.fixed += scale;
      if (b === 'right') sum.wasRight += scale;
      if (c === 'right') sum.nowRight += scale;
      sum.labelled++;
    }
  }
  const rate = (sum.broke - sum.fixed) / total;
  const lost = (sum.wasRight - sum.nowRight) / total;
  const pct = (x: number): string => `${(x * 100).toFixed(1)}%`;
  return {
    verdict: rate >= RULE.realHold || lost >= RULE.realHoldLost ? 'HOLD' : rate <= RULE.realAdopt && lost <= RULE.realAdoptLost ? 'ADOPT' : 'OWNER DECIDES',
    reasons: [
      `confident wrong answers: about ${Math.round(sum.broke)} new, ${Math.round(sum.fixed)} fixed, net ${pct(rate)} of ${total} questions (adopt at ${pct(RULE.realAdopt)} or less, hold at ${pct(RULE.realHold)} or more)`,
      `right answers: about ${Math.round(Math.abs(sum.nowRight - sum.wasRight))} ${sum.nowRight >= sum.wasRight ? 'more' : `fewer, ${pct(lost)} of ${total}`} (adopt allows ${pct(RULE.realAdoptLost)} fewer; ${pct(RULE.realHoldLost)} is a hold)`,
      `${sum.labelled} of ${moved.length} changed answers labelled${sum.labelled < moved.length ? ', scaled up to all: an estimate' : ''}`,
    ],
  };
}

