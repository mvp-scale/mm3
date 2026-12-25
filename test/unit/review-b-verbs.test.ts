import { execFileSync } from 'node:child_process';
// 0.1.6 review blockers in the sweep verbs, each through the real verb path: request YAML in, a stub provider
// standing in for the classifier, assertions on what was sent and what came back.
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { stringify } from 'yaml';
import { hasGit } from '../../src/evidence/git.ts';
import { readLedger, isContractRun } from '../../src/ledger/log.ts';
import { runClass } from '../../src/verbs/class.ts';
import { runDrill } from '../../src/verbs/drill.ts';
import { runLoop } from '../../src/verbs/loop.ts';
import { runReplay } from '../../src/verbs/replay.ts';
import { runReport } from '../../src/verbs/report.ts';
import { runScan } from '../../src/verbs/scan.ts';
import { gitCommit, gitInit, tempProject } from '../helpers/project.ts';
import { stubProvider, type Stub } from '../helpers/stub-provider.ts';

const env = { MM3_ACTOR: 'r' };
type Obj = Record<string, unknown>;

const ask = (layer: string, tag = ''): Obj => {
  const concerns: Obj = {};
  for (let i = 0; i < 3; i++) concerns[`c${i}`] = { pass: 'no', [i * 3 + 1]: `Is {${layer}}${tag} wrong ${i}a?`, [i * 3 + 2]: `Is {${layer}}${tag} wrong ${i}b?`, [i * 3 + 3]: `Is {${layer}}${tag} wrong ${i}c?` };
  return { concerns, decisions: { severity: { pass: ['none'], 10: { scale: `How bad is {${layer}}${tag}?`, levels: ['none', 'high'] } }, route: { pass: ['ship'], 11: { choice: `Where for {${layer}}${tag}?`, options: ['ship', 'block'] } } } };
};

const scanReq = (mak: Obj = {}, mdl?: Obj, pattern = 'src/*.ts'): string =>
  stringify({ mak: { goal: 'handlers stay safe', depth: 'quick', over: { file: pattern, function: 'each' }, ask: { function: ask('function') }, ...mak }, ...(mdl ? { mdl } : {}) });

const flatDrill = (from: string, parent = 'MM3-0001'): string => stringify({ mak: { goal: 'prove this one', parent, from, ask: ask('x', ' here') } }).replace(/\{x\}/g, 'this');
const callDrill = (from: string): string => stringify({ mak: { goal: 'find the call', parent: 'MM3-0001', from, depth: 'quick', over: { call: 'each' }, ask: { call: ask('call', ' (call)') } } });

const passing = (p = 0.02) => stubProvider({ yes: (q) => (q.id.startsWith('goal') ? 0.95 : p) });
const items = (provider: Stub): Record<string, string> => Object.assign({}, ...provider.calls.map((c) => (c.state as { items?: Record<string, string> }).items ?? {}));
const goalItems = (provider: Stub): string => provider.calls.filter((c) => c.questions.some((q) => q.id.startsWith('goal'))).flatMap((c) => Object.values((c.state as { items: Record<string, string> }).items)).join('\n');
const config = (root: string, yaml: string): void => {
  mkdirSync(path.join(root, '.mm3'), { recursive: true });
  writeFileSync(path.join(root, '.mm3', 'config.yaml'), yaml);
};

const TWO = { 'src/a.ts': 'export function alpha() { return one(); }\n', 'src/b.ts': 'export function beta() { return two(); }\n' };

