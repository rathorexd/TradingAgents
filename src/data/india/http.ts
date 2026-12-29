// SPDX-License-Identifier: Apache-2.0
/** Reading the Indian sources: bounded requests, errors as DataErrors, and NSE's cookies. */
import { type DataErrorKind, errorText } from "../../contracts/index.js";
import { DataError } from "../errors.js";

type Fetch = typeof globalThis.fetch;

const TIMEOUT_MS = 25_000;
const HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
  Accept: "*/*",
  "Accept-Language": "en-US,en;q=0.9",
};

function kindOf(status: number): DataErrorKind {
  if (status === 404) return "no_data";
  if (status === 429) return "rate_limited";
  return "unavailable";
}

type Options = { signal?: AbortSignal | undefined; headers?: Record<string, string> };
export type Get = (url: string, options?: Options) => Promise<Response>;

/** A GET that ends in time and throws a DataError naming `source` for anything but a good answer. */
export function getter(source: string, fetchImpl: Fetch = fetch): Get {
  return async (url, { signal, headers } = {}) => {
    const deadline = AbortSignal.timeout(TIMEOUT_MS);
    let response: Response;
    try {
      response = await fetchImpl(url, {
        headers: { ...HEADERS, ...headers },
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      });
    } catch (error) {
      throw new DataError("unavailable", `${source} could not be read (${errorText(error)})`, { source });
    }
    if (!response.ok) {
      throw new DataError(kindOf(response.status), `${source} answered HTTP ${response.status}`, {
        source,
        status: response.status,
      });
    }
    return response;
  };
}

/** Answers kept for a while, so agents working at once do not repeat a request; failures are not kept. */
export class Kept {
  private readonly held = new Map<string, { until: number; value: Promise<unknown> }>();

  get<T>(key: string, ms: number, read: () => Promise<T>): Promise<T> {
    const found = this.held.get(key);
    if (found && found.until > Date.now()) return found.value as Promise<T>;
    const value = read();
    this.held.set(key, { until: Date.now() + ms, value });
    value.catch(() => {
      if (this.held.get(key)?.value === value) this.held.delete(key);
    });
    return value;
  }
}

const SITE = "https://www.nseindia.com";
const MINUTE = 60_000;

/** NSE's website API: it wants the cookies its pages set, renewed when it refuses. */
export class NseClient {
  private cookies: Promise<string> | undefined;
  private readonly kept = new Kept();
  private readonly read: Get;

  constructor(fetchImpl: Fetch = fetch) {
    this.read = getter("NSE", fetchImpl);
  }

  json<T>(path: string, call?: { signal?: AbortSignal }, keepMs = MINUTE): Promise<T> {
    return shared(
      this.kept.get(path, keepMs, async () => {
        const text = await this.api(path);
        try {
          return JSON.parse(text) as T;
        } catch {
          throw new DataError("unavailable", "NSE answered in a form that could not be read", {
            source: "NSE",
          });
        }
      }),
      call?.signal,
    );
  }

  /** A document of NSE's archives (an XBRL filing, a list), which needs no cookies. */
  document(url: string, call?: { signal?: AbortSignal }, keepMs = 60 * MINUTE): Promise<string> {
    archived(url);
    return shared(
      this.kept.get(url, keepMs, async () => (await this.read(url)).text()),
      call?.signal,
    );
  }

  /** The text of a PDF of NSE's archives (an announcement), its first pages. */
  pdf(url: string, call?: { signal?: AbortSignal }, pages = 12): Promise<string> {
    archived(url);
    return shared(
      this.kept.get(`pdf ${url}`, 24 * 60 * MINUTE, async () => {
        const bytes = new Uint8Array(await (await this.read(url)).arrayBuffer());
        try {
          const { extractText, getDocumentProxy } = await import("unpdf");
          const { text } = await extractText(await getDocumentProxy(bytes), { mergePages: false });
          return text.slice(0, pages).join("\n").trim();
        } catch (error) {
          throw new DataError("unavailable", `the document could not be read (${errorText(error)})`, {
            source: "NSE",
          });
        }
      }),
      call?.signal,
    );
  }

  private async api(path: string): Promise<string> {
    for (let attempt = 0; ; attempt++) {
      this.cookies ??= this.prime();
      const current = this.cookies;
      try {
        const answer = await this.read(`${SITE}/api/${path}`, {
          headers: { Referer: `${SITE}/option-chain`, Cookie: await current },
        });
        return await answer.text();
      } catch (error) {
        const refused = error instanceof DataError && [401, 403].includes(error.details.status ?? 0);
        const known = error instanceof DataError && error.kind === "no_data";
        if (!known && this.cookies === current) this.cookies = undefined;
        if (!refused || attempt > 0) throw error;
      }
    }
  }

  private async prime(): Promise<string> {
    const page = await this.read(`${SITE}/option-chain`);
    await page.arrayBuffer();
    return page.headers
      .getSetCookie()
      .map((cookie) => cookie.split(";", 1)[0])
      .join("; ");
  }
}

/** Refuses an address that is not NSE's own: links come from what others filed. */
function archived(url: string): void {
  const { hostname, protocol } = new URL(url);
  if (protocol !== "https:" || !/(^|\.)nseindia\.(com|in)$/.test(hostname))
    throw new DataError("unavailable", `NSE linked a document on another site (${hostname})`, {
      source: "NSE",
    });
}

/** A shared answer, left early by a caller that is cancelled (the others still get it). */
function shared<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}
