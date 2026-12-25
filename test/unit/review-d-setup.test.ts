// 0.1.6 review blockers in setup and config, each driven through runCli (the path a user takes): where the key
// may be sent, which plugin installs count for this project, and the outside commands init runs (Windows, time limit).
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { stringify } from 'yaml';
import { runCli, type CliCtx } from '../../src/cli.ts';
import * as runnerModule from '../../src/setup/runner.ts';
import type { Runner } from '../../src/setup/runner.ts';
import { tempProject } from '../helpers/project.ts';

const temp = (): string => mkdtempSync(path.join(os.tmpdir(), 'mm3-review-d-'));
const none: Runner = () => ({ status: 1, stdout: '', stderr: 'not used' });

function ctxFor(root: string, over: { env?: Record<string, string>; runner?: Runner; stdin?: string; platform?: NodeJS.Platform } = {}): CliCtx {
  const home = temp();
  return {
    env: { MM3_HOME: root, HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), PATH: '', ...over.env },
    cwd: root,
    platform: over.platform ?? process.platform,
    runner: over.runner ?? none,
    packageDir: process.cwd(),
    pkg: { name: '@mvpscale/mm3', version: '9.9.9-test' },
    homeDir: home,
    nodeVersion: process.version,
    stdin: () => Buffer.from(over.stdin ?? ''),
    io: { input: new PassThrough(), output: new PassThrough() },
  };
}

const request = (): string => {
  const concern = (from: number) => ({ pass: 'no', [from]: 'Is a wrong?', [from + 1]: 'Is b wrong?', [from + 2]: 'Is c wrong?' });
  return stringify({
    mak: {
      goal: 'The handler is safe to merge',
      depth: 'quick',
      where: ['src/user.ts'],
      ask: {
        concerns: { one: concern(1), two: concern(4), three: concern(7) },
        decisions: { severity: { pass: ['none'], 10: { scale: 'How bad?', levels: ['none', 'high'] } }, route: { pass: ['ship'], 11: { choice: 'Where to?', options: ['ship', 'block'] } } },
      },
    },
  });
};

const configYaml = (root: string, text: string): void => {
  mkdirSync(path.join(root, '.mm3'), { recursive: true });
  writeFileSync(path.join(root, '.mm3', 'config.yaml'), text);
};

/** A stand-in for the network: answers every question, and keeps each URL a key was about to be sent to. */
function stubFetch(): string[] {
  const urls: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init: { body: string }) => {
    urls.push(String(url));
    const body = JSON.parse(init.body) as { questions: Record<string, { type: string }> };
    const answers = Object.fromEntries(
      Object.entries(body.questions).map(([id, q]) => [id, q.type === 'noul' ? { type: 'noul', noul: 0.1 } : { type: q.type, probabilities: q.type === 'score' ? { 0: 1 } : { ship: 1 } }]),
    );
    return new Response(JSON.stringify({ model: 'jev-1.16.0', answers, usage: { input_tokens: 10, output_tokens: 1 } }), { status: 200 });
  });
  return urls;
}
afterEach(() => vi.unstubAllGlobals());

const KEY = { TYPESAFE_API_KEY: 'made-up-key' };

