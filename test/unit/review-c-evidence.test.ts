// 0.1.6 review blockers V1, V6, S4, S3a, S3b, S6, V12: each through the command a user runs.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { beforeEach, describe, expect, it } from 'vitest';
import { runCli, type CliCtx } from '../../src/cli.ts';
import { hasGit, listFilesAtRef } from '../../src/evidence/git.ts';
import { clearRegisteredSecrets } from '../../src/ledger/redact.ts';
import { runClass } from '../../src/verbs/class.ts';
import { runLoop } from '../../src/verbs/loop.ts';
import { runReplay } from '../../src/verbs/replay.ts';
import { runScan } from '../../src/verbs/scan.ts';
import { readGitEvidence } from '../../src/evidence/git.ts';
import { gitCommit, gitInit, tempProject } from '../helpers/project.ts';
import { stubProvider, type Stub } from '../helpers/stub-provider.ts';

const env = { MM3_ACTOR: 'reviewer-7' };
beforeEach(() => clearRegisteredSecrets());

const CONCERNS = `      injection:\n        pass: no\n        1: Is request text placed into the query?\n        2: Is the query built by concatenation?\n        3: Does it run that string?\n      access:\n        pass: no\n        4: Is the caller unchecked?\n        5: Is the owner unchecked?\n        6: Is the id unchecked?\n      leaks:\n        pass: no\n        7: Does the error show the query?\n        8: Does it log an address?\n        9: Does it return extra fields?\n`;
const DECISIONS = `    decisions:\n      worst:\n        pass: [none, low]\n        10:\n          scale: How bad is the worst issue?\n          levels: [none, low, high]\n      next:\n        pass: [ship]\n        11:\n          choice: What should happen?\n          options: [ship, fix]\n`;
const classYaml = (where: string, goal = 'This handler is safe to merge'): string =>
  `mak:\n  goal: ${goal}\n  depth: quick\n  where: [${where}]\n  ask:\n    concerns:\n${CONCERNS}${DECISIONS}mdl:\n  why: validate\n  area: data\n`;

const sent = (p: Stub): string => JSON.stringify(p.calls);

describe('[C-293] V1: a line range past the end or blank', () => {
  const files = { 'src/a.ts': 'const a = 1;\n\n\nconst b = 2;\n' };

  it.each([
    ['src/a.ts:50-60', 'starts past the end (the file has 4 lines)'],
    ['src/a.ts:2-3', 'is blank'],
  ])('%s stops before paying', async (where, problem) => {
    const { paths } = tempProject(files);
    const provider = stubProvider();
    const r = await runClass(classYaml(where), { paths, provider, env });
    expect(r.exit).toBe(2);
    expect(r.text).toContain(problem);
    expect(r.text).toMatch(/✖ mak\.where: .* → /u);
    expect(provider.calls).toHaveLength(0);
  });

  it('a range that runs past the end is sent, with a note', async () => {
    const { paths } = tempProject(files);
    const provider = stubProvider();
    const r = await runClass(classYaml('src/a.ts:4-90'), { paths, provider, env });
    expect(r.exit).toBe(0);
    expect(r.text).toContain('src/a.ts:4-90 goes past the end: the file has 4 lines');
    expect(sent(provider)).toContain('const b = 2;');
  });
});

describe('[C-293] V1: a blank file', () => {
  it.each([['empty', ''], ['only whitespace', ' \n\n\t\n']])('a named file that is %s stops before paying', async (_, content) => {
    const { paths } = tempProject({ 'src/a.ts': content });
    const provider = stubProvider();
    const r = await runClass(classYaml('src/a.ts'), { paths, provider, env });
    expect(r.exit, r.text).toBe(2);
    expect(r.text).toContain('✖ mak.where: "src/a.ts" is blank → name a file that holds code');
    expect(provider.calls).toHaveLength(0);
  });

  it('a sweep skips it and says so', async () => {
    const { paths } = tempProject({ 'src/a.ts': 'const a = 1;\n', 'src/empty.ts': '\n  \n' });
    const provider = stubProvider();
    const r = await runScan(SCAN, { paths, provider, env });
    expect(r.exit, r.text).toBe(0);
    expect(r.text).toContain('src/empty.ts: blank, skipped');
    expect(sent(provider)).not.toContain('src/empty.ts');
  });
});

