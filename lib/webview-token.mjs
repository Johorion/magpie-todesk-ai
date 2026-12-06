// 从 ToDesk AI 桌面端（WebView2）的 Local Storage 里读登录令牌。
//
// 实测结论（2026-12-06）：
//   - Cookie 库里没有任何鉴权 cookie，只有 _ga / Hm_* 这类统计项；
//   - 真正的凭证是 localStorage 里的两个 JWT：ToDesk-Token-AI / Refresh-Token-AI，
//     写入 origin 是 https://ai.todeskai.com；
//   - leveldb 里 key 后面跟 varint 长度再跟 JWT 明文，所以直接按 JWT 形态捞最稳。
import { readdirSync, readFileSync, existsSync } from "node:fs"
import os from "node:os"
import path from "node:path"

const JWT_RE = /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g

export function webviewDir() {
  const base = process.env.LOCALAPPDATA || process.env.HOME || ""
  return process.env.TODESK_WEBVIEW_DIR || path.join(base, "com.todesk.ai", "EBWebView")
}

function leveldbDir(profile = "Default") {
  return path.join(webviewDir(), profile, "Local Storage", "leveldb")
}

function readAll(dir) {
  const out = []
  if (!existsSync(dir)) return out
  for (const name of readdirSync(dir)) {
    const file = path.join(dir, name)
    try {
      const stat = readFileSync(file)
      out.push(stat)
    } catch { /* 被占用就跳过 */ }
  }
  return out
}

function tokensAfterKey(blobs, key) {
  const needle = Buffer.from(key, "utf8")
  const found = new Set()
  for (const buf of blobs) {
    let from = 0
    for (;;) {
      const at = buf.indexOf(needle, from)
      if (at < 0) break
      from = at + needle.length
      const window = buf.subarray(at + needle.length, at + needle.length + 800).toString("latin1")
      JWT_RE.lastIndex = 0
      const m = JWT_RE.exec(window)
      if (m) found.add(m[0])
    }
  }
  return [...found]
}

function payloadOf(jwt) {
  try {
    const part = jwt.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")
    const pad = part + "=".repeat((4 - (part.length % 4)) % 4)
    return JSON.parse(Buffer.from(pad, "base64").toString("utf8"))
  } catch {
    return null
  }
}

/**
 * 读出桌面端登录令牌。
 * 同一份 leveldb 里会残留多个历史版本，取「未过期里签发时间最新」的那个。
 */
export function readWebviewTokens({ profile = "Default" } = {}) {
  const blobs = readAll(leveldbDir(profile))
  if (!blobs.length) {
    throw new Error(`没找到 ToDesk AI 的登录数据：${leveldbDir(profile)}`)
  }
  const now = Math.floor(Date.now() / 1000)
  const pickAll = (key) => {
    return tokensAfterKey(blobs, key)
      .map((t) => ({ token: t, claims: payloadOf(t) }))
      .filter((x) => x.claims && (typeof x.claims.exp !== "number" || x.claims.exp > now - 60))
      .sort((a, b) => (b.claims.iat || 0) - (a.claims.iat || 0))
  }
  const pick = (key) => {
    const list = tokensAfterKey(blobs, key)
      .map((t) => ({ token: t, claims: payloadOf(t) }))
      .filter((x) => x.claims && (typeof x.claims.exp !== "number" || x.claims.exp > now - 60))
      .sort((a, b) => (b.claims.iat || 0) - (a.claims.iat || 0))
    return list[0] || null
  }
  // 同一账号会残留多个 JWT（长度/受众不同），只有部分能过接口，
  // 所以把候选全部交给调用方逐个试，不在这里猜。
  const access = pickAll("ToDesk-Token-AI")
  const refresh = pick("Refresh-Token-AI")
  return {
    token: access[0]?.token || "",
    tokens: access.map((x) => x.token),
    refreshToken: refresh?.token || "",
    claims: access[0]?.claims || null,
    dir: leveldbDir(profile),
  }
}
