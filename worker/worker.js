// Faucet worker — 42 Chain (mainnet) + QL1, one worker for both chains.
//
// Gives a small amount of a token to addresses that hold less than one
// claim amount, as gas relief:
//   - 42 Chain (EVM 421018): [42] (native), default claim 0.05 [42]
//   - 42 Chain (EVM 421018): ZAP (ERC-20),  default claim 1 ZAP
//   - QL1      (EVM 766):    QOM (native),  default claim 10,000,000 QOM
//
// Private keys are read ONLY from Worker secrets, one per chain:
//   FAUCET_PRIVATE_KEY_42    for 42 Chain (both [42] and ZAP claims)
//   FAUCET_PRIVATE_KEY_QL1   for QL1
// A chain whose secret is not set answers "not_ready" for that chain
// only; the other chain keeps working. No key is ever stored in this
// code, in the repository, or in logs, and no key is generated here.
//
// Bindings / variables:
//   FAUCET_KV           (KV namespace binding, required: rate limits)
//   CLAIM_AMOUNT_42     (plain variable, optional, default "0.05")
//   CLAIM_AMOUNT_ZAP    (plain variable, optional, default "1")
//   CLAIM_AMOUNT_QOM    (plain variable, optional, default "10000000")
//   TURNSTILE_SECRET    (secret, optional: enables Turnstile checks)
//
// Abuse limits, applied independently per (chain x token) pair (KV
// keys are namespaced "<chain>:<token>:..."):
//   - same address: 1 claim per 7 days
//   - same IP:      1 claim per 24 hours
//   - recipient must hold less than one claim amount of that token
//     ([42] and QOM only — ZAP has NO balance gate: existing ZAP
//     holders may claim too)
//   - global cap:   100 claims per day (UTC) per (chain x token)
//   - distribution pauses when the faucet's balance of that token
//     drops below 1 claim amount
//
// Cap enforcement uses pre-send reservations (see handleClaim): just
// before broadcasting, a claim writes reservation keys ("rsv:addr:",
// "rsv:ip:", one "rsvday:<date>:<address>" key) that the cap checks
// also read, so a second claim racing the same address / IP / daily
// slot is rejected while the first is still in flight instead of
// passing the same read-only checks. A reservation is released when
// the send fails, deleted once the claim is recorded, and expires on
// its own (RESERVATION_TTL_SEC) if the worker dies mid-send. KV has
// no compare-and-swap and is eventually consistent, so this is not a
// hard atomic guarantee: it shrinks the race window from the whole
// check-then-send duration (seconds) to the reservation write's
// propagation; same-region traffic — the normal case — sees the
// reservation immediately.
//
// Claim history, in the same KV under the same namespace (no key
// collisions with the limit keys): every successful claim stores one
// record at "<chain>:<token>:claim:<zero-padded ts>:<txHash>" and
// bumps the cumulative counter at "<chain>:<token>:total". GET /claims
// lists the newest records (prefix scan, newest first) plus the total.

import { ethers } from "ethers";

// ZAP on 42 Chain (ERC-20, 18 decimals).
const ZAP_CONTRACT = "0x89195Ca5C954b6f99b78f4A2Aa5435A75Dc5B256";

const ERC20_IFACE = new ethers.Interface([
  "function balanceOf(address) view returns (uint256)",
  "function transfer(address, uint256) returns (bool)",
]);

const CHAINS = {
  "42": {
    id: "42",
    chainId: 421018,
    rpcs: [
      "https://evm-rpc.infinitepanda.xyz",
      "https://evm-rpc-infinite.mschihuahua.org",
    ],
    explorerTx: "https://scan.infinitedrive.xyz/tx/",
    explorerAddr: "https://scan.infinitedrive.xyz/address/",
    keyEnv: "FAUCET_PRIVATE_KEY_42",
    tokens: {
      native: {
        id: "native",
        symbol: "42",
        contract: null,
        amountEnv: "CLAIM_AMOUNT_42",
        defaultAmount: "0.05",
      },
      zap: {
        id: "zap",
        symbol: "ZAP",
        contract: ZAP_CONTRACT,
        amountEnv: "CLAIM_AMOUNT_ZAP",
        defaultAmount: "1",
        noGate: true,
      },
    },
  },
  ql1: {
    id: "ql1",
    chainId: 766,
    rpcs: ["https://evm-rpc-ql1.mschihuahua.org"],
    explorerTx: "https://scan.qom.network/tx/",
    explorerAddr: "https://scan.qom.network/address/",
    keyEnv: "FAUCET_PRIVATE_KEY_QL1",
    tokens: {
      native: {
        id: "native",
        symbol: "QOM",
        contract: null,
        amountEnv: "CLAIM_AMOUNT_QOM",
        defaultAmount: "10000000",
      },
    },
  },
};

