// Keeps RPC calls under a provider's per-second limit (free plans answer bursts with 429).
type FetchFn = typeof fetch;

/** A fetch that sends at most `rps` requests per second, and retries "too many requests per second" a few times. */
export function throttledFetch(rps: number, base: FetchFn = fetch, sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))): FetchFn {
  const gap = 1000 / Math.max(0.1, rps);
  let next = 0;
  const slot = async () => {
    const now = Date.now();
    const at = Math.max(now, next);
    next = at + gap;
    if (at > now) await sleep(at - now);
  };
  return (async (input: any, init?: any) => {
    for (let attempt = 0; ; attempt++) {
      await slot();
      const res = await base(input, init);
      if (res.status !== 429 || attempt >= 3) return res;
      const body = await res.clone().text().catch(() => "");
      if (/max usage|monthly|quota/i.test(body)) return res; // plan used up: retrying will not help
      await sleep(1000 * 2 ** attempt);
    }
  }) as FetchFn;
}
