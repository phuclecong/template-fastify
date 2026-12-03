/**
 * In-process Live event bus and SSE wire encoding.
 *
 * The frontend's `EventSource` listens on a resource channel (for example
 * `resources/tasks`) and treats each event as an invalidation signal: the
 * payload carries ids only, and the client refetches the authoritative data.
 * This module owns the fan-out from mutation endpoints to connected streams. It
 * is deliberately in-process: the template runs a single API process, so a
 * broker (Redis pub/sub, Postgres LISTEN/NOTIFY) is out of scope. A
 * multi-process deployment would need one.
 */

export const TASKS_CHANNEL = 'resources/tasks';

export type LiveEventType = 'created' | 'updated' | 'deleted';

/** An invalidation signal for one resource channel. */
export interface LiveEvent {
  readonly channel: string;
  readonly type: LiveEventType;
  readonly ids: readonly string[];
  readonly date: Date;
}

/**
 * A stalled client gets the oldest event dropped rather than growing memory
 * without bound. Events are invalidation signals, so the next event or refetch
 * heals the gap.
 */
export const MAX_QUEUE_SIZE = 256;

/** A comment frame every 15 s keeps proxies from closing an idle stream. */
export const KEEPALIVE_SECONDS = 15;

export const CONNECTED_COMMENT = ': connected\n\n';
export const KEEPALIVE_COMMENT = ': ping\n\n';

type Waiter = (event: LiveEvent | undefined) => void;

/**
 * One subscriber's bounded mailbox.
 *
 * `next()` resolves with the next event, with `undefined` on timeout or when the
 * queue closes; callers distinguish the two with `isClosed`. `tryNext()` is the
 * non-blocking drain used by tests to assert fan-out.
 */
export class LiveEventQueue {
  private readonly items: LiveEvent[] = [];
  private readonly waiters: Waiter[] = [];
  private closed = false;

  constructor(
    readonly channel: string,
    private readonly maxSize: number = MAX_QUEUE_SIZE,
  ) {}

  get size(): number {
    return this.items.length;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /** Deliver to a waiting reader, or enqueue; a full queue drops its oldest event. */
  push(event: LiveEvent): void {
    if (this.closed) {
      return;
    }
    const waiter = this.waiters.shift();
    if (waiter !== undefined) {
      waiter(event);
      return;
    }
    if (this.items.length >= this.maxSize) {
      this.items.shift();
    }
    this.items.push(event);
  }

  /** Non-blocking drain, mirroring Python's `Queue.get_nowait()`. */
  tryNext(): LiveEvent | undefined {
    return this.items.shift();
  }

  /** Resolve with the next event, or `undefined` after `timeoutMs` or on close. */
  next(timeoutMs?: number): Promise<LiveEvent | undefined> {
    const queued = this.items.shift();
    if (queued !== undefined) {
      return Promise.resolve(queued);
    }
    if (this.closed) {
      return Promise.resolve(undefined);
    }

    return new Promise((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      const waiter: Waiter = (event) => {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
        resolve(event);
      };
      this.waiters.push(waiter);

      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          const index = this.waiters.indexOf(waiter);
          if (index !== -1) {
            this.waiters.splice(index, 1);
          }
          resolve(undefined);
        }, timeoutMs);
      }
    });
  }

  /** Release every waiting reader; the subscriber will no longer receive events. */
  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.items.length = 0;
    for (const waiter of this.waiters.splice(0)) {
      waiter(undefined);
    }
  }
}

/** Fan-out for {@link LiveEvent} subscribers, grouped by channel. */
export class LiveEventBus {
  private readonly subscribers = new Map<string, Set<LiveEventQueue>>();

  constructor(private readonly maxQueueSize: number = MAX_QUEUE_SIZE) {}

  /** Register a queue for `channel`; pass it to `unsubscribe` when done. */
  subscribe(channel: string): LiveEventQueue {
    const queue = new LiveEventQueue(channel, this.maxQueueSize);
    let queues = this.subscribers.get(channel);
    if (queues === undefined) {
      queues = new Set();
      this.subscribers.set(channel, queues);
    }
    queues.add(queue);
    return queue;
  }

  /** Stop delivering events to `queue`. */
  unsubscribe(channel: string, queue: LiveEventQueue): void {
    const queues = this.subscribers.get(channel);
    if (queues !== undefined) {
      queues.delete(queue);
      if (queues.size === 0) {
        this.subscribers.delete(channel);
      }
    }
    queue.close();
  }

  /** Deliver `event` to every subscriber of its channel. */
  publish(event: LiveEvent): void {
    for (const queue of [...(this.subscribers.get(event.channel) ?? [])]) {
      queue.push(event);
    }
  }

  /** Number of subscribers on `channel` (observability and tests). */
  subscriberCount(channel: string): number {
    return this.subscribers.get(channel)?.size ?? 0;
  }

  /** Number of subscribers across every channel (observability gauge). */
  totalSubscriberCount(): number {
    let total = 0;
    for (const queues of this.subscribers.values()) {
      total += queues.size;
    }
    return total;
  }
}

export const liveEventBus = new LiveEventBus();

/**
 * Publish a Task mutation on the `resources/tasks` channel, de-duplicating ids
 * while preserving first-seen order. An empty id list publishes nothing.
 */
export function publishTaskEvent(type: LiveEventType, taskIds: Iterable<string>): void {
  const ids = [...new Set(taskIds)];
  if (ids.length === 0) {
    return;
  }
  liveEventBus.publish({ channel: TASKS_CHANNEL, type, ids, date: new Date() });
}

/**
 * Serialize an aware UTC instant the way Python's `datetime.isoformat()` does
 * for the SSE payload: a `+00:00` offset, not the `Z` used by JSON Task dates.
 */
function sseTimestamp(date: Date): string {
  const iso = date.toISOString();
  return iso.endsWith('.000Z') ? `${iso.slice(0, -5)}+00:00` : iso.replace(/Z$/, '+00:00');
}

/** Encode `event` as a named `live` Server-Sent Event. */
export function encodeLiveEvent(event: LiveEvent): Buffer {
  const data = {
    channel: event.channel,
    type: event.type,
    payload: { ids: [...event.ids] },
    date: sseTimestamp(event.date),
  };
  return Buffer.from(`event: live\ndata: ${JSON.stringify(data)}\n\n`, 'utf8');
}

export interface EventStreamOptions {
  /** Override the 15 s keepalive interval (tests use a short value). */
  keepaliveMs?: number;
  /** Abort the stream when the HTTP client disconnects. */
  signal?: AbortSignal;
}

/**
 * Yield SSE frames for `channel`: an initial `: connected` comment, a live
 * frame per published event, and a `: ping` comment after each idle interval.
 * Unsubscribes on exit, including generator early-return and client abort.
 */
export async function* eventStream(
  channel: string,
  options: EventStreamOptions = {},
): AsyncGenerator<Buffer, void, unknown> {
  const queue = liveEventBus.subscribe(channel);
  const keepaliveMs = options.keepaliveMs ?? KEEPALIVE_SECONDS * 1000;
  const { signal } = options;
  const onAbort = (): void => queue.close();

  if (signal?.aborted === true) {
    queue.close();
  }
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    yield Buffer.from(CONNECTED_COMMENT, 'utf8');
    while (!queue.isClosed) {
      const event = await queue.next(keepaliveMs);
      if (queue.isClosed) {
        return;
      }
      yield event === undefined ? Buffer.from(KEEPALIVE_COMMENT, 'utf8') : encodeLiveEvent(event);
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    liveEventBus.unsubscribe(channel, queue);
  }
}
