import { Collection, CollectionMaterial, type CollectionOutcome, type CollectionSubmit, type CollectionSource } from "@lumio/schema";

export interface CollectionRecord {
  owner: string;
  input: CollectionSubmit;
  view: Collection;
  transcriptionJob?: string;
  transcriptionSource?: CollectionSource;
}

export interface CollectionPort {
  findReady(exclude: readonly string[]): CollectionRecord | undefined;
  save(record: CollectionRecord): void;
  collect(record: CollectionRecord, signal: AbortSignal): Promise<CollectionMaterial | "waiting">;
  interpret(record: CollectionRecord, signal: AbortSignal): Promise<CollectionOutcome[]>;
  now(): Date;
}

/** Runs independent requests against durable records. Waiting for a Runtime result releases its slot. */
export class CollectionWorker {
  private readonly running = new Map<string, Promise<void>>();
  private readonly waiting = new Set<string>();
  private readonly stopping = new AbortController();
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly port: CollectionPort, private readonly limit: number) {}

  wake(): void {
    if (this.stopping.signal.aborted) return;
    while (this.running.size < this.limit) {
      const record = this.port.findReady([...this.running.keys(), ...this.waiting]);
      if (!record) break;
      const id = record.view.id;
      const run = Promise.resolve().then(() => this.advance(record)).finally(() => {
        this.running.delete(id);
        this.wake();
      });
      this.running.set(id, run);
    }
    if (this.waiting.size && !this.timer) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.waiting.clear();
        this.wake();
      }, 1500);
    }
  }

  async stop(): Promise<void> {
    this.stopping.abort();
    clearTimeout(this.timer);
    await Promise.allSettled(this.running.values());
  }

  private update(record: CollectionRecord, patch: Partial<Collection>): void {
    record.view = Collection.parse({ ...record.view, ...patch, updated: this.port.now().toISOString() });
    this.port.save(record);
  }

  private async advance(record: CollectionRecord): Promise<void> {
    const signal = this.stopping.signal;
    try {
      if (!record.view.material) {
        this.update(record, { state: "collecting" });
        const material = await this.port.collect(record, signal);
        if (signal.aborted) return;
        if (material === "waiting") {
          this.waiting.add(record.view.id);
          return;
        }
        this.update(record, { material: CollectionMaterial.parse(material), state: "interpreting" });
      }
      const outcomes = await this.port.interpret(record, signal);
      if (signal.aborted) return;
      const failed = outcomes.some(outcome => outcome.state === "failed");
      this.update(record, { outcomes, state: failed ? "failed" : "completed", error: failed ? "apply_failed" : undefined });
    } catch {
      if (!signal.aborted) this.update(record, { state: "failed", error: record.view.material ? "interpret_failed" : "collect_failed" });
    }
  }
}

export function platformSubtitles(source: CollectionSource | undefined): string | undefined {
  return source?.kind === "video" && source.subtitles?.state === "available" ? source.subtitles.text : undefined;
}
