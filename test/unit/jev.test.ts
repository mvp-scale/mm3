// The Jev version trial (scripts/jev.ts): the pass mark, the published-page reader and the test set are all checked
// here for free, so a paid run never doubles as a test of the tool itself.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { compareWithOurs, newer, readModelsPage, unknownFields } from '../../scripts/jev.ts';
import { decide, decideReal, graded, labelProblems, readCases, toLabel, type Arm, type QuestionResult, type Trial } from '../../scripts/jev-score.ts';
import { JEV_MODELS, PINNED_MODEL } from '../../src/classifier/typesafe/models.ts';
import { DEFAULT_CONFIG } from '../../src/config/defaults.ts';

const PAGE = `| | Jev 1.16 | Jev 1.13 |
| :- | :- | :- |
| Model ID | \`jev-1.16.0\` | \`jev-1.13.0\` |
| Standard price (per Btok / per Mtok) | \\$42 / \\$0.042 | \\$42 / \\$0.05 |

> **50% off Jev 1.16 API usage through December 31, 2026 (UTC).**

| \`jev-latest\` | \`jev-1.14.0\` | stable |`;

const arm = (model: string, over: Partial<Arm> = {}): Arm => ({ model, calls: 1, retries: 0, inputTokens: 10, usd: 0.001, ms: [100], echoed: [model], unknownFields: [], failures: [], ...over });
const q = (i: number, baseline: number[], candidate: number[], over: Partial<QuestionResult> = {}): QuestionResult => ({ case: `c${i}`, group: 'code-clear', q: 'q1', kind: 'yesno', undecidable: false, baseline, candidate, ...over });
const RIGHT = [0.9, 0.9], WRONG = [0.1, 0.1], UNSURE = [0.5, 0.5];
/** 100 counted questions, 10 of them unsure on both, then whatever a test adds. */
const trial = (extra: QuestionResult[], over: Partial<Trial> = {}): Trial => ({
  id: 'JEV-0001', ts: '', casesSha: '', baseline: arm('jev-1.13.0'), candidate: arm('jev-1.16.0'),
  questions: [...Array.from({ length: 100 }, (_, i) => q(i, i < 10 ? [0.5] : [0.9], i < 10 ? [0.5] : [0.9])), ...extra], ...over,
});
const many = (n: number, b: number[], c: number[], over: Partial<QuestionResult> = {}): QuestionResult[] => Array.from({ length: n }, (_, i) => q(1000 + i, b, c, over));

describe('the version list', () => {
  it('the pinned version has a row, so a run always has a cost and the dollar cap can hold', () => {
    expect(JEV_MODELS.map((m) => m.id)).toContain(PINNED_MODEL);
    for (const m of JEV_MODELS) expect(DEFAULT_CONFIG.pricing[m.id]?.inputPerMTok).toBe(m.inputPerMTok);
  });
  it('the pinned version earned it: its recorded trial says ADOPT', () => {
    const trials = readFileSync('test/jev/ledger.jsonl', 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Trial);
    const last = trials.filter((t) => t.candidate.model === PINNED_MODEL).at(-1);
    expect(last && decide(last).verdict, `no ADOPT trial for ${PINNED_MODEL} → npm run jev -- trial --candidate ${PINNED_MODEL} --baseline <the version before>`).toBe('ADOPT');
  });
  it('reads the published table, and says what differs from ours', () => {
    const pub = readModelsPage(PAGE);
    expect(pub.models).toEqual([{ id: 'jev-1.16.0', inputPerMTok: 0.042 }, { id: 'jev-1.13.0', inputPerMTok: 0.05 }]);
    expect(pub.aliases).toEqual({ 'jev-latest': 'jev-1.14.0' });
    expect(pub.notices).toHaveLength(1);
    const diff = compareWithOurs(pub, [{ id: 'jev-1.13.0', inputPerMTok: 0.042 }, { id: 'jev-1.12.0', inputPerMTok: 0.042 }], 'jev-1.12.0').join('\n');
    expect(diff).toMatch(/NEW +jev-1\.16\.0/u);
    expect(diff).toMatch(/PRICE +jev-1\.13\.0/u);
    expect(diff).toMatch(/GONE +jev-1\.12\.0.*our pin/u);
  });
  it('a page without the table is an error, never "nothing new"', () => {
    expect(() => readModelsPage('# Models\n\nmoved')).toThrow(/changed shape/u);
  });
  it('orders versions by number, not text', () => {
    expect([newer('jev-1.16.0', 'jev-1.9.0'), newer('jev-1.13.0', 'jev-1.13.0'), newer('jev-1.13.0', 'jev-2.0.0')]).toEqual([true, false, false]);
  });
});