describe('[C-214] V2: the goal is judged on every resolved item', () => {
  it('scan: after one file changed, the goal still sees the reused function too', async () => {
    const { root, paths } = tempProject(TWO);
    await runScan(scanReq(), { paths, provider: passing(), env });
    writeFileSync(path.join(root, 'src/b.ts'), 'export function beta() { return three(); }\n');
    const provider = passing();
    await runScan(scanReq(), { paths, provider, env });
    expect(goalItems(provider)).toContain('three()');
    expect(goalItems(provider)).toContain('one()');
  });

  it('scan: a new goal on unchanged code is judged on the code, not on nothing', async () => {
    const { paths } = tempProject(TWO);
    await runScan(scanReq(), { paths, provider: passing(), env });
    const provider = passing();
    const r = await runScan(scanReq({ goal: 'nothing here can leak' }), { paths, provider, env });
    expect(r.exit).toBe(0);
    expect(goalItems(provider)).toContain('one()');
    expect(goalItems(provider)).toContain('two()');
  });

  it('loop: the goal sees reused parts and the new one', async () => {
    const loopReq = (parts: string[]): string => stringify({ mak: { goal: 'the parts are sound', depth: 'quick', over: { part: parts }, ask: { part: ask('part') } } });
    const { paths } = tempProject();
    await runLoop(loopReq(['gateway', 'ledger']), { paths, provider: passing(), env });
    const provider = passing();
    await runLoop(loopReq(['gateway', 'ledger', 'refunds']), { paths, provider, env });
    expect(goalItems(provider)).toContain('gateway');
    expect(goalItems(provider)).toContain('ledger');
    expect(goalItems(provider)).toContain('refunds');
  });

  it('when the code does not fit one call, the goal is asked over several and the worst answer stands', async () => {
    const big = (n: string) => `export function ${n}() {\n  return "${'x'.repeat(700)}" + ${n}Sink();\n}\n`;
    const { root, paths } = tempProject({ 'src/a.ts': big('alpha'), 'src/b.ts': big('beta') });
    config(root, 'evidence:\n  perItemChars: 1000\n  totalChars: 1000\n');
    const provider = stubProvider({ yes: (q) => (q.id.startsWith('goal') ? 0.95 : 0.02) });
    const low: Stub = {
      ...provider,
      ask: async (q, s) => {
        const res = await provider.ask(q, s);
        const sees = Object.values((s as { items: Record<string, string> }).items).join('');
        for (const one of q) if (one.id.startsWith('goal') && sees.includes('betaSink')) (res.answers[one.id] as { probability: number }).probability = 0.1;
        return res;
      },
    };
    const r = await runScan(scanReq(), { paths, provider: low, env });
    expect(r.text).toContain('goal: {gate: fail, p: 0.10}');
    expect(goalItems(provider)).toContain('alphaSink');
    expect(goalItems(provider)).toContain('betaSink');
  });
});

describe('[C-301] V3: a sweep with nothing to ask stops before paying', () => {
  it('scan: a pattern that matches no files', async () => {
    const { paths } = tempProject(TWO);
    const provider = passing();
    const r = await runScan(scanReq({}, undefined, 'lib/*.ts'), { paths, provider, env });
    expect(r.exit).toBe(2);
    expect(r.text).toContain('✖ mak.over.file: "lib/*.ts" matched no');
    expect(provider.calls).toHaveLength(0);
    expect(readLedger(paths)).toHaveLength(0);
  });

  it('drill call: each on a function with no calls', async () => {
    const { paths } = tempProject({ 'src/a.ts': 'export function noop() { return 1; }\n' });
    await runScan(scanReq(), { paths, provider: passing(), env });
    const provider = passing();
    const r = await runDrill(callDrill('src/a.ts/noop'), { paths, provider, env });
    expect(r.exit).toBe(2);
    expect(r.text).toContain('✖ mak.over.call: ');
    expect(r.text).toContain('matched no');
    expect(provider.calls).toHaveLength(0);
  });
});

/** Every item text a `function: each` scan of one file sends, and the response. */
async function sweptFile(rel: string, source: string): Promise<{ items: Record<string, string>; text: string }> {
  const { paths } = tempProject({ [rel]: source });
  const provider = passing();
  const r = await runScan(scanReq({}, undefined, `src/*${path.extname(rel)}`), { paths, provider, env });
  expect(r.exit).toBe(0);
  return { items: items(provider), text: r.text };
}

