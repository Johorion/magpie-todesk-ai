// Reading the installed Quark browser's cookies without launching it.
//
// This is the "reuse the browser I am already signed in to" login. Quark
// keeps its Chromium profile under %LOCALAPPDATA%\Quark\User Data; the
// Cookies SQLite database is locked while Quark runs, so a direct copy is
// attempted and the caller is told to close Quark when that fails.
//
// Chromium encrypts cookie values with a key protected by Windows DPAPI
// (Local State -> os_crypt.encrypted_key). v10/v11 values are AES-256-GCM.
// Chrome 127+ can use app-bound encryption (v20); Quark may or may not. A
// v20 value cannot be opened with the DPAPI key alone, so it raises
// AppBoundEncryption and the login flow falls back to a debug browser.
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs"
import { execFileSync } from "node:child_process"
import { createDecipheriv } from "node:crypto"
import path from "node:path"
import os from "node:os"
import { quarkUserDataDir } from "./config.mjs"

export class ProfileLocked extends Error {
  constructor(message = "夸克浏览器正在运行，无法读取登录数据。请先完全退出夸克浏览器后重试。") {
    super(message)
    this.code = "PROFILE_LOCKED"
  }
}

export class AppBoundEncryption extends Error {
  constructor() {
    super("夸克使用了应用绑定加密（v20），无法直接读取 Cookie。将改用浏览器窗口登录。")
    this.code = "APP_BOUND"
  }
}

function tempDir() {
  const dir = path.join(os.tmpdir(), "magpie-quark-kbot-cookies")
  mkdirSync(dir, { recursive: true })
  return dir
}

function copyMaybeLocked(src, dst) {
  try {
    copyFileSync(src, dst)
    return
  } catch { /* locked */ }
  try {
    execFileSync("powershell", ["-NoProfile", "-Command", `Copy-Item '${src.replace(/'/g, "''")}' '${dst.replace(/'/g, "''")}' -Force`], {
      encoding: "utf8", timeout: 6000, windowsHide: true,
    })
    return
  } catch { /* still locked */ }
  throw new ProfileLocked()
}

function getAesKey(userDataDir) {
  const localStatePath = path.join(userDataDir, "Local State")
  if (!existsSync(localStatePath)) {
    throw new Error(`没有找到夸克浏览器的 Local State：${localStatePath}`)
  }
  const localState = JSON.parse(readFileSync(localStatePath, "utf8"))
  const encrypted = localState?.os_crypt?.encrypted_key
  if (!encrypted) {
    if (localState?.os_crypt?.app_bound_encrypted_key) throw new AppBoundEncryption()
    throw new Error("夸克浏览器的 Cookie 密钥缺失，请先在夸克中登录一次")
  }
  const raw = Buffer.from(encrypted, "base64")
  if (raw.slice(0, 5).toString("utf8") !== "DPAPI") {
    throw new Error("夸克浏览器 Cookie 密钥格式异常（不是 DPAPI）")
  }
  const b64 = raw.slice(5).toString("base64")
  const script = `Add-Type -AssemblyName System.Security
$bytes = [System.Convert]::FromBase64String('${b64}')
$decrypted = [System.Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
[System.Convert]::ToBase64String($decrypted)`
  const tmp = path.join(tempDir(), `dpapi-${process.pid}.ps1`)
  writeFileSync(tmp, script, "utf8")
  try {
    const out = execFileSync("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", tmp], {
      encoding: "utf8", timeout: 10000, windowsHide: true,
    }).trim()
    return Buffer.from(out, "base64")
  } finally {
    try { rmSync(tmp, { force: true }) } catch { /* ignore */ }
  }
}

function decryptValue(encrypted, aesKey) {
  const val = Buffer.from(encrypted)
  if (val.length < 3) return null
  const prefix = val.slice(0, 3).toString("utf8")
  if (prefix !== "v10" && prefix !== "v11") {
    if (prefix === "v20") throw new AppBoundEncryption()
    return val.toString("utf8")
  }
  if (val.length < 31) return null
  const nonce = val.slice(3, 15)
  const tag = val.slice(val.length - 16)
  const ciphertext = val.slice(15, val.length - 16)
  const decipher = createDecipheriv("aes-256-gcm", aesKey, nonce)
  decipher.setAuthTag(tag)
  const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()])
  // Chromium prepends SHA256(host_key) for domain-bound cookies.
  return plain.length > 32 ? plain.slice(32).toString("utf8") : plain.toString("utf8")
}

// ── Minimal SQLite leaf-page reader ───────────────────────────────────────
// The Cookies database is a normal SQLite file. We only need the rows of one
// table and do not want a native dependency in the plugin host.

function varint(buf, offset) {
  let value = 0
  for (let i = 0; i < 9; i++) {
    const byte = buf[offset + i]
    if (i < 8) {
      value = (value << 7) | (byte & 0x7f)
      if ((byte & 0x80) === 0) return { value, bytes: i + 1 }
    } else {
      value = (value << 8) | byte
      return { value, bytes: 9 }
    }
  }
  return { value, bytes: 9 }
}

