export type HlsPrefetchFragment = {
  url: string;
  start: number;
  duration: number;
  sn?: number | string;
  gap?: boolean;
  type?: string;
  level?: number;
  cc?: number;
  initSegment?: { url?: string; byteRangeStartOffset?: number; byteRangeEndOffset?: number };
  byteRangeStartOffset?: number;
  byteRangeEndOffset?: number;
};

type EntryState = "queued" | "loading" | "retry" | "ready";
type PrefetchEntry = {
  key: string;
  url: string;
  start: number;
  end: number;
  rangeStart?: number;
  rangeEnd?: number;
  sequence: number;
  scope: string;
  state: EntryState;
  controller: AbortController;
  blob?: Blob;
  elapsedMs?: number;
  firstByteMs?: number;
  startedAt?: number;
  firstByteAt?: number;
  completion?: Promise<void>;
  resolveCompletion?: () => void;
  deadline?: ReturnType<typeof setTimeout>;
  retryTimer?: ReturnType<typeof setTimeout>;
  attempts?: number;
  claimed?: boolean;
  permit?: boolean;
  loaded?: number;
  total?: number;
  observers?: Set<(loaded: number, total: number) => void>;
  claimTimer?: ReturnType<typeof setInterval>;
};

type Fetcher = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export type HlsPrefetchOptions = {
  targetAheadSeconds?: number;
  maxConcurrent?: number;
  initialConcurrent?: number;
  maxSegments?: number;
  maxSegmentBytes?: number;
  maxCacheBytes?: number;
  retryDelayMs?: number;
  timeoutMs?: number;
  adaptive?: boolean;
  waitForStartup?: boolean;
  fetcher?: Fetcher;
};

const DEFAULTS = {
  // Balanced for weak machines: enough lookahead for smooth playback with
  // roughly half the speculative bandwidth and memory pressure of the old
  // 90s horizon / 96-entry / 192 MiB cache defaults. Concurrency stays
  // adaptive (starts at 2, only grows when latency dominates with a backlog).
  targetAheadSeconds: 60,
  maxConcurrent: 8,
  maxSegments: 64,
  maxSegmentBytes: 8 * 1024 * 1024,
  maxCacheBytes: 96 * 1024 * 1024,
  initialConcurrent: 2,
} as const;

export const HLS_LOAD_TIMEOUT_MS = 300_000;
export type PrefetchPayload = { blob: Blob; elapsedMs: number; firstByteMs: number };

/** hls.js byte-range end offsets are exclusive; HTTP Range ends are inclusive. */
export function hlsPrefetchKey(
  url: string,
  rangeStart?: number,
  rangeEnd?: number,
): string {
  const range =
    Number.isFinite(rangeStart) && Number.isFinite(rangeEnd) && rangeStart! >= 0 && rangeEnd! > rangeStart!
      ? `${rangeStart}:${rangeEnd}`
      : "";
  return `${url}\n${range}`;
}

/** A session-local cache: keep the exact URL, authorization, range, rendition,
 * sequence and discontinuity. Tokens cannot be assumed to identify equal bytes. */
export function hlsFragmentCacheKey(
  url: string, rangeStart?: number, rangeEnd?: number,
  frag?: Pick<HlsPrefetchFragment, "type" | "level" | "cc" | "sn" | "initSegment">,
): string {
  if (!frag || !["main", "audio"].includes(frag.type ?? "") ||
      !Number.isInteger(frag.level) || !Number.isInteger(frag.cc) ||
      typeof frag.sn !== "number" || !Number.isSafeInteger(frag.sn)) {
    return hlsPrefetchKey(url, rangeStart, rangeEnd);
  }
  const init = frag.initSegment;
  const initialization = init?.url ? hlsPrefetchKey(init.url, init.byteRangeStartOffset, init.byteRangeEndOffset) : "";
  return `${frag.type}:${frag.level}:${frag.cc}:${frag.sn}\n${hlsPrefetchKey(url, rangeStart, rangeEnd)}\n${initialization}`;
}