describe('[C-141] V4: function: each never cuts or drops code without saying so', () => {
  const cases: Array<[string, string, string, string]> = [
    ['an object return type', 'src/a.ts', 'export function f(id: string): { name: string } {\n  return sink(id);\n}\n', 'src/a.ts/f'],
    ['an object inside a generic return type', 'src/a.ts', 'const f = async (x: string): Promise<{ a: number }> => {\n  return sink(x);\n};\n', 'src/a.ts/f'],
    ['an arrow with an object return type', 'src/a.ts', 'export const f = (): { a: string } => ({\n  a: sink(),\n});\n', 'src/a.ts/f'],
    ['a multi-line arrow', 'src/a.ts', 'export const f = (xs: string[]) =>\n  xs\n    .map(Number)\n    .filter(sink);\n', 'src/a.ts/f'],
    ['a multi-line condition arrow', 'src/a.ts', 'export const f = (u: User) =>\n  u.active &&\n  u.admin &&\n  sink(u);\n', 'src/a.ts/f'],
    ['a typed const component', 'src/a.tsx', 'export const C: React.FC<{ a: string; b: number }> = (p) => {\n  sink(p);\n  return null;\n};\nfunction other() {}\n', 'src/a.tsx/C'],
    ['nested generics', 'src/a.ts', 'export function f<T extends Record<string, Array<T>>>(x: T) {\n  return sink(x);\n}\nfunction other() {}\n', 'src/a.ts/f'],
    ['a class field arrow', 'src/a.ts', 'export class A {\n  handle = async (req: Req) => {\n    return sink(req);\n  };\n  other() {}\n}\n', 'src/a.ts/A.handle'],
    ['JSX followed by another function', 'src/a.tsx', 'export function A({ x }) {\n  return <div title="t"><br {...x} /><p>{x}</p></div>;\n}\nexport function B() {\n  sink();\n}\n', 'src/a.tsx/B'],
  ];
  it.each(cases)('%s is sent whole', async (_, rel, source, id) => {
    const got = await sweptFile(rel, source);
    expect(Object.keys(got.items)).toContain(id);
    expect(got.items[id]).toContain('sink');
  });

  it('a component keeps its own body when the next function follows', async () => {
    const got = await sweptFile('src/a.tsx', 'export function A({ x }) {\n  return <p>{x}</p>;}\nexport function B() {\n  sink();\n}\n');
    expect(got.items['src/a.tsx/A']).not.toContain('sink');
    expect(got.items['src/a.tsx/B']).toContain('sink');
  });

  it('a language it cannot split goes whole, and says so', async () => {
    const java = 'public class A {\n  public A() {}\n  public void run(String q) {\n    sink(q);\n  }\n}\n';
    const got = await sweptFile('src/A.java', java);
    expect(Object.values(got.items).join('')).toContain('sink(q)');
    expect(got.text).toContain("src/A.java: functions can't be split in this language, sent whole");
  });

  it('TS it cannot split cleanly goes whole, and says so', async () => {
    const tsx = "export function A() {\n  return <p>Don't {a ? 'x' : 'y'}</p>;\n}\nexport function B() {\n  sink();\n}\n";
    const got = await sweptFile('src/a.tsx', tsx);
    expect(Object.values(got.items).join('')).toContain('sink()');
    if (!got.items['src/a.tsx/B']) expect(got.text).toContain('src/a.tsx: could not be split into functions cleanly, sent whole');
    else expect(got.items['src/a.tsx/A']).not.toContain('sink');
  });
});

