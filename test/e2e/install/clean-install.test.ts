// A real `npm pack` tarball, installed into a throwaway project exactly the way a consumer would
// (`npm install <tarball>`), then every command in README's Quickstart run against the installed bin.
// --prefer-offline is what makes this pass from the npm cache alone in the clean-room container
// (test/docker/test.sh runs with --network none); on a normal dev machine it just prefers the cache too.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

function quickstartCommands(): string[] {
  const readme = readFileSync('README.md', 'utf8');
  const fence = /```bash\n# mm3-quickstart\n([\s\S]*?)```/.exec(readme);
  if (!fence) throw new Error('README.md has no "# mm3-quickstart" fenced block');
  return fence[1]!.trim().split('\n').filter((l) => l.trim());
}

describe('a real npm pack tarball, installed like a consumer would', () => {
  it('npm install <tarball>, then every README quickstart line exits 0 against the installed bin', () => {
    const packDir = mkdtempSync(path.join(os.tmpdir(), 'mm3-pack-'));
    const raw = execFileSync('npm', ['pack', '--json', '--pack-destination', packDir], { encoding: 'utf8' });
    const [{ filename }] = JSON.parse(raw) as [{ filename: string }];
    const tarball = path.join(packDir, filename);

    const projectDir = mkdtempSync(path.join(os.tmpdir(), 'mm3-consumer-'));
    // Only a package.json, so npm installs here. No source file is seeded: the quickstart has to make what it reads.
    writeFileSync(path.join(projectDir, 'package.json'), JSON.stringify({ name: 'mm3-consumer', version: '0.0.0', private: true }));

    const install = spawnSync('npm', ['install', tarball, '--no-audit', '--no-fund', '--prefer-offline'], { cwd: projectDir, encoding: 'utf8' });
    expect(install.status, install.stderr).toBe(0);

    const bin = path.join(projectDir, 'node_modules', '.bin', 'mm3');
    // MM3_HOME names the project explicitly (paths.ts's resolvePaths) — projectDir has neither .mm3
    // nor .git yet, same as readme.test.ts's equivalent run against dist/cli.js directly.
    const env = { ...process.env, MM3_HOME: projectDir, MM3_PROVIDER: 'fake', MM3_ACTOR: 'install-e2e', TYPESAFE_API_KEY: '', AI_GATEWAY_API_KEY: '' };
    for (const line of quickstartCommands()) {
      const r = spawnSync('sh', ['-c', line.replace(/^mm3\b/u, bin)], { cwd: projectDir, env, encoding: 'utf8' });
      expect(r.status, `"${line}" failed:\n${r.stderr}`).toBe(0);
    }
    // exit 0 alone proves nothing: a CLI that never started also exits 0. The installed bin is a symlink,
    // so it must actually print.
    const help = spawnSync(bin, ['help'], { cwd: projectDir, env, encoding: 'utf8' });
    expect(help.status, help.stderr).toBe(0);
    expect(help.stdout).toContain('MM3 turns a short numbered yes/no checklist');
  });
});