const NATIVE_GAS_LIMIT = 21000n;
const ERC20_GAS_FALLBACK = 65000n;
const LOW_BALANCE_CLAIMS = 1n;
const ADDRESS_COOLDOWN_SEC = 7 * 24 * 3600;
const IP_COOLDOWN_SEC = 24 * 3600;
const DAILY_LIMIT = 100;
const DAY_KEY_TTL_SEC = 2 * 24 * 3600;
// Pre-send reservation lifetime: long enough to cover the RPC checks
// plus the broadcast (seconds), short enough that a reservation left
// behind by a dead worker stops blocking within minutes.
const RESERVATION_TTL_SEC = 180;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", ...CORS },
  });
}

function chainOf(v) {
  return CHAINS[String(v || "42").toLowerCase()] || null;
}

// Default is the chain's native token ("native"); an unknown token id
// for the chain returns null so the caller can reject it. On QL1 the
// native token may also be named "qom".
function tokenOf(cfg, v) {
  let id = String(v || "native").toLowerCase();
  if (cfg.id === "ql1" && id === "qom") id = "native";
  return cfg.tokens[id] || null;
}

// Decimal string for a wei value ("0.0500" -> "0.05", "10000000.0" -> "10000000").
function fmt(wei) {
  const s = ethers.formatEther(wei);
  if (!s.includes(".")) return s;
  const [int, fracRaw] = s.split(".");
  const frac = fracRaw.replace(/0+$/, "");
  return frac ? int + "." + frac : int;
}

function claimAmountWei(env, tok) {
  const raw = String(env[tok.amountEnv] || tok.defaultAmount).trim();
  try {
    const v = ethers.parseEther(raw);
    if (v > 0n) return v;
  } catch (e) { /* fall through to default */ }
  return ethers.parseEther(tok.defaultAmount);
}

function getWallet(env, cfg) {
  const key = String(env[cfg.keyEnv] || "").trim();
  if (!key) return null;
  try {
    return new ethers.Wallet(key.startsWith("0x") ? key : "0x" + key);
  } catch (e) {
    return null;
  }
}

// JSON-RPC with failover across the chain's endpoints, in order.
async function rpc(cfg, method, params) {
  let lastErr = null;
  for (const url of cfg.rpcs) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      const data = await res.json();
      if (data.error) throw new Error(data.error.message || "rpc error");
      return data.result;
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error("all RPC endpoints failed");
}

async function getNativeBalance(cfg, address) {
  return BigInt(await rpc(cfg, "eth_getBalance", [address, "latest"]));
}

// Balance of the given token: native balance for "native", ERC-20
// balanceOf for contract tokens.
async function getTokenBalance(cfg, tok, address) {
  if (!tok.contract) return getNativeBalance(cfg, address);
  const data = ERC20_IFACE.encodeFunctionData("balanceOf", [address]);
  const out = await rpc(cfg, "eth_call", [{ to: tok.contract, data }, "latest"]);
  return BigInt(out);
}

// Gas limit for an ERC-20 transfer: estimated on-chain, with a fixed
// fallback if the estimate call fails.
async function estimateErc20Gas(cfg, tok, from, to, amount) {
  try {
    const data = ERC20_IFACE.encodeFunctionData("transfer", [to, amount]);
    const est = await rpc(cfg, "eth_estimateGas", [
      { from, to: tok.contract, data },
    ]);
    const v = BigInt(est);
    if (v > 0n) return v;
  } catch (e) { /* fall through to the fallback */ }
  return ERC20_GAS_FALLBACK;
}

// Sign and broadcast one transaction; one retry on a stale nonce, in
// case two sends raced. Throws when the broadcast fails.
async function sendSigned(cfg, wallet, txBase, gasLimit, gasPrice) {
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const nonce = Number(
        await rpc(cfg, "eth_getTransactionCount", [wallet.address, "pending"])
      );
      const signed = await wallet.signTransaction({
        ...txBase,
        gasLimit: Number(gasLimit),
        gasPrice,
        nonce,
        chainId: cfg.chainId,
      });
      return await rpc(cfg, "eth_sendRawTransaction", [signed]);
    } catch (e) {
      lastErr = e;
      if (attempt === 0 && /nonce/i.test(String(e && e.message))) continue;
      break;
    }
  }
  throw lastErr || new Error("send failed");
}