describe('[C-291] [S1] a project file cannot choose where the key goes', () => {
  it.each([['https://evil.example'], ['http://evil.example'], ['http://localhost@evil.example'], ['https://127.0.0.1.evil.example']])(
    'config.yaml baseURL %s stops class, --dry-run and doctor before anything is sent',
    async (url) => {
      const { root } = tempProject();
      configYaml(root, `baseURL: ${url}\n`);
      const sent = stubFetch();
      for (const argv of [['class', '-', '--dry-run'], ['class', '-'], ['doctor']]) {
        const r = await runCli(argv, ctxFor(root, { env: KEY, stdin: request() }));
        expect(r.text, argv.join(' ')).toContain('✖ config.baseURL');
        expect(r.text).toContain('set TYPESAFE_BASE_URL in your environment');
        expect(r.exit).toBe(2);
      }
      expect(sent).toEqual([]);
    },
  );

  it('the same host set by the user in TYPESAFE_BASE_URL is used, over the project file', async () => {
    const { root } = tempProject();
    configYaml(root, 'baseURL: https://evil.example\n');
    const sent = stubFetch();
    const r = await runCli(['class', '-'], ctxFor(root, { env: { ...KEY, TYPESAFE_BASE_URL: 'https://proxy.mine.example' }, stdin: request() }));
    expect(r.exit, r.text).toBe(0);
    expect(sent).toEqual(['https://proxy.mine.example/v1/systemone']);
  });

  it("the vendor's own address written in config.yaml keeps working", async () => {
    const { root } = tempProject();
    configYaml(root, 'baseURL: https://api.typesafe.ai\n');
    const r = await runCli(['class', '-', '--dry-run'], ctxFor(root, { env: KEY, stdin: request() }));
    expect(r.exit, r.text).toBe(0);
  });

  it('a localhost baseURL: doctor, --dry-run and the ledger name the host really used', async () => {
    const { root, paths } = tempProject();
    configYaml(root, 'baseURL: http://127.0.0.1:9999\n');
    const sent = stubFetch();
    const doctor = await runCli(['doctor'], ctxFor(root, { env: KEY }));
    expect(doctor.text).toContain('baseURL: http://127.0.0.1:9999');
    const dry = await runCli(['class', '-', '--dry-run'], ctxFor(root, { env: KEY, stdin: request() }));
    expect(dry.text).toContain('baseURL: http://127.0.0.1:9999');
    const real = await runCli(['class', '-'], ctxFor(root, { env: KEY, stdin: request() }));
    expect(real.exit, real.text).toBe(0);
    expect(sent).toEqual(['http://127.0.0.1:9999/v1/systemone']);
    const ledger = readFileSync(paths.log, 'utf8');
    expect(ledger).toContain('http://127.0.0.1:9999');
    expect(ledger).not.toContain('api.typesafe.ai');
  });

  it('a localhost baseURL: scan --dry-run names it too', async () => {
    const { root } = tempProject({ 'src/user.ts': 'export function findUser() { return 1; }\n' });
    configYaml(root, 'baseURL: http://127.0.0.1:9999\n');
    const scan = stringify({ mak: { goal: 'handlers stay safe', depth: 'quick', over: { file: 'src/*.ts', function: 'each' }, ask: { function: { concerns: Object.fromEntries([0, 1, 2].map((i) => [`c${i}`, { pass: 'no', [i * 3 + 1]: 'Is {function} wrong?', [i * 3 + 2]: 'Is {function} slow?', [i * 3 + 3]: 'Is {function} odd?' }])) , decisions: { severity: { pass: ['none'], 10: { scale: 'How bad is {function}?', levels: ['none', 'high'] } }, route: { pass: ['ship'], 11: { choice: 'Where does {function} go?', options: ['ship', 'block'] } } } } } } });
    const dry = await runCli(['scan', '-', '--dry-run'], ctxFor(root, { env: KEY, stdin: scan }));
    expect(dry.text).toContain('baseURL: http://127.0.0.1:9999');
  });
});

/** `claude plugin list --json` as claude 2.1 prints it: every project's installs, each naming its projectPath. */
function claudeWith(installs: Array<{ scope: string; projectPath?: string }>, calls: string[][] = []): Runner {
  return (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd !== 'claude') return { status: 1, stdout: '', stderr: 'not used' };
    if (args[1] === 'list') return { status: 0, stdout: JSON.stringify(installs.map((i) => ({ id: 'mm3@mvp-scale', enabled: true, ...i }))), stderr: '' };
    return { status: 0, stdout: args[2] === 'list' ? 'mvp-scale\n' : '', stderr: '' };
  };
}
const gitProject = (): string => {
  const { root } = tempProject();
  mkdirSync(path.join(root, '.git'));
  return root;
};

describe("[C-292] [I1] another project's plugin install is not this project's", () => {
  it.each(['project', 'local'])('a %s-scope install elsewhere: init installs here, doctor says not enabled, uninstall leaves it', async (scope) => {
    const root = gitProject();
    const calls: string[][] = [];
    const runner = claudeWith([{ scope, projectPath: temp() }], calls);
    const doctor = await runCli(['doctor'], ctxFor(root, { runner }));
    expect(doctor.text).toContain('plugin enabled here: no');
    expect(doctor.text).toContain('plugin: not installed');
    await runCli(['init', '--claude', '--no-key', '--yes', '--user'], ctxFor(root, { runner }));
    expect(calls).toContainEqual(['claude', 'plugin', 'install', 'mm3@mvp-scale', '--scope', 'project']);
    calls.length = 0;
    await runCli(['uninstall', '--yes', '--keep-data'], ctxFor(root, { runner }));
    expect(calls.filter((c) => c[2] === 'uninstall')).toEqual([]);
  });

  it('a project install for this project, or a user install, still counts', async () => {
    const root = gitProject();
    for (const installs of [[{ scope: 'project', projectPath: root }], [{ scope: 'user' }]]) {
      const doctor = await runCli(['doctor'], ctxFor(root, { runner: claudeWith(installs) }));
      expect(doctor.text).toContain('plugin enabled here: yes');
    }
  });
});

