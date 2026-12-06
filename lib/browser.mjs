// 启动一个独立的 Chromium（Edge 优先，其次 Chrome）并用 CDP 接管。
// ToDesk AI 的登录页是普通网页（uc.todeskai.com），所以不需要桌面端。
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, rmSync } from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { waitForVersion, sleep } from "./cdp.mjs"

const EDGE = [
  path.join(process.env["PROGRAMFILES(X86)"] || "", "Microsoft", "Edge", "Application", "msedge.exe"),
  path.join(process.env.PROGRAMFILES || "", "Microsoft", "Edge", "Application", "msedge.exe"),
]
const CHROME = [
  path.join(process.env.PROGRAMFILES || "", "Google", "Chrome", "Application", "chrome.exe"),
  path.join(process.env["PROGRAMFILES(X86)"] || "", "Google", "Chrome", "Application", "chrome.exe"),
  path.join(process.env.LOCALAPPDATA || "", "Google", "Chrome", "Application", "chrome.exe"),
]

const firstExisting = (list) => list.find((p) => p && existsSync(p)) || null

export function findBrowser() {
  if (process.env.BROWSER_PATH && existsSync(process.env.BROWSER_PATH)) {
    return { exe: process.env.BROWSER_PATH, label: path.basename(process.env.BROWSER_PATH) }
  }
  const c = firstExisting(CHROME)
  if (c) return { exe: c, label: "Google Chrome" }
  const e = firstExisting(EDGE)
  if (e) return { exe: e, label: "Microsoft Edge" }
  throw new Error("没有找到 Edge / Chrome。请安装其中一个，或用 BROWSER_PATH 指定浏览器路径。")
}

export function freePort(start = 9450) {
  return new Promise((resolve, reject) => {
    let port = start
    const tryPort = () => {
      const srv = net.createServer()
      srv.once("error", () => {
        port += 1
        if (port > start + 60) reject(new Error("找不到空闲端口"))
        else tryPort()
      })
      srv.once("listening", () => srv.close(() => resolve(port)))
      srv.listen(port, "127.0.0.1")
    }
    tryPort()
  })
}

export function profileDir(tag = "login") {
  // 固定目录：登录一次后浏览器里保留会话，第二次点这条登录只需几秒。
  const base = process.env.LOCALAPPDATA || os.tmpdir()
  return path.join(base, "magpie-todesk-ai", `profile-${tag}`)
}

export async function launchBrowser({ exe, port, profileDir: profile, url, headless = false }) {
  mkdirSync(profile, { recursive: true })
  const args = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-session-crashed-bubble",
    "--disable-features=Translate",
  ]
  if (headless) args.push("--headless=new", "--disable-gpu")
  if (url) args.push(url)
  const child = spawn(exe, args, { detached: false, stdio: "ignore", windowsHide: false })
  await waitForVersion(port, 30_000)
  return { exe, child, port, profileDir: profile }
}

export async function closeBrowser(launched, { removeProfile = true } = {}) {
  try { launched?.child?.kill() } catch { /* ignore */ }
  await sleep(400)
  if (removeProfile && launched?.profileDir) {
    try { rmSync(launched.profileDir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
}
