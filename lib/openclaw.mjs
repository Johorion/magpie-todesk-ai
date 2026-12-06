// ToDesk AI openclaw 客户端：WebSocket + MessagePack RPC
// 自带极简 msgpack，不依赖任何第三方包。
//
// 三条硬约束（全部实测得出，见 CHANGELOG 0.3.1）：
//   1. 客户端请求 id 必须是奇数且非零，否则服务端回 "client streamId must be odd & non-zero"。
//   2. 帧头长度字段是小端，且只有部分帧类型携带。
//   3. 同一 sessionKey 上的并发 run 会互相串台，必须：串行 + 按 runId 过滤 + 用独立会话。

const WS_URL = "wss://ai.todeskai.com/api/openclaw";

/* ---------------- msgpack ---------------- */

function encode(v) {
  const out = [];
  const push = (b) => out.push(b & 0xff);
  const bytes = (arr) => { for (const x of arr) push(x); };
  const str = (s) => {
    const b = Buffer.from(s, "utf8");
    const n = b.length;
    if (n < 32) push(0xa0 | n);
    else if (n < 0x100) { push(0xd9); push(n); }
    else if (n < 0x10000) { push(0xda); push(n >> 8); push(n); }
    else { push(0xdb); push(n >>> 24); push(n >>> 16); push(n >>> 8); push(n); }
    bytes(b);
  };
  const int = (n) => {
    if (n >= 0) {
      if (n < 0x80) push(n);
      else if (n < 0x100) { push(0xcc); push(n); }
      else if (n < 0x10000) { push(0xcd); push(n >> 8); push(n); }
      else { push(0xce); push(n >>> 24); push(n >>> 16); push(n >>> 8); push(n); }
    } else if (n >= -0x20) push(0xe0 | (n + 0x20));
    else if (n >= -0x80) { push(0xd0); push(n & 0xff); }
    else if (n >= -0x8000) { push(0xd1); push(n >> 8); push(n); }
    else { push(0xd2); push(n >>> 24); push(n >>> 16); push(n >>> 8); push(n); }
  };
  const rec = (x) => {
    if (x === null || x === undefined) return push(0xc0);
    if (typeof x === "boolean") return push(x ? 0xc3 : 0xc2);
    if (typeof x === "number") return Number.isInteger(x) ? int(x) : str(String(x));
    if (typeof x === "string") return str(x);
    if (Buffer.isBuffer(x) || x instanceof Uint8Array) {
      const b = Buffer.from(x);
      const n = b.length;
      if (n < 0x100) { push(0xc4); push(n); }
      else if (n < 0x10000) { push(0xc5); push(n >> 8); push(n); }
      else { push(0xc6); push(n >>> 24); push(n >>> 16); push(n >>> 8); push(n); }
      return bytes(b);
    }
    if (Array.isArray(x)) {
      const n = x.length;
      if (n < 16) push(0x90 | n);
      else if (n < 0x10000) { push(0xdc); push(n >> 8); push(n); }
      else { push(0xdd); push(n >>> 24); push(n >>> 16); push(n >>> 8); push(n); }
      for (const it of x) rec(it);
      return;
    }
    const keys = Object.keys(x);
    const n = keys.length;
    if (n < 16) push(0x80 | n);
    else if (n < 0x10000) { push(0xde); push(n >> 8); push(n); }
    else { push(0xdf); push(n >>> 24); push(n >>> 16); push(n >>> 8); push(n); }
    for (const k of keys) { str(k); rec(x[k]); }
  };
  rec(v);
  return Buffer.from(out);
}

