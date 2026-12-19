/** Embedded TypeScript client runtime template emitted by `generateClients`. */
export const typescriptRuntime = String.raw`type Decision = "accepted" | "retry" | "rejected";
export type Identity = Readonly<{ id: string; occurredAt: string }>;
export type QueueItem = Readonly<{ channel: string; body: string; queuedAt: number }>;
export interface EventQueue {
  load(): Promise<readonly QueueItem[]>;
  save(items: readonly QueueItem[]): Promise<void>;
}
export interface EventClientOptions {
  send(channel: string, body: string): Promise<Decision>;
  queue?: EventQueue;
  consent?: boolean;
  now?: () => number;
  maxItems?: number;
  maxAgeMs?: number;
}

class EncodedEvent {
  readonly channel: string;
  readonly body: string;

  private constructor(channel: string, body: string) {
    this.channel = channel;
    this.body = body;
    Object.freeze(this);
  }

  static create(channel: string, event: string, identity: Identity, properties: object, version: number): EncodedEvent {
    const { id, occurredAt } = identity;
    if (typeof id !== "string" || !isToken(id, "[A-Za-z0-9_-]{1,128}") || typeof occurredAt !== "string"
      || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(occurredAt)
      || !Number.isFinite(Date.parse(occurredAt))
      || new Date(occurredAt).toISOString() !== occurredAt) {
      throw new Error("Invalid event identity");
    }
    return new EncodedEvent(channel, JSON.stringify({ id, event, occurredAt, properties, version }));
  }
}

export type { EncodedEvent };

export class EventClient {
  private allowed: boolean;
  private consentRevision = 0;
  private needsErase: boolean;
  private flushing = false;
  private pending = Promise.resolve();
  private readonly now: () => number;
  private readonly maxItems: number;
  private readonly maxAgeMs: number;
  private readonly send: EventClientOptions["send"];
  private readonly queue: EventQueue | undefined;

  constructor(options: EventClientOptions) {
    this.allowed = options.consent ?? true;
    this.needsErase = !this.allowed;
    this.send = options.send;
    this.queue = options.queue;
    this.now = options.now ?? Date.now;
    this.maxItems = options.maxItems ?? 100;
    this.maxAgeMs = options.maxAgeMs ?? 86_400_000;
    if (!Number.isSafeInteger(this.maxItems) || this.maxItems < 1
      || !Number.isSafeInteger(this.maxAgeMs) || this.maxAgeMs < 1) {
      throw new Error("Invalid queue limits");
    }
  }

  setConsent(allowed: boolean): Promise<void> {
    if (!allowed) {
      this.allowed = false;
      this.needsErase = true;
    }
    const revision = ++this.consentRevision;
    return this.run(async () => {
      await this.erase();
      if (revision === this.consentRevision) this.allowed = allowed;
    });
  }

  track(event: EncodedEvent): Promise<Decision | "queued" | "full" | "denied"> {
    const revision = this.consentRevision;
    const isAllowed = this.allowed;
    return this.run(async () => {
      if (!isAllowed || !this.canSend(revision)) return "denied";
      if (!this.queue) return this.deliver(event.channel, event.body);
      const now = this.now();
      const items = this.live(await this.queue.load(), now);
      if (!this.canSend(revision)) return "denied";
      if (items.length >= this.maxItems) {
        await this.queue.save(items);
        return "full";
      }
      await this.queue.save([...items, { channel: event.channel, body: event.body, queuedAt: now }]);
      return "queued";
    });
  }

  async flush(): Promise<number> {
    const queue = this.queue;
    if (!queue) return 0;
    if (!this.allowed) {
      await this.run(() => this.erase());
      return 0;
    }
    if (this.flushing) return 0;
    this.flushing = true;
    const revision = this.consentRevision;
    let accepted = 0;
    try {
      while (this.canSend(revision)) {
        const item = await this.run(async () => {
          if (!this.canSend(revision)) return undefined;
          const items = this.live(await queue.load(), this.now());
          if (!this.canSend(revision)) return undefined;
          await queue.save(items);
          return items[0];
        });
        if (!item || !this.canSend(revision)) break;
        const decision = await this.deliver(item.channel, item.body);
        if (decision === "retry") break;
        if (decision === "accepted") accepted++;
        await this.run(async () => {
          if (!this.canSend(revision)) return;
          const items = await queue.load();
          const first = items[0];
          if (this.canSend(revision) && first?.channel === item.channel && first.body === item.body
            && first.queuedAt === item.queuedAt) await queue.save(items.slice(1));
        });
      }
      return accepted;
    } finally {
      this.flushing = false;
    }
  }

  private async erase(): Promise<void> {
    if (!this.needsErase) return;
    await this.queue?.save([]);
    this.needsErase = false;
  }

  private canSend(revision: number): boolean {
    return this.allowed && revision === this.consentRevision;
  }

  private live(items: readonly QueueItem[], now: number): QueueItem[] {
    return items.filter(item => now - item.queuedAt < this.maxAgeMs);
  }

  private async deliver(channel: string, body: string): Promise<Decision> {
    try {
      const outcome = await this.send(channel, body);
      return outcome === "accepted" || outcome === "rejected" ? outcome : "retry";
    } catch {
      return "retry";
    }
  }

  private run<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.pending.then(operation);
    this.pending = next.then(() => {}, () => {});
    return next;
  }
}

function owns(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function invalidProperties(): never {
  throw new Error("Invalid event properties");
}

function isToken(value: string, pattern: string): boolean {
  const match = new RegExp("^(?:" + pattern + ")$").exec(value);
  return match?.[0] === value;
}
`
