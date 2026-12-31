// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * Upstox's tick feed (Market Data Feed V3): one socket, messages in protocol buffers, read here without a
 * library. Every trade and best bid and ask of the instruments subscribed to arrives as it happens.
 */

export type Tick = {
  /** Upstox's key: NSE_EQ|INE002A01018. */
  key: string;
  price: number;
  /** When it last traded, in milliseconds. */
  at: number;
  /** The size of that trade. */
  size: number;
  /** The close of the session before. */
  close: number;
  bid?: number;
  ask?: number;
  bidSize?: number;
  askSize?: number;
  /** Traded today, in units; the average price of that. */
  volume?: number;
  average?: number;
  oi?: number;
  iv?: number;
  delta?: number;
  theta?: number;
  gamma?: number;
  vega?: number;
};
export type FeedMessage = {
  type: "initial" | "live" | "market";
  at: number;
  ticks: Tick[];
  segments: Record<string, string>;
};

class Reader {
  at = 0;
  constructor(
    private readonly bytes: Uint8Array,
    private readonly view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength),
  ) {}
  get more() {
    return this.at < this.bytes.length;
  }
  varint(): number {
    let [value, scale] = [0, 1];
    for (;;) {
      const byte = this.bytes[this.at++] as number;
      value += (byte & 0x7f) * scale;
      if (byte < 0x80) return value;
      scale *= 128;
    }
  }
  double(): number {
    const value = this.view.getFloat64(this.at, true);
    this.at += 8;
    return value;
  }
  part(): Uint8Array {
    const size = this.varint();
    const found = this.bytes.subarray(this.at, this.at + size);
    this.at += size;
    return found;
  }
  /** Each field of the message: its number, and its value by the way it is written. */
  *fields(): Generator<[number, number | Uint8Array]> {
    while (this.more) {
      const tag = this.varint();
      const [field, wire] = [Math.floor(tag / 8), tag & 7];
      if (wire === 0) yield [field, this.varint()];
      else if (wire === 1) yield [field, this.double()];
      else if (wire === 2) yield [field, this.part()];
      else if (wire === 5) {
        this.at += 4;
      } else throw new Error(`a field written in a way not read here (${wire})`);
    }
  }
}
const fieldsOf = (bytes: Uint8Array) => new Reader(bytes).fields();
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const STATUS = [
  "PRE_OPEN_START",
  "PRE_OPEN_END",
  "NORMAL_OPEN",
  "NORMAL_CLOSE",
  "CLOSING_START",
  "CLOSING_END",
];

function ltpc(bytes: Uint8Array, tick: Tick) {
  for (const [field, value] of fieldsOf(bytes)) {
    if (typeof value !== "number") continue;
    if (field === 1) tick.price = value;
    else if (field === 2) tick.at = value;
    else if (field === 3) tick.size = value;
    else if (field === 4) tick.close = value;
  }
}
function quote(bytes: Uint8Array, tick: Tick) {
  for (const [field, value] of fieldsOf(bytes)) {
    if (typeof value !== "number") continue;
    if (field === 1) tick.bidSize = value;
    else if (field === 2) tick.bid = value;
    else if (field === 3) tick.askSize = value;
    else if (field === 4) tick.ask = value;
  }
}
function greeks(bytes: Uint8Array, tick: Tick) {
  for (const [field, value] of fieldsOf(bytes)) {
    if (typeof value !== "number") continue;
    if (field === 1) tick.delta = value;
    else if (field === 2) tick.theta = value;
    else if (field === 3) tick.gamma = value;
    else if (field === 4) tick.vega = value;
  }
}
function marketFull(bytes: Uint8Array, tick: Tick) {
  for (const [field, value] of fieldsOf(bytes)) {
    if (field === 1 && typeof value !== "number") ltpc(value, tick);
    else if (field === 2 && typeof value !== "number") {
      // The levels of the book, best first: only the first is kept.
      for (const [inner, level] of fieldsOf(value))
        if (inner === 1 && typeof level !== "number") {
          quote(level, tick);
          break;
        }
    } else if (field === 3 && typeof value !== "number") greeks(value, tick);
    else if (typeof value === "number") {
      if (field === 5) tick.average = value;
      else if (field === 6) tick.volume = value;
      else if (field === 7) tick.oi = value;
      else if (field === 8) tick.iv = value;
    }
  }
}
function feed(bytes: Uint8Array, key: string): Tick {
  const tick: Tick = { key, price: 0, at: 0, size: 0, close: 0 };
  for (const [field, value] of fieldsOf(bytes)) {
    if (typeof value === "number") continue;
    if (field === 1) ltpc(value, tick);
    else if (field === 2) {
      for (const [inner, full] of fieldsOf(value)) {
        if (typeof full === "number") continue;
        if (inner === 1) marketFull(full, tick);
        // An index: its price, and candles not kept here.
        else if (inner === 2)
          for (const [f, v] of fieldsOf(full)) if (f === 1 && typeof v !== "number") ltpc(v, tick);
      }
    } else if (field === 3) {
      for (const [inner, v] of fieldsOf(value)) {
        if (inner === 1 && typeof v !== "number") ltpc(v, tick);
        else if (inner === 2 && typeof v !== "number") quote(v, tick);
        else if (inner === 3 && typeof v !== "number") greeks(v, tick);
        else if (typeof v === "number") {
          if (inner === 4) tick.volume = v;
          else if (inner === 5) tick.oi = v;
          else if (inner === 6) tick.iv = v;
        }
      }
    }
  }
  return tick;
}