function decode(buf) {
  let p = 0;
  const u8 = () => buf[p++];
  const be = (n) => { let v = 0; for (let i = 0; i < n; i++) v = v * 256 + buf[p++]; return v; };
  const rd = () => {
    const c = u8();
    if (c <= 0x7f) return c;
    if (c >= 0xe0) return c - 0x100;
    if (c >= 0xa0 && c <= 0xbf) { const n = c & 0x1f; const s = buf.subarray(p, p + n); p += n; return s.toString("utf8"); }
    if (c >= 0x80 && c <= 0x8f) { const n = c & 0x0f; const o = {}; for (let i = 0; i < n; i++) { const k = rd(); o[k] = rd(); } return o; }
    if (c >= 0x90 && c <= 0x9f) { const n = c & 0x0f; const a = []; for (let i = 0; i < n; i++) a.push(rd()); return a; }
    switch (c) {
      case 0xc0: return null;
      case 0xc2: return false;
      case 0xc3: return true;
      case 0xcc: return be(1);
      case 0xcd: return be(2);
      case 0xce: return be(4);
      case 0xcf: return Number(be(8));
      case 0xd0: { const v = be(1); return v > 127 ? v - 256 : v; }
      case 0xd1: { const v = be(2); return v > 32767 ? v - 65536 : v; }
      case 0xd2: { const v = be(4); return v > 2147483647 ? v - 4294967296 : v; }
      case 0xd3: return Number(be(8));
      case 0xca: { const v = buf.readFloatBE(p); p += 4; return v; }
      case 0xcb: { const v = buf.readDoubleBE(p); p += 8; return v; }
      case 0xd9: case 0xda: case 0xdb: {
        const n = c === 0xd9 ? be(1) : c === 0xda ? be(2) : be(4);
        const s = buf.subarray(p, p + n); p += n; return s.toString("utf8");
      }
      case 0xc4: case 0xc5: case 0xc6: {
        const n = c === 0xc4 ? be(1) : c === 0xc5 ? be(2) : be(4);
        const s = buf.subarray(p, p + n); p += n; return Buffer.from(s);
      }
      case 0xdc: case 0xdd: {
        const n = c === 0xdc ? be(2) : be(4); const a = [];
        for (let i = 0; i < n; i++) a.push(rd()); return a;
      }
      case 0xde: case 0xdf: {
        const n = c === 0xde ? be(2) : be(4); const o = {};
        for (let i = 0; i < n; i++) { const k = rd(); o[k] = rd(); } return o;
      }
      case 0xd4: case 0xd5: case 0xd6: case 0xd7: case 0xd8: {
        const n = c === 0xd4 ? 2 : c === 0xd5 ? 4 : c === 0xd6 ? 8 : c === 0xd7 ? 16 : 32;
        p += n; return null;
      }
      default:
        throw new Error("msgpack 未知类型 0x" + c.toString(16));
    }
  };
  return rd();
}

/* ---------------- 帧 ---------------- */

// 实测：这些帧类型不带 4 字节长度，msgpack 紧跟第 6 字节
const NO_COUNT = new Set([0x0c, 0x18, 0x28, 0x30, 0x38]);

function frame(id, k1, k2, obj, count = 0) {
  const body = encode(obj);
  if (NO_COUNT.has(k1)) {
    const h = Buffer.alloc(6);
    h.writeUInt32BE(id >>> 0, 0);
    h[4] = k1; h[5] = k2;
    return Buffer.concat([h, body]);
  }
  const h = Buffer.alloc(10);
  h.writeUInt32BE(id >>> 0, 0);
  h[4] = k1; h[5] = k2;
  h.writeUInt32LE(count >>> 0, 6); // 小端
  return Buffer.concat([h, body]);
}

function parseFrame(buf) {
  const id = buf.readUInt32BE(0);
  const k1 = buf[4], k2 = buf[5];
  const off = NO_COUNT.has(k1) ? 6 : 10;
  return { id, k1, k2, value: decode(buf.subarray(off)) };
}

/* ---------------- 令牌声明 ---------------- */

export function claimsOf(token) {
  try {
    const p = String(token).split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(Buffer.from(p, "base64").toString("utf8"));
  } catch { return {}; }
}

/* ---------------- 专用会话（不碰用户真实会话） ---------------- */

const sessions = new Map(); // `${token}::${agentId}` -> sessionKey

