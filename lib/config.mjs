// cookies.mjs 需要一个 userDataDir 解析函数；这里让它指向 ToDesk AI 的 WebView2 目录。
// 名字沿用上游的 quarkUserDataDir，避免改动 copied 的读取器逻辑。
import path from "node:path"
import os from "node:os"

export function quarkUserDataDir(env = process.env) {
  const explicit = env.TODESK_WEBVIEW_DIR || env.TODESK_USER_DATA_DIR
  if (explicit) return explicit
  const base = env.LOCALAPPDATA || env.APPDATA || os.homedir()
  return path.join(base, "com.todesk.ai", "EBWebView")
}