async function handleStatus(env, cfg, tok) {
  const amount = claimAmountWei(env, tok);
  const base = {
    chain: cfg.id,
    token: tok.id,
    symbol: tok.symbol,
    claimAmount: fmt(amount),
  };
  const wallet = getWallet(env, cfg);
  if (!wallet) return json({ ready: false, reason: "not_ready", ...base });
  let balance;
  try {
    balance = await getTokenBalance(cfg, tok, wallet.address);
  } catch (e) {
    return json({ ready: false, reason: "rpc_error", faucetAddress: wallet.address, ...base });
  }
  // One claim consumes exactly one claim amount of the token.
  const claimsLeft = amount > 0n ? balance / amount : 0n;
  const ready = balance >= amount * LOW_BALANCE_CLAIMS;
  return json({
    ready,
    reason: ready ? null : "faucet_low",
    faucetAddress: wallet.address,
    balance: fmt(balance),
    claimsLeft: claimsLeft > 1000000n ? 1000000 : Number(claimsLeft),
    ...base,
  });
}

// Browser origins allowed to POST /claim. Browsers always send an
// Origin header on POST, so a claim driven from any other website
// (e.g. a page auto-submitting in a visitor's browser to drain the
// faucet to the site owner's address, burning the visitor's IP
// cooldown) is rejected. Requests with no Origin header (curl, API
// clients) are unaffected.
const CLAIM_ALLOWED_ORIGINS = new Set([
  "https://ql1-infinite42-guppy-histoire.github.io",
  "https://faucet.qql1.com",
]);

