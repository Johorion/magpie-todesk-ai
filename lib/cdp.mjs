// A very small Chrome DevTools Protocol client.
//
// Magpie runs plugins in Bun, and both Bun and Node 22 provide a global
// WebSocket, so this file has no dependencies. It is deliberately limited to
// what the plugin needs: list targets, evaluate JavaScript, read cookies, and
// watch network events while a login is in progress.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export async function httpJson(url, timeoutMs = 5000) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(url, { signal: ctrl.signal })
    if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`)
    return await res.json()
  } finally {
    clearTimeout(timer)
  }
}

export async function listTargets(port, timeoutMs = 3000) {
  return await httpJson(`http://127.0.0.1:${port}/json/list`, timeoutMs)
}

export async function waitForVersion(port, timeoutMs = 30000) {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    try {
      return await httpJson(`http://127.0.0.1:${port}/json/version`, 1500)
    } catch { /* not up yet */ }
    await sleep(250)
  }
  throw new Error(`浏览器调试端口 ${port} 没有响应`)
}

export async function waitForPage(port, match, timeoutMs = 30000) {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    try {
      const list = await listTargets(port, 2000)
      const page = list.find((t) => t.type === "page" && (!match || t.url.includes(match)))
      if (page?.webSocketDebuggerUrl) return page
    } catch { /* not up yet */ }
    await sleep(300)
  }
  throw new Error("没有找到可调试的页面")
}

export class Cdp {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl)
    this.nextId = 1
    this.pending = new Map()
    this.listeners = new Set()
    this.closed = false
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener("open", () => resolve())
      this.ws.addEventListener("error", (e) => reject(new Error(`CDP 连接失败: ${e?.message ?? e}`)))
      this.ws.addEventListener("close", () => { this.closed = true })
    })
    this.ws.addEventListener("message", (ev) => {
      let msg
      try {
        msg = JSON.parse(typeof ev.data === "string" ? ev.data : Buffer.from(ev.data).toString("utf8"))
      } catch { return }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id)
        this.pending.delete(msg.id)
        if (msg.error) reject(new Error(`${msg.error.message ?? "CDP error"} (${msg.error.code})`))
        else resolve(msg.result)
        return
      }
      for (const fn of this.listeners) {
        try { fn(msg) } catch { /* a listener must not break the socket */ }
      }
    })
  }

  send(method, params = {}, timeoutMs = 20000) {
    if (this.closed) return Promise.reject(new Error("CDP 连接已关闭"))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      try {
        this.ws.send(JSON.stringify({ id, method, params }))
      } catch (e) {
        this.pending.delete(id)
        reject(e)
        return
      }
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id)
          reject(new Error(`CDP 超时: ${method}`))
        }
      }, timeoutMs)
    })
  }

  on(fn) {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  async evaluate(expression, timeoutMs = 20000) {
    const res = await this.send("Runtime.evaluate", {
      expression: `(async () => { ${expression} })()`,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    }, timeoutMs)
    if (res.exceptionDetails) {
      const d = res.exceptionDetails
      throw new Error(d.exception?.description || d.text || "页面脚本执行失败")
    }
    return res.result?.value
  }

  async cookies() {
    const res = await this.send("Network.getAllCookies")
    return res.cookies ?? []
  }

  async setCookie(cookie) {
    const params = {
      name: cookie.name,
      value: cookie.value,
      domain: cookie.domain,
      path: cookie.path || "/",
      secure: !!cookie.secure,
      httpOnly: !!cookie.httpOnly,
    }
    if (["Lax", "Strict", "None"].includes(cookie.sameSite)) params.sameSite = cookie.sameSite
    if (typeof cookie.expires === "number" && cookie.expires > 0) params.expires = cookie.expires
    return await this.send("Network.setCookie", params)
  }

  close() {
    this.closed = true
    try { this.ws.close() } catch { /* ignore */ }
  }
}

export async function connect(port, match) {
  const page = await waitForPage(port, match)
  const cdp = new Cdp(page.webSocketDebuggerUrl)
  await cdp.ready
  await cdp.send("Network.enable", {
    maxTotalBufferSize: 100_000_000,
    maxResourceBufferSize: 20_000_000,
  })
  await cdp.send("Runtime.enable")
  await cdp.send("Page.enable")
  return { cdp, page }
}

export { sleep }
