export interface LogLine {
  seq: number;
  ts: number;
  runner: string;
  line: string;
}

type Listener = (l: LogLine) => void;

export class LogBus {
  private buffer: LogLine[] = [];
  private listeners = new Set<Listener>();
  private seq = 0;

  constructor(
    private capacity = 2000,
    private now: () => number = Date.now,
  ) {}

  publish(runner: string, line: string): LogLine {
    const entry = { seq: ++this.seq, ts: this.now(), runner, line };
    this.buffer.push(entry);
    if (this.buffer.length > this.capacity) this.buffer.shift();
    for (const l of this.listeners) l(entry);
    return entry;
  }

  recent(runner?: string): LogLine[] {
    return runner ? this.buffer.filter((l) => l.runner === runner) : [...this.buffer];
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
}