describe('[C-141] V4: function-like code outside every unit sends the whole file', () => {
  const keep = 'export function keep() { return 1; }\n';
  const cases: Array<[string, string, string]> = [
    ['an assigned export', 'src/a.js', `${keep}exports.x = async (req) => {\n  return sink(req);\n};\n`],
    ['a #private method', 'src/a.ts', 'export class A {\n  run() { return 1; }\n  #hidden(x) {\n    return sink(x);\n  }\n}\n'],
    ['a class expression', 'src/a.ts', `${keep}export const A = class {\n  run(x) {\n    return sink(x);\n  }\n};\n`],
    ['an object method', 'src/a.ts', `${keep}export const api = {\n  async get(x) {\n    return sink(x);\n  },\n};\n`],
    ['a memo wrapper', 'src/a.ts', `${keep}export const C = memo((p) => {\n  return sink(p);\n});\n`],
    ['a second declarator', 'src/a.ts', 'export const a = () => 1,\n  b = (x) => sink(x);\n'],
    ['an inline route handler', 'src/a.ts', `${keep}app.get('/x', (req, res) => {\n  res.send(sink(req));\n});\n`],
    ['a multi-line JSX arrow', 'src/a.tsx', `${keep}export const C = () => <div>\n  <p>a</p>\n  {sink()}\n</div>;\n`],
    ['nested same-name JSX', 'src/a.tsx', `${keep}export const C = () => <div><div>a</div>\n  text\n  {sink()}\n</div>;\n`],
    ['a multi-line template arrow', 'src/a.ts', `${keep}export const q = (id) => \`select *\nfrom t\nwhere id = \${sink(id)}\`;\n`],
  ];
  it.each(cases)('%s is not lost', async (_, rel, source) => {
    const got = await sweptFile(rel, source);
    expect(Object.values(got.items).join('\n')).toContain('sink(');
  });

  it('says why the file went whole', async () => {
    const got = await sweptFile('src/a.ts', `${keep}app.on('x', () => sink());\n`);
    expect(got.text).toContain('src/a.ts: could not be split into functions cleanly, sent whole');
  });

  it('types that only look like functions do not send the file whole', async () => {
    const source = 'export type Cb = (a: string) => void;\ninterface H {\n  on: (e: Ev) => void;\n  off(e: Ev): void;\n}\nexport function over(a: string): void;\nexport function over(a: any) {\n  if (a) {\n    sink(a);\n  }\n}\n';
    const got = await sweptFile('src/a.ts', source);
    expect(Object.keys(got.items)).toEqual(['src/a.ts/over']);
    expect(got.text).not.toContain('sent whole');
  });
});

const EDIT_BEFORE = 'export function alpha() {\n  return one();\n}\nexport function target() {\n  return danger();\n}\n';
const EDIT_AFTER = `export function added() {\n  return unrelated();\n}\n${EDIT_BEFORE}`;

async function editedAfterScan(after = EDIT_AFTER) {
  const { root, paths } = tempProject({ 'src/a.ts': EDIT_BEFORE });
  await runScan(scanReq(), { paths, provider: passing(), env });
  writeFileSync(path.join(root, 'src/a.ts'), after);
  return { root, paths };
}
const code = (provider: Stub): string => Object.values((provider.calls[0]!.state as { code: Record<string, string> }).code).join('\n');

describe('[C-302] V5: drill after an edit judges the same function', () => {
  it('a flat proof finds the function by name', async () => {
    const { paths } = await editedAfterScan();
    const provider = passing();
    const r = await runDrill(flatDrill('src/a.ts/target'), { paths, provider, env });
    expect(r.exit).toBe(0);
    expect(code(provider)).toContain('danger()');
    expect(code(provider)).not.toContain('one()');
  });

  it('call: each splits the function it names', async () => {
    const { paths } = await editedAfterScan();
    const provider = passing();
    await runDrill(callDrill('src/a.ts/target'), { paths, provider, env });
    expect(Object.keys(items(provider))).toEqual(['src/a.ts/target/danger']);
  });

  it('a drill of a category on that proof, after a later edit, still finds it', async () => {
    const { root, paths } = await editedAfterScan(EDIT_BEFORE);
    await runDrill(flatDrill('src/a.ts/target'), { paths, provider: passing(0.9), env });
    writeFileSync(path.join(root, 'src/a.ts'), EDIT_AFTER);
    const provider = passing();
    const r = await runDrill(stringify({ mak: { goal: 'why c0', parent: 'MM3-0002', from: 'c0', ask: ask('x', ' again') } }).replace(/\{x\}/g, 'this'), { paths, provider, env });
    expect(r.exit).toBe(0);
    expect(code(provider)).toContain('danger()');
    expect(code(provider)).not.toContain('one()');
  });

  it('a function that is gone stops and says so', async () => {
    const { paths } = await editedAfterScan('export function alpha() {\n  return one();\n}\nexport function renamed() {\n  return danger();\n}\n');
    const provider = passing();
    const r = await runDrill(flatDrill('src/a.ts/target'), { paths, provider, env });
    expect(r.exit).toBe(2);
    expect(r.text).toContain('"target" is no longer in src/a.ts');
    expect(provider.calls).toHaveLength(0);
  });
});