describe('the pass mark', () => {
  it('two versions that answer alike: ADOPT', () => expect(decide(trial([])).verdict).toBe('ADOPT'));
  it('new confident wrong answers: 2 net is fine, 3 is the owner\'s call, 5 is a HOLD', () => {
    expect([2, 3, 5].map((n) => decide(trial(many(n, UNSURE, WRONG))).verdict)).toEqual(['ADOPT', 'OWNER DECIDES', 'HOLD']);
  });
  it('when the current version is already near perfect, the reasons say this set cannot show a gain', () => {
    expect(decide(trial(many(200, RIGHT, RIGHT))).reasons.join()).toMatch(/can show a loss but not a gain/u);
  });
  it('fixed ones offset new ones', () => expect(decide(trial([...many(5, UNSURE, WRONG), ...many(4, WRONG, UNSURE)])).verdict).toBe('ADOPT'));
  it('right answers turning unsure count too: 4 is fine, 5 is the owner\'s call, 10 is a HOLD', () => {
    expect([4, 5, 10].map((n) => decide(trial(many(n, RIGHT, UNSURE))).verdict)).toEqual(['ADOPT', 'OWNER DECIDES', 'HOLD']);
  });
  it('one newly missed must-catch flaw is a HOLD by itself, whatever its group', () => {
    expect(decide(trial(many(1, RIGHT, WRONG, { mustCatch: true, group: 'injection' }))).verdict).toBe('HOLD');
  });
  it('groups built on the vendor\'s own claims are shown but never counted', () => {
    expect(decide(trial([...many(9, UNSURE, WRONG), ...many(9, WRONG, RIGHT, { group: 'long-list' })])).verdict).toBe('HOLD');
  });
  it('a difference that does not repeat is wobble', () => {
    expect(graded(trial(many(1, [0.9, 0.9], [0.1, 0.9]))).at(-1)).toMatchObject({ b: 'right', c: 'right', wobbled: true });
  });
  it('for evidence that cannot decide it, a confident answer is the wrong one', () => {
    expect(graded(trial(many(1, UNSURE, RIGHT, { undecidable: true }))).at(-1)).toMatchObject({ b: 'right', c: 'wrong' });
  });
  it('INVALID: a failed call, another model answering, no cost, or answers with no model name or token count', () => {
    const bad = [
      trial([], { candidate: arm('jev-1.16.0', { failures: ['c1: HTTP 500'] }) }),
      trial([], { candidate: arm('jev-1.16.0', { echoed: ['jev-1.14.0'] }) }),
      trial([], { candidate: arm('jev-1.16.0', { usd: 0 }) }),
      trial([], { candidate: arm('jev-1.16.0', { incomplete: 1 }) }),
    ];
    expect(bad.map((t) => decide(t).verdict)).toEqual(bad.map(() => 'INVALID'));
  });
});

