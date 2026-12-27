/** Embedded TypeScript client runtime template emitted by `generateClients`. */
export const typescriptRuntime = String.raw`type Decision = "accepted" | "retry" | "rejected";
export type Identity = Readonly<{ id: string; occurredAt: string }>;
export type QueueItem = Readonly<{ channel: string; body: string; queuedAt: number }>;
type QueueState = { generation: number; revoked: boolean; failures: number; retryAt: number };
const initialState: QueueState = { generation: 0, revoked: false, failures: 0, retryAt: 0 };

export interface EventQueue {
  load(): Promise<readonly QueueItem[]>;
  save(items: readonly QueueItem[]): Promise<void>;
  lock?<T>(purpose: "update" | "send", operation: () => Promise<T>): Promise<T>;
  readState?(): Promise<QueueState>;
  writeState?(state: QueueState): Promise<void>;
}

export type DeliveryOutcome = { decision: Decision; status?: number; retryAfter?: string | null };
export interface EventClientOptions {
  send(channel: string, body: string): Promise<Decision | DeliveryOutcome>;
  queue?: EventQueue;
  consent?: boolean;
  now?: () => number;
  maxItems?: number;
  maxAgeMs?: number;
  retry?: { baseMs?: number; maxMs?: number; random?: () => number };
  onRejected?(info: Readonly<{ channel: string; status?: number }>): void;
  onExpired?(count: number): void;
}

/** Convert the public ingestion endpoint's HTTP result to a delivery decision. */
export function httpDelivery(response: {
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
}): DeliveryOutcome {
  const { status } = response;
  if (response.ok) return { decision: "accepted" };
  if (status >= 500 || [401, 403, 404, 408, 425, 429].includes(status)) {
    return { decision: "retry", status, retryAfter: response.headers.get("retry-after") };
  }
  return { decision: "rejected", status };
}

function nextRetryAt(value: string | null | undefined, now: number): number {
  const header = value?.trim();
  if (!header) return now;
  if (/^\d+$/.test(header)) {
    const absolute = now + Number(header) * 1000;
    return Number.isSafeInteger(absolute) ? absolute : now;
  }
  if (!/^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(header)) return now;
  const date = Date.parse(header);
  return Number.isFinite(date) ? date : now;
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
      || occurredAt.startsWith("0000-")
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
  private readonly queue: EventQueue | undefined;
  private readonly options: EventClientOptions;
  private readonly retryBase: number;
  private readonly retryMax: number;
  private readonly random: () => number;
  private state = { ...initialState };

  constructor(options: EventClientOptions) {
    this.allowed = options.consent ?? true;
    this.needsErase = !this.allowed;
    this.options = options;
    this.queue = options.queue;
    this.now = options.now ?? Date.now;
    this.maxItems = options.maxItems ?? 100;
    this.maxAgeMs = options.maxAgeMs ?? 86_400_000;
    this.retryBase = options.retry || this.queue?.readState ? options.retry?.baseMs ?? 5000 : 0;
    this.retryMax = options.retry?.maxMs ?? 300_000;
    this.random = options.retry?.random ?? Math.random;
    if (!Number.isSafeInteger(this.retryBase) || this.retryBase < 0
      || !Number.isSafeInteger(this.retryMax) || this.retryMax < Math.max(1, this.retryBase)
      || Boolean(this.queue?.readState) !== Boolean(this.queue?.writeState)) throw new Error("Invalid queue policy");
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
    return this.update(async () => {
      await this.erase();
      if (revision !== this.consentRevision) return;
      if (allowed && this.queue) {
        const state = await this.readState();
        if (state.revoked) {
          await this.queue.save([]);
          await this.writeState({ ...initialState, generation: state.generation });
        }
      }
      this.allowed = allowed;
    });
  }

  track(event: EncodedEvent): Promise<Decision | "queued" | "full" | "denied"> {
    const revision = this.consentRevision;
    const isAllowed = this.allowed;
    return this.update(async () => {
      if (!isAllowed || !this.canSend(revision)) return "denied";
      if (!this.queue) {
        const outcome = await this.deliver(event.channel, event.body);
        if (outcome.decision === "rejected") this.rejected(event.channel, outcome.status);
        return outcome.decision;
      }
      if ((await this.readState()).revoked || !this.canSend(revision)) return "denied";
      const now = this.now();
      const items = await this.live(this.queue, now);
      if (!this.canSend(revision)) return "denied";
      if (items.length >= this.maxItems) return "full";
      await this.queue.save([...items, { channel: event.channel, body: event.body, queuedAt: now }]);
      return "queued";
    });
  }

  async flush(): Promise<number> {
    const queue = this.queue;
    if (!queue) return 0;
    if (!this.allowed) {
      await this.update(() => this.erase());
      return 0;
    }
    if (this.flushing) return 0;
    this.flushing = true;
    const revision = this.consentRevision;
    try {
      const drain = () => this.drain(queue, revision);
      return await (queue.lock ? queue.lock("send", drain) : drain());
    } finally {
      this.flushing = false;
    }
  }

  private async drain(queue: EventQueue, revision: number): Promise<number> {
    let accepted = 0;
    while (this.canSend(revision)) {
      const next = await this.update(async () => {
        if (!this.canSend(revision)) return;
        const state = await this.readState();
        if (state.revoked) return;
        const [item] = await this.live(queue, this.now());
        if (item && this.now() >= state.retryAt) return { item, state };
        if (!item && state.failures) await this.resetRetry(state);
      });
      if (!next || !this.canSend(revision)) break;
      const { item, state } = next;
      const outcome = await this.deliver(item.channel, item.body);
      const removed = await this.update(async () => {
        const current = await this.readState();
        if (!this.canSend(revision) || current.revoked || current.generation !== state.generation) return false;
        const items = await queue.load();
        const first = items[0];
        if (!this.canSend(revision) || first?.channel !== item.channel || first.body !== item.body
          || first.queuedAt !== item.queuedAt) return false;
        if (outcome.decision === "retry") {
          const now = this.now();
          const failures = Math.min(current.failures + 1, 54);
          const delay = Math.min(this.retryMax, this.retryBase * 2 ** (failures - 1));
          const jitter = Math.max(0, Math.min(1, this.random()));
          await this.writeState({
            ...current, failures,
            retryAt: Math.max(now + Math.ceil(delay * (0.5 + jitter / 2)), nextRetryAt(outcome.retryAfter, now)),
          });
          return false;
        }
        await queue.save(items.slice(1));
        if (current.failures) await this.resetRetry(current);
        return true;
      });
      if (outcome.decision === "accepted") accepted++;
      if (removed && outcome.decision === "rejected") this.rejected(item.channel, outcome.status);
      if (outcome.decision === "retry") break;
    }
    return accepted;
  }

  private resetRetry(state: QueueState): Promise<void> {
    return this.writeState({ ...state, failures: 0, retryAt: 0 });
  }

  private readState(): Promise<QueueState> {
    return this.queue?.readState?.() ?? Promise.resolve(this.state);
  }

  private async writeState(state: QueueState): Promise<void> {
    await this.queue?.writeState?.(state);
    this.state = state;
  }

  private async erase(): Promise<void> {
    if (!this.needsErase) return;
    if (this.queue) {
      const state = await this.readState();
      if (!state.revoked) {
        await this.writeState({ ...initialState, generation: state.generation + 1, revoked: true });
      }
      await this.queue.save([]);
    }
    this.needsErase = false;
  }

  private canSend(revision: number): boolean {
    return this.allowed && revision === this.consentRevision;
  }

  private async live(queue: EventQueue, now: number): Promise<readonly QueueItem[]> {
    const loaded = await queue.load();
    const items = loaded.filter(item => now - item.queuedAt < this.maxAgeMs);
    const expired = loaded.length - items.length;
    if (expired) {
      await queue.save(items);
      try { this.options.onExpired?.(expired); } catch { /* Diagnostics cannot interrupt delivery. */ }
    }
    return items;
  }

  private rejected(channel: string, status: number | undefined): void {
    try { this.options.onRejected?.(status === undefined ? { channel } : { channel, status }); } catch { /* Diagnostics cannot interrupt delivery. */ }
  }

  private async deliver(channel: string, body: string): Promise<DeliveryOutcome> {
    try {
      const outcome = await this.options.send(channel, body);
      const result = typeof outcome === "string" ? { decision: outcome } : outcome;
      if (result.decision === "accepted" || result.decision === "rejected" || result.decision === "retry") return result;
    } catch { /* Transport failures remain queued. */ }
    return { decision: "retry" };
  }

  private update<T>(operation: () => Promise<T>): Promise<T> {
    const { queue } = this;
    return this.run(() => queue?.lock ? queue.lock("update", operation) : operation());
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

const tokenPatterns = new Map<string, RegExp>();

function isToken(value: string, pattern: string): boolean {
  let regex = tokenPatterns.get(pattern);
  if (!regex) {
    regex = new RegExp("^(?:" + pattern + ")$");
    tokenPatterns.set(pattern, regex);
  }
  const match = regex.exec(value);
  return match?.[0] === value;
}
`