describe('[C-302] V5: a repeated name is not an identity', () => {
  const nest = (outer: string, body: string): string => `function ${outer}() {\n  function handler() {\n    return ${body};\n  }\n}\n`;
  const TWICE = nest('setupA', 'first()') + nest('setupB', 'second()');
  const scanned = async (src: string) => {
    const { root, paths } = tempProject({ 'src/a.ts': src });
    await runScan(scanReq(), { paths, provider: passing(), env });
    return { paths, write: (next: string) => writeFileSync(path.join(root, 'src/a.ts'), next) };
  };

  it('handler~2 is still the second handler after another is added above it', async () => {
    const { paths, write } = await scanned(TWICE);
    write(nest('setupZ', 'zero()') + TWICE);
    const provider = passing();
    const r = await runDrill(flatDrill('src/a.ts/handler~2'), { paths, provider, env });
    expect(r.exit).toBe(0);
    expect(code(provider)).toContain('second()');
    expect(code(provider)).not.toContain('first()');
  });

  it('db.query~2 is still the same call after another is added above it', async () => {
    const run = (calls: string): string => `export function run() {\n${calls}}\n`;
    const { paths, write } = await scanned(run('  db.query(first);\n  db.query(second);\n'));
    await runDrill(callDrill('src/a.ts/run'), { paths, provider: passing(), env });
    write(run('  db.query(zero);\n  db.query(first);\n  db.query(second);\n'));
    const provider = passing();
    const r = await runDrill(flatDrill('src/a.ts/run/db.query~2', 'MM3-0002'), { paths, provider, env });
    expect(r.exit).toBe(0);
    expect(code(provider)).toContain('second');
    expect(code(provider)).not.toContain('first');
  });

  it('a repeated name whose code changed stops instead of guessing', async () => {
    const { paths, write } = await scanned(TWICE);
    write(nest('setupA', 'first()') + nest('setupB', 'changed()'));
    const provider = passing();
    const r = await runDrill(flatDrill('src/a.ts/handler~2'), { paths, provider, env });
    expect(r.exit).toBe(2);
    expect(r.text).toContain('more than one "handler" in src/a.ts');
    expect(provider.calls).toHaveLength(0);
  });

  it('a unique name whose code changed is still found', async () => {
    const { paths, write } = await scanned(nest('setupA', 'first()'));
    write(nest('setupA', 'edited()'));
    const provider = passing();
    const r = await runDrill(flatDrill('src/a.ts/handler'), { paths, provider, env });
    expect(r.exit).toBe(0);
    expect(code(provider)).toContain('edited()');
  });
});

describe.skipIf(!hasGit())('[C-301] V3: a sweep replay where items are gone', () => {
  const replayed = async (change: (root: string) => void) => {
    const { root, paths } = tempProject(TWO);
    gitInit(root);
    gitCommit(root);
    await runScan(scanReq(), { paths, provider: passing(), env });
    change(root);
    const provider = passing();
    const req = stringify({ mak: { goal: 'still safe', parent: 'MM3-0001', compare: { before: 'HEAD', after: 'worktree' }, expect: 'none' } });
    return { r: await runReplay(req, { paths, provider, env }), provider, paths };
  };

  it('one item missing at after: unsure, noted, and next: does not say held', async () => {
    const { r } = await replayed((root) => rmSync(path.join(root, 'src/b.ts')));
    expect(r.exit).toBe(0);
    expect(r.text).toContain('gate: unsure');
    expect(r.text).toContain('src/b.ts/beta');
    expect(r.text).toContain('not found at after');
    expect(r.text).not.toContain('held --by');
    expect(r.text).toContain('next: 1 item is gone at after');
  });

  it('no items at all at after stops before paying', async () => {
    const { r, provider, paths } = await replayed((root) => Object.keys(TWO).forEach((f) => rmSync(path.join(root, f))));
    expect(r.exit).toBe(2);
    expect(r.text).toContain('✖ mak.compare.after: nothing to judge at "worktree"');
    expect(provider.calls).toHaveLength(0);
    expect(readLedger(paths)).toHaveLength(1);
  });
});