async function readBoundedBlob(
  response: Response,
  maximumBytes: number,
  onBytes: (loaded: number) => void,
): Promise<Blob | null> {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maximumBytes) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }

  const contentType = response.headers.get("content-type") || "application/octet-stream";
  if (/^(?:text\/html|application\/(?:json|problem\+json))/i.test(contentType)) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }

  if (!response.body) {
    const blob = await response.blob();
    onBytes(blob.size);
    return blob.size > 0 && blob.size <= maximumBytes ? blob : null;
  }

  const reader = response.body.getReader();
  const chunks: BlobPart[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      onBytes(total);
      if (total > maximumBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value.slice().buffer as ArrayBuffer);
    }
  } finally {
    reader.releaseLock();
  }
  return total > 0
    ? new Blob(chunks, { type: contentType })
    : null;
}

/**
 * Downloads upcoming HLS media fragments in parallel, nearest-first. The
 * player loader can claim a running download instead of restarting it.
 * Startup is gated until playable media has been appended.
 */
export class HlsFragmentPrefetcher {
  private readonly targetAheadSeconds: number;
  private readonly maxConcurrent: number;
  private readonly initialConcurrent: number;
  private readonly maxSegments: number;
  private readonly maxSegmentBytes: number;
  private readonly maxCacheBytes: number;
  private readonly retryDelayMs: number;
  private readonly fetcher: Fetcher;
  private readonly timeoutMs: number;
  private readonly adaptive: boolean;
  private started: boolean;
  private limit: number;
  private bufferAhead = 0;
  private position = 0;
  private estimatedRate = 0;
  private estimatedLatencyShare = 0;
  private throughput = 0;
  private mediaBitrate = 0;
  private ttfb = 0;
  private hits = 0;
  private misses = 0;
  private deduplicated = 0;
  private retries = 0;
  private errors = 0;
  private windowStart = performance.now();
  private windowBytes = 0;
  private aggregateThroughput = 0;
  private previousAggregate = 0;
  private probeLimit = 2;
  private samples = 0;
  private successesSinceIncrease = 0;
  private readonly renditions = new Map<string, string>();
  private readonly foreground = new Set<string>();
  private essential = 0;
  private readonly cooldown = new Map<string, number>();
  private readonly routeUrl: (url: string) => string;
  private readonly entries = new Map<string, PrefetchEntry>();
  private readonly buffered = new Map<string, number>();
  private queue: PrefetchEntry[] = [];
  private active = 0;
  private cachedBytes = 0;
  private sequence = 0;
  private disposed = false;

  constructor(
    routeUrl: (url: string) => string,
    options: HlsPrefetchOptions = {},
  ) {
    this.targetAheadSeconds = Math.max(15, Math.min(120, options.targetAheadSeconds ?? DEFAULTS.targetAheadSeconds));
    this.maxConcurrent = Math.max(1, Math.min(8, options.maxConcurrent ?? DEFAULTS.maxConcurrent));
    this.initialConcurrent = Math.max(1, Math.min(this.maxConcurrent, options.initialConcurrent ?? DEFAULTS.initialConcurrent));
    this.maxSegments = Math.max(1, Math.min(160, options.maxSegments ?? DEFAULTS.maxSegments));
    this.maxSegmentBytes = Math.max(256 * 1024, options.maxSegmentBytes ?? DEFAULTS.maxSegmentBytes);
    this.maxCacheBytes = Math.max(this.maxSegmentBytes, options.maxCacheBytes ?? DEFAULTS.maxCacheBytes);
    this.retryDelayMs = Math.max(0, options.retryDelayMs ?? 450);
    this.fetcher = options.fetcher ?? fetch.bind(globalThis);
    this.timeoutMs = Math.max(1, options.timeoutMs ?? HLS_LOAD_TIMEOUT_MS);
    this.adaptive = options.adaptive ?? true;
    this.started = !(options.waitForStartup ?? true);
    this.limit = this.adaptive ? (this.started ? this.initialConcurrent : 1) : this.maxConcurrent;
    this.routeUrl = routeUrl;
  }