/** One message of the feed, read. */
export function decodeFeed(bytes: Uint8Array): FeedMessage {
  const message: FeedMessage = { type: "initial", at: 0, ticks: [], segments: {} };
  for (const [field, value] of fieldsOf(bytes)) {
    if (field === 1 && typeof value === "number")
      message.type = value === 1 ? "live" : value === 2 ? "market" : "initial";
    else if (field === 3 && typeof value === "number") message.at = value;
    else if (field === 2 && typeof value !== "number") {
      let key = "";
      let body: Uint8Array | undefined;
      for (const [inner, v] of fieldsOf(value)) {
        if (typeof v === "number") continue;
        if (inner === 1) key = text(v);
        else if (inner === 2) body = v;
      }
      if (key && body) {
        const tick = feed(body, key);
        if (tick.price > 0) message.ticks.push(tick);
      }
    } else if (field === 4 && typeof value !== "number") {
      for (const [inner, entry] of fieldsOf(value)) {
        if (inner !== 1 || typeof entry === "number") continue;
        let [segment, status] = ["", 0];
        for (const [f, v] of fieldsOf(entry)) {
          if (f === 1 && typeof v !== "number") segment = text(v);
          else if (f === 2 && typeof v === "number") status = v;
        }
        if (segment) message.segments[segment] = STATUS[status] ?? String(status);
      }
    }
  }
  return message;
}

/** How much of each instrument is sent: its last trade only, that with five levels of the book, or first level and greeks. */
export type FeedMode = "ltpc" | "full" | "option_greeks";

/**
 * The feed, kept open: connects again when the socket drops (with the subscriptions it had), and hands every
 * tick to those listening. `address` is asked for a fresh address at each connection.
 */
export class UpstoxFeed {
  /** The last tick of every instrument, merged: a message carries only what changed. */
  readonly last = new Map<string, Tick>();
  readonly segments: Record<string, string> = {};
  private socket: WebSocket | undefined;
  private readonly subscribed = new Map<string, FeedMode>();
  private readonly listeners = new Set<(tick: Tick, live: boolean) => void>();
  private closed = false;
  private attempt = 0;
  private opened: Promise<void> | undefined;
  private watchdog: ReturnType<typeof setInterval> | undefined;
  /** Connections in a row that were replaced for sending nothing: each doubles the silence allowed. */
  private silences = 0;
  /** Messages and ticks read so far, and when the last came. */
  stats = { messages: 0, ticks: 0, lastAt: 0, connections: 0 };

  /**
   * `quietMs` is how long an open socket may send nothing before it is replaced: Upstox's feed can stop
   * sending without closing. The time doubles (up to ten minutes) while the new connections stay silent
   * too, as they do when the market is closed.
   */
  constructor(
    private readonly address: () => Promise<string>,
    private readonly log: (line: string) => void = () => {},
    private readonly quietMs = 30_000,
  ) {}

