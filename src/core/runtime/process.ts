import { type ChildProcess, spawn } from 'node:child_process';
import readline from 'node:readline';
import { type RuntimeSandbox, runtimeSandboxArgs } from '../sandbox/bwrap';
import { closedFds } from '../sandbox/close-fds';

/** A command-line agent in a sandbox, read line by line. */
export class SandboxedCli {
  private child?: ChildProcess;
  cancelled = false;

  cancel(): void {
    this.cancelled = true;
    // Killing bwrap tears down its PID namespace, and everything in it.
    this.child?.kill('SIGKILL');
  }

  /** Yields stdout lines, then returns how it ended. */
  async *lines(sandbox: RuntimeSandbox, argv: string[], input: string): AsyncGenerator<string, { code: number | null; stderr: string }> {
    const child = this.child = spawn(...closedFds('/usr/bin/bwrap', runtimeSandboxArgs(sandbox, argv), { env: {} }), { stdio: ['pipe', 'pipe', 'pipe'], env: {} });
    if (this.cancelled) child.kill('SIGKILL');
    let stderr = '';
    child.stderr!.setEncoding('utf8').on('data', (d) => (stderr = (stderr + d).slice(-4000)));
    const exit = new Promise<number | null>((done) => {
      child.on('error', (e) => { stderr += e.message; done(null); });
      child.on('close', (code) => done(code));
    });
    child.stdin!.on('error', () => {});
    child.stdin!.end(input);
    try {
      for await (const line of readline.createInterface({ input: child.stdout! })) yield line;
      return { code: await exit, stderr: stderr.trim() };
    } finally {
      child.kill('SIGKILL');
    }
  }
}