  schedule(fragments: readonly HlsPrefetchFragment[], currentTime: number, scope = "main", rendition = scope, live = false): void {
    if (this.disposed || !this.started || !Number.isFinite(currentTime)) return;
    this.position = currentTime;
    this.prune(currentTime);
    const horizon = currentTime + this.targetAheadSeconds;
    const candidates = fragments
      .filter((fragment) =>
        fragment &&
        typeof fragment.url === "string" &&
        /^https?:\/\//i.test(fragment.url) &&
        Number.isFinite(fragment.start) &&
        Number.isFinite(fragment.duration) &&
        fragment.duration > 0 &&
        !fragment.gap &&
        fragment.sn !== "initSegment" &&
        fragment.start > currentTime + 0.15 &&
        fragment.start < horizon,
      )
      .sort((a, b) => a.start - b.start);
    const prepared: Array<{ fragment: HlsPrefetchFragment; url: string; key: string; rangeStart?: number; rangeEnd?: number }> = [];
    for (const fragment of candidates) {
      let url: string;
      try {
        url = this.routeUrl(fragment.url);
      } catch {
        continue;
      }
      const rawStart = fragment.byteRangeStartOffset;
      const rawEnd = fragment.byteRangeEndOffset;
      // hls.js may represent an ordinary (unranged) fragment as [0, 0].
      // Keep this consistent with hlsPrefetchKey and the foreground loader.
      const emptyRange = rawStart === 0 && rawEnd === 0;
      const hasRange = !emptyRange && (rawStart !== undefined || rawEnd !== undefined);
      const rangeStart = hasRange ? rawStart : undefined;
      const rangeEnd = hasRange ? rawEnd : undefined;
      if (
        hasRange &&
        (!Number.isFinite(rangeStart) ||
          !Number.isFinite(rangeEnd) ||
          (rangeStart as number) < 0 ||
          (rangeEnd as number) <= (rangeStart as number))
      ) continue;
      prepared.push({ fragment, url, key: hlsFragmentCacheKey(url, rangeStart, rangeEnd, fragment), rangeStart, rangeEnd });
    }

    // A live playlist is a sliding window, not a replacement queue. Preserve
    // outstanding segments from the same rendition until played or expired.
    const previousRendition = this.renditions.get(scope);
    const switched = previousRendition !== undefined && previousRendition !== rendition;
    this.renditions.set(scope, rendition);
    const desired = new Set(prepared.map((item) => item.key));
    for (const entry of this.entries.values()) {
      // A normal sliding live playlist must not discard a claimed request.
      if (entry.scope === scope && !entry.claimed &&
          (switched || (!live && !desired.has(entry.key)) || entry.start >= horizon)) this.cancelEntry(entry);
    }

    let scheduled = 0;
    for (const item of prepared) {
      const existing = this.entries.get(item.key);
      if (existing?.state === "queued" || existing?.state === "retry") {
        existing.url = item.url; // use the newest signed URL when still queued
        existing.start = item.fragment.start;
        existing.end = item.fragment.start + item.fragment.duration;
      }
      if (this.entries.size >= this.maxSegments) continue;
      if (this.buffered.has(item.key) || existing || this.foreground.has(item.key) ||
          (this.cooldown.get(item.key) ?? 0) > Date.now()) continue;
      const entry: PrefetchEntry = {
        key: item.key,
        url: item.url,
        start: item.fragment.start,
        end: item.fragment.start + item.fragment.duration,
        rangeStart: item.rangeStart,
        rangeEnd: item.rangeEnd,
        sequence: this.sequence++,
        scope,
        state: "queued",
        controller: new AbortController(),
      };
      this.entries.set(item.key, entry);
      this.queue.push(entry);
      scheduled++;
      if (scheduled >= this.maxSegments) break;
    }

    // Newer playlist updates may introduce a closer segment. Always start
    // the nearest available work first; already-running requests are not preempted.
    this.queue.sort((a, b) => this.score(a) - this.score(b) || a.sequence - b.sequence);
    this.pump();
  }

  /** Only start speculative I/O after first playable main fragment. */
  start(): void {
    if (this.started || this.disposed) return;
    this.started = true;
    if (this.adaptive) this.limit = this.initialConcurrent;
    this.pump();
  }

  updatePlayback(bufferAhead: number, position?: number): void {
    this.bufferAhead = Math.max(0, bufferAhead);
    if (position !== undefined && Number.isFinite(position)) this.position = position;
    this.pump();
  }