function parseCell(buf, cellOffset) {
  const payload = varint(buf, cellOffset)
  let offset = cellOffset + payload.bytes
  const rowid = varint(buf, offset)
  offset += rowid.bytes
  const headerStart = offset
  const headerLen = varint(buf, offset)
  offset += headerLen.bytes
  const types = []
  while (offset < headerStart + headerLen.value) {
    const t = varint(buf, offset)
    types.push(t.value)
    offset += t.bytes
  }
  let dataOffset = headerStart + headerLen.value
  const values = []
  for (const serial of types) {
    if (serial === 0) { values.push(null); continue }
    if (serial === 1) { values.push(buf.readInt8(dataOffset)); dataOffset += 1; continue }
    if (serial === 2) { values.push(buf.readInt16BE(dataOffset)); dataOffset += 2; continue }
    if (serial === 3) { values.push(buf.readIntBE(dataOffset, 3)); dataOffset += 3; continue }
    if (serial === 4) { values.push(buf.readInt32BE(dataOffset)); dataOffset += 4; continue }
    if (serial === 5 || serial === 6) { values.push(Number(buf.readBigInt64BE(dataOffset))); dataOffset += 8; continue }
    if (serial === 7) { values.push(buf.readDoubleBE(dataOffset)); dataOffset += 8; continue }
    if (serial === 8) { values.push(0); continue }
    if (serial === 9) { values.push(1); continue }
    if (serial >= 12 && serial % 2 === 0) {
      const len = (serial - 12) / 2
      values.push(buf.slice(dataOffset, dataOffset + len))
      dataOffset += len
      continue
    }
    if (serial >= 13 && serial % 2 === 1) {
      const len = (serial - 13) / 2
      values.push(buf.slice(dataOffset, dataOffset + len).toString("utf8"))
      dataOffset += len
      continue
    }
  }
  return values
}

function parseCookiesDb(buf) {
  const pageSize = buf.readUInt16BE(16)
  const rows = []
  for (let page = pageSize; page < buf.length; page += pageSize) {
    if (buf[page] !== 0x0d) continue
    const cells = buf.readUInt16BE(page + 3)
    const ptr = page + 8
    for (let i = 0; i < cells; i++) {
      try {
        const cell = page + buf.readUInt16BE(ptr + i * 2)
        const values = parseCell(buf, cell)
        // older/newer schemas keep the first columns stable:
        // creation_utc, host_key, top_frame_site_key, name, value,
        // encrypted_value, path, expires_utc, is_secure, is_httponly, ...
        if (typeof values[1] !== "string" || typeof values[3] !== "string") continue
        rows.push(values)
      } catch { /* skip a corrupt cell */ }
    }
  }
  return rows
}

export function quarkProfileDir(env = process.env) {
  const explicit = env.QUARK_USER_DATA_DIR || env.QUARK_PROFILE_DIR
  if (explicit) return explicit
  const base = quarkUserDataDir(env)
  return base
}

export function readQuarkCookies({
  userDataDir = quarkProfileDir(),
  profile = "Default",
  domains = [".quark.cn", "kbot.quark.cn", "qianwen.com", "quark.cn"],
} = {}) {
  const src = path.join(userDataDir, profile, "Network", "Cookies")
  if (!existsSync(src)) {
    const alt = path.join(userDataDir, profile, "Cookies")
    if (!existsSync(alt)) throw new Error(`没有找到夸克 Cookie 数据库：${src}。请先在夸克浏览器登录一次。`)
    return readFrom(alt, userDataDir, domains)
  }
  return readFrom(src, userDataDir, domains)
}

function readFrom(src, userDataDir, domains) {
  const tmp = tempDir()
  const dbCopy = path.join(tmp, `Cookies-${process.pid}-${Date.now()}.db`)
  try {
    copyMaybeLocked(src, dbCopy)
    const journal = `${src}-journal`
    if (existsSync(journal)) {
      try { copyMaybeLocked(journal, `${dbCopy}-journal`) } catch { /* not essential for a read-mostly db */ }
    }
    const aesKey = getAesKey(userDataDir)
    const rows = parseCookiesDb(readFileSync(dbCopy))
    const cookies = []
    for (const v of rows) {
      const host = String(v[1] ?? "")
      if (!domains.some((d) => host === d || host.endsWith(d) || host.includes(d.replace(/^\./, "")))) continue
      const name = String(v[3] ?? "")
      if (!name) continue
      const plainValue = typeof v[4] === "string" ? v[4] : ""
      const enc = v[5]
      let value = plainValue
      if (!value && Buffer.isBuffer(enc) && enc.length) {
        try { value = decryptValue(enc, aesKey) ?? "" } catch (e) { if (e instanceof AppBoundEncryption) throw e; value = "" }
      }
      if (!value) continue
      cookies.push({
        hostKey: host,
        domain: host,
        name,
        value,
        path: typeof v[6] === "string" ? v[6] : "/",
        expires: Number(v[7]) > 0 ? Number(v[7]) / 1_000_000 - 11644473600 : -1,
        secure: !!v[8],
        httpOnly: !!v[9],
        sameSite: v[14] === 0 ? "None" : v[14] === 1 ? "Lax" : v[14] === 2 ? "Strict" : undefined,
      })
    }
    return cookies
  } finally {
    try { rmSync(dbCopy, { force: true }) } catch { /* ignore */ }
  }
}

/** Cookie header for a host, longest-domain-first. */
export function cookieHeader(cookies, host) {
  const picked = cookies.filter((c) => {
    const d = c.domain || c.hostKey || ""
    return host === d || host.endsWith(d) || (d.startsWith(".") && host.endsWith(d.slice(1)))
  })
  return picked.map((c) => `${c.name}=${c.value}`).join("; ")
}
