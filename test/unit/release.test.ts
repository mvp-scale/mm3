// The release script's checks, against a fake GitHub, git, npm and ledger [C-277]: the two stages show every step as done, will-do or not done
// yet, read GitHub's Releases and Tags back before saying "RELEASED", and let main be built only from a tested, certified, clean copy.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { LedgerRecord } from '../../scripts/agentic/ledger.ts';
import { briefLines, ceremonyCost, ceremonyStands, cleanLines, deadLinks, featuresSince, parseManifest, releaseNotes, rollupProblem, statusLines, stepLine, survey, surveyMain, unreleasedNotes, verify, versionProblem, type Io, type Manifest } from '../../scripts/release.ts';

const HEAD = 'fe932dcabcdef0123456789abcdef0123456789a';
const NPM = '0.1.3';
const M: Manifest = { version: '0.1.3', title: 'Agents get a verdict more reliably', accept: [], include: ['README.md', 'AGENTS.md', 'package.json', 'src', 'docs'], tested: ['src'] };
const FILES: Record<string, string> = {
  'package.json': JSON.stringify({ version: '0.1.3' }),
  'CHANGELOG.md': '# What\'s new\n\n## Unreleased: 0.1.3, on the nightly build\n\n- a line\n\n## v0.1.2\n\n- old\n',
  'README.md': '<img src="https://img.shields.io/npm/v/@mvpscale/mm3/nightly"> [guide](docs/guide.md) [contrib](AGENTS.md)',
  'AGENTS.md': 'agents', 'src/a.ts': 'a', 'docs/guide.md': 'guide', 'test/t.ts': 't', 'scripts/s.ts': 's',
};

interface World {
  files?: Record<string, string>;
  refs?: Record<string, Record<string, string>>;
  tag?: string;
  built?: string; // the commit npm recorded for the nightly version
  latest?: string;
  releases?: Array<{ tagName: string; isLatest?: boolean }>;
  tagTarget?: string;
  ci?: unknown[];
  ciTotal?: number;
  openPrs?: Array<{ number: number; title?: string; isDraft?: boolean; statusCheckRollup?: unknown[] }>;
  log?: string;
}
const blob = (c: string): string => `b${c.length}${[...c].reduce((a, ch) => a + ch.charCodeAt(0), 0)}`;
const treeOf = (files: Record<string, string>): string => Object.entries(files).map(([p, c]) => `100644 blob ${blob(c)}\t${p}`).join('\n');