  /** Estimate delivered media-seconds/s per transfer and the latency share.
   * Increase slowly when there is a real backlog; avoid filling the connection
   * with speculative downloads when the transfer itself is the bottleneck. */
  observe(elapsedMs: number, firstByteMs: number, duration: number, bytes = 0): void {
    if (bytes > 0 && Number.isFinite(duration) && duration > 0) {
      const bitrate = bytes * 8 / duration;
      this.mediaBitrate = this.mediaBitrate ? .75 * this.mediaBitrate + .25 * bitrate : bitrate;
    }
    if (!this.adaptive || !this.started || !Number.isFinite(elapsedMs) || elapsedMs <= 0 || duration <= 0) return;
    if (bytes > 0) {
      const throughput = bytes * 8000 / Math.max(1, elapsedMs - firstByteMs);
      this.throughput = this.throughput ? .75 * this.throughput + .25 * throughput : throughput;
      this.ttfb = this.ttfb ? .75 * this.ttfb + .25 * firstByteMs : firstByteMs;
      this.windowBytes += bytes;
      const elapsed = performance.now() - this.windowStart;
      if (elapsed >= 2000) {
        const aggregate = this.windowBytes * 8000 / elapsed;
        this.aggregateThroughput = this.aggregateThroughput ? .75 * this.aggregateThroughput + .25 * aggregate : aggregate;
        // Undo a concurrency probe when aggregate capacity did not improve.
        // A slow individual transfer alone says nothing about total capacity.
        if (this.limit > this.probeLimit && this.previousAggregate > 0 && aggregate < this.previousAggregate * 1.05) {
          this.limit = Math.max(2, this.limit - 1);
          this.successesSinceIncrease = -4;
        }
        this.probeLimit = this.limit;
        this.previousAggregate = this.aggregateThroughput;
        this.windowBytes = 0;
        this.windowStart = performance.now();
      }
    }
    const rate = duration * 1000 / elapsedMs;
    const share = Math.max(0, Math.min(1, firstByteMs / elapsedMs));
    const previous = this.estimatedRate;
    this.estimatedRate = this.samples ? .75 * previous + .25 * rate : rate;
    this.estimatedLatencyShare = this.samples ? .75 * this.estimatedLatencyShare + .25 * share : share;
    this.samples++;
    const min = Math.min(2, this.maxConcurrent);
    const latencyLimited = this.estimatedLatencyShare >= .35;
    // Transfer-dominated degradation is a signal to back off, not add requests.
    if (this.samples > 3 && !latencyLimited && rate < previous * .45 && this.bufferAhead < 12) {
      this.limit = Math.max(min, this.limit - 1);
      this.successesSinceIncrease = 0;
    } else if (this.queue.length && this.bufferAhead < this.targetAheadSeconds * .9) {
      const desired = latencyLimited
        ? Math.min(this.maxConcurrent, Math.max(min, Math.ceil(1.5 / this.estimatedRate)))
        : Math.min(this.maxConcurrent, this.estimatedRate >= 1.5 ? 4 : 2);
      if (this.limit < desired && ++this.successesSinceIncrease >= 2) {
        this.limit++;
        this.successesSinceIncrease = 0;
      }
    }
    this.pump();
  }

  private congested(): void {
    if (this.adaptive) {
      this.limit = Math.max(Math.min(2, this.maxConcurrent), Math.floor(this.limit / 2));
      this.successesSinceIncrease = 0;
    }
  }

  /** Prioritize the next missing media, not merely the next wall-clock URL.
   * Browser fetch priority is a hint; the hard protection is admission control. */
  private score(entry: PrefetchEntry): number {
    const deadline = entry.start - this.position;
    const contiguousEnd = this.position + this.bufferAhead;
    const missing = Math.max(0, entry.start - contiguousEnd);
    const downloadSeconds = this.estimatedRate > 0 ? (entry.end - entry.start) / this.estimatedRate : 0;
    return deadline + missing * 2 - downloadSeconds * .25 - (entry.scope === "audio" ? 2 : 0);
  }

  private priority(entry: PrefetchEntry): "high" | "auto" | "low" {
    const distance = entry.start - (this.position + this.bufferAhead);
    const duration = entry.end - entry.start;
    if (entry.claimed || distance <= duration + .25) return "high";
    return distance <= 3 * duration ? "auto" : "low";
  }

