// A stand-in for Base and for a wallet, so ../page.test.mjs can put the real page
// through things that are hard to arrange for real: a wallet that forgets to
// answer, a transaction that lands under another hash, a price that moves while
// someone is reading. The world below follows Morpho's rules for the calls the
// app makes. ../fork.test.mjs checks the same calls against the real contracts.
import http from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as p from "../webapp/pool.js";

const APP = fileURLToPath(new URL("../webapp/", import.meta.url));
const cfg0 = JSON.parse(readFileSync(path.join(APP, "markets.json")));

export const chromePath = [
  process.env.CHROME,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
].find((f) => f && existsSync(f));
export const cfg = p.loadConfig(cfg0);
export const ME = "0x1111111111111111111111111111111111111111";
const low = (a) => a.toLowerCase();
const w = (v) => BigInt(v).toString(16).padStart(64, "0");
const revert = (text) => {
  const h = Buffer.from(text).toString("hex");
  return Object.assign(new Error("execution reverted: " + text), { revert: "0x08c379a0" + w(32) + w(text.length) + h.padEnd(Math.ceil(h.length / 64) * 64, "0") });
};

// Methods use `this`, so a clone used for a rehearsal never touches the original.
const methods = {
  price(key) { return key === "BTC" ? BigInt(Math.round(1e14 / this.btc)) * 10n ** 24n : BigInt(Math.round((key === "EURC" ? this.eur : this.btc) * 1e4)) * 10n ** 30n; },
  position(key, who) { return (this.pos[key + low(who)] ??= { supplyShares: 0n, borrowShares: 0n, collateral: 0n }); },
  balance(token, who) { return this.bal[low(token) + low(who)] ?? 0n; },
  allowance(token, who) { return this.allow[low(token) + low(who)] ?? 0n; },
  debt(key, who = ME) { const m = this.markets[key]; return p.toAssetsUp(this.position(key, who).borrowShares, m.borrow, m.borrowShares); },
  ltv(key, who = ME) { return p.loanToValue(this.debt(key, who), this.position(key, who).collateral, this.price(key)); },
};

export function world({ btc = 48_600, eur = 45_400 } = {}) {
  const s = {
    btc, eur, time: 1_798_000_000, block: 1000, receipts: {}, waiting: {}, sent: [],
    queued: 0, mined: [], // this account's transactions: how many have a nonce, and the block each one landed in
    blockReads: false, // endpoints refuse anything about a position
    pick: null, // answer some reads from an older world, as a lagging node would
    onSend: null, // something else happens just before a transaction lands
    markets: Object.fromEntries(cfg.markets.map((m) => [m.key, { supply: m.key === "BTC" ? 1000n : 10n ** 15n, borrow: m.key === "BTC" ? 0n : 8n * 10n ** 14n }])),
    pos: {}, bal: {}, allow: {},
    eth: 10n ** 16n, // for network fees
  };
  for (const m of Object.values(s.markets)) Object.assign(m, { supplyShares: m.supply * 1_000_000n, borrowShares: m.borrow * 1_000_000n, lastUpdate: BigInt(s.time), fee: 0n });
  return Object.assign(s, methods);
}

export const clone = (s) => ({ ...s, markets: structuredClone(s.markets), pos: structuredClone(s.pos), bal: { ...s.bal }, allow: { ...s.allow } });

