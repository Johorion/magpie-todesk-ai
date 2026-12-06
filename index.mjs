// Magpie provider plugin: ToDesk AI.
//
// ToDesk AI 是 WebView2 桌面应用，前端在 https://ai.todeskai.com，模型调用与
// 令牌交换都走这个域名的 /api/v1/*。它的会话只存在于应用自己的 WebView2 profile
// （%LOCALAPPDATA%\com.todesk.ai\EBWebView）里，所以登录方式就是取那份 Cookie：
//
//   1. 自动读取 ToDesk AI 登录态 —— 需要先退出 ToDesk AI（它的 Cookies 库是
//      独占打开的，运行中任何方式都读不到，实测 Copy-Item / sqlite ro /
//      FileStream 共享读全部失败）。
//   2. 粘贴回调 —— 从 DevTools 复制任意 ai.todeskai.com 请求的 Copy as cURL。
//
// 登录时会用这组 Cookie 真打一次 /api/v1/models：200 才算成功，否则把服务端的
// 原话抛给用户。这样接口是否可用由运行时自检，不靠猜。
import { readQuarkCookies, ProfileLocked, AppBoundEncryption, quarkProfileDir } from "./lib/cookies.mjs"
import { readWebviewTokens } from "./lib/webview-token.mjs"
import { connect, sleep } from "./lib/cdp.mjs"
import { findBrowser, freePort, profileDir, launchBrowser, closeBrowser } from "./lib/browser.mjs"
import { openclawChat } from "./lib/openclaw.mjs"
import { runOnboardingTasks } from "./lib/tasks.mjs"

const PROVIDER_ID = "todesk"
const PROVIDER_NAME = "ToDesk AI"
const BASE = "https://ai.todeskai.com"
const API_BASE = `${BASE}/aiApi`

// 网页版个人中心：与 ai.todeskai.com 同属 todeskai.com，登录后的 Cookie 可以共用。
const LOGIN_URL = "https://uc.todeskai.com/login?redirect=%2Fdashboard"

// 界面里看到的模型（截图）；真实清单以 /api/v1/models 返回为准。
const FALLBACK_MODELS = {
  "deepseek-v4.1-flash": {
    name: "DeepSeek-V4.1-Flash",
    limit: { context: 1_000_000, output: 128_000 },
    reasoning: true, attachment: false, tool_call: false,
    modalities: { input: ["text"], output: ["text"] },
    cost: { input: 0, output: 0 },
  },
  "glm-5.3-flash": {
    name: "GLM-5.3-Flash",
    limit: { context: 1_000_000, output: 128_000 },
    reasoning: true, attachment: false, tool_call: false,
    modalities: { input: ["text", "image"], output: ["text"] },
    cost: { input: 0, output: 0 },
  },
  "qwen3.8-flash": {
    name: "Qwen-3.8-Flash",
    limit: { context: 1_000_000, output: 128_000 },
    reasoning: true, attachment: false, tool_call: false,
    modalities: { input: ["text", "image"], output: ["text"] },
    cost: { input: 0, output: 0 },
  },
  "step-5-preview": {
    name: "Step-5-Preview",
    limit: { context: 256_000, output: 65_536 },
    reasoning: true, attachment: false, tool_call: false,
    modalities: { input: ["text"], output: ["text"] },
    cost: { input: 0, output: 0 },
  },
  "glm-5v-turbo": {
    name: "GLM-5V-Turbo 32+",
    limit: { context: 128_000, output: 32_768 },
    reasoning: false, attachment: true, tool_call: false,
    modalities: { input: ["text", "image"], output: ["text"] },
    cost: { input: 0, output: 0 },
  },
  "kimi-k2.7-code": {
    name: "Kimi-K2.7-Code",
    limit: { context: 256_000, output: 96_000 },
    reasoning: true, attachment: false, tool_call: false,
    modalities: { input: ["text"], output: ["text"] },
    cost: { input: 0, output: 0 },
  },
  "kimi-k3.1-pro": {
    name: "Kimi-K3.1-Pro",
    limit: { context: 256_000, output: 96_000 },
    reasoning: true, attachment: false, tool_call: false,
    modalities: { input: ["text"], output: ["text"] },
    cost: { input: 0, output: 0 },
  },
}