async function ensureSession(ws, send, token, agentId, { clearSession } = {}) {
  const ck = `${token}::${agentId}`;
  if (clearSession) sessions.delete(ck);
  const known = sessions.get(ck);
  if (known) return known;
  const created = await send("sessions.create", { agentId, title: "magpie" });
  const key = created?.data?.sessionKey || created?.sessionKey || "";
  if (key) sessions.set(ck, key);
  return key;
}

/* ---------------- 一次对话 ---------------- */

function once(opts) {
  const { token, deviceId, message, signal, onDelta, attachments, model, clearSession, agentId: agentOverride } = opts;
  const agentId = String(agentOverride || opts.agentId || claimsOf(token).id || "");
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS_URL);
    let seq = 1; // 客户端 id 必须奇数
    const pending = new Map();
    let runId = "";
    let text = "";
    let thinking = "";
    let done = false;

    const cleanup = () => { try { ws.close(); } catch {} };
    const fail = (e) => { if (done) return; done = true; cleanup(); reject(e); };
    const ok = (v) => { if (done) return; done = true; cleanup(); resolve(v); };

    const call = (method, params) => {
      const id = seq; seq += 2;
      return new Promise((res, rej) => {
        pending.set(id, { res, rej });
        ws.send(frame(id, 0x0c, 0x0c, { method, params }));
      });
    };

    if (signal) {
      if (signal.aborted) return fail(new Error("已取消"));
      signal.addEventListener("abort", () => fail(new Error("已取消")));
    }
    const guard = setTimeout(() => fail(new Error("ToDesk AI 对话超时")), 120_000);
    const clear = () => clearTimeout(guard);
    const wrapFail = (e) => { clear(); fail(e); };

    ws.addEventListener("error", () => wrapFail(new Error("openclaw 连接失败")));
    ws.addEventListener("close", (e) => { if (!done) wrapFail(new Error(`openclaw 连接中断 (${e.code})`)); });

    ws.addEventListener("message", async (ev) => {
      if (done) return;
      const raw = Buffer.from(await (ev.data instanceof Blob ? ev.data.arrayBuffer() : ev.data));
      // 握手第一步是 JSON
      if (raw[0] === 0x7b) {
        let j; try { j = JSON.parse(raw.toString("utf8")); } catch { return; }
        if (j.event !== "connect.challenge") return;
        ws.send(frame(1, 0x04, 0x00, {
          capabilities: ["resume", "channel"],
          connect: {
            minProtocol: 3, maxProtocol: 3,
            client: { id: "webchat-ui", version: "v3.1.9", platform: "web", mode: "webchat" },
            role: "operator", scopes: ["operator.admin"],
            device: { id: deviceId }, caps: [],
            auth: { token },
            feature: { enableOperatorConfirmation: true, enableAskUser: true },
            userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36 Edg/158.0.0.0",
            locale: "zh-CN",
          },
        }, 512));
        seq = 3;
        return;
      }

      let f; try { f = parseFrame(raw); } catch { return; }
      const v = f.value || {};

      // hello-ok 之后才允许发业务请求
      if (v.hello?.type === "hello-ok") {
        (async () => {
          try {
            const key = await ensureSession(ws, call, token, agentId, { clearSession });
            if (!key) throw new Error("拿不到 magpie 专用会话");
            const sent = await call("chat.send", {
              sessionKey: key, message,
              ...(attachments?.length ? { attachments } : {}),
              ...(model ? { model } : {}),
              idempotencyKey: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            });
            runId = sent?.data?.runId || sent?.runId || "";
            if (sent?.message) throw new Error(sent.message);
          } catch (e) { wrapFail(e); }
        })();
        return;
      }

      // RPC 响应：按 id 唤醒对应等待
      if (f.k1 === 0x1c && pending.has(f.id)) {
        const w = pending.get(f.id); pending.delete(f.id);
        w.res(v); 
        return;
      }

      // 事件流：必须按 runId 过滤，否则并发请求会串台
      if (v.event === "agent" && v.payload) {
        if (runId && v.payload.runId && v.payload.runId !== runId) return;
        const d = v.payload.data || {};
        if (v.payload.stream === "thinking" && d.delta) thinking += d.delta;
        if (v.payload.stream === "assistant") {
          if (d.delta) { text += d.delta; onDelta && onDelta(d.delta); }
          if (d.messageEnd) { clear(); ok({ text, thinking, runId }); }
        }
        if (v.payload.stream === "lifecycle" && d.phase === "end") {
          clear(); ok({ text, thinking, runId });
        }
        return;
      }
      if (v.event === "chat" && v.payload?.state === "final") {
        if (runId && v.payload.runId && v.payload.runId !== runId) return;
        const c = v.payload.message?.content || [];
        const t = c.filter((x) => x.type === "text").map((x) => x.text).join("");
        if (t) text = t;
        clear(); ok({ text, thinking, runId });
        return;
      }
      // 服务端业务错误（如 streamId 校验失败）
      if (typeof v.message === "string" && v.message) { wrapFail(new Error(v.message)); return; }
    });
  });
}