describe('[C-294] S3a: a range inside a key block', () => {
  const KEY = ['// config', ['-----BEGIN', 'PRIVATE KEY-----'].join(' '), 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC', 'q7VJTUt9Us8cKjMzEfYyjiWA4R4ttttt', '-----END PRIVATE KEY-----', 'export const after = 6;', 'export const last = 7;', ''].join('\n');

  it('never sends the key body, and keeps line numbers', async () => {
    const { paths } = tempProject({ 'src/k.ts': KEY });
    const provider = stubProvider();
    const r = await runClass(classYaml('src/k.ts:3-6'), { paths, provider, env });
    expect(r.exit).toBe(0);
    expect(sent(provider)).not.toContain('MIIEvQIBADANBg');
    expect(sent(provider)).not.toContain('q7VJTUt9Us8c');
    const code = provider.calls[0]!.state.code as Record<string, string>;
    expect(code['src/k.ts:3-6']!.split('\n')).toEqual(['[redacted]', '[redacted]', '[redacted]', 'export const after = 6;']);
  });
});

describe('[C-295] S3b: choice options and scale levels', () => {
  const token = `ghp_${'a1B2'.repeat(9)}`;
  const yaml = `mak:\n  goal: This handler is safe to merge\n  depth: quick\n  where: [src/a.ts]\n  ask:\n    concerns:\n${CONCERNS}    decisions:\n      route:\n        pass: ["mail ops@example.com"]\n        10:\n          choice: Where should this go?\n          options: ["mail ops@example.com", "mail dev@example.com", "hold"]\n      severity:\n        pass: ["${token}"]\n        11:\n          scale: How severe is it?\n          levels: ["${token}", "high"]\nmdl:\n  why: validate\n  area: data\n`;

  // Round one redacted them and mapped answers back. The ledger can only store the redacted label, so a reused
  // answer no longer matched its own pass list and the verdict flipped: a label that would change now stops.
  it('a label redaction would change stops and says to rename it, without echoing it', async () => {
    const { paths } = tempProject({ 'src/a.ts': 'const a = 1;\n' });
    const provider = stubProvider();
    const r = await runClass(yaml, { paths, provider, env });
    expect(r.exit).toBe(2);
    expect(r.text).toContain('✖ question 10: option "mail [redacted]" would be redacted before it is sent and stored → rename it');
    expect(r.text).toContain('✖ question 11: level "[redacted]" would be redacted before it is sent and stored → rename it');
    expect(r.text).not.toContain(token);
    expect(r.text).not.toContain('example.com');
    expect(provider.calls).toHaveLength(0);
  });
});

describe('[C-097] S6: the user’s own key pasted into a goal is never stored', () => {
  const KEY = 'Zq8madeupkey0123456789xyz';
  const ctxFor = (root: string, extra: Record<string, string>, request: string): CliCtx => ({
    env: { MM3_HOME: root, MM3_PROVIDER: 'fake', MM3_ACTOR: 'reviewer-7', XDG_CONFIG_HOME: path.join(root, 'xdg'), ...extra },
    cwd: root,
    platform: 'linux',
    runner: () => ({ status: 1, stdout: '', stderr: 'no keychain' }),
    packageDir: process.cwd(),
    pkg: { name: '@mvpscale/mm3', version: '9.9.9-test' },
    homeDir: root,
    nodeVersion: process.version,
    stdin: () => Buffer.from(request),
    io: { input: new PassThrough(), output: new PassThrough() },
  });
  const request = classYaml('src/a.ts', `This handler never logs ${KEY} anywhere`);
  const ledger = (root: string): string => (existsSync(path.join(root, '.mm3', 'log.jsonl')) ? readFileSync(path.join(root, '.mm3', 'log.jsonl'), 'utf8') : '');

  it.each(['view', 'class'])('%s with a key in env', async (verb) => {
    const { root } = tempProject({ 'src/a.ts': 'const a = 1;\n' });
    const r = await runCli([verb, '-'], ctxFor(root, { TYPESAFE_API_KEY: KEY }, request));
    expect(r.exit, r.text).toBe(0);
    expect(r.text).not.toContain(KEY);
    expect(ledger(root)).not.toContain(KEY);
  });

  it.each(['view', 'class'])('%s with a key in the user file', async (verb) => {
    const { root } = tempProject({ 'src/a.ts': 'const a = 1;\n' });
    mkdirSync(path.join(root, 'xdg', 'mm3'), { recursive: true });
    writeFileSync(path.join(root, 'xdg', 'mm3', 'env'), `export TYPESAFE_API_KEY='${KEY}'\n`);
    const r = await runCli([verb, '-'], ctxFor(root, {}, request));
    expect(r.exit, r.text).toBe(0);
    expect(r.text).not.toContain(KEY);
    expect(ledger(root)).not.toContain(KEY);
  });
});

describe('[C-298] V12: " #" in an unquoted goal', () => {
  it.each(['Fix issue #12 in login', 'The # handler is safe', 'The login flow  #2 is safe'])('%s stops with the fix', async (goal) => {
    const { paths } = tempProject({ 'src/a.ts': 'const a = 1;\n' });
    const provider = stubProvider();
    const r = await runClass(classYaml('src/a.ts', goal), { paths, provider, env });
    expect(r.exit).toBe(2);
    expect(r.text).toContain('✖ mak.goal: " #" starts a comment, so the goal is cut short → put the whole value in "quotes"');
    expect(provider.calls).toHaveLength(0);
  });

  it.each(['"Fix issue #12 in login"', "'The # handler is safe'", 'The handler isn\'t unsafe    # required', '"The handler is safe" # note', 'The handler is safe # required', 'The handler is C#-safe'])('%s is accepted', async (goal) => {
    const { paths } = tempProject({ 'src/a.ts': 'const a = 1;\n' });
    const r = await runClass(classYaml('src/a.ts', goal), { paths, provider: stubProvider(), env });
    expect(r.exit, r.text).toBe(0);
  });
});

describe('[C-298] V12: the parsed goal and loop items, however they are laid out', () => {
  const run = async (mak: string) => {
    const { paths } = tempProject({ 'src/a.ts': 'const a = 1;\n' });
    const provider = stubProvider();
    const text = classYaml('src/a.ts').replace('  goal: This handler is safe to merge\n', mak);
    return { r: await runClass(text, { paths, provider, env }), provider };
  };

  it.each([
    ['wrapped over lines', '  goal: This handler is safe\n    to merge after fix #12\n'],
    ['wrapped, with more after the cut', '  goal: Fix issue #12\n    in the login handler\n'],
    ['wrapped just before the #', '  goal: This handler is safe after fix\n    #12 lands\n'],
    ['starting on the next line', '  goal:\n    Fix issue #12 in login\n'],
    ['a quoted key', '  "goal": Fix issue #12 in login\n'],
    ['a space before the colon', '  goal : Fix issue #12 in login\n'],
  ])('a goal %s stops with the fix', async (_, mak) => {
    const { r, provider } = await run(mak);
    expect(r.exit, r.text).toBe(2);
    expect(r.text).toContain('✖ mak.goal: " #" starts a comment, so the goal is cut short → put the whole value in "quotes"');
    expect(provider.calls).toHaveLength(0);
  });

  it.each([
    '  goal: This handler is safe\n    to merge    # required\n',
    '  goal:  # required\n    This handler is safe\n  # a note of its own\n',
    '  goal: >-\n    Fix issue #12 in login\n',
    '  goal: "Fix issue\n    #12 in login"\n',
  ])('%j is accepted', async (mak) => {
    const { r } = await run(mak);
    expect(r.exit, r.text).toBe(0);
  });

  it('a loop item cut at " #" stops with the fix', async () => {
    const { paths } = tempProject();
    const provider = stubProvider();
    const req = `mak:\n  goal: The parts are sound\n  depth: quick\n  over:\n    part:\n      - ledger  # optional\n      - gateway #2\n  ask:\n    part:\n      concerns:\n        a:\n          pass: no\n          1: Is {part} wrong?\n`;
    const r = await runLoop(req, { paths, provider, env });
    expect(r.exit).toBe(2);
    expect(r.text).toContain('✖ mak.over.part: " #" starts a comment, so an item is cut short → put it in "quotes"');
    expect(r.text).not.toContain('ledger');
    expect(provider.calls).toHaveLength(0);
  });
});

const SCAN = `mak:
  goal: Handlers don't trust request input
  depth: quick
  over:
    file: src/*.ts
  ask:
    file:
      concerns:
        injection:
          pass: no
          1: Does {file} put request text straight into a query?
          2: Is the query in {file} built by concatenation?
          3: Does {file} run that string?
        access:
          pass: no
          4: Does {file} skip the caller check?
          5: Does {file} skip the owner check?
          6: Does {file} skip the id check?
        leaks:
          pass: no
          7: Does {file} show the query in an error?
          8: Does {file} log an address?
          9: Does {file} return extra fields?
      decisions:
        worst:
          pass: [none, low]
          10:
            scale: How bad is the worst issue in {file}?
            levels: [none, low, high]
        next:
          pass: [ship]
          11:
            choice: What should happen to {file}?
            options: [ship, fix]
mdl:
  why: find
  area: api
`;
const replayYaml = (before: string, after: string): string => `mak:\n  goal: The fix works\n  parent: MM3-0001\n  compare: {before: "${before}", after: "${after}"}\n  expect: none\n`;

describe.skipIf(!hasGit())('V6: replaying a sweep at a ref', () => {
  it('[C-296] keeps files with non-ASCII names', async () => {
    const { root, paths } = tempProject({ 'src/café.ts': 'export const before = 1;\n' });
    gitInit(root);
    const ref = gitCommit(root);
    await runScan(SCAN, { paths, provider: stubProvider(), env });
    writeFileSync(path.join(root, 'src', 'café.ts'), 'export const after = 2;\n');
    const provider = stubProvider();
    const r = await runReplay(replayYaml(ref, 'worktree'), { paths, provider, env });
    expect(r.exit, r.text).toBe(0);
    // The before state is the parent's own text (reused); listing it is what the quoted name used to break.
    expect(r.text).not.toContain('matched no files');
    expect(listFilesAtRef(root, ref)).toEqual(['src/café.ts']);
    expect(sent(provider)).toContain('export const after = 2;');
  });

  it('lists a tree whose names pass 1 MB', () => {
    const { root } = tempProject({});
    mkdirSync(path.join(root, 'many'));
    for (let i = 0; i < 5200; i++) writeFileSync(path.join(root, 'many', `${'n'.repeat(200)}-${i}.ts`), '');
    gitInit(root);
    const ref = gitCommit(root);
    expect(listFilesAtRef(root, ref)).toHaveLength(5200);
    rmSync(root, { recursive: true, force: true });
  });

  it('stops when git cannot list the ref, instead of judging nothing', async () => {
    const { root, paths } = tempProject({ 'src/a.ts': 'export const a = 1;\n' });
    gitInit(root);
    gitCommit(root);
    await runScan(SCAN, { paths, provider: stubProvider(), env });
    const provider = stubProvider();
    const ctx: CliCtx = {
      env: { ...env, MM3_HOME: root, MM3_PROVIDER: 'fake' },
      cwd: root,
      platform: 'linux',
      runner: () => ({ status: 1, stdout: '', stderr: '' }),
      packageDir: process.cwd(),
      pkg: { name: '@mvpscale/mm3', version: '9.9.9-test' },
      homeDir: root,
      nodeVersion: process.version,
      stdin: () => Buffer.from(replayYaml('HEAD:src/a.ts', 'worktree')), // a file, not a commit: git resolves it but can't list it
      io: { input: new PassThrough(), output: new PassThrough() },
    };
    const r = await runCli(['replay', '-'], ctx);
    expect(r.exit).toBe(2);
    expect(r.text).toContain('✖ mak.compare: git could not list the files at "HEAD:src/a.ts"');
    expect(provider.calls).toHaveLength(0);
    expect(readFileSync(path.join(root, '.mm3', 'log.jsonl'), 'utf8')).not.toContain('MM3-0002');
  });
});

describe.skipIf(!hasGit() || process.platform === 'win32')('S4: a symlink out of the project at replay time', () => {
  it('[C-297] a ref read does not follow it into another repo', async () => {
    const { root, paths } = tempProject({ 'src/vendor/lib.ts': 'export const ours = 1;\n' });
    await runClass(classYaml('src/vendor/lib.ts'), { paths, provider: stubProvider(), env });
    const other = mkdtempSync(path.join(os.tmpdir(), 'mm3-other-'));
    writeFileSync(path.join(other, 'lib.ts'), 'export const THEIRS_PRIVATE = 2;\n');
    gitInit(other);
    gitCommit(other);
    rmSync(path.join(root, 'src', 'vendor'), { recursive: true });
    symlinkSync(other, path.join(root, 'src', 'vendor'));
    const provider = stubProvider();
    const r = await runReplay(replayYaml('HEAD', 'HEAD'), { paths, provider, env });
    expect(r.exit).toBe(2);
    expect(r.text).toContain('is outside the project');
    expect(sent(provider)).not.toContain('THEIRS_PRIVATE');
  });
});

describe('[C-097] S6: config --load', () => {
  const KEY = 'Zq8madeupkey0123456789xyz';
  const load = async (yaml: string, extra: Record<string, string> = { TYPESAFE_API_KEY: KEY }) => {
    const { root } = tempProject();
    mkdirSync(path.join(root, '.mm3'), { recursive: true });
    writeFileSync(path.join(root, '.mm3', 'config.yaml'), yaml);
    const r = await runCli(['config', '--load'], {
      env: { MM3_HOME: root, MM3_ACTOR: 'reviewer-7', XDG_CONFIG_HOME: path.join(root, 'xdg'), ...extra },
      cwd: root,
      platform: 'linux',
      runner: () => ({ status: 1, stdout: '', stderr: 'no keychain' }),
      packageDir: process.cwd(),
      pkg: { name: '@mvpscale/mm3', version: '9.9.9-test' },
      homeDir: root,
      nodeVersion: process.version,
      stdin: () => Buffer.from(''),
      io: { input: new PassThrough(), output: new PassThrough() },
    });
    const log = path.join(root, '.mm3', 'log.jsonl');
    return { r, ledger: existsSync(log) ? readFileSync(log, 'utf8') : '' };
  };

  it('never stores the user’s own key, and says the value looks like one', async () => {
    const { r, ledger } = await load(`model: ${KEY}\n`);
    expect(ledger).not.toContain(KEY);
    expect(r.text).not.toContain(KEY);
    expect(r.exit).toBe(2);
    expect(r.text).toContain('looks like a key');
  });

  it.each([
    ['https://evil.example.com', 'is not this machine'],
    ['http://example.com', 'is not this machine'],
    ['nonsense', 'is not a valid URL'],
  ])('a baseURL a run would refuse (%s) is not called valid', async (url, why) => {
    const { r, ledger } = await load(`baseURL: ${url}\n`, {});
    expect(r.exit, r.text).toBe(2);
    expect(r.text).toContain('✖ config.baseURL: ');
    expect(r.text).toContain(why);
    expect(r.text).not.toContain('✔ valid');
    expect(ledger).toBe('');
  });

  it('a local baseURL loads', async () => {
    const { r } = await load('baseURL: http://localhost:8080\n', {});
    expect(r.exit, r.text).toBe(0);
  });
});

describe.skipIf(!hasGit())('[C-305] R4: a file blank at a compared ref stops the replay', () => {
  it.each(['worktree', 'commit'])('blank at after (%s)', async (kind) => {
    const { root } = tempProject({ 'src/a.ts': 'export const a = 1;\n' });
    gitInit(root);
    const before = gitCommit(root);
    writeFileSync(path.join(root, 'src', 'a.ts'), '  \n\n');
    const after = kind === 'commit' ? gitCommit(root) : 'worktree';
    expect(readGitEvidence(root, after, 'after', ['src/a.ts'])).toEqual({ ok: false, errors: ['✖ mak.compare.after: "src/a.ts" is blank → compare a ref where it holds code'] });
    expect(readGitEvidence(root, before, 'before', ['src/a.ts']).ok).toBe(true);
  });
});
