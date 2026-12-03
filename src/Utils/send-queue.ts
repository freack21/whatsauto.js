export interface SendQueueOptions {
  /** Pause between two sends: random in [minDelayMs, maxDelayMs] (ms). Default 0. */
  minDelayMs?: number;
  maxDelayMs?: number;
  /** At most this many sends in any 60s window. Default: no limit. */
  perMinute?: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Runs sends one at a time with a random pause between them and a per-minute cap. */
export class SendQueue {
  private tail: Promise<unknown> = Promise.resolve();
  private lastAt = 0;
  private window: number[] = [];
  /** Sends waiting or running. */
  pending = 0;

  constructor(private readonly opts: SendQueueOptions) {}

  run<T>(task: () => Promise<T>): Promise<T> {
    this.pending++;
    const run = this.tail.then(async () => {
      const min = Math.max(0, this.opts.minDelayMs ?? 0);
      const max = Math.max(min, this.opts.maxDelayMs ?? min);
      const gap = min + Math.floor(Math.random() * (max - min + 1));
      const wait = this.lastAt + gap - Date.now();
      if (this.lastAt && wait > 0) await sleep(wait);

      const perMinute = this.opts.perMinute;
      if (perMinute && perMinute > 0) {
        this.window = this.window.filter((t) => Date.now() - t < 60_000);
        if (this.window.length >= perMinute) await sleep(this.window[0] + 60_000 - Date.now());
        this.window.push(Date.now());
      }
      try {
        return await task();
      } finally {
        this.lastAt = Date.now();
      }
    });
    this.tail = run.catch(() => undefined);
    run.then(
      () => this.pending--,
      () => this.pending--
    );
    return run;
  }
}
