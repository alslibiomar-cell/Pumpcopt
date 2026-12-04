import { test } from "node:test";
import assert from "node:assert/strict";
import { throttledFetch } from "../src/throttle.ts";

test("RPC throttle: spaces calls, retries per-second 429, not 'max usage'", async () => {
  const times: number[] = []; let n = 0;
  const f = throttledFetch(10, (async () => { times.push(Date.now()); n++; return new Response("ok"); }) as any);
  await Promise.all([1, 2, 3, 4].map(() => f("x")));
  assert.ok(times[3] - times[0] >= 280, `spacing ${times[3] - times[0]}`);
  let calls = 0;
  const g = throttledFetch(100, (async () => (++calls < 3 ? new Response("compute units per second", { status: 429 }) : new Response("ok"))) as any, async () => {});
  assert.equal((await g("x")).status, 200); assert.equal(calls, 3);
  let c2 = 0;
  const h = throttledFetch(100, (async () => { c2++; return new Response("max usage reached", { status: 429 }); }) as any, async () => {});
  assert.equal((await h("x")).status, 429); assert.equal(c2, 1);
});