describe('[C-046] V8: items over the cap', () => {
  it('are counted in the notes, and next: does not claim every part passed', async () => {
    const { root, paths } = tempProject(TWO);
    config(root, 'sweep:\n  maxItems: 1\n');
    const r = await runScan(scanReq(), { paths, provider: passing(), env });
    expect(r.text).toContain('function: 1 of 2 items skipped');
    expect(r.text).not.toContain('every part passed');
    expect(r.text).toContain('next: 1 item was skipped');
  });
});

describe('[C-289] V9: a cut item is named even when its answer is reused', () => {
  it('second scan keeps the truncated note', async () => {
    const { root, paths } = tempProject({ 'src/a.ts': `export function alpha() {\n  return "${'x'.repeat(1500)}";\n}\n` });
    config(root, 'evidence:\n  perItemChars: 1000\n');
    const first = await runScan(scanReq(), { paths, provider: passing(), env });
    expect(first.text).toContain('src/a.ts/alpha truncated to 1000 chars');
    const second = await runScan(scanReq(), { paths, provider: passing(), env });
    expect(second.text).toContain('reused: 1');
    expect(second.text).toContain('src/a.ts/alpha truncated to 1000 chars');
  });
});

describe('R2: custom mdl keys are reported as recorded', () => {
  it('class lists a custom key in mdl.recorded', async () => {
    const { paths } = tempProject();
    const req = stringify({ mak: { goal: 'safe to merge', depth: 'quick', where: ['src/user.ts'], ask: ask('x') }, mdl: { why: 'find', tags: ['auth'] } }).replace(/\{x\}/g, 'this');
    const r = await runClass(req, { paths, provider: passing(), env });
    expect(r.text).toContain('recorded: [why, tags]');
  });
});

describe.skipIf(!hasGit())('S4: sweep replay stays inside the project', () => {
  it('a folder replaced by a symlink into another repo is not read', async () => {
    const other = tempProject({ 'a.ts': 'export function alpha() { return OUTSIDE(); }\n' });
    gitInit(other.root);
    gitCommit(other.root);
    const { root, paths } = tempProject({ 'src/vendor/a.ts': 'export function alpha() { return inside(); }\n' });
    gitInit(root);
    gitCommit(root);
    await runScan(scanReq({}, undefined, 'src/vendor/*.ts'), { paths, provider: passing(), env });
    rmSync(path.join(root, 'src/vendor'), { recursive: true });
    symlinkSync(other.root, path.join(root, 'src/vendor'));
    const provider = passing();
    await runReplay(stringify({ mak: { goal: 'still safe', parent: 'MM3-0001', compare: { before: 'HEAD', after: 'HEAD' }, expect: 'none' } }), { paths, provider, env });
    expect(JSON.stringify(provider.calls)).not.toContain('OUTSIDE');
    expect(readLedger(paths).filter(isContractRun).length).toBeGreaterThan(0);
  });

  it('[C-297] the commits it records are the project’s, not those of the repo the symlink leads to', async () => {
    const other = tempProject({ 'a.ts': 'export function alpha() { return OUTSIDE(); }\n' });
    gitInit(other.root);
    gitCommit(other.root);
    const { root, paths } = tempProject({ 'src/vendor/a.ts': 'export function alpha() { return inside(); }\n' });
    gitInit(root);
    gitCommit(root);
    await runScan(scanReq({}, undefined, 'src/vendor/*.ts'), { paths, provider: passing(), env });
    const ours = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
    rmSync(path.join(root, 'src/vendor'), { recursive: true });
    symlinkSync(other.root, path.join(root, 'src/vendor'));
    await runReplay(stringify({ mak: { goal: 'still safe', parent: 'MM3-0001', compare: { before: 'HEAD', after: 'HEAD' }, expect: 'none' } }), { paths, provider: passing(), env });
    const last = readLedger(paths).filter(isContractRun).at(-1)!;
    expect(last.commits).toEqual({ before: ours, after: ours });
  });
});