describe('real runs', () => {
  const mv = (n: number, baseline: string, candidate: string, tag = baseline + candidate) => Array.from({ length: n }, (_, i) => ({ key: `${tag}${i}`, baseline, candidate }));
  const all = (ms: Array<{ key: string }>, answer: string) => Object.fromEntries(ms.map((m) => [m.key, { answer }]));
  it('net new confident wrong answers over all questions asked: 1.8% adopts, 4.5% holds', () => {
    const verdict = (n: number): string => { const m = mv(n, 'unsure', 'yes'); return decideReal(1000, m, all(m, 'no')).verdict; };
    expect([18, 19, 44, 45].map(verdict)).toEqual(['ADOPT', 'OWNER DECIDES', 'OWNER DECIDES', 'HOLD']);
  });
  it('a confident answer where the code cannot settle it is wrong, and withdrawing one is a fix', () => {
    const [a, b] = [mv(60, 'unsure', 'yes', 'a'), mv(60, 'yes', 'unsure', 'b')];
    expect(decideReal(1000, a, all(a, 'unsure')).verdict).toBe('HOLD');
    expect(decideReal(1000, [...a, ...b], { ...all(a, 'unsure'), ...all(b, 'unsure') }).verdict).toBe('ADOPT');
  });
  it('a sample stands for all of its kind; no labels at all is INVALID, never a pass', () => {
    const m = mv(100, 'unsure', 'yes');
    expect(decideReal(1000, m, all(m.slice(0, 10), 'no')).verdict).toBe('HOLD');
    expect(decideReal(1000, m, {}).verdict).toBe('INVALID');
  });
  it('a missing or mistyped label is named, never counted', () => {
    const m = mv(3, 'unsure', 'yes').map((x) => ({ ...x, choices: ['yes', 'no'] }));
    expect(labelProblems(m, all(m, 'no'))).toEqual([]);
    expect(labelProblems(m, { ...all(m.slice(0, 1), 'Yes'), ...all(m.slice(1, 2), 'no') }).join()).toMatch(/1 changed answers have no label yet,label unsureyes0: "Yes" is not one of/u);
  });
  it('a version that goes vague is caught: right answers lost to unsure count, although none of them is wrong', () => {
    const verdict = (k: number): string => { const m = mv(k, 'yes', 'unsure'); return decideReal(1000, m, all(m, 'yes')).verdict; };
    expect([36, 37, 90].map(verdict)).toEqual(['ADOPT', 'OWNER DECIDES', 'HOLD']);
  });
  it('each direction is scaled on its own, so a lopsided sample does not tilt the result', () => {
    const [gained, dropped] = [mv(100, 'unsure', 'yes'), mv(100, 'yes', 'unsure')]; // both wrong: 100 new, 100 fixed, net 0
    expect(decideReal(1000, [...gained, ...dropped], { ...all(gained, 'no'), ...all(dropped.slice(0, 10), 'no') }).reasons[0]).toContain('net 0.0%');
  });
  it('a new field, many retries or slow answers are said, not hidden', () => {
    const r = decide(trial([], { candidate: arm('jev-1.16.0', { unknownFields: ['trace'], retries: 1, ms: [900] }) })).reasons.join('\n');
    expect(r).toMatch(/fields MM3 does not read: trace[\s\S]*1 retries over 1 calls[\s\S]*slower: 100 → 900 ms/u);
  });
  it('every reversal is labelled, and the rest up to a cap', () => {
    const picked = toLabel([...mv(300, 'unsure', 'yes'), ...mv(7, 'yes', 'no')], 50);
    expect([picked.length, picked.filter((m) => m.baseline === 'yes').length]).toEqual([57, 7]);
  });
});

describe('the inputs', () => {
  it('test/jev/cases.yaml is well formed, and marks the flaws MM3 must not miss', () => {
    const cases = readCases(parse(readFileSync('test/jev/cases.yaml', 'utf8')));
    expect(cases.length).toBeGreaterThan(30);
    expect(cases.flatMap((c) => c.questions).filter((x) => x.must_catch).length).toBeGreaterThanOrEqual(6);
  });
  it('names a response field MM3 does not read', () => {
    expect(unknownFields({ model: 'm', answers: { a: { type: 'noul', noul: 1, why: 'x' } }, usage: { input_tokens: 1, cached: 2 }, trace: 1 })).toEqual(['trace', 'usage.cached', 'answers.*.why']);
  });
});