// Applies one transaction to the world with Morpho's rules. Throws a revert.
export function execute(s, from, to, data) {
  const sel = data.slice(0, 10), a = p.words("0x" + data.slice(10));
  const f = low(from);
  if (sel === "0x095ea7b3") { s.allow[low(to) + f] = a[1]; return; }
  const loan = "0x" + a[0].toString(16).padStart(40, "0"), coll = "0x" + a[1].toString(16).padStart(40, "0");
  const m = cfg.markets.find((m) => low(m.loanToken.address) === loan && low(m.collateralToken.address) === coll);
  const st = s.markets[m.key], pos = s.position(m.key, from);
  const pull = (token, amt) => {
    if ((s.bal[low(token) + f] ?? 0n) < amt || (s.allow[low(token) + f] ?? 0n) < amt) throw revert("transferFrom reverted");
    s.bal[low(token) + f] -= amt; s.allow[low(token) + f] -= amt;
  };
  const push = (token, amt) => { s.bal[low(token) + f] = (s.bal[low(token) + f] ?? 0n) + amt; };
  const healthy = () => {
    const max = ((pos.collateral * s.price(m.key)) / 10n ** 36n * BigInt(m.lltv)) / p.WAD;
    if (pos.borrowShares > 0n && p.toAssetsUp(pos.borrowShares, st.borrow, st.borrowShares) > max) throw revert("insufficient collateral");
  };
  switch (sel) {
    case "0x238d6579": pull(coll, a[5]); pos.collateral += a[5]; return;
    case "0x50d8cd4b": {
      const sh = ((a[5] * (st.borrowShares + 1_000_000n)) + st.borrow) / (st.borrow + 1n);
      pos.borrowShares += sh; st.borrowShares += sh; st.borrow += a[5]; healthy();
      if (st.borrow > st.supply) throw revert("insufficient liquidity");
      push(loan, a[5]); return;
    }
    case "0x8720316d": if (pos.collateral < a[5]) throw revert("arithmetic underflow"); pos.collateral -= a[5]; healthy(); push(coll, a[5]); return;
    case "0xa99aad89": {
      const sh = p.toSharesDown(a[5], st.supply, st.supplyShares);
      pull(loan, a[5]); pos.supplyShares += sh; st.supplyShares += sh; st.supply += a[5]; return;
    }
    case "0x20b76e81": {
      const sh = a[6] || p.toSharesDown(a[5], st.borrow, st.borrowShares), amt = a[5] || p.toAssetsUp(a[6], st.borrow, st.borrowShares);
      if (sh > pos.borrowShares) throw revert("arithmetic underflow");
      pull(loan, amt); pos.borrowShares -= sh; st.borrowShares -= sh; st.borrow -= amt; return;
    }
  }
  throw revert("unknown call " + sel);
}
const NAMES = { "0x095ea7b3": "approve", "0x238d6579": "supplyCollateral", "0x50d8cd4b": "borrow", "0x8720316d": "withdrawCollateral", "0x20b76e81": "repay", "0xa99aad89": "lend" };
export const describe = (t) => { const a = p.words("0x" + t.data.slice(10)); return NAMES[t.data.slice(0, 10)] + " " + (t.data.startsWith("0x095ea7b3") ? a[1] : a[5]); };

function answer(s, to, data) {
  const sel = data.slice(0, 10), t = low(to);
  if (sel === "0x0f28c97d") return w(s.time);
  if (sel === "0x42cbb15c") return w(s.block);
  if (sel === "0x4d2301cc") return w(s.eth);
  if (sel === "0xa035b1fe") return w(s.price(cfg.markets.find((m) => low(m.oracle) === t).key));
  if (sel === "0x8c00bf6b" || sel === "0x01977b57") return w(1_520_000_000n); // about 4.9% a year
  if (sel === "0x5c60e39a") { const m = s.markets[cfg.markets.find((m) => m.id === "0x" + data.slice(10, 74)).key]; return [m.supply, m.supplyShares, m.borrow, m.borrowShares, m.lastUpdate, m.fee].map(w).join(""); }
  if (sel === "0x93c52062") { const m = cfg.markets.find((m) => m.id === "0x" + data.slice(10, 74)); const o = s.position(m.key, "0x" + data.slice(98)); return [o.supplyShares, o.borrowShares, o.collateral].map(w).join(""); }
  if (sel === "0x70a08231") return w(s.balance(to, "0x" + data.slice(34)));
  if (sel === "0xdd62ed3e") return w(s.allowance(to, "0x" + data.slice(34, 74)));
  throw new Error("unmocked read " + sel);
}
function multicall(s, data) {
  const b = data.slice(10), at = (i) => Number(BigInt("0x" + b.slice(i * 2, i * 2 + 64)));
  const n = at(32), out = [];
  for (let i = 0; i < n; i++) {
    const t = 64 + at(64 + i * 32), to = "0x" + b.slice(t * 2 + 24, t * 2 + 64), q = t + at(t + 64), len = at(q);
    out.push(answer(s, to, "0x" + b.slice((q + 32) * 2, (q + 32 + len) * 2)));
  }
  let off = n * 32; const heads = [], tuples = [];
  for (const o of out) { heads.push(w(off)); const tup = w(1) + w(64) + w(o.length / 2) + o; tuples.push(tup); off += tup.length / 2; }
  return "0x" + w(32) + w(n) + heads.join("") + tuples.join("");
}