function fakeIo(w: World = {}): Io {
  const files = (ref: string): Record<string, string> => w.refs?.[ref] ?? w.files ?? FILES;
  return {
    gh: (a) => {
      if (a[0] === 'release') return JSON.stringify(w.releases ?? [{ tagName: 'v0.1.2', isLatest: true }]);
      if (a[0] === 'pr' && a[1] === 'list') return JSON.stringify((w.openPrs ?? []).map((p) => ({ title: 'a feature', isDraft: false, statusCheckRollup: [{ name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' }], ...p })));
      if (a[0] === 'api' && a[1]!.includes('/git/ref/tags/')) {
        if (w.tagTarget === '') throw new Error('not found');
        return `${w.tagTarget ?? HEAD}\n`;
      }
      if (a[0] === 'api') { // as GitHub answers: a page at a time, 30 check runs unless per_page asks for more (at most 100)
        const q = new URLSearchParams(a[1]!.split('?')[1] ?? '');
        const all = w.ci ?? [{ name: 'test', status: 'completed', conclusion: 'success' }];
        const size = Math.min(Number(q.get('per_page') ?? 30), 100);
        const runs = all.slice((Number(q.get('page') ?? 1) - 1) * size).slice(0, size);
        return JSON.stringify(a[a.indexOf('--jq') + 1]!.startsWith('[') ? runs : { total_count: w.ciTotal ?? all.length, check_runs: runs });
      }
      return '';
    },
    git: (a) => {
      if (a[0] === 'show') {
        const [ref, file] = a[1]!.split(':');
        const c = files(ref!)[file!];
        if (c === undefined) throw new Error('no such file');
        return c;
      }
      if (a[0] === 'rev-parse') return `${a[1] === 'origin/main' ? 'aaaaaaa000000000000000000000000000000000' : HEAD}\n`;
      if (a[0] === 'ls-tree' && a.includes('--name-only')) {
        const all = Object.keys(files(a[a.indexOf('--name-only') + 1]!));
        const p = a.includes('--') ? a[a.indexOf('--') + 1]! : undefined;
        return (p === undefined ? all : all.filter((f) => f === p || f.startsWith(`${p}/`))).join('\n');
      }
      if (a[0] === 'ls-tree') return treeOf(files(a[2]!));
      if (a[0] === 'log') return w.log ?? '';
      return '';
    },
    npmTags: () => ({ latest: w.latest ?? '0.1.2', nightly: w.tag ?? NPM }),
    npmHead: (v) => (v === (w.tag ?? NPM) ? (w.built ?? HEAD) : ''),
    npm: () => '',
    npmTty: () => true,
    sleep: async () => {},
  };
}

const ceremony = (o: { passed?: boolean; version?: string; commit?: string } = {}): LedgerRecord[] => [
  { kind: 'ceremony', phase: 'started', id: 'CER-0001', formal: true, version: o.version ?? NPM, versionCommit: o.commit ?? 'fe932dc' } as unknown as LedgerRecord,
  { kind: 'ceremony', phase: 'finished', startedId: 'CER-0001', passed: o.passed ?? true } as unknown as LedgerRecord,
];
const trial = (fingerprint: string): LedgerRecord => ({ kind: 'trial', phase: 'started', id: 'TRL-0007', fingerprint } as unknown as LedgerRecord);
const states = (steps: Array<{ id: string; state: string }>, id: RegExp): string | undefined => steps.find((s) => id.test(s.id))?.state;

describe('the release manifest [C-277]', () => {
  it('[C-277] a good manifest parses, and each mistake stops with the field and the fix', () => {
    const good = { version: '0.1.3', title: 'T', include: ['src'], tested: ['src'] };
    expect(parseManifest(good).manifest).toEqual({ version: '0.1.3', title: 'T', accept: [], include: ['src'], tested: ['src'] });
    expect(parseManifest({ ...good, version: '1.3' }).stops[0]).toMatch(/^✖ version: .* → /u);
    expect(parseManifest({ ...good, title: '' }).stops[0]).toMatch(/^✖ title: .* → /u);
    expect(parseManifest({ ...good, include: [] }).stops[0]).toMatch(/^✖ include: .* → /u);
    expect(parseManifest({ ...good, tested: ['../x'] }).stops[0]).toMatch(/^✖ tested: .* → /u);
  });
  it('[C-277] release notes are the CHANGELOG Unreleased section and nothing after it', () => {
    expect(unreleasedNotes(FILES['CHANGELOG.md']!)).toBe('- a line');
  });
  it('[C-277] what goes into a nightly is read from the merge commits since the last nightly release', () => {
    const log = 'Merge pull request #33 from x/feat\x1f0.1.3 work\n\x1e\nMerge pull request #34 from x/chore\x1fshow the version\n\x1e';
    expect(featuresSince(fakeIo({ log }), 'v0.1.3-nightly.old')).toEqual(['#33 0.1.3 work', '#34 show the version']);
  });
});

describe('the nightly stage shows every step before it runs [C-277]', () => {
  it('[C-277] all done: nothing left to do, and the plain version npm built from this head is named', () => {
    const { steps } = survey(M, fakeIo(), [trial('F'), ...ceremony()], 'F', undefined);
    expect(steps.filter((s) => s.state === 'todo')).toEqual([]);
    expect(steps.find((s) => /npm nightly is/u.test(s.id))!.detail).toBe('0.1.3, built from fe932dc');
  });
  it('[C-277] a version npm does not have yet is the step the stage will do: it publishes exactly that number', () => {
    const { steps } = survey(M, fakeIo({ tag: '0.1.2' }), [], 'F', undefined);
    expect(steps.filter((s) => s.state === 'todo').map((s) => s.id)).toEqual(['npm nightly is 0.1.3, built from fe932dc', 'formal ceremony on this release']);
    expect(steps.find((s) => /npm nightly is/u.test(s.id))!.detail).toBe("will publish exactly 0.1.3 to npm's nightly tag");
  });
  it('[C-277] a version already on npm from another commit cannot be released again: the step says to bump it', () => {
    const { steps } = survey(M, fakeIo({ built: 'beefbee00000000000000000000000000000000' }), [], 'F', undefined);
    const npm = steps.find((s) => /npm nightly is/u.test(s.id))!;
    expect(npm.state).toBe('missing');
    expect(npm.detail).toContain('0.1.3 is already on npm from beefbee');
    expect(npm.detail).toContain('bump the version in a PR');
  });
  it('[C-277] a release.json version with a date, commit or label on it is refused before anything runs', () => {
    expect(versionProblem('0.1.3', 'x')).toBeUndefined();
    expect(versionProblem('0.1.3-nightly.20261006.2210.g918365d', 'npm nightly')).toContain('is not a plain x.y.z version');
    expect(versionProblem('v0.1.3', 'x')).toContain('plain x.y.z');
    const { steps } = survey({ ...M, version: '0.1.3-rc1' }, fakeIo({ tag: '0.1.2' }), [], 'F', undefined);
    expect(steps.find((s) => /npm nightly is/u.test(s.id))!.state).toBe('missing');
  });
  it('[C-277] trials not done yet are shown as not done with the command; the ceremony is a step the stage will run last, and says how long it takes', () => {
    const { steps } = survey(M, fakeIo(), [], 'F', undefined);
    expect(states(steps, /agent trials/u)).toBe('missing');
    expect(steps.find((s) => /agent trials/u.test(s.id))!.detail).toContain('npm run agentic:feature');
    expect(states(steps, /formal ceremony/u)).toBe('todo');
    expect(steps.find((s) => /formal ceremony/u.test(s.id))!.detail).toContain('about half an hour');
  });
  it('[C-277] every open green PR into nightly is found and will be merged, oldest first; a draft is left alone; one running or failing stops the stage', () => {
    const two = survey(M, fakeIo({ openPrs: [{ number: 37 }, { number: 36 }, { number: 40, isDraft: true }] }), [], 'F', undefined);
    expect(two.open).toEqual([36, 37]);
    expect(states(two.steps, /PR #36/u)).toBe('todo');
    expect(states(two.steps, /PR #40/u)).toBe('done');
    const running = survey(M, fakeIo({ openPrs: [{ number: 36, statusCheckRollup: [{ name: 'CodeQL', status: 'IN_PROGRESS' }] }] }), [], 'F', undefined);
    expect(states(running.steps, /PR #36/u)).toBe('missing');
    expect(running.open).toEqual([]);
    expect(survey(M, fakeIo(), [], 'F', undefined).open).toEqual([]);
  });
  it('[C-277] a PR still to merge for a version npm already has is not releasable: bump the version in it', () => {
    const { steps } = survey(M, fakeIo({ openPrs: [{ number: 36 }] }), [], 'F', undefined);
    expect(states(steps, /npm nightly is/u)).toBe('missing');
    expect(steps.find((s) => /npm nightly is/u.test(s.id))!.detail).toContain('bump the version');
  });
  it('[C-277] an open PR that does not say the release version, in package.json, the CHANGELOG heading and the README badge, is not merged', () => {
    const old = { ...FILES, 'package.json': JSON.stringify({ version: '0.1.2' }) };
    expect(states(survey(M, fakeIo({ files: old, openPrs: [{ number: 36 }] }), [], 'F', undefined).steps, /PR #36/u)).toBe('missing');
    expect(states(survey(M, fakeIo({ files: { ...FILES, 'README.md': 'no badge' }, openPrs: [{ number: 36 }] }), [], 'F', undefined).steps, /PR #36/u)).toBe('missing');
  });
  it('[C-277] a version the page does not show, or an edited ledger, is not done', () => {
    expect(states(survey(M, fakeIo({ files: { ...FILES, 'CHANGELOG.md': '## Unreleased\n- a\n' } }), [], 'F', undefined).steps, /nightly says/u)).toBe('missing');
    expect(states(survey(M, fakeIo(), [], 'F', '✖ ledger: line 3 does not follow line 2').steps, /ledger chain/u)).toBe('missing');
  });
  it('[C-277] a ceremony on the current build that did not pass is shown as not done, with where the evidence is; a PR still to merge means no ceremony has seen the new build', () => {
    const failed = survey(M, fakeIo(), [trial('F'), ...ceremony({ passed: false })], 'F', undefined).steps;
    expect(states(failed, /formal ceremony/u)).toBe('missing');
    expect(failed.find((s) => /formal ceremony/u.test(s.id))!.detail).toContain('evidence prints under STATUS');
    const changed = { fe932dc: FILES, [HEAD]: { ...FILES, 'src/a.ts': 'changed' } };
    expect(states(survey(M, fakeIo({ refs: changed, openPrs: [{ number: 37 }] }), [trial('F'), ...ceremony()], 'F', undefined).steps, /formal ceremony/u)).toBe('todo'); // the PR changes what the ceremony tested
    expect(states(survey(M, fakeIo({ openPrs: [{ number: 37 }] }), [trial('F'), ...ceremony()], 'F', undefined).steps, /formal ceremony/u)).toBe('done'); // it changes only a version, docs or scripts
  });
  it('[C-277] a passed ceremony stands while the code and agent-read text it tested are unchanged: a version number, docs or scripts do not repeat half an hour of agents', () => {
    const same = ceremonyStands(M, fakeIo(), ceremony(), HEAD);
    expect(same).toEqual({ id: 'CER-0001', version: NPM, commit: 'fe932dc' });
    const base = { ...FILES };
    expect(ceremonyStands(M, fakeIo({ refs: { fe932dc: base, [HEAD]: { ...base, 'docs/guide.md': 'new words', 'scripts/s.ts': 'x', 'package.json': JSON.stringify({ version: '0.1.3' }) } } }), ceremony(), HEAD)).toBeDefined();
    expect(ceremonyStands(M, fakeIo({ refs: { fe932dc: base, [HEAD]: { ...base, 'src/a.ts': 'changed' } } }), ceremony(), HEAD)).toBeUndefined();
    expect(ceremonyStands(M, fakeIo(), ceremony({ passed: false }), HEAD)).toBeUndefined();
    expect(ceremonyStands(M, fakeIo(), ceremony({ version: '0.1.2' }), HEAD)).toBeDefined(); // an earlier version's evidence: what counts is that the tested code is the same
    expect(ceremonyStands(M, fakeIo({ refs: { fe932dc: base, [HEAD]: { ...base, 'src/a.ts': 'changed' } } }), ceremony({ version: '0.1.2' }), HEAD)).toBeUndefined();
    expect(ceremonyStands(M, fakeIo(), ceremony({ version: '0.1.3-nightly.20261006.2210.g918365d' }), HEAD)).toBeDefined(); // built before the plain number was cut: same release
  });
  it('[C-277] checks still running, or failed, are named; skipped ones pass', () => {
    expect(rollupProblem([{ name: 'a', status: 'COMPLETED', conclusion: 'SUCCESS' }, { name: 'b', status: 'COMPLETED', conclusion: 'SKIPPED' }])).toBeUndefined();
    expect(rollupProblem([{ name: 'CodeQL', status: 'IN_PROGRESS' }])).toMatch(/still running: CodeQL/u);
    expect(rollupProblem([{ name: 'test (22)', status: 'COMPLETED', conclusion: 'FAILURE' }])).toMatch(/failed: test \(22\)/u);
    expect(rollupProblem([])).toMatch(/no checks reported/u);
  });
});

describe('every step says what it costs [C-277]', () => {
  it('[C-277] only the ceremony spends anything: no TypeSafe dollars, Claude quota sized from the last run', () => {
    const { steps } = survey(M, fakeIo(), [], 'F', undefined);
    const costs = Object.fromEntries(steps.map((s) => [s.id, s.cost]));
    expect(costs['ledger chain']).toBe('free');
    expect(costs['npm nightly is 0.1.3, built from fe932dc']).toBe('free: GitHub Actions on a public repo');
    expect(costs['formal ceremony on this release']).toBe('$0 TypeSafe; Claude quota, about 5M tokens');
    expect(costs['agent trials on the current guidance']).toContain('$0 TypeSafe unless you pass --paid');
  });
  it('[C-277] the last ceremony\'s own usage is quoted, and the cost shows in brackets on the step line', () => {
    const done = { kind: 'ceremony', phase: 'finished', startedId: 'CER-0001', usage: { inputTokens: 1_000_000, cacheReadTokens: 4_000_000, cacheCreationTokens: 329_861, outputTokens: 143_737, turns: 311, claudeRuns: 66, mm3Calls: 280 } } as unknown as LedgerRecord;
    expect(ceremonyCost([done])).toBe('$0 TypeSafe; Claude quota, last run 5.3M tokens in, 0.1M out, 66 agent runs');
    expect(stepLine({ id: 'x', state: 'todo', detail: 'y', cost: 'free' })).toBe('  ▶ will do   x  [free] — y');
  });
});

describe('every nightly run ends with the state in three lines [C-277]', () => {
  it('[C-277] released but never certified: the ceremony says NOT RUN and that nothing is running, and main is blocked', () => {
    expect(statusLines(M, [], NPM, true)).toEqual(['STATUS', `  nightly   RELEASED  ${NPM}`, '  ceremony  NOT RUN  (nothing is running)', '  main      BLOCKED  needs a passed ceremony on this build']);
  });
  it('[C-277] a passed ceremony on this build makes main READY; a failed one says so and what to do', () => {
    expect(statusLines(M, ceremony(), NPM, true).slice(2)).toEqual(['  ceremony  PASSED  CER-0001', '  main      READY  → npm run release -- main']);
    expect(statusLines(M, ceremony({ passed: false }), NPM, true)[3]).toContain('BLOCKED  the ceremony did not pass');
    expect(statusLines({ ...M, accept: ['CER-0001'] }, ceremony({ passed: false }), NPM, true).slice(2)).toEqual(['  ceremony  DID NOT PASS  CER-0001 (accepted in release.json)', '  main      READY  → npm run release -- main']);
  });
  it('[C-277] a ceremony on an older build does not count for this one', () => {
    expect(statusLines(M, ceremony({ version: '0.1.2-nightly.old' }), NPM, true)[2]).toContain('NOT RUN');
    expect(statusLines(M, ceremony({ version: '0.1.2' }), NPM, true, 'CER-0001')[3]).toContain('READY');
  });
});

describe('what a failed ceremony prints under STATUS [C-277] [C-278]', () => {
  it('[C-278] nothing for a build with no ceremony, or one on an older build; the brief for the build it ran on', () => {
    expect(briefLines([], NPM)).toEqual([]);
    expect(briefLines(ceremony({ version: '0.1.2-nightly.old' }), NPM)).toEqual([]);
    const full = ceremony().map((r) => ('startedId' in r ? { ...r, level3: [], decision: { verdict: 'SHIP', exceptions: [] } } : { ...r, fingerprint: 'F', environment: { claude: '2.1.292 (Claude Code)' }, definition: { hash: 'H', rules: { gateModel: 'sonnet', mustPassTrials: 2 }, scenarios: [] } })) as unknown as LedgerRecord[];
    expect(briefLines(full, NPM)[0]).toContain('CEREMONY CER-0001');
  });
});

describe('"RELEASED" is only said when the branch, npm and CI show it [C-277]', () => {
  it('[C-277] a plain version, on npm and the branch, built from the head, with green CI', () => {
    expect(verify(M, fakeIo()).filter((c) => !c.ok)).toEqual([]);
  });
  it('[C-277] a labelled version, a different number, a build from another commit, or red CI is each named', () => {
    const bad = (w: World) => verify(M, fakeIo(w)).filter((c) => !c.ok).map((c) => c.id);
    expect(bad({ tag: '0.1.3-nightly.20261006.2210.g918365d' })).toEqual(['npm nightly is a plain x.y.z version', 'npm nightly is 0.1.3']);
    expect(bad({ tag: '0.1.2' })).toEqual(['npm nightly is 0.1.3']);
    expect(bad({ built: 'deadbeef00000000000000000000000000000000' })).toEqual(["npm built it from nightly's head"]);
    expect(bad({ ci: [{ name: 'test', status: 'completed', conclusion: 'failure' }] })).toEqual(['CI is green on that head']);
    expect(bad({ files: { ...FILES, 'package.json': JSON.stringify({ version: '0.1.4' }) } })).toEqual(["nightly's package.json says the same"]);
  });
  it('[C-277] CI is read to the last check run: a red one past the first page is named, and a short read is refused', () => {
    const ok = { name: 'quick', status: 'completed', conclusion: 'success' };
    const red = { name: 'test', status: 'completed', conclusion: 'failure' };
    const ci = (w: World) => verify(M, fakeIo(w)).find((c) => c.id === 'CI is green on that head')!;
    expect(ci({ ci: [...Array(130).fill(ok), red] }).ok).toBe(false);
    expect(ci({ ci: Array(130).fill(ok) })).toMatchObject({ ok: true, detail: '130 checks passed or skipped' });
    expect(ci({ ci: [ok], ciTotal: 100 })).toMatchObject({ ok: false, detail: 'read 1 of 100 check runs' });
  });
  it("[C-277] the changelog heading main rewrites does not make a clean copy look different, and the release notes are that version's section", () => {
    const nightlyLog = "# What's new\n\n## Unreleased: 0.1.3, on the nightly build\n\n- a line\n\n## v0.1.2\n\n- old\n";
    const mainLog = "# What's new\n\n## v0.1.3, 2026-10-07\n\n- a line\n\n## v0.1.2\n\n- old\n";
    const n = cleanLines(fakeIo({ files: { ...FILES, 'CHANGELOG.md': nightlyLog } }), 'origin/nightly', ['CHANGELOG.md']);
    const m = cleanLines(fakeIo({ files: { ...FILES, 'CHANGELOG.md': mainLog } }), 'origin/main', ['CHANGELOG.md']);
    expect(n).toEqual(m);
    expect(cleanLines(fakeIo({ files: { ...FILES, 'CHANGELOG.md': mainLog.replace('- a line', '- another line') } }), 'origin/main', ['CHANGELOG.md'])).not.toEqual(n);
    expect(releaseNotes(mainLog, '0.1.3')).toBe('- a line');
  });
});

describe('the main stage: tested, certified, then one clean copy [C-277]', () => {
  const ok = (w: World = {}, ledger: LedgerRecord[] = [trial('F'), ...ceremony()], m: Manifest = M) => surveyMain(m, fakeIo(w), ledger, 'F', undefined);
  it('[C-277] only the include paths are kept, and a README link to a file main would not have is named', () => {
    expect(cleanLines(fakeIo(), 'origin/nightly', M.include).map((l) => l.split(' ')[1]).sort()).toEqual(['AGENTS.md', 'README.md', 'docs/guide.md', 'package.json', 'src/a.ts']);
    expect(deadLinks(fakeIo(), 'origin/nightly', M.include)).toEqual([]);
    expect(deadLinks(fakeIo(), 'origin/nightly', ['README.md', 'src'])).toEqual(['README.md → docs/guide.md', 'README.md → AGENTS.md']);
  });
  it('[C-277] a "!" entry takes files back out of a path list', () => {
    const files = { ...FILES, 'src/pin.ts': 'x' };
    expect(cleanLines(fakeIo({ files }), HEAD, ['src', '!src/pin.ts']).map((l) => l.split(' ')[1])).toEqual(['src/a.ts']);
  });
  it('[C-277] research published to nightly under lab/ never reaches main, and release.json never lists lab', () => {
    const files = { ...FILES, 'lab/research/2026-10-07-x/README.md': 'notes', 'lab/research/2026-10-07-x/agent-reports/b.md': 'b' };
    const kept = cleanLines(fakeIo({ files }), 'origin/nightly', M.include).map((l) => l.split(' ')[1]!);
    expect(kept.filter((f) => f.startsWith('lab/'))).toEqual([]);
    expect(kept).toContain('src/a.ts');
    const real = JSON.parse(readFileSync('release.json', 'utf8')) as { include: string[] };
    expect(real.include.filter((p) => p === 'lab' || p.startsWith('lab/'))).toEqual([]);
  });
  it('[C-277] everything done but the clean copy: the stage will build it, and says what it contains', () => {
    const r = ok();
    expect(r.steps.filter((s) => s.state === 'missing')).toEqual([]);
    expect(r.todo).toBe(true);
    expect(r.steps.at(-1)!.detail).toContain('release/v0.1.3');
  });
  it('[C-277] no ceremony, a failed one, or none on this build stops main with the command to run', () => {
    expect(states(ok({}, [trial('F')]).steps, /formal ceremony/u)).toBe('missing');
    expect(states(ok({}, [trial('F'), ...ceremony({ passed: false })]).steps, /it passed/u)).toBe('missing');
    const changed = { refs: { fe932dc: { ...FILES, 'src/a.ts': 'older code' }, [HEAD]: FILES, 'origin/main': {} } };
    expect(states(ok(changed, [trial('F'), ...ceremony({ version: '0.1.2' })]).steps, /formal ceremony/u)).toBe('missing');
    expect(states(ok({}, [trial('F'), ...ceremony({ version: '0.1.2' })]).steps, /formal ceremony/u)).toBe('done'); // the same tested code under an earlier number
  });
  it('[C-277] a failed ceremony the owner accepted in release.json passes the gate', () => {
    expect(states(ok({}, [trial('F'), ...ceremony({ passed: false })], { ...M, accept: ['CER-0001'] }).steps, /it passed/u)).toBe('done');
  });
  it('[C-277] a change to the tested code since the ceremony makes it stale; a docs-only change does not', () => {
    const base = { ...FILES };
    const refs = (changed: Record<string, string>) => ({ refs: { fe932dc: base, [HEAD]: { ...base, ...changed }, 'origin/main': {} } });
    expect(states(ok(refs({ 'src/a.ts': 'changed' })).steps, /agent-read text/u)).toBe('missing');
    expect(states(ok(refs({ 'docs/guide.md': 'new words' })).steps, /agent-read text/u)).toBe('done');
  });
  it('[C-277] without trials on the current guidance, or an unreleased nightly, main is not ready', () => {
    expect(states(ok({}, ceremony()).steps, /agent trials/u)).toBe('missing');
    expect(states(ok({ tag: '0.1.2' }).steps, /nightly is released/u)).toBe('missing');
  });
  it('[C-277] when main already holds exactly the clean copy, there is nothing to build', () => {
    const clean = Object.fromEntries(Object.entries(FILES).filter(([p]) => ['README.md', 'AGENTS.md', 'package.json', 'src/a.ts', 'docs/guide.md'].includes(p)));
    expect(ok({ refs: { [HEAD]: FILES, fe932dc: FILES, 'origin/main': clean } }).todo).toBe(false);
  });
});