  on(listener: (tick: Tick, live: boolean) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  /** Connected and, for a first connection, the first prices read. */
  start(): Promise<void> {
    this.opened ??= this.connect();
    return this.opened;
  }
  private async connect(): Promise<void> {
    const socket = new WebSocket(await this.address());
    socket.binaryType = "arraybuffer";
    this.socket = socket;
    await new Promise<void>((resolve, reject) => {
      socket.onopen = () => {
        this.attempt = 0;
        this.stats.connections++;
        this.stats.lastAt = Date.now();
        this.send("sub");
        resolve();
      };
      socket.onerror = () => reject(new Error("the feed's socket could not be opened"));
    });
    socket.onmessage = (event) => {
      if (typeof event.data === "string") return;
      let message: FeedMessage;
      try {
        message = decodeFeed(new Uint8Array(event.data as ArrayBuffer));
      } catch (error) {
        this.log(
          `a message of the feed could not be read (${error instanceof Error ? error.message : error})`,
        );
        return;
      }
      this.stats.messages++;
      this.stats.lastAt = Date.now();
      if (message.type === "live" && message.ticks.length) this.silences = 0;
      Object.assign(this.segments, message.segments);
      for (const tick of message.ticks) {
        const merged = { ...this.last.get(tick.key), ...tick };
        this.last.set(tick.key, merged);
        this.stats.ticks++;
        for (const listener of this.listeners) listener(merged, message.type === "live");
      }
    };
    socket.onclose = () => this.again();
    this.watch();
  }
  /** Replace a socket that is open and has sent nothing for too long. */
  private watch() {
    clearInterval(this.watchdog);
    this.watchdog = setInterval(
      () => {
        const allowed = Math.min(600_000, this.quietMs * 2 ** this.silences);
        const socket = this.socket;
        if (this.closed || !socket || Date.now() - this.stats.lastAt < allowed) return;
        clearInterval(this.watchdog);
        this.silences++;
        this.log(`the feed sent nothing for ${Math.round(allowed / 1000)}s; connecting again`);
        socket.onclose = null;
        socket.onmessage = null;
        try {
          socket.close();
        } catch {
          // Already gone.
        }
        this.connect().catch((error) => {
          this.log(`the feed could not be reached (${error instanceof Error ? error.message : error})`);
          this.again();
        });
      },
      Math.max(10, Math.min(5000, this.quietMs / 4)),
    );
  }
  private again() {
    if (this.closed) return;
    clearInterval(this.watchdog);
    const wait = Math.min(30_000, 1000 * 2 ** this.attempt++);
    this.log(`the feed dropped; connecting again in ${wait / 1000}s`);
    setTimeout(() => {
      if (this.closed) return;
      this.connect().catch((error) => {
        this.log(`the feed could not be reached (${error instanceof Error ? error.message : error})`);
        this.again();
      });
    }, wait);
  }
  private send(method: "sub" | "unsub", keys?: string[], mode?: FeedMode) {
    if (this.socket?.readyState !== WebSocket.OPEN) return;
    const groups = new Map<FeedMode, string[]>();
    if (keys && mode) groups.set(mode, keys);
    else for (const [key, of] of this.subscribed) groups.set(of, [...(groups.get(of) ?? []), key]);
    for (const [of, list] of groups)
      for (let i = 0; i < list.length; i += 500)
        this.socket.send(
          new TextEncoder().encode(
            JSON.stringify({
              guid: `g${Date.now()}${i}`,
              method,
              data: { mode: of, instrumentKeys: list.slice(i, i + 500) },
            }),
          ),
        );
  }
  /** Ask for the ticks of `keys` (Upstox's keys). */
  subscribe(keys: readonly string[], mode: FeedMode = "full") {
    const fresh = keys.filter((key) => this.subscribed.get(key) !== mode);
    for (const key of fresh) this.subscribed.set(key, mode);
    if (fresh.length) this.send("sub", fresh, mode);
  }
  unsubscribe(keys: readonly string[]) {
    const known = keys.filter((key) => this.subscribed.delete(key));
    if (known.length) this.send("unsub", known, "full");
  }
  stop() {
    this.closed = true;
    clearInterval(this.watchdog);
    this.socket?.close();
  }
}