async function handleClaim(request, env) {
  const origin = request.headers.get("Origin");
  if (origin && !CLAIM_ALLOWED_ORIGINS.has(origin)) {
    return json({ ok: false, code: "bad_origin" }, 403);
  }
  let body;
  try {
    body = await request.json();
  } catch (e) {
    return json({ ok: false, code: "bad_request" }, 400);
  }
  const cfg = chainOf(body.chain);
  if (!cfg) return json({ ok: false, code: "bad_chain" }, 400);
  const tok = tokenOf(cfg, body.token);
  if (!tok) return json({ ok: false, code: "bad_token", chain: cfg.id }, 400);
  const meta = { chain: cfg.id, token: tok.id, symbol: tok.symbol };

  const wallet = getWallet(env, cfg);
  if (!wallet) return json({ ok: false, code: "not_ready", ...meta }, 503);
  const kv = env.FAUCET_KV;
  if (!kv) return json({ ok: false, code: "misconfigured", ...meta }, 500);

  let address;
  try {
    address = ethers.getAddress(String(body.address || "").trim());
  } catch (e) {
    return json({ ok: false, code: "invalid_address", ...meta }, 400);
  }

  const ip = request.headers.get("CF-Connecting-IP") || "unknown";

  // Optional Turnstile check: only when the secret is configured.
  if (env.TURNSTILE_SECRET) {
    try {
      const form = new FormData();
      form.append("secret", env.TURNSTILE_SECRET);
      form.append("response", String(body.turnstileToken || ""));
      if (ip !== "unknown") form.append("remoteip", ip);
      const res = await fetch(
        "https://challenges.cloudflare.com/turnstile/v0/siteverify",
        { method: "POST", body: form }
      );
      const data = await res.json();
      if (!data.success) return json({ ok: false, code: "turnstile_failed", ...meta }, 403);
    } catch (e) {
      return json({ ok: false, code: "turnstile_failed", ...meta }, 403);
    }
  }

  const now = Math.floor(Date.now() / 1000);
  const ns = cfg.id + ":" + tok.id + ":";

  const addrLower = address.toLowerCase();

  // Same address: 1 claim per 7 days (per chain x token).
  const addrKey = ns + "addr:" + addrLower;
  const prevAddr = await kv.get(addrKey);
  if (prevAddr) {
    const nextAt = Number(prevAddr) + ADDRESS_COOLDOWN_SEC;
    if (now < nextAt) {
      return json({ ok: false, code: "address_cooldown", retryAfterSec: nextAt - now, ...meta }, 429);
    }
  }

  // Same IP: 1 claim per 24 hours (per chain x token).
  const ipKey = ns + "ip:" + ip;
  const prevIp = await kv.get(ipKey);
  if (prevIp) {
    const nextAt = Number(prevIp) + IP_COOLDOWN_SEC;
    if (now < nextAt) {
      return json({ ok: false, code: "ip_cooldown", retryAfterSec: nextAt - now, ...meta }, 429);
    }
  }

  // In-flight reservations: a claim that has reserved its slots but
  // not finished broadcasting yet blocks the same address / IP like a
  // recorded claim, and counts toward the daily cap. Reservation
  // values are their expiry unix time (for retryAfterSec).
  const dayStr = new Date().toISOString().slice(0, 10);
  const rsvAddrKey = ns + "rsv:addr:" + addrLower;
  const rsvIpKey = ns + "rsv:ip:" + ip;
  const rsvDayPrefix = ns + "rsvday:" + dayStr + ":";
  const rsvDayKey = rsvDayPrefix + addrLower;
  const rsvAddr = await kv.get(rsvAddrKey);
  if (rsvAddr) {
    return json({ ok: false, code: "address_cooldown", retryAfterSec: Math.max(1, Number(rsvAddr) - now), ...meta }, 429);
  }
  if (ip !== "unknown") {
    const rsvIp = await kv.get(rsvIpKey);
    if (rsvIp) {
      return json({ ok: false, code: "ip_cooldown", retryAfterSec: Math.max(1, Number(rsvIp) - now), ...meta }, 429);
    }
  }

  // Global daily cap (UTC day, per chain x token): recorded claims
  // plus the claims currently holding a reservation.
  const dayKey = ns + "day:" + dayStr;
  const dayCount = Number((await kv.get(dayKey)) || 0);
  const rsvDayCount = (await kv.list({ prefix: rsvDayPrefix, limit: 1000 })).keys.length;
  if (dayCount + rsvDayCount >= DAILY_LIMIT) {
    return json({ ok: false, code: "daily_limit", ...meta }, 429);
  }

  const amount = claimAmountWei(env, tok);

  let faucetTokenBalance, gasPrice, gasLimit;
  try {
    // Balance gate ([42] / QOM only): an address already holding at
    // least one claim amount of the token does not need gas relief.
    // ZAP has no gate — existing holders may claim. Only the target
    // token's balance is ever checked.
    if (!tok.noGate) {
      const recipientBalance = await getTokenBalance(cfg, tok, address);
      if (recipientBalance >= amount) {
        return json({ ok: false, code: "balance_too_high", balance: fmt(recipientBalance), ...meta }, 400);
      }
    }
    faucetTokenBalance = await getTokenBalance(cfg, tok, wallet.address);
    // Gas price is read at send time on each chain (the QL1 floor is
    // high, so never hardcode it).
    gasPrice = BigInt(await rpc(cfg, "eth_gasPrice", []));
    gasLimit = tok.contract
      ? await estimateErc20Gas(cfg, tok, wallet.address, address, amount)
      : NATIVE_GAS_LIMIT;
  } catch (e) {
    return json({ ok: false, code: "rpc_error", ...meta }, 502);
  }

  // Pause when the faucet's balance of this token runs low:
  // distribution pauses below 1 claim's worth. The gas itself is
  // always paid in the chain's native token, so for an ERC-20 claim
  // the wallet's native balance only has to cover the transfer gas.
  if (faucetTokenBalance < amount * LOW_BALANCE_CLAIMS) {
    return json({ ok: false, code: "faucet_low", balance: fmt(faucetTokenBalance), ...meta }, 503);
  }
  let faucetNativeBalance = faucetTokenBalance;
  if (tok.contract) {
    try {
      faucetNativeBalance = await getNativeBalance(cfg, wallet.address);
    } catch (e) {
      return json({ ok: false, code: "rpc_error", ...meta }, 502);
    }
  }
  if (faucetNativeBalance < gasPrice * gasLimit) {
    return json({ ok: false, code: "faucet_low", balance: fmt(faucetTokenBalance), ...meta }, 503);
  }

  // Reserve the claim BEFORE broadcasting. Every check so far was a
  // read, so two claims racing for the same address / IP (or the last
  // daily slot) could both pass and both send; the reservation turns
  // this claim's slots into KV state that the checks above read. The
  // state is re-read here because the RPC pre-checks took network
  // time. FAIL-OPEN: if the reservation writes themselves fail (e.g.
  // the account-wide KV write quota from the 2026-11-17 incident),
  // the claim proceeds unreserved — the pre-reservation behaviour —
  // rather than breaking the faucet; the balance checks above still
  // protect the funds.
  let reserved = false;
  let dayCountAtReserve = dayCount;
  {
    const [curAddr, curIp, curRsvAddr, curRsvIp, curDayRaw, curRsvList] = await Promise.all([
      kv.get(addrKey),
      ip !== "unknown" ? kv.get(ipKey) : Promise.resolve(null),
      kv.get(rsvAddrKey),
      ip !== "unknown" ? kv.get(rsvIpKey) : Promise.resolve(null),
      kv.get(dayKey),
      kv.list({ prefix: rsvDayPrefix, limit: 1000 }),
    ]);
    if (curAddr && now < Number(curAddr) + ADDRESS_COOLDOWN_SEC) {
      return json({ ok: false, code: "address_cooldown", retryAfterSec: Number(curAddr) + ADDRESS_COOLDOWN_SEC - now, ...meta }, 429);
    }
    if (curIp && now < Number(curIp) + IP_COOLDOWN_SEC) {
      return json({ ok: false, code: "ip_cooldown", retryAfterSec: Number(curIp) + IP_COOLDOWN_SEC - now, ...meta }, 429);
    }
    if (curRsvAddr) {
      return json({ ok: false, code: "address_cooldown", retryAfterSec: Math.max(1, Number(curRsvAddr) - now), ...meta }, 429);
    }
    if (curRsvIp) {
      return json({ ok: false, code: "ip_cooldown", retryAfterSec: Math.max(1, Number(curRsvIp) - now), ...meta }, 429);
    }
    dayCountAtReserve = Number(curDayRaw || 0);
    if (dayCountAtReserve + curRsvList.keys.length >= DAILY_LIMIT) {
      return json({ ok: false, code: "daily_limit", ...meta }, 429);
    }
    try {
      const exp = String(now + RESERVATION_TTL_SEC);
      await kv.put(rsvAddrKey, exp, { expirationTtl: RESERVATION_TTL_SEC });
      if (ip !== "unknown") {
        await kv.put(rsvIpKey, exp, { expirationTtl: RESERVATION_TTL_SEC });
      }
      await kv.put(rsvDayKey, exp, { expirationTtl: RESERVATION_TTL_SEC });
      reserved = true;
    } catch (e) {
      console.log("faucet: reservation KV write failed; proceeding unreserved", String(e));
    }
  }

  // Best-effort reservation release; the TTL is the backstop, so a
  // failed delete only extends the block by minutes, never forever.
  const releaseReservation = async () => {
    if (!reserved) return;
    reserved = false;
    try { await kv.delete(rsvAddrKey); } catch (e) { /* TTL backstop */ }
    if (ip !== "unknown") {
      try { await kv.delete(rsvIpKey); } catch (e) { /* TTL backstop */ }
    }
    try { await kv.delete(rsvDayKey); } catch (e) { /* TTL backstop */ }
  };

  // Sign and broadcast the claim transfer: a plain native transfer
  // (21,000 gas) or an ERC-20 transfer() call.
  const txBase = tok.contract
    ? {
        to: tok.contract,
        value: 0n,
        data: ERC20_IFACE.encodeFunctionData("transfer", [address, amount]),
      }
    : { to: address, value: amount };
  let txHash = null;
  try {
    txHash = await sendSigned(cfg, wallet, txBase, gasLimit, gasPrice);
  } catch (e) {
    txHash = null;
  }
  if (!txHash) {
    // Nothing was sent, so the reservation must not become a
    // cooldown: release it and let the caller retry right away.
    await releaseReservation();
    return json({ ok: false, code: "send_failed", ...meta }, 502);
  }

  // Record the claim only after a successful broadcast.
  // BEST-EFFORT (2026-11-17 incident): the transfer is already on-chain
  // at this point, so a KV failure (e.g. the account-wide free daily
  // write quota) must never turn a delivered claim into an error
  // response. Limit keys and history are written in separate guarded
  // blocks; failures are logged and the claim still returns ok:true.
  // Trade-off, accepted: while KV writes are failing, the cooldown /
  // daily-cap records for those claims are missing, so the limits do
  // not bind until writes recover (quota resets 09:00 JST daily).
  let recorded = true;
  try {
    await kv.put(addrKey, String(now), { expirationTtl: ADDRESS_COOLDOWN_SEC });
    if (ip !== "unknown") {
      await kv.put(ipKey, String(now), { expirationTtl: IP_COOLDOWN_SEC });
    }
    await kv.put(dayKey, String(dayCountAtReserve + 1), { expirationTtl: DAY_KEY_TTL_SEC });
  } catch (e) {
    recorded = false;
    console.log("faucet: limit-record KV write failed", String(e));
  }

  // Claim history for the public recipients list: a cumulative counter
  // plus one record per claim, keyed by zero-padded timestamp so a KV
  // prefix list comes back in chronological order (read newest-first
  // by /claims). The "claim:" prefix cannot collide with the limit
  // keys ("addr:" / "ip:" / "day:" / "total").
  try {
    const prevTotal = Number((await kv.get(ns + "total")) || 0);
    await kv.put(ns + "total", String(prevTotal + 1));
    const recKey = ns + "claim:" + String(now).padStart(12, "0") + ":" + txHash;
    await kv.put(
      recKey,
      JSON.stringify({ address, amount: fmt(amount), txHash, ts: now })
    );
  } catch (e) {
    recorded = false;
    console.log("faucet: history KV write failed", String(e));
  }

  // The claim is recorded (or best-effort attempted, per the incident
  // trade-off above); the reservation has done its job.
  await releaseReservation();

  return json({
    ok: true,
    txHash,
    amount: fmt(amount),
    explorerUrl: cfg.explorerTx + txHash,
    recorded,
    ...meta,
  });
}