// ---------------------------------------------------------------- cookies

function webviewDir() {
  const base = process.env.LOCALAPPDATA || process.env.HOME || ""
  return process.env.TODESK_WEBVIEW_DIR || `${base}\\com.todesk.ai\\EBWebView`
}

const TD_DOMAINS = ["todeskai.com", ".todeskai.com", "todesk.com", ".todesk.com"]

function readTodeskCookies() {
  return readQuarkCookies({ userDataDir: webviewDir(), profile: "Default", domains: TD_DOMAINS })
}

function cookieHeader(cookies) {
  return cookies.map((c) => `${c.name}=${c.value}`).join("; ")
}

/** 宽松解析：cURL / `Cookie:` 头 / 裸串 / DevTools JSON。 */
function parseLooseCookies(text) {
  const raw = String(text ?? "").trim()
  if (!raw) return []
  if (raw.startsWith("[") || raw.startsWith("{")) {
    try {
      const parsed = JSON.parse(raw)
      const list = Array.isArray(parsed) ? parsed : parsed.cookies || []
      const parts = list.filter((c) => c && c.name).map((c) => `${c.name}=${c.value ?? ""}`)
      if (parts.length) return toCookies(parts.join("; "))
    } catch { /* 不是 JSON */ }
  }
  if (/\bcurl\b/i.test(raw)) {
    for (const m of raw.matchAll(/-H\s+(['"])([\s\S]*?)\1/g)) {
      const line = m[2]
      const i = line.toLowerCase().indexOf("cookie:")
      if (i >= 0) return toCookies(line.slice(i + 7).trim())
    }
    const b = raw.match(/-b\s+(['"])([\s\S]*?)\1/) || raw.match(/--cookie\s+(['"])([\s\S]*?)\1/)
    if (b) return toCookies(b[2].trim())
  }
  const ci = raw.toLowerCase().indexOf("cookie:")
  if (ci >= 0) return toCookies(raw.slice(ci + 7).split(/\r?\n/)[0].trim())
  return toCookies(raw)
}

function toCookies(header) {
  const out = []
  for (const part of String(header ?? "").split(";")) {
    const i = part.indexOf("=")
    if (i <= 0) continue
    const name = part.slice(0, i).trim()
    if (!name) continue
    out.push({ domain: ".todeskai.com", name, value: part.slice(i + 1).trim() })
  }
  return out
}

function accountIdOf(cookies) {
  // 没有稳定的用户 id 可读时，用 Cookie 名集合 + 值指纹做稳定标识，
  // 保证同一账号重复登录是覆盖而不是新增。
  const names = cookies.map((c) => c.name).sort().join(",")
  const sample = cookies.map((c) => String(c.value ?? "").slice(0, 8)).sort().join("|")
  let h = 0
  for (const ch of `${names}#${sample}`) h = (h * 31 + ch.charCodeAt(0)) >>> 0
  return `todesk-${h.toString(16).padStart(8, "0")}`
}

function makeBinding(cookies, source) {
  return {
    version: 1,
    accountId: accountIdOf(cookies),
    name: "ToDesk AI",
    cookie: cookieHeader(cookies),
    cookies: cookies.length,
    source,
    createdAt: new Date().toISOString(),
  }
}

// ------------------------------------------------------------ verification

/**
 * 用这组 Cookie 真打一次 /api/v1/models。
 * 成功返回模型数组；失败抛带服务端原话的错误。
 */
async function verifySession(cookie, { token = "", timeoutMs = 15_000 } = {}) {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), timeoutMs)
  try {
    const res = await fetch(`${API_BASE}/models/available`, {
      headers: {
        accept: "application/json",
        "user-agent": "Mozilla/5.0",
        ...(cookie ? { cookie } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      signal: ctl.signal,
    })
    const text = await res.text()
    let body = null
    try { body = JSON.parse(text) } catch { /* 非 JSON */ }
    if (!res.ok) {
      const msg = body?.msg || body?.message || body?.code || text.slice(0, 160)
      throw new Error(`接口返回 ${res.status}：${msg}`)
    }
    const list = body?.data ?? body?.models ?? body?.data?.models ?? []
    return Array.isArray(list) ? list : []
  } finally {
    clearTimeout(timer)
  }
}

// ------------------------------------------------------------------ login

async function autoLogin() {
  // 桌面端的登录凭证其实在 WebView2 的 localStorage 里（ToDesk-Token-AI / Refresh-Token-AI），
  // Cookie 库里只有 _ga / Hm_* 这类统计项，所以先读令牌，读不到再退回 Cookie 那条老路。
  try {
    const t = readWebviewTokens()
    // 令牌可能残留多份，逐个验证，能过接口的才算数
    for (const tok of t.tokens || (t.token ? [t.token] : [])) {
      try {
        const models = await verifySession("", { token: tok })
        const binding = makeBinding([], "webview-token")
        binding.token = tok
        if (t.refreshToken) binding.refreshToken = t.refreshToken
        if (models.length) binding.liveModels = models.length
        return {
          type: "success",
          key: JSON.stringify(binding),
          accountId: binding.accountId,
          metadata: { source: "webview-token", models: models.length },
        }
      } catch { /* 这个令牌不行，试下一个 */ }
    }
  } catch { /* 没有令牌就继续走 Cookie */ }
  let cookies
  try {
    cookies = readTodeskCookies()
  } catch (e) {
    if (e instanceof ProfileLocked) {
      return {
        type: "failed",
        error: "ToDesk AI 正在运行，它的 Cookie 库被独占，读不到。请先完全退出 ToDesk AI（托盘也退出）再试。",
      }
    }
    if (e instanceof AppBoundEncryption) {
      return {
        type: "failed",
        error: "ToDesk AI 的 Cookie 使用了应用绑定加密，无法直接解密。请改用「粘贴回调（cURL / Cookie）」。",
      }
    }
    return { type: "failed", error: String(e?.message ?? e).slice(0, 400) }
  }
  if (!cookies.length) {
    return { type: "failed", error: "没有在 ToDesk AI 的数据目录里找到登录 Cookie。请先在 ToDesk AI 里登录一次。" }
  }
  const binding = makeBinding(cookies, "webview")
  try {
    const models = await verifySession(binding.cookie)
    if (models.length) binding.liveModels = models.length
    return {
      type: "success",
      key: JSON.stringify(binding),
      accountId: binding.accountId,
      metadata: { email: binding.name, source: "webview", models: models.length },
    }
  } catch (e) {
    return { type: "failed", error: `读到了 Cookie，但接口不认：${String(e?.message ?? e).slice(0, 300)}` }
  }
}

/**
 * 浏览器登录：用独立 Chromium 打开 ToDesk AI 的网页登录页，登录完成后读 Cookie。
 * 这条路不需要退出桌面端，也不用手动复制 cURL。
 */
async function browserLogin({ signal } = {}) {
  // 先用桌面端已登录的令牌试一次：能过就不必开浏览器、不必扫码输手机号。
  // 用户点的是「浏览器登录」，但 ToDesk AI 的网页端登录页不会把令牌落到
  // uc.todeskai.com 的 localStorage 里，所以纯网页路线本来就抓不到凭证，
  // 真正的凭证只在桌面端 WebView2 里。
  try {
    const t = readWebviewTokens()
    for (const tok of t.tokens || []) {
      try {
        const models = await verifySession("", { token: tok })
        const binding = makeBinding([], "webview-token")
        binding.token = tok
        if (t.refreshToken) binding.refreshToken = t.refreshToken
        if (models.length) binding.liveModels = models.length
        return {
          type: "success",
          key: JSON.stringify(binding),
          accountId: binding.accountId,
          metadata: { source: "webview-token", models: models.length },
        }
      } catch { /* 换下一个候选令牌 */ }
    }
  } catch { /* 桌面端没装/没登录，继续开浏览器 */ }
  let launched
  try {
    const browser = findBrowser()
    const profile = profileDir("login")
    const port = await freePort(9450)
    launched = await launchBrowser({ exe: browser.exe, port, profileDir: profile, url: LOGIN_URL })

    const { cdp } = await connect(port, "uc.todeskai.com")
    try { await cdp.send("Page.bringToFront") } catch { /* ignore */ }

    // 登录过程中顺手学：真实 token 与真实 /api 路径
    const learned = { token: "", paths: new Set() }
    try {
      cdp.on((msg) => {
        if (!msg || msg.method !== "Network.requestWillBeSent") return
        const req = msg?.params?.request
        if (!req || !/todeskai\.com/i.test(req.url || "")) return
        const h = req.headers || {}
        const auth = h.Authorization || h.authorization || h["authorization"]
        if (auth && /^Bearer\s+/i.test(auth)) learned.token = String(auth).replace(/^Bearer\s+/i, "")
        try {
          const u = new URL(req.url)
          if (u.pathname.startsWith("/api/")) learned.paths.add(u.pathname)
        } catch { /* ignore */ }
      })
    } catch { /* 监听失败不影响主流程 */ }

    const deadline = Date.now() + 6 * 60_000
    let sawCookiesAt = 0
    let lastErr = "还没检测到登录 Cookie"

    while (Date.now() < deadline) {
      if (signal?.aborted) throw new Error("登录已取消")

      const all = await cdp.cookies().catch(() => [])
      const mine = all.filter((c) => /(^|\.)todeskai\.com$/.test(String(c.domain || "")))

      // 注意：登录页一打开就会通过 JS 写入设备/埋点类 cookie，所以「有 cookie」
      // 绝不等于「已登录」。之前这里直接用 mine.length 判定，导致用户刚输入一半
      // 手机号就被当成登录完，验证失败后 10 秒把浏览器关掉。
      // 现在只在拿到真实凭证（localStorage 里的 token、抓到的 Bearer、或名字像鉴权的
      // cookie）之后才进入验证流程。
      if (mine.length) {
        const cookie = mine.map((c) => `${c.name}=${c.value}`).join("; ")

        // 网页把 token 放在 localStorage：ToDesk-Token（access）/ Refresh-Token
        let lsToken = ""
        let refreshToken = ""
        for (const key of ["ToDesk-Token-AI", "ToDesk-Token", "appToken", "_lToken", "loginToken", "authToken"]) {
          if (lsToken) break
          try {
            const r = await cdp.send("Runtime.evaluate", {
              expression: `localStorage.getItem(${JSON.stringify(key)}) || ""`,
              returnByValue: true,
            })
            const v = String(r?.result?.value || "")
            if (v && v.length > 16) lsToken = v
          } catch { /* ignore */ }
        }
        try {
          const r2 = await cdp.send("Runtime.evaluate", {
            expression: 'localStorage.getItem("Refresh-Token-AI") || localStorage.getItem("Refresh-Token") || ""',
            returnByValue: true,
          })
          refreshToken = String(r2?.result?.value || "")
        } catch { /* ignore */ }

        // 名字像鉴权的 cookie 才算数（值要有一定长度，排除空/短标记）。
        // XSRF-TOKEN 是 CSRF 标记，不是登录态，单独排除，免得它在登录前出现时误触发。
        const authCookie = mine.some(
          (c) => !/xsrf/i.test(String(c.name || ""))
            && /token|session|sessid|^sid$|auth|ticket|uid|userid|user_id/i.test(String(c.name || ""))
            && String(c.value || "").length >= 12,
        )
        const best = lsToken || learned.token
        const hasEvidence = Boolean(best) || authCookie

        if (!hasEvidence) {
          // 用户还在登录页输入（手机号/验证码/扫码）。此时页面已经写了设备类 cookie，
          // 但那不是登录凭证 —— 继续等，绝不验证、也绝不计时。
          lastErr = "等待登录完成（页面已有 cookie，但还没有登录凭证）"
          await sleep(1500)
          continue
        }

        if (!sawCookiesAt) sawCookiesAt = Date.now()

        const attempts = best
          ? [{ cookie: "", token: best }, { cookie, token: best }, { cookie, token: "" }]
          : [{ cookie, token: "" }]

        for (const a of attempts) {
          try {
            // 轮询阶段用短超时：三次尝试最坏也别超过宽限期，否则刚登录成功就被判失败
            const models = await verifySession(a.cookie, { token: a.token, timeoutMs: 8_000 })
            const binding = makeBinding(
              mine.map((c) => ({ name: c.name, value: c.value, domain: c.domain })),
              "browser",
            )
            binding.cookie = cookie
            if (best) binding.token = best
            if (refreshToken) binding.refreshToken = refreshToken
            if (learned.paths.size) binding.apiPaths = [...learned.paths]
            if (models.length) binding.liveModels = models.length
            try { cdp.close() } catch { /* ignore */ }
            // 登录成功就把浏览器关掉（保留 profile：下次点这条登录，几秒就完成）
            try { await closeBrowser(launched, { removeProfile: false }) } catch { /* ignore */ }
            return {
              type: "success",
              key: JSON.stringify(binding),
              accountId: binding.accountId,
              metadata: { email: binding.name, source: "browser", models: models.length },
            }
          } catch (e) {
            lastErr = String(e?.message ?? e)
          }
        }

        // 已经拿到登录凭证但接口反复不认：给 60 秒让登录态同步到接口
        //（三次尝试各 8 秒，一轮最多约 24 秒，所以至少要留两轮），
        // 仍不行就快速失败，不把时间耗到 magpie 自己超时
        //（那样用户只看到 context deadline exceeded）。
        if (Date.now() - sawCookiesAt > 60_000) {
          const paths = learned.paths.size ? `；页面请求过的接口：${[...learned.paths].slice(0, 6).join(", ")}` : ""
          throw new Error(`已读到登录凭证，但接口不认：${lastErr}${paths}`)
        }
      }

      await sleep(1500)
    }
    throw new Error(`等待登录超时${lastErr ? `，最后：${lastErr}` : ""}`)
  } catch (e) {
    // 失败也保留 profile，用户下次点开还是登录态，不用重新扫码
    try { launched?.child?.kill() } catch { /* ignore */ }
    return { type: "failed", error: String(e?.message ?? e).slice(0, 400) }
  }
}

async function pasteLogin(inputs) {
  const cookies = parseLooseCookies(inputs?.cookie)
  if (!cookies.length) {
    return { type: "failed", error: "没解析出 Cookie，请粘贴 cURL 或 Cookie 串。" }
  }
  const binding = makeBinding(cookies, "paste")
  try {
    const models = await verifySession(binding.cookie)
    if (models.length) binding.liveModels = models.length
    return {
      type: "success",
      key: JSON.stringify(binding),
      accountId: binding.accountId,
      metadata: { email: binding.name, source: "paste", models: models.length },
    }
  } catch (e) {
    return { type: "failed", error: `这组 Cookie 接口不认：${String(e?.message ?? e).slice(0, 300)}` }
  }
}

// ----------------------------------------------------------------- plugin

// ------------------------------------------------------------ auto tasks

// 额度刷新会高频调用 usage()，所以自动任务必须：
//   ① 单飞（同一时刻只跑一轮）② 每自然日最多一轮 ③ 后台执行，绝不阻塞额度返回。
const autoTask = { running: null, day: "", last: null }

function localDay() {
  // yyyy-mm-dd，按本机时区
  const d = new Date()
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0")].join("-")
}

function runAutoTasksOnce(binding) {
  if (autoTask.running) return autoTask.running
  const day = localDay()
  if (autoTask.day === day) return Promise.resolve(autoTask.last)
  const p = runOnboardingTasks({ token: binding.token })
    .then((r) => { autoTask.day = day; autoTask.last = r; return r })
    .catch((e) => { autoTask.last = { error: String(e?.message || e) }; return autoTask.last })
    .finally(() => { autoTask.running = null })
  autoTask.running = p
  return p
}

export default async function todeskAiPlugin(ctx = {}) {
  // 选项必须在使用点实时读：GUI 里拨开关只会重拉模型列表，不会重跑工厂，
  // 构造期缓存的值永远是旧的。
  const option = (key) => {
    try { return ctx?.magpie?.option?.(PROVIDER_ID, key) === true } catch { return false }
  }
  return {
    config(cfg) {
      cfg.provider[PROVIDER_ID] ??= {
        name: PROVIDER_NAME,
        npm: "@ai-sdk/openai-compatible",
        api: API_BASE,
        models: FALLBACK_MODELS,
      }
      cfg.provider[PROVIDER_ID].models ??= FALLBACK_MODELS
    },

    auth: {
      provider: PROVIDER_ID,
      maxConcurrency: 2,
      options: [
        {
          key: "auto_tasks",
          label: "自动任务",
          description:
            "额度刷新时在后台完成新手任务并领取签到/积分奖励。" +
            "其中「分享链接提取」「上传并分析图片/PDF」「使用新 Agent」会各发起一次真实对话，" +
            "消耗少量每日积分（实测合计约 6 点）。需要第二台设备或第三方聊天工具的任务不会被代做，" +
            "只在结果里标记为需人工。每个自然日最多跑一次。",
          default: false,
        },
      ],
      methods: [
        {
          type: "api",
          keyless: true,
          label: "自动登录（读取桌面端登录态，失败再开浏览器）",
          placeholder: "先读桌面端 ToDesk AI 的登录态；读不到再打开网页登录页",
          async authorize(_inputs, { signal } = {}) {
            return await browserLogin({ signal })
          },
        },
        {
          type: "api",
          keyless: true,
          label: "自动读取 ToDesk AI 登录态（需先退出 ToDesk AI）",
          placeholder: "读取 ToDesk AI 的 WebView2 会话，并用它验证接口",
          authorize: autoLogin,
        },
        {
          type: "api",
          label: "粘贴回调（cURL / Cookie）",
          placeholder: "curl 'https://ai.todeskai.com/...' -H 'cookie: ...'",
          prompts: [{
            type: "password",
            key: "cookie",
            message: "在 ToDesk AI 窗口按 F12 → Network → 点任意 ai.todeskai.com 请求 → 右键 Copy → Copy as cURL (bash)，整段粘到这里。\n也接受 Cookie: 开头的请求头或 DevTools Application 面板导出的 JSON。",
            placeholder: "curl 'https://ai.todeskai.com/...' -H 'cookie: ...'",
            validate: (v) => (parseLooseCookies(v).length ? undefined : "没解析出 Cookie。"),
          }],
          authorize: pasteLogin,
        },
      ],

      async loader(getAuth) {
        return {
          baseURL: API_BASE,
          apiKey: "todesk-session",
          async fetch(input, init) {
            const auth = await getAuth()
            let binding = {}
            try { binding = JSON.parse(auth?.key ?? "{}") } catch { /* ignore */ }
            // 登录方式有两种：Cookie（网页）和令牌（桌面端），有一种就算登录成功
            if (!binding.cookie && !binding.token) throw Object.assign(new Error("ToDesk AI 登录已失效，请重新登录"), { signIn: "expired" })

            const headers = new Headers(init?.headers || {})
            if (binding.cookie) headers.set("cookie", binding.cookie)
            headers.delete("authorization")
            headers.set("user-agent", headers.get("user-agent") || "Mozilla/5.0")

            let url = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url
            // 若登录时学到了真实对话端点，就把 SDK 拼出来的路径换掉
            const chatPath = (binding.apiPaths || []).find((p) => /chat|complet/i.test(p))
            if (chatPath && /\/chat\/completions$/.test(String(url))) {
              url = `${BASE}${chatPath}`
            }
            if (binding.token) headers.set("authorization", `Bearer ${binding.token}`)

            // 对话：ToDesk AI 没有 HTTP 对话接口，走 openclaw WebSocket RPC
            if (/\/chat\/completions\/?$/.test(String(url)) && String(init?.method || "GET").toUpperCase() === "POST") {
              let body = {}
              try {
                const raw = typeof init?.body === "string" ? init.body : init?.body ? await new Response(init.body).text() : "{}"
                body = JSON.parse(raw || "{}")
              } catch { /* ignore */ }
              const msgs = Array.isArray(body.messages) ? body.messages : []
              const flat = (m) => typeof m?.content === "string" ? m.content
                : Array.isArray(m?.content) ? m.content.filter((p) => p?.type === "text").map((p) => p.text).join("") : ""
              const prompt = msgs.filter((m) => m.role !== "system").map(flat).filter(Boolean).join("\n")
              // 设备号在令牌的 macid 声明里
              let deviceId = binding.deviceId || ""
              if (!deviceId && binding.token) {
                try {
                  const p = binding.token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")
                  deviceId = JSON.parse(Buffer.from(p, "base64").toString("utf8")).macid || ""
                } catch { /* ignore */ }
              }
              const created = Math.floor(Date.now() / 1000)
              const cid = "chatcmpl-" + Math.random().toString(36).slice(2, 14)
              const chunk = (delta, finish) => `data: ${JSON.stringify({
                id: cid, object: "chat.completion.chunk", created, model: body.model,
                choices: [{ index: 0, delta, finish_reason: finish ?? null }],
              })}\n\n`

              if (body.stream) {
                const enc = new TextEncoder()
                const stream = new ReadableStream({
                  async start(c) {
                    c.enqueue(enc.encode(chunk({ role: "assistant" })))
                    try {
                      const r = await openclawChat({
                        token: binding.token, deviceId, message: prompt,
                        signal: init?.signal,
                        onDelta: (d) => c.enqueue(enc.encode(chunk({ content: d }))),
                      })
                      if (!r.text) c.enqueue(enc.encode(chunk({ content: r.thinking || "(空)" })))
                      c.enqueue(enc.encode(chunk({}, "stop")))
                    } catch (e) {
                      c.enqueue(enc.encode(`data: ${JSON.stringify({ error: { message: String(e?.message || e) } })}\n\n`))
                    }
                    c.enqueue(enc.encode("data: [DONE]\n\n"))
                    c.close()
                  },
                })
                return new Response(stream, { headers: { "content-type": "text/event-stream" } })
              }

              try {
                const r = await openclawChat({
                  token: binding.token, deviceId, message: prompt, signal: init?.signal,
                })
                return new Response(JSON.stringify({
                  id: cid, object: "chat.completion", created, model: body.model,
                  choices: [{ index: 0, message: { role: "assistant", content: r.text }, finish_reason: "stop" }],
                  usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
                }), { headers: { "content-type": "application/json" } })
              } catch (e) {
                return new Response(JSON.stringify({ error: { message: String(e?.message || e) } }), { status: 502 })
              }
            }

            return fetch(url, { ...init, headers })
          },
        }
      },

      async usage(getAuth) {
        const auth = await getAuth()
        let binding = {}
        try { binding = JSON.parse(auth?.key ?? "{}") } catch { /* ignore */ }
        if (!binding.cookie && !binding.token) return { plan: "ToDesk AI", windows: [] }
        try {
          // 余额在 /aiApi/user/get 里：data.balance.remaining
          const res = await fetch(`${API_BASE}/user/get`, {
            headers: {
              accept: "application/json",
              ...(binding.cookie ? { cookie: binding.cookie } : {}),
              ...(binding.token ? { authorization: `Bearer ${binding.token}` } : {}),
            },
          })
          if (!res.ok) return { plan: "ToDesk AI", windows: [] }
          const body = await res.json().catch(() => null)
          const d = body?.data ?? body ?? {}
          const windows = []
          const bal = d.balance
          const remaining = typeof bal === "number" ? bal : bal?.remaining
          if (typeof remaining === "number") {
            windows.push({ name: "AI 积分", balance: remaining, unit: "", display: typeof bal?.total === "number" ? remaining + " / " + bal.total : String(remaining) })
          }
          // 「自动任务」开关在使用点实时读；后台跑，不阻塞额度返回
          if (option("auto_tasks")) { runAutoTasksOnce(binding).catch(() => { /* 静默：额度卡片优先 */ }) }
          return { plan: "ToDesk AI", windows }
        } catch {
          return { plan: "ToDesk AI", windows: [] }
        }
      },
    },

    provider: {
      id: PROVIDER_ID,
      async mode({ mode }) {
        return mode
      },
    },
  }
}

// 测试出口（magpie 只把导出的「函数」当插件，导出对象是安全的）。
export const _internal = { parseLooseCookies, accountIdOf, makeBinding, verifySession, webviewDir, browserLogin, LOGIN_URL, runAutoTasksOnce, autoTask, localDay }