const bigFn = (tail = 'one') => `export function alpha() {\n  return "${'x'.repeat(1500)}" + ${tail}Sink();\n}\n`;
const LIMIT = 'evidence:\n  perItemChars: 1000\n';
const CUT_NEXT = /next: .*part of the code was not read.*evidence\.perItemChars.*line range/;
const notPass = (text: string): void => {
  expect(text).toContain('gate: unsure');
  expect(text).not.toMatch(/gate: pass/);
  expect(text).toMatch(CUT_NEXT);
  expect(text).not.toMatch(/act on it|held/);
};
const lastRun = (paths: Parameters<typeof readLedger>[0]) => readLedger(paths).filter(isContractRun).at(-1)!;

describe('[C-303] R1: cut evidence never passes', () => {
  const project = () => {
    const made = tempProject({ 'src/a.ts': bigFn() });
    config(made.root, LIMIT);
    return made;
  };
  it('scan: unsure on first run and on reuse, and recorded that way', async () => {
    const { paths } = project();
    for (const provider of [passing(), passing()]) {
      notPass((await runScan(scanReq(), { paths, provider, env })).text);
      expect(lastRun(paths)).toMatchObject({ gate: 'unsure', goalGate: 'unsure' });
    }
  });

  it('scan: a fail stays a fail', async () => {
    const { paths } = project();
    const r = await runScan(scanReq(), { paths, provider: stubProvider({ yes: () => 0.99 }), env });
    expect(r.text).toContain('gate: fail');
  });

  it('loop', async () => {
    const { root, paths } = tempProject();
    config(root, 'evidence:\n  perItemChars: 20\n'); // a loop idea is at most 80 chars
    const req = stringify({ mak: { goal: 'design holds', depth: 'quick', over: { part: ['y'.repeat(60)] }, ask: { part: ask('part') } } });
    notPass((await runLoop(req, { paths, provider: passing(), env })).text);
  });

  it('drill: a sweep drill, and a proof of one cut item', async () => {
    const { paths } = project();
    await runScan(scanReq(), { paths, provider: passing(), env });
    const proof = await runDrill(flatDrill('src/a.ts/alpha'), { paths, provider: passing(), env });
    expect(proof.exit).toBe(0);
    notPass(proof.text);
    const calls = await runDrill(callDrill('src/a.ts/alpha'), { paths, provider: passing(), env });
    expect(calls.exit).toBe(0);
  });

  it.skipIf(!hasGit())('sweep replay', async () => {
    const { root, paths } = project();
    gitInit(root);
    gitCommit(root);
    await runScan(scanReq(), { paths, provider: passing(), env });
    const req = stringify({ mak: { goal: 'still safe', parent: 'MM3-0001', compare: { before: 'HEAD', after: 'HEAD' }, expect: 'none' } });
    for (const provider of [passing(), passing()]) notPass((await runReplay(req, { paths, provider, env })).text);
  });

  it.skipIf(!hasGit())('replay of a class run', async () => {
    const { root, paths } = tempProject({ 'src/a.ts': 'export function alpha() { return one(); }\n' });
    config(root, LIMIT);
    gitInit(root);
    gitCommit(root);
    await runClass(stringify({ mak: { goal: 'safe to merge', depth: 'quick', where: ['src/a.ts'], ask: ask('x') } }).replace(/\{x\}/g, 'this'), { paths, provider: passing(), env });
    writeFileSync(path.join(root, 'src/a.ts'), bigFn());
    const req = stringify({ mak: { goal: 'still safe', parent: 'MM3-0001', compare: { before: 'HEAD', after: 'worktree' }, expect: 'none' } });
    for (const provider of [passing(), passing()]) {
      notPass((await runReplay(req, { paths, provider, env })).text);
      expect(lastRun(paths)).toMatchObject({ gate: 'unsure', goalGate: 'unsure' });
    }
  });

  it.skipIf(!hasGit())('a replay whose after was cut is not called fixed, by itself or by report history', async () => {
    const { root, paths } = tempProject({ 'src/a.ts': 'export function alpha() { return one(); }\n' });
    config(root, LIMIT);
    gitInit(root);
    gitCommit(root);
    const provider = (): Stub => stubProvider({ yes: (q) => (q.id.startsWith('goal') ? 0.95 : q.id.startsWith('before') ? 0.98 : 0.02) });
    await runClass(stringify({ mak: { goal: 'safe to merge', depth: 'quick', where: ['src/a.ts'], ask: ask('x') } }).replace(/\{x\}/g, 'this'), { paths, provider: passing(0.98), env });
    const replay = async (): Promise<string> => (await runReplay(stringify({ mak: { goal: 'still safe', parent: 'MM3-0001', compare: { before: 'HEAD', after: 'worktree' }, expect: 'none' } }), { paths, provider: provider(), env })).text;
    writeFileSync(path.join(root, 'src/a.ts'), bigFn());
    expect(await replay()).not.toMatch(/[1-9]\/3 fixed/);
    expect(runReport('history', { paths }).text).not.toContain('fixed');
    writeFileSync(path.join(root, 'src/a.ts'), 'export function alpha() { return two(); }\n');
    expect(await replay()).toMatch(/3\/3 fixed/);
    expect(runReport('history', { paths }).text).toContain('fixed');
  });
});