export async function serve(s) {
  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    res.setHeader("access-control-allow-origin", "*"); res.setHeader("access-control-allow-headers", "content-type");
    if (req.method === "OPTIONS") return res.end();
    if (req.method === "POST") {
      let body = ""; for await (const c of req) body += c;
      const { method, params, id } = JSON.parse(body);
      const send = (o) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ jsonrpc: "2.0", id, ...o })); };
      if (url.pathname === "/wallet") {
        const nonce = s.queued, hash = "0x" + w((nonce + 1) * 7919 + s.sent.length);
        const mode = params.mode ?? "ok";
        s.sent.push({ to: params.to, data: params.data, mode });
        // Lands it in the next block. `works` is whether the contract accepts it.
        const land = (works = true, known = true) => {
          s.mined.push(++s.block);
          delete s.waiting[hash];
          if (works) execute(s, ME, params.to, params.data);
          if (known) s.receipts[hash] = { status: works || mode === "inner-revert" ? "0x1" : "0x0", blockNumber: "0x" + s.block.toString(16) };
        };
        s.queued++;
        s.onSend?.(params);
        if (mode === "lost") { s.waiting[hash] = { nonce: "0x" + nonce.toString(16), blockNumber: null }; s.late = land; }
        else if (mode === "error-unsent") { s.queued--; s.late = () => (s.queued++, land()); }
        else land(mode !== "inner-revert" && mode !== "reverts", mode !== "other-hash");
        // Cancelled in the wallet: its place in the queue goes to something else.
        s.replace = () => { s.mined.push(++s.block); delete s.waiting[hash]; };
        return send({ result: hash });
      }
      if (method === "eth_getTransactionReceipt") return send({ result: s.receipts[params[0]] ?? null });
      if (method === "eth_getTransactionByHash") return send({ result: s.waiting[params[0]] ?? null });
      if (method === "eth_getTransactionCount") {
        // Counted as of the block asked about, as Base does: the app depends on it.
        const at = params[1] === "latest" ? s.block : Number(params[1]);
        return send({ result: "0x" + (params[1] === "pending" ? s.queued : s.mined.filter((block) => block <= at).length).toString(16) });
      }
      if (method === "eth_call") {
        const { to, data, from } = params[0];
        if (low(to) === low(cfg.multicall)) {
          const mine = data.includes("93c52062"); // a read that asks about somebody's position
          if (mine && s.blockReads) { res.statusCode = 429; return res.end("{}"); }
          return send({ result: multicall((mine && s.pick?.(data)) || s, data) });
        }
        try { execute(clone(s), from, to, data); return send({ result: "0x" }); }
        catch (e) { if (!e.revert) throw e; return send({ error: { code: 3, message: e.message, data: e.revert } }); }
      }
      return send({ error: { message: "unmocked " + method } });
    }
    let file = url.pathname === "/" ? "/index.html" : path.extname(url.pathname) ? url.pathname : url.pathname + ".html";
    res.setHeader("content-security-policy", "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    if (s.missing === file) return req.socket.destroy(); // a file that never arrives
    if (file === "/markets.json") { res.setHeader("content-type", "application/json"); return res.end(JSON.stringify({ ...cfg0, rpc: [`http://127.0.0.1:${srv.address().port}/rpc`] })); }
    const full = path.join(APP, path.normalize(file));
    if (!existsSync(full)) { res.statusCode = 404; return res.end(); }
    res.setHeader("content-type", { ".js": "text/javascript", ".html": "text/html", ".css": "text/css", ".svg": "image/svg+xml" }[path.extname(full)] ?? "application/octet-stream");
    res.end(readFileSync(full));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  return srv;
}