  /** Playlist/key/init requests have independent foreground capacity. Their
   * presence reduces speculation but can never block required media startup. */
  reserveEssential(): () => void {
    this.essential++;
    this.pump();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.essential = Math.max(0, this.essential - 1);
      this.pump();
    };
  }

  /** Reserve the foreground key so playlist refreshes cannot download it twice.
   * A queued item is promoted to the native loader; running work is joined. */
  reserveForeground(url: string, rangeStart?: number, rangeEnd?: number, frag?: HlsPrefetchFragment): () => void {
    const key = hlsFragmentCacheKey(url, rangeStart, rangeEnd, frag);
    this.foreground.add(key);
    const entry = this.entries.get(key);
    if (entry?.state === "queued" || entry?.state === "retry") this.cancelEntry(entry);
    else if (entry) entry.claimed = true;
    // Do not wait behind far-away transfers when the foreground is starving.
    // Abort at most zero-byte speculative downloads, so received bytes are not lost.
    if (this.started && this.adaptive && this.bufferAhead < 8) {
      const far = [...this.entries.values()].filter(e => e.state === "loading" && !e.claimed && !e.loaded && this.priority(e) === "low")
        .sort((a, b) => b.start - a.start);
      if (this.active >= this.limit && far[0]) this.cancelEntry(far[0]);
    }
    return () => {
      this.foreground.delete(key);
      const current = this.entries.get(key);
      if (current) {
        current.claimed = false;
        current.observers?.clear();
        if (current.claimTimer !== undefined) clearInterval(current.claimTimer);
        current.claimTimer = undefined;
      }
      this.pump();
    };
  }

  claim(url: string, rangeStart?: number, rangeEnd?: number, wanted = () => true, frag?: HlsPrefetchFragment, onBytes?: (loaded: number, total: number) => void): Promise<PrefetchPayload | null> | null {
    const key = hlsFragmentCacheKey(url, rangeStart, rangeEnd, frag);
    const entry = this.entries.get(key);
    if (!entry || (entry.state === "queued" && !entry.completion)) { this.misses++; return null; }
    if (entry.state === "loading") this.deduplicated++;
    else if (entry.state === "ready") this.hits++;
    if (entry.state === "loading" || entry.state === "queued") {
      if (onBytes) {
        entry.observers ??= new Set();
        entry.observers.add((loaded, total) => { if (wanted()) onBytes(loaded, total); });
        onBytes(entry.loaded ?? 0, entry.total ?? 0);
      }
      // A speculative request must not hold playback for its full five-minute
      // deadline when it has stopped delivering bytes. Hand it back to the
      // native loader after 30 seconds without progress, only while starving.
      if (entry.claimTimer === undefined) {
        let lastProgress = Date.now();
        let loaded = entry.loaded ?? 0;
        entry.claimTimer = setInterval(() => {
          if (entry.loaded !== undefined && entry.loaded !== loaded) { loaded = entry.loaded; lastProgress = Date.now(); }
          if (this.bufferAhead < 8 && Date.now() - lastProgress >= 30_000) {
            this.congested();
            this.fail(entry);
          }
        }, 1000);
      }
    }
    const consume = (): PrefetchPayload | null => {
      if (!wanted() || this.entries.get(key) !== entry || entry.state !== "ready" || !entry.blob) return null;
      const result = { blob: entry.blob, elapsedMs: entry.elapsedMs ?? 1000, firstByteMs: entry.firstByteMs ?? 0 };
      // Retain completed bytes until FRAG_BUFFERED confirms append. A refresh
      // or a loader retry in the meantime must not start another transfer.
      return result;
    };
    return entry.state === "ready" ? Promise.resolve(consume()) :
      entry.completion?.then(consume) ?? null;
  }

  /** Required media uses the same cache and permit as speculative media. It
   * can run before startup, and is admitted ahead of all lookahead work. */
  loadRequired(url: string, rangeStart: number | undefined, rangeEnd: number | undefined,
    frag: HlsPrefetchFragment, wanted: () => boolean, onBytes: (loaded: number, total: number) => void): Promise<PrefetchPayload | null> | null {
    if (this.disposed) return null;
    const key = hlsFragmentCacheKey(url, rangeStart, rangeEnd, frag);
    const created = !this.entries.has(key);
    if (created) {
      const ranged = Number.isFinite(rangeEnd) && rangeEnd! > (rangeStart ?? 0);
      const entry: PrefetchEntry = { key, url, start: frag.start, end: frag.start + frag.duration,
        rangeStart: ranged ? rangeStart : undefined, rangeEnd: ranged ? rangeEnd : undefined,
        sequence: this.sequence++, scope: frag.type ?? "main", state: "queued", claimed: true, controller: new AbortController() };
      entry.completion = new Promise<void>(resolve => { entry.resolveCompletion = resolve; });
      this.entries.set(key, entry);
      this.queue.unshift(entry);
      this.pump();
    }
    const loading = this.entries.get(key)?.state === "loading";
    const result = this.claim(url, rangeStart, rangeEnd, wanted, frag, onBytes);
    if (created) { this.misses++; if (loading) this.deduplicated--; }
    return result;
  }

  getTransferTiming(url: string, rangeStart?: number, rangeEnd?: number, frag?: HlsPrefetchFragment) {
    const entry = this.entries.get(hlsFragmentCacheKey(url, rangeStart, rangeEnd, frag));
    return entry?.startedAt !== undefined ? {start:entry.startedAt,first:entry.firstByteAt ?? 0} : null;
  }

  /** Called when hls.js has appended a fragment to MediaSource. */
  markBuffered(fragment: HlsPrefetchFragment): void {
    if (this.disposed || !fragment?.url) return;
    try {
      const url = this.routeUrl(fragment.url);
      const key = hlsFragmentCacheKey(
        url,
        fragment.byteRangeStartOffset,
        fragment.byteRangeEndOffset,
        fragment,
      );
      this.buffered.set(key, fragment.start + fragment.duration);
      const entry = this.entries.get(key);
      if (entry) this.cancelEntry(entry);
      this.pump();
    } catch {
      // A malformed playlist entry must not affect playback.
    }
  }

  /** Seeking invalidates consumed markers and old speculative deadlines. */
  seek(position: number): void {
    // HLS.js initially seeks to the live anchor we already scheduled around.
    // Preserve those transfers; this is not a jump to a different interval.
    if (Math.abs(position - this.position) < 1) return;
    for (const entry of this.entries.values()) {
      if (entry.end <= position || entry.start > position + this.targetAheadSeconds || entry.state !== "ready") this.cancelEntry(entry);
    }
    this.buffered.clear();
    this.position = position;
    this.bufferAhead = 0;
    this.pump();
  }

  /** Returns only completed prefetches. Pending work is cancelled so the
   * foreground hls.js request is never forced to wait behind speculative I/O. */
  take(url: string, rangeStart?: number, rangeEnd?: number): Blob | null {
    const key = hlsPrefetchKey(url, rangeStart, rangeEnd);
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (entry.state !== "ready" || !entry.blob) {
      this.cancelEntry(entry);
      return null;
    }
    this.cancelEntry(entry);
    this.pump();
    return entry.blob;
  }

  getStats() {
    let cached = 0;
    for (const entry of this.entries.values()) if (entry.state === "ready") cached++;
    return { queued: this.queue.length, active: this.active, cached, cachedBytes: this.cachedBytes, concurrency: this.limit, bufferAhead: this.bufferAhead, throughput: this.throughput, mediaBitrate: this.mediaBitrate, aggregateThroughput: this.aggregateThroughput, ttfb: this.ttfb, hits: this.hits, misses: this.misses, deduplicated: this.deduplicated, retries: this.retries, errors: this.errors };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const entry of this.entries.values()) this.cancelEntry(entry);
    this.entries.clear();
    this.buffered.clear();
    this.foreground.clear();
    this.essential = 0;
    this.cooldown.clear();
    this.renditions.clear();
    this.queue = [];
    this.cachedBytes = 0;
  }

  private prune(currentTime: number): void {
    for (const [key, until] of this.cooldown) if (until <= Date.now()) this.cooldown.delete(key);
    for (const [key, end] of this.buffered) {
      if (end < currentTime - 30) this.buffered.delete(key);
    }
    for (const entry of this.entries.values()) {
      if (entry.end < currentTime - 3 && !entry.claimed) this.cancelEntry(entry);
    }
  }

  private cancelEntry(entry: PrefetchEntry): void {
    if (this.entries.get(entry.key) !== entry) return;
    this.entries.delete(entry.key);
    entry.controller.abort();
    this.releasePermit(entry);
    if (entry.deadline !== undefined) clearTimeout(entry.deadline);
    if (entry.retryTimer !== undefined) clearTimeout(entry.retryTimer);
    if (entry.claimTimer !== undefined) clearInterval(entry.claimTimer);
    entry.observers?.clear();
    // Unblock claimants immediately, even if a transport ignores cancellation.
    entry.resolveCompletion?.();
    if (entry.blob) this.cachedBytes = Math.max(0, this.cachedBytes - entry.blob.size);
    this.queue = this.queue.filter((queued) => queued !== entry);
  }

  private makeRoom(requiredBytes: number, incoming: PrefetchEntry): boolean {
    if (requiredBytes > this.maxCacheBytes) return false;
    if (this.cachedBytes + requiredBytes <= this.maxCacheBytes) return true;
    const ready = [...this.entries.values()]
      .filter((entry) => entry.state === "ready" && entry.blob && !entry.claimed && entry.start > incoming.start)
      .sort((a, b) => b.start - a.start);
    for (const entry of ready) {
      this.cancelEntry(entry);
      if (this.cachedBytes + requiredBytes <= this.maxCacheBytes) return true;
    }
    return this.cachedBytes + requiredBytes <= this.maxCacheBytes;
  }

  private pump(): void {
    if (this.disposed) return;
    // A claimed prefetch already owns a permit: do not count it twice.
    // Independent native foreground downloads count against the total cap.
    const nativeForeground = [...this.foreground].filter(key => !this.entries.has(key)).length;
    const urgent = this.foreground.size > 0 && this.bufferAhead < 8;
    const required = [...this.entries.values()].filter(entry => entry.claimed && (entry.state === "loading" || entry.state === "queued")).length;
    const effective = this.adaptive && urgent ? Math.min(this.limit, this.bufferAhead < 3 ? 1 : 2) : this.limit;
    const speculativeBudget = Math.max(0, effective - nativeForeground - (this.essential ? 1 : 0));
    // Required audio/video must not wait for a long-running playlist or key.
    const budget = this.adaptive ? Math.max(Math.min(2, required), speculativeBudget) : effective;
    this.queue.sort((a, b) => Number(!!b.claimed) - Number(!!a.claimed) || this.score(a) - this.score(b) || a.sequence - b.sequence);
    while (this.active < budget && this.queue.length &&
        this.cachedBytes + (this.active + 1) * this.maxSegmentBytes <= this.maxCacheBytes) {
      if (!this.started && !this.queue[0]?.claimed) break;
      // During starvation
      // only the nearby lookahead can compete with the foreground.
      if (this.adaptive && urgent && this.priority(this.queue[0]!) === "low") break;
      const entry = this.queue.shift()!;
      if (this.entries.get(entry.key) !== entry || entry.state !== "queued") continue;
      entry.state = "loading";
      this.active++;
      entry.permit = true;
      if (!entry.completion) {
        entry.completion = new Promise<void>(resolve => { entry.resolveCompletion = resolve; });
      }
      if (entry.deadline === undefined) {
        // One deadline spans attempts, including time spent waiting to retry.
        entry.deadline = setTimeout(() => {
          this.congested();
          this.fail(entry);
          this.pump();
        }, this.timeoutMs);
      }
      void this.runAttempt(entry).finally(() => {
        this.releasePermit(entry);
        if (entry.state === "ready" || this.entries.get(entry.key) !== entry) {
          entry.resolveCompletion?.();
        }
        this.pump(); // release -> immediately replace, never wait for a batch
      });
    }
  }

  private releasePermit(entry: PrefetchEntry): void {
    if (!entry.permit) return;
    entry.permit = false;
    this.active = Math.max(0, this.active - 1);
  }

  private fail(entry: PrefetchEntry): void {
    if (this.entries.get(entry.key) !== entry) return;
    this.errors++;
    this.cancelEntry(entry);
    this.cooldown.set(entry.key, Date.now() + 15_000);
  }

  private retry(entry: PrefetchEntry): void {
    if (this.entries.get(entry.key) !== entry || entry.controller.signal.aborted || this.disposed) return;
    this.congested();
    if (entry.claimed) { this.fail(entry); return; }
    if ((entry.attempts ?? 0) >= 3) { this.fail(entry); return; }
    this.retries++;
    entry.state = "retry";
    // Backoff belongs to the failed item, not to the semaphore slot.
    entry.retryTimer = setTimeout(() => {
      entry.retryTimer = undefined;
      if (this.disposed || this.entries.get(entry.key) !== entry || entry.controller.signal.aborted) return;
      entry.state = "queued";
      this.queue.push(entry);
      this.queue.sort((a, b) => this.score(a) - this.score(b) || a.sequence - b.sequence);
      this.pump();
    }, this.retryDelayMs * 2 ** ((entry.attempts ?? 1) - 1));
  }

  private async runAttempt(entry: PrefetchEntry): Promise<void> {
    entry.attempts = (entry.attempts ?? 0) + 1;
    entry.loaded = 0;
    entry.total = 0;
    const startedAt = performance.now();
    entry.startedAt = startedAt;
    entry.firstByteAt = undefined;
    try {
      if (entry.controller.signal.aborted || this.disposed) return;
      const headers: Record<string, string> = {};
      if (entry.rangeStart !== undefined && entry.rangeEnd !== undefined) {
        headers.Range = `bytes=${entry.rangeStart}-${entry.rangeEnd - 1}`;
      }
      const init = {
        method: "GET", headers, credentials: "omit", cache: "no-store",
        redirect: "follow", signal: entry.controller.signal,
        priority: this.priority(entry),
      } as RequestInit & { priority: "auto" | "high" | "low" };
      const response = await this.fetcher(entry.url, init);
      const firstByteMs = performance.now() - startedAt;
      entry.firstByteAt = startedAt + firstByteMs;
      const ranged = entry.rangeStart !== undefined;
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        if ([408, 500, 502, 503, 504].includes(response.status)) this.retry(entry);
        else { if (response.status === 429) this.congested(); this.fail(entry); }
        return;
      }
      if ((ranged && response.status !== 206) || (!ranged && response.status !== 200)) {
        await response.body?.cancel().catch(() => undefined);
        this.fail(entry); return;
      }
      if (ranged) {
        const match = /^bytes\s+(\d+)-(\d+)\//i.exec(response.headers.get("content-range") || "");
        if (!match || Number(match[1]) !== entry.rangeStart || Number(match[2]) !== entry.rangeEnd! - 1) {
          await response.body?.cancel().catch(() => undefined);
          this.fail(entry); return;
        }
      }
      entry.total = Number(response.headers.get("content-length")) || 0;
      const blob = await readBoundedBlob(response, this.maxSegmentBytes, loaded => {
        entry.loaded = loaded;
        for (const observer of entry.observers ?? []) observer(loaded, entry.total ?? 0);
      });
      if (this.entries.get(entry.key) !== entry || entry.controller.signal.aborted || this.disposed) return;
      if (!blob || (ranged && blob.size !== entry.rangeEnd! - entry.rangeStart!) || !this.makeRoom(blob.size, entry)) {
        this.fail(entry); return;
      }
      entry.elapsedMs = performance.now() - startedAt;
      entry.firstByteMs = firstByteMs;
      entry.blob = blob;
      entry.state = "ready";
      if (entry.deadline !== undefined) clearTimeout(entry.deadline);
      if (entry.claimTimer !== undefined) clearInterval(entry.claimTimer);
      entry.claimTimer = undefined;
      this.cachedBytes += blob.size;
      this.observe(entry.elapsedMs, firstByteMs, entry.end - entry.start, blob.size);
    } catch {
      if (this.entries.get(entry.key) === entry && !entry.controller.signal.aborted && !this.disposed) this.retry(entry);
    }
  }
}