// 串行队列：同一时间只跑一个 openclaw run，彻底避免同会话并发串台
let tail = Promise.resolve();

export function openclawChat(opts) {
  const p = tail.then(() => once(opts), () => once(opts));
  tail = p.then(() => {}, () => {});
  return p;
}
openclawChat._sessions = sessions;

/**
 * 通用 RPC：握手后按顺序调用若干方法，返回最后一个的响应。
 * 用于 agents.list / sessions.list 这类只读方法。
 */
export function openclawRpc({ token, deviceId, calls = [], signal }) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS_URL);
    let seq = 1;
    const pending = new Map();
    let done = false;
    const out = () => { try { ws.close(); } catch {} };
    const fail = (e) => { if (done) return; done = true; out(); reject(e); };
    const ok = (v) => { if (done) return; done = true; out(); resolve(v); };
    const call = (method, params) => {
      const id = seq; seq += 2;
      return new Promise((res) => { pending.set(id, res); ws.send(frame(id, 0x0c, 0x0c, { method, params })); });
    };
    if (signal?.aborted) return fail(new Error("已取消"));
    const guard = setTimeout(() => fail(new Error("openclaw RPC 超时")), 45_000);
    ws.addEventListener("error", () => { clearTimeout(guard); fail(new Error("openclaw 连接失败")); });
    ws.addEventListener("close", (e) => { if (!done) { clearTimeout(guard); fail(new Error(`openclaw 连接中断 (${e.code})`)); } });
    ws.addEventListener("message", async (ev) => {
      if (done) return;
      const raw = Buffer.from(await (ev.data instanceof Blob ? ev.data.arrayBuffer() : ev.data));
      if (raw[0] === 0x7b) {
        let j; try { j = JSON.parse(raw.toString("utf8")); } catch { return; }
        if (j.event !== "connect.challenge") return;
        ws.send(frame(1, 0x04, 0x00, {
          capabilities: ["resume", "channel"],
          connect: {
            minProtocol: 3, maxProtocol: 3,
            client: { id: "webchat-ui", version: "v3.1.9", platform: "web", mode: "webchat" },
            role: "operator", scopes: ["operator.admin"], device: { id: deviceId }, caps: [],
            auth: { token },
            feature: { enableOperatorConfirmation: true, enableAskUser: true },
            userAgent: "Mozilla/5.0", locale: "zh-CN",
          },
        }, 512));
        seq = 3;
        (async () => {
          let last;
          for (const c of calls) last = await call(c.method, c.params || {});
          clearTimeout(guard);
          ok(last);
        })().catch((e) => { clearTimeout(guard); fail(e); });
        return;
      }
      let f; try { f = parseFrame(raw); } catch { return; }
      if (f.k1 === 0x1c && pending.has(f.id)) {
        const w = pending.get(f.id); pending.delete(f.id); w(f.value);
      }
    });
  });
}

export const _internal = { encode, decode, frame, parseFrame, NO_COUNT };