describe('[C-304] R2: a raised limit asks again about a cut item only', () => {
  it('re-asks the cut item and the goal, reuses the uncut one', async () => {
    const { root, paths } = tempProject({ 'src/a.ts': bigFn(), 'src/b.ts': TWO['src/b.ts'] });
    config(root, LIMIT);
    await runScan(scanReq(), { paths, provider: passing(), env });
    config(root, 'evidence:\n  perItemChars: 5000\n');
    const provider = passing();
    const r = await runScan(scanReq(), { paths, provider, env });
    expect(Object.keys(items(provider)).length).toBeGreaterThan(0);
    expect(items(provider)['src/a.ts/alpha']).toContain('oneSink');
    expect(provider.calls.flatMap((c) => c.questions.map((q) => q.id)).filter((id) => id.startsWith('src/b.ts'))).toEqual([]);
    expect(provider.calls.some((c) => c.questions.some((q) => q.id.startsWith('goal')))).toBe(true);
    expect(r.text).toContain('gate: pass');
  });
});

describe('[C-141] R3: a method named like a keyword is not lost', () => {
  const keep = 'export function keep() { return 1; }\n';
  const cases: Array<[string, string]> = [
    ...['catch', 'if', 'for', 'while', 'switch', 'function', 'return', 'with'].map((w): [string, string] => [`a class method named ${w}`, `${keep}export class A {\n  run() { return 1; }\n  ${w}(x) {\n    return sink(x);\n  }\n}\n`]),
    ['an object catch', `${keep}export const api = {\n  catch(e) {\n    sink(e);\n  },\n};\n`],
    ['a later object if', `${keep}export const api = {\n  a: 1,\n  if(e) {\n    sink(e);\n  },\n};\n`],
    ...['catch', 'if', 'for'].map((w): [string, string] => [`a default-exported object ${w}`, `${keep}export default {\n  ${w}(e) {\n    sink(e);\n  },\n};\n`]),
    ['a class expression catch after a method', `${keep}export const A = class {\n  x = 1;\n  catch(e) {\n    sink(e);\n  }\n};\n`],
  ];
  it.each(cases)('%s is sent', async (_, source) => {
    const got = await sweptFile('src/a.ts', source);
    expect(Object.values(got.items).join('\n')).toContain('sink(');
  });

  it('try/catch and if blocks outside every function still split', async () => {
    const got = await sweptFile('src/a.ts', `${keep}try {\n  boot();\n} catch (e) {\n  log(e);\n}\nif (x) {\n  y();\n}\n`);
    expect(Object.keys(got.items)).toEqual(['src/a.ts/keep']);
    expect(got.text).not.toContain('sent whole');
  });
});
