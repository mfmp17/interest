// Reading Base: which endpoint to ask, and whether its answer can be used.

import * as p from "./pool.js";

export const pause = (ms) => new Promise((done) => setTimeout(done, ms));

export function reader(cfg) {
  let endpoint = 0; // the last one that answered

  async function rpc(method, params) {
    let cause;
    for (let i = 0; i < cfg.rpc.length; i++) {
      const n = (endpoint + i) % cfg.rpc.length;
      try {
        const response = await fetch(cfg.rpc[n], {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
          signal: AbortSignal.timeout(8000),
        });
        const { result, error } = await response.json();
        if (error) {
          // A contract refusing is an answer. Anything else is this endpoint's trouble.
          const data = typeof error.data === "string" ? error.data : error.data?.data;
          const refused = Boolean(data) || /revert/i.test(error.message);
          throw Object.assign(new Error(error.message), { refused, data });
        }
        endpoint = n;
        return result;
      } catch (error) {
        if (error.refused) throw error;
        cause = error;
      }
    }
    throw new Error("Couldn’t reach Base. Check your connection.", { cause });
  }

  async function readSome(calls) {
    const out = p.decodeMulticall(await rpc("eth_call", [{ to: cfg.multicall, data: p.encodeMulticall(calls) }, "latest"]));
    if (out.length !== calls.length) throw new Error("Base sent an incomplete reply.");
    return out.map((r) => (r.ok ? r.data : null));
  }

  async function readAll(calls) {
    const out = await readSome(calls);
    if (out.includes(null)) throw new Error("Base sent an incomplete reply.");
    return out;
  }

  let newest = 0; // the latest block any answer has come from

  /** An endpoint is several machines, some a little behind. This asks again until the answer isn't older than one already seen. */
  async function noOlder(read) {
    for (let i = 0; i < 12; i++) {
      const answer = await read();
      if (answer.block >= newest) {
        newest = answer.block;
        return answer;
      }
      await pause(400);
    }
    throw new Error("Base’s endpoints are out of step with each other. Try again in a moment.");
  }

  const marketReads = (m) => [
    { to: cfg.morpho, data: p.read.market(m) },
    { to: m.oracle, data: p.read.price() },
    { to: m.irm, data: p.read.target(m) },
  ];

  function decodeReads(market, price, target) {
    if (BigInt(price) === 0n) throw new Error("The price feed isn’t answering.");
    return { raw: p.decodeMarket(market), price: BigInt(price), target: BigInt(target) };
  }

  /** Every market as of now, for reading only. `also` is anything else to read in the same block. */
  async function books(also = []) {
    const n = cfg.markets.length * 3;
    const [stamp, ...replies] = await readSome([{ to: cfg.multicall, data: p.read.timestamp() }, ...cfg.markets.flatMap(marketReads), ...also]);
    const rest = replies.slice(n);
    // A price feed can die. That pool is left out, and the others go on.
    const alive = cfg.markets.map((m, i) => ({ m, reads: replies.slice(i * 3, i * 3 + 3) })).filter(({ reads: [market, price, target] }) => market && target && price && BigInt(price) !== 0n);
    if (!stamp || rest.includes(null) || alive.length === 0) throw new Error("Base sent an incomplete reply.");
    const now = Number(BigInt(stamp));
    const found = alive.map(({ reads }) => decodeReads(...reads));
    const rates = await readAll(alive.map(({ m }, i) => ({ to: m.irm, data: p.read.rate(m, found[i].raw) })));
    const books = Object.fromEntries(alive.map(({ m }, i) => [m.key, p.book(m, found[i].raw, BigInt(rates[i]), found[i].target, found[i].price, now)]));
    return { now, books, rest };
  }

  return { rpc, readAll, noOlder, marketReads, decodeReads, books };
}