const CLAIMS_LIST_MAX = 100;

// Public recipients list: cumulative total + the newest claim records
// for one (chain x token). Read-only; works before any key is set
// (the log is simply empty until the first real claim).
async function handleClaims(env, cfg, tok) {
  const base = { chain: cfg.id, token: tok.id, symbol: tok.symbol };
  const kv = env.FAUCET_KV;
  if (!kv) return json({ ok: false, code: "misconfigured", ...base }, 500);
  const ns = cfg.id + ":" + tok.id + ":";
  const total = Number((await kv.get(ns + "total")) || 0);
  const listed = await kv.list({ prefix: ns + "claim:", limit: 1000 });
  const keys = listed.keys.map((k) => k.name).sort().reverse();
  const items = [];
  for (const key of keys.slice(0, CLAIMS_LIST_MAX)) {
    const raw = await kv.get(key);
    if (!raw) continue;
    try {
      const rec = JSON.parse(raw);
      items.push({
        address: rec.address,
        amount: rec.amount,
        txHash: rec.txHash,
        ts: rec.ts,
        txUrl: cfg.explorerTx + rec.txHash,
        addressUrl: cfg.explorerAddr + rec.address,
      });
    } catch (e) { /* skip a corrupt record */ }
  }
  return json({ total, items, ...base });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS });
    }
    try {
      if (url.pathname === "/status" && request.method === "GET") {
        const cfg = chainOf(url.searchParams.get("chain"));
        if (!cfg) return json({ ok: false, code: "bad_chain" }, 400);
        const tok = tokenOf(cfg, url.searchParams.get("token"));
        if (!tok) return json({ ok: false, code: "bad_token", chain: cfg.id }, 400);
        return await handleStatus(env, cfg, tok);
      }
      if (url.pathname === "/claim" && request.method === "POST") {
        return await handleClaim(request, env);
      }
      if (url.pathname === "/claims" && request.method === "GET") {
        const cfg = chainOf(url.searchParams.get("chain"));
        if (!cfg) return json({ ok: false, code: "bad_chain" }, 400);
        const tok = tokenOf(cfg, url.searchParams.get("token"));
        if (!tok) return json({ ok: false, code: "bad_token", chain: cfg.id }, 400);
        return await handleClaims(env, cfg, tok);
      }
      if (url.pathname === "/" && request.method === "GET") {
        return new Response(
          "42 Chain & QL1 Faucet Worker\n" +
            "GET  /status?chain=42|ql1[&token=native|zap]\n" +
            "GET  /claims?chain=42|ql1[&token=native|zap]\n" +
            "POST /claim {\"chain\": \"42\"|\"ql1\", \"token\": \"native\"|\"zap\", \"address\": \"0x...\"}\n" +
            "(token defaults to \"native\"; \"zap\" is 42 Chain only; on QL1 \"qom\" also names the native token)\n",
          { headers: { "Content-Type": "text/plain", ...CORS } }
        );
      }
      return json({ ok: false, code: "not_found" }, 404);
    } catch (e) {
      return json({ ok: false, code: "internal_error" }, 500);
    }
  },
};
