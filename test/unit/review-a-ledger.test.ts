// 0.1.6 review, ledger blockers: run ids after a hand-edited log, `report calls` totals, custom mdl keys, secret shapes.
import { readFileSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { loadBudget } from '../../src/budget/budget.ts';
import { appendContractRun, isContractRun, readLedger } from '../../src/ledger/log.ts';
import { redact } from '../../src/ledger/redact.ts';
import { runClass } from '../../src/verbs/class.ts';
import { runReport } from '../../src/verbs/report.ts';
import { tempProject } from '../helpers/project.ts';
import { sampleContractRun } from '../helpers/runs.ts';
import { stubProvider, type Stub } from '../helpers/stub-provider.ts';

const CLASS_YAML = readFileSync('test/fixtures/requests/valid/class.yaml', 'utf8');
const env = { MM3_ACTOR: 'reviewer-7' };
const CODE = 'export function findUser(id) { return db.query("SELECT 1"); }\n';
const PICK = { '10': 'low', '11': 'ship' };
const paid = (): Stub => stubProvider({ yes: () => 0.1, pick: PICK, costUsd: 0.01 });
const ids = (paths: Parameters<typeof readLedger>[0]): string[] => readLedger(paths).filter(isContractRun).map((r) => r.id);

/** One paid class run over code that differs per `n`, so nothing is reused. */
async function paidRun(p: ReturnType<typeof tempProject>, n: number, yaml = CLASS_YAML): Promise<void> {
  writeFileSync(`${p.root}/src/user.ts`, `${CODE}// ${n}\n`);
  const r = await runClass(yaml, { paths: p.paths, provider: paid(), env });
  expect(r.exit, r.text).toBe(0);
}

describe('[C-299] M1: run ids stay unique after the log is edited', () => {
  it('removing an earlier line never gives a later run an id already used, and the budget keeps every run', async () => {
    const p = tempProject({ 'src/user.ts': CODE });
    await paidRun(p, 1);
    await paidRun(p, 2);
    const lines = readFileSync(p.paths.log, 'utf8').split('\n');
    const first = lines.findIndex((l) => l.includes('"id":"MM3-0001"'));
    lines.splice(first, 1);
    writeFileSync(p.paths.log, lines.join('\n'));
    await paidRun(p, 3);
    expect(ids(p.paths)).toEqual(['MM3-0002', 'MM3-0003']);
    expect(loadBudget(p.paths).state.runs).toBe(2);
  });

  it('a last line with no newline still counts toward the next id', async () => {
    const p = tempProject({ 'src/user.ts': CODE });
    await paidRun(p, 1);
    await paidRun(p, 2);
    writeFileSync(p.paths.log, readFileSync(p.paths.log, 'utf8').replace(/\n$/, ''));
    await paidRun(p, 3);
    expect(ids(p.paths)).toEqual(['MM3-0001', 'MM3-0002', 'MM3-0003']);
    expect(loadBudget(p.paths).state.runs).toBe(3);
  });
});

describe('[C-222] M4: report calls totals cover the whole window', () => {
  it('counts more than 500 runs and the paid calls that failed', { timeout: 60_000 }, async () => {
    const p = tempProject({ 'src/user.ts': CODE });
    // Paid, then unreadable: the answer set is empty, so class records a failed call with its cost. It goes first:
    // after 501 runs the default budget would stop it before it paid.
    const broken: Stub = { ...paid(), ask: async () => ({ answers: {}, costUsd: 0.02 }) };
    expect((await runClass(CLASS_YAML, { paths: p.paths, provider: broken, env })).text).toContain('counted against the budget');
    for (let i = 0; i < 501; i++) appendContractRun(p.paths, sampleContractRun({ costUsd: 0.001 }), Date.now(), '');
    const rows = runReport('calls', { paths: p.paths }).text.split('\n').slice(1);
    const calls = rows.reduce((n, l) => n + Number(/ calls (\d+)/.exec(l)?.[1] ?? 0), 0);
    expect(calls, rows.join('\n')).toBe(502);
    expect(rows.find((l) => l.includes('(failed)'))).toContain('calls 1 · tokens 0 · cost $0.0200');
  });
});

describe('[C-222] M4: every paid line is counted', () => {
  it('a failed paid call of unknown cost is listed, and says so', async () => {
    const p = tempProject({ 'src/user.ts': CODE });
    const broken: Stub = { ...paid(), ask: async () => ({ answers: {}, costUsd: undefined }) };
    expect((await runClass(CLASS_YAML, { paths: p.paths, provider: broken, env })).text).toContain('counted against the budget');
    const text = runReport('calls', { paths: p.paths }).text;
    expect(text).toContain('(failed) · calls 1 · tokens 0 · cost $0.0000 + 1 of unknown cost');
  });

  it('two run lines sharing one id are both spend', async () => {
    const p = tempProject({ 'src/user.ts': CODE });
    await paidRun(p, 1);
    const log = readFileSync(p.paths.log, 'utf8');
    const line = log.split('\n').find((l) => l.includes('"id":"MM3-0001"'))!;
    writeFileSync(p.paths.log, `${log}${line}\n`);
    expect(loadBudget(p.paths).state).toMatchObject({ runs: 2, spentUsd: 0.02 });
    const rows = runReport('calls', { paths: p.paths }).text.split('\n').slice(1);
    expect(rows.reduce((n, l) => n + Number(/ calls (\d+)/.exec(l)?.[1] ?? 0), 0)).toBe(2);
  });
});

describe('[C-223] R2: custom mdl keys are found by report fields', () => {
  const tagged = CLASS_YAML.replace(/^mdl:\n/m, 'mdl:\n  tags: [auth, billing]\n');

  it('lists the key, --accept writes it, and a later run links it in the graph', async () => {
    const p = tempProject({ 'src/user.ts': CODE });
    for (let i = 0; i < 6; i++) await paidRun(p, i, tagged);
    expect(runReport('fields', { paths: p.paths }).text).toContain('tags (6 runs) · samples: auth, billing');
    const accepted = runReport('fields', { paths: p.paths }, undefined, 'tags');
    expect(accepted.exit, accepted.text).toBe(0);
    await paidRun(p, 7, tagged);
    expect(runReport('fields', { paths: p.paths }).text).toContain('no undeclared fields yet');
    expect(runReport('graph', { paths: p.paths }, 'value:auth').text).not.toContain('not found');
  });

  it('a configured alias of a built-in field is not reported as a custom key', async () => {
    const p = tempProject({ 'src/user.ts': CODE, '.mm3/config.yaml': 'mdl:\n  area: {as: domain}\n' });
    await paidRun(p, 1, CLASS_YAML.replace(/^  area:/m, '  domain:'));
    expect(runReport('fields', { paths: p.paths }).text).toContain('no undeclared fields yet');
  });
});

// Built at runtime so the repo's leak check never sees a literal secret.
const body = 'Ab3'.repeat(12);
const SECRETS: Record<string, string> = {
  'github fine-grained': 'github' + '_pat_' + body,
  'stripe secret': 'sk' + '_live_' + body,
  'stripe restricted': 'rk' + '_live_' + body,
  google: 'AI' + 'za' + body,
  gitlab: 'gl' + 'pat-' + body,
  'aws temporary': 'AS' + 'IA' + 'Q7'.repeat(8),
  vercel: 'vc' + 'k_' + body,
  'slack app': 'xa' + 'pp-1-' + body,
  jwt: ['ey' + 'J' + body, 'ey' + 'J' + body, body].join('.'),
};
const b64 = 'dXNlcjpodW50ZXIy' + 'aHVudGVy';
/** [line of code, the part that must not survive] */
const ASSIGNED: [string, string][] = [
  [`headers['Authorization'] = 'Basic ${b64}';`, b64],
  [`Authorization: Basic ${b64}`, b64],
  [`DB_PASS=${body}`, body],
  [`SMTP_PASS: "${body}"`, body],
  [`PRIVATE_KEY=${body}`, body],
  [`const apiKey: string = "${body}";`, body],
  [`const clientSecret: SecretString = '${body}';`, body],
  [`api_key: str = "${body}"`, body],
  ['password = "correct horse battery staple"', 'horse battery'],
  ['const adminPassword: string = "open sesame please";', 'sesame'],
  [`{ "db_password": "my long pass phrase" }`, 'long pass'],
];
const ORDINARY = [
  'const bypass = "northbound route"; const compass: string = "north by west";',
  'const passed = results.filter(Boolean); const all_passed = "every listed item";',
  'const passwordLabel: string = "Enter your password";',
  'const privateKeyPath = "/etc/ssl/local";',
  'Basic authentication is supported for Basic subscriptions.',
  'const ASIAPACIFICREGIONNAMESLIST = 1; const eyJob = items.map(toJob);',
  'const description: string = "a perfectly ordinary sentence";',
  'if (password === "") throw new Error("missing");',
];

describe('[C-300] S3c: secret shapes are redacted before anything is sent or stored', () => {
  it('a file holding each shape is sent without it', async () => {
    const lines = [...Object.values(SECRETS).map((s, i) => `const v${i} = "${s}";`), ...ASSIGNED.map(([line]) => line)];
    const p = tempProject({ 'src/user.ts': `${lines.join('\n')}\n` });
    const provider = paid();
    expect((await runClass(CLASS_YAML, { paths: p.paths, provider, env })).exit).toBe(0);
    const sent = JSON.stringify(provider.calls);
    const leaked = [...Object.entries(SECRETS), ...ASSIGNED].filter(([, secret]) => sent.includes(secret)).map(([name]) => name);
    expect(leaked).toEqual([]);
  });

  it('leaves ordinary code alone', () => {
    for (const line of ORDINARY) expect(redact(line)).toBe(line);
  });

  it('stays linear on long hostile input', () => {
    const hostile = ['eyJ'.repeat(100_000), 'a_pass'.repeat(100_000), `token:${' '.repeat(200_000)}`, 'token: a = "'.repeat(30_000), `password="${'x\\'.repeat(100_000)}`, 'authorization:'.repeat(30_000)];
    const started = Date.now();
    for (const text of hostile) redact(text);
    expect(Date.now() - started).toBeLessThan(3000);
  });
});
