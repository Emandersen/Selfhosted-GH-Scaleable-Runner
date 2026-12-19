export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface StreamHandle {
  done: Promise<number>;
  kill(): void;
}

export interface Exec {
  run(cmd: string[]): Promise<ExecResult>;
  /** Runs a long-lived command, invoking onLine for each stdout/stderr line. */
  stream(cmd: string[], onLine: (line: string) => void): StreamHandle;
}

async function pumpLines(stream: ReadableStream<Uint8Array>, onLine: (line: string) => void): Promise<void> {
  const decoder = new TextDecoder();
  let buf = "";
  for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) {
    buf += decoder.decode(chunk, { stream: true });
    const parts = buf.split(/\r?\n/);
    buf = parts.pop()!;
    for (const p of parts) onLine(p);
  }
  if (buf) onLine(buf);
}

export const realExec: Exec = {
  async run(cmd) {
    const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, stdout, stderr };
  },
  stream(cmd, onLine) {
    const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    const done = Promise.all([pumpLines(proc.stdout, onLine), pumpLines(proc.stderr, onLine)]).then(() => proc.exited);
    return { done, kill: () => proc.kill() };
  },
};