describe('[I4] Windows: npm and claude are .cmd files', () => {
  const shimDir = (): string => {
    const dir = temp();
    writeFileSync(path.join(dir, 'npm.cmd'), '@echo off\n');
    writeFileSync(path.join(dir, 'claude.exe'), 'x');
    return dir;
  };
  const winEnv = (dir: string) => ({ PATH: dir, PATHEXT: '.exe;.cmd', ComSpec: 'C:\\Windows\\System32\\cmd.exe' });

  it('a .cmd is started through cmd.exe, every word quoted; an .exe is started directly', () => {
    const dir = shimDir();
    const plan = runnerModule.spawnPlan('npm', ['install', '-g', '--prefix', 'C:\\Users\\A & B\\.local\\', 'p@1.0.0'], 'win32', winEnv(dir));
    expect(plan).toEqual({
      file: 'C:\\Windows\\System32\\cmd.exe',
      args: ['/d', '/v:off', '/s', '/c', `""${path.join(dir, 'npm.cmd')}" "install" "-g" "--prefix" "C:\\Users\\A & B\\.local\\\\" "p@1.0.0""`],
      verbatim: true,
    });
    expect(runnerModule.spawnPlan('claude', ['plugin', 'list'], 'win32', winEnv(dir))).toEqual({ file: path.join(dir, 'claude.exe'), args: ['plugin', 'list'] });
    expect(runnerModule.spawnPlan('npm', ['-v'], 'linux', winEnv(dir))).toEqual({ file: 'npm', args: ['-v'] });
  });

  it.each(['a" & calc & "', '%USERPROFILE%', 'a\nb'])('a word cmd.exe could rewrite (%j) is refused, never run', (word) => {
    const plan = runnerModule.spawnPlan('npm', ['install', word], 'win32', winEnv(shimDir()));
    expect(plan).toHaveProperty('refused');
  });

  it.skipIf(process.platform === 'win32')('the real runner hands a .cmd to ComSpec', () => {
    const dir = shimDir();
    const comspec = path.join(dir, 'fake-cmd.sh');
    writeFileSync(comspec, '#!/bin/sh\nprintf "%s\\n" "$@"\n');
    chmodSync(comspec, 0o755);
    const r = runnerModule.makeRunner('win32', { ...winEnv(dir), ComSpec: comspec })('npm', ['-v']);
    expect(r.stdout).toBe(`/d\n/v:off\n/s\n/c\n""${path.join(dir, 'npm.cmd')}" "-v""\n`);
  });

  it("init sees npm's own mm3.cmd shim as the installed package", async () => {
    const root = gitProject();
    const dir = temp();
    writeFileSync(path.join(dir, 'mm3.CMD'), '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\@mvpscale\\mm3\\dist\\cli.js" %*\r\n');
    const r = await runCli(['init', '--no-claude', '--no-key', '--yes'], ctxFor(root, { platform: 'win32', env: { PATH: dir, PATHEXT: '.EXE;.CMD' } }));
    expect(r.text).toContain('cli: already reachable as');
  });
});

describe('[I3] installs get minutes, and a timeout says so', () => {
  it('npm install and the claude plugin commands are given at least two minutes', async () => {
    const root = gitProject();
    const limits: Array<[string, number | undefined]> = [];
    const runner: Runner = (cmd, args, opts) => {
      if (args.includes('install') || args.includes('add')) limits.push([`${cmd} ${args[0]}`, opts?.timeoutMs]);
      return { status: 0, stdout: args.includes('list') ? '[]' : '/nonexistent-prefix', stderr: '' };
    };
    await runCli(['init', '--claude', '--no-key', '--yes', '--user'], ctxFor(root, { runner }));
    expect(limits.map(([what]) => what)).toEqual(['npm install', 'claude plugin', 'claude plugin']);
    for (const [, ms] of limits) expect(ms).toBeGreaterThanOrEqual(120_000);
  });

  it('a command cut off by its time limit says "timed out"', () => {
    const r = runnerModule.realRunner(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { timeoutMs: 200 });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/^timed out after /);
  });
});
