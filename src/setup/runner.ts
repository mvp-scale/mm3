/**
 * The one injectable boundary for every external command init/uninstall/doctor might run: npm, claude,
 * security, secret-tool, powershell. A secret going on argv is how a shell history, `ps`, or a crash report
 * leaks it, so every call site that carries one sends it through `opts.input` (stdin), never as an argument —
 * unit tests assert this by recording the exact argv a stub runner saw and grepping it for the secret.
 *
 * On Windows npm and claude can be `.cmd` files, which Node will not start itself: those go through cmd.exe.
 */
import { execFileSync } from 'node:child_process';
import { findOnPath } from './npm-info.ts';

export interface RunResult {
  status: number;
  stdout: string;
  stderr: string;
}

export type Runner = (cmd: string, args: readonly string[], opts?: { input?: string; timeoutMs?: number }) => RunResult;

type Env = Record<string, string | undefined>;

const DEFAULT_TIMEOUT_MS = 5000;
/** For a call that downloads or installs (npm, `claude plugin ...`): the short default above is for lookups. */
export const INSTALL_TIMEOUT_MS = 5 * 60_000;

type SpawnPlan = { file: string; args: string[]; verbatim?: true } | { refused: string };

/** What to actually start for `cmd args`. Windows only: a `.cmd`/`.bat` found on PATH becomes one quoted cmd.exe
 *  line. Inside quotes cmd.exe leaves `& | < > ^ ( )` alone, also when the batch file passes the words on; a quote,
 *  `%` or line break it would still rewrite, so such a word is refused rather than escaped. */
export function spawnPlan(cmd: string, args: readonly string[], platform: NodeJS.Platform = process.platform, env: Env = process.env): SpawnPlan {
  if (platform !== 'win32') return { file: cmd, args: [...args] };
  const found = findOnPath(cmd, env, platform);
  if (!found || !/\.(cmd|bat)$/iu.test(found)) return { file: found ?? cmd, args: [...args] };
  const words = [found, ...args];
  const bad = words.find((w) => /["%\r\n]/u.test(w));
  if (bad !== undefined) return { refused: `cannot pass ${JSON.stringify(bad)} to ${cmd} through cmd.exe (it holds a quote, % or line break) → run the command yourself` };
  // Trailing backslashes are doubled so they do not escape the closing quote.
  const line = words.map((w) => `"${w.replace(/\\+$/u, '$&$&')}"`).join(' ');
  return { file: env.ComSpec ?? env.COMSPEC ?? 'cmd.exe', args: ['/d', '/v:off', '/s', '/c', `"${line}"`], verbatim: true };
}

/** A runner for one platform and environment: execFileSync, normalized so a missing command, a timeout, or a nonzero
 *  exit is a result to branch on, never a thrown exception — an ENOENT (no `secret-tool` on this box) is exactly the
 *  "fall through to the next source" case every caller here already has to handle. */
export const makeRunner = (platform: NodeJS.Platform = process.platform, env: Env = process.env): Runner => (cmd, args, opts = {}) => {
  const plan = spawnPlan(cmd, args, platform, env);
  if ('refused' in plan) return { status: 1, stdout: '', stderr: plan.refused };
  const timeout = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  try {
    const stdout = execFileSync(plan.file, plan.args, {
      input: opts.input ?? '',
      timeout,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      ...(plan.verbatim ? { windowsVerbatimArguments: true } : {}),
    });
    return { status: 0, stdout, stderr: '' };
  } catch (e) {
    const err = e as NodeJS.ErrnoException & { status?: number | null; stdout?: string; stderr?: string };
    const stderr = err.code === 'ETIMEDOUT' ? `timed out after ${timeout / 1000} s` : (err.stderr ?? err.message ?? '');
    return { status: typeof err.status === 'number' ? err.status : 1, stdout: err.stdout ?? '', stderr };
  }
};

export const realRunner: Runner = makeRunner();