// The page side: a wallet that announces itself and does what the test says.
const WALLET = (speed) => `(() => {
  const realTimeout = window.setTimeout.bind(window);
  window.setTimeout = (f, ms, ...a) => realTimeout(f, (ms || 0) / ${speed}, ...a);
  const realNow = Date.now.bind(Date), began = realNow();
  // Waiting is sped up more than the clock, because requests still take real time.
  Date.now = () => began + (realNow() - began) * ${speed / 5};
  window.prompts = []; window.auto = null; window.violations = []; document.addEventListener("securitypolicyviolation", (e) => window.violations.push(e.violatedDirective + " " + e.blockedURI));
  const listeners = {};
  const provider = {
    on: (e, f) => (listeners[e] ??= []).push(f),
    emit: (e, v) => (listeners[e] || []).forEach((f) => f(v)),
    async request({ method, params }) {
      if (method === "eth_requestAccounts" || method === "eth_accounts") return [window.account ?? "${ME}"];
      if (method === "eth_chainId") return "0x2105";
      if (method === "eth_sendTransaction") {
        const tx = params[0];
        const mode = window.auto ? (typeof window.auto === "function" ? window.auto(tx) : window.auto)
          : await new Promise((resolve) => window.prompts.push({ tx, resolve }));
        if (mode === "reject") throw Object.assign(new Error("User rejected"), { code: 4001 });
        if (mode === "silent") return new Promise(() => {});
        const r = await (await fetch((window.mockAt || "") + "/wallet", { method: "POST", body: JSON.stringify({ id: 1, params: { to: tx.to, data: tx.data, mode } }) })).json();
        if (mode.startsWith("error")) throw new Error("Something went wrong"); // and it won't say whether it sent
        return r.result;
      }
      return null;
    },
  };
  window.mockProvider = provider;
  const info = { uuid: "u1", name: "Mock", rdns: "mock.wallet", icon: "" };
  const announce = () => window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: Object.freeze({ info, provider }) }));
  window.addEventListener("eip6963:requestProvider", announce);
})()`;

export async function browser() {
  const dir = mkdtempSync(path.join(tmpdir(), "interest-page-"));
  const chrome = spawn(chromePath, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${dir}`, "--no-first-run", "--disable-background-networking", "--disable-sync", "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
  const port = await new Promise((resolve, reject) => {
    let err = "";
    const late = setTimeout(() => reject(new Error("chrome didn't start: " + err)), 15000);
    chrome.stderr.on("data", (d) => { err += d; const m = err.match(/ws:\/\/127\.0\.0\.1:(\d+)/); if (m) { clearTimeout(late); resolve(m[1]); } });
  });
  return {
    async page(url, { speed = 100, hash = "", wallet = true, phone = false } = {}) {
      const t = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" })).json();
      const ws = new WebSocket(t.webSocketDebuggerUrl);
      await new Promise((r) => (ws.onopen = r));
      let id = 0; const pending = new Map(); const logs = [];
      ws.onmessage = ({ data }) => { const m = JSON.parse(data); if (m.id) { const { resolve, reject } = pending.get(m.id); pending.delete(m.id); m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result); } else if (m.method === "Runtime.exceptionThrown") logs.push(m.params.exceptionDetails.exception?.description); };
      const cmd = (method, params = {}) => new Promise((resolve, reject) => { pending.set(++id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })); });
      await cmd("Runtime.enable"); await cmd("Page.enable");
      if (wallet) await cmd("Page.addScriptToEvaluateOnNewDocument", { source: WALLET(speed) });
      if (phone) await cmd("Emulation.setUserAgentOverride", { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148" });
      await cmd("Page.navigate", { url: url + hash });
      const ev = async (expression) => { const r = await cmd("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text); return r.result.value; };
      const until = async (expression, ms = 10000) => { const end = Date.now() + ms; for (;;) { const v = await ev(expression).catch(() => false); if (v) return v; if (Date.now() > end) throw new Error("timed out waiting for: " + expression); await new Promise((r) => setTimeout(r, 25)); } };
      const type = (sel, v) => ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); e.value = ${JSON.stringify(v)}; e.dispatchEvent(new Event("input", { bubbles: true })); e.dispatchEvent(new Event("change", { bubbles: true })); })()`);
      const click = (sel) => ev(`document.querySelector(${JSON.stringify(sel)}).click()`);
      const text = (sel) => ev(`document.querySelector(${JSON.stringify(sel)}).textContent`);
      return { cmd, ev, until, type, click, text, logs, close: () => ws.close() };
    },
    async kill() {
      const gone = new Promise((r) => chrome.once("exit", r));
      chrome.kill();
      await gone;
      for (let i = 0; i < 20; i++) { // its helpers write for a moment after it has gone
        try { return rmSync(dir, { recursive: true, force: true }); } catch { await new Promise((r) => setTimeout(r, 100)); }
      }
    },
  };
}
