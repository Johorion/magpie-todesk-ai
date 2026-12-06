// ToDesk AI 新手任务自动化
//
// 依据实测：/aiApi/user/tasks/{id}/complete 只对「服务端不校验行为」的任务生效
// （实测 set_workspace 直接 complete 即 +100；其余返回 completed:false，
//  必须先做出真实行为，服务端才会记账）。所以本模块的策略是：
//   1. 先读任务表，跳过已完成的；
//   2. 每个任务先做「真实动作」（上传 / 对话 / 装技能 / 建定时任务），
//      再补一次 complete；
//   3. 需要第二台设备或第三方聊天工具的，标记 needs_human，不假装成功。
import { openclawChat, openclawRpc } from "./openclaw.mjs";
import { claimsOf } from "./openclaw.mjs";

const BASE = "https://ai.todeskai.com/aiApi";

// 最小合法 1x1 PNG 与最小合法 PDF（不依赖外部文件）
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const MINIMAL_PDF = Buffer.from(
  "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n" +
  "3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Contents 4 0 R>>endobj\n" +
  "4 0 obj<</Length 44>>stream\nBT /F1 12 Tf 20 100 Td (hello) Tj ET\nendstream\nendobj\ntrailer<</Root 1 0 R>>\n%%EOF\n",
  "latin1",
);

function headers(token) {
  return {
    authorization: "Bearer " + token,
    accept: "application/json",
    "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36 Edg/158.0.0.0",
  };
}

async function api(token, path, { method = "GET", body, form, query } = {}) {
  const url = new URL(BASE + path);
  for (const [k, v] of Object.entries(query || {})) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
  const h = { ...headers(token) };
  let payload;
  if (form) payload = form;
  else if (body !== undefined) { h["content-type"] = "application/json"; payload = JSON.stringify(body); }
  const r = await fetch(url, { method, headers: h, body: payload });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON 保留原文 */ }
  return { status: r.status, json, text };
}

/**
 * leveldb 里会残留多枚历史令牌，只有部分能通过鉴权。
 * 逐个打一次 /user/tasks，返回第一个可用的。
 */
export async function pickWorkingToken(candidates, log = () => {}) {
  const list = Array.isArray(candidates) ? candidates : [candidates];
  for (const tok of list.filter(Boolean)) {
    try {
      const r = await api(tok, "/user/tasks");
      if (r.json?.code === "SUCCESS" || r.json?.code === 0) return tok;
      log(`  跳过失效令牌 …${String(tok).slice(-8)}`);
    } catch { /* 网络异常继续下一枚 */ }
  }
  return null;
}

async function upload(token, buf, filename, type) {
  const form = new FormData();
  form.append("file", new Blob([buf], { type }), filename);
  const res = await api(token, "/upload", { method: "POST", form });
  if (res.json?.code !== "SUCCESS" && res.json?.code !== 0) {
    throw new Error(`上传 ${filename} 失败: ${res.json?.message || res.json?.msg || res.text.slice(0, 80)}`);
  }
  return res.json.data;
}

async function readTasks(token) {
  const res = await api(token, "/user/tasks");
  const map = {};
  for (const g of res.json?.data?.groups || []) {
    for (const t of g.tasks || []) map[t.task_id] = { ...t, group: g.name };
  }
  return map;
}

async function markComplete(token, taskId) {
  const res = await api(token, `/user/tasks/${taskId}/complete`, { method: "POST", body: {} });
  return res.json?.data || { completed: false, error: res.json?.message };
}

/**
 * 执行新手任务自动化。
 * @returns {{results: Array, balanceBefore: any, balanceAfter: any}}
 */
export async function runOnboardingTasks({
  token,
  deviceId,
  agentId,
  link = "https://www.baidu.com",
  cronExpr = "0 10 * * *",
  tz = "Asia/Shanghai",
  log = () => {},
} = {}) {
  if (!token) throw new Error("缺少 ToDesk AI 令牌");
  const claims = claimsOf(token);
  deviceId = deviceId || claims.macid || "";
  agentId = String(agentId || claims.id || "");

  const balance = async () => (await api(token, "/user/balance/summary")).json?.data;
  const balanceBefore = await balance();
  const before = await readTasks(token);
  const results = [];

  const record = (id, title, status, detail) => {
    results.push({ id, title, status, detail });
    log(`${status === "done" ? "✓" : status === "skipped" ? "–" : status === "needs_human" ? "⚠" : "✗"} ${id}  ${title || ""}  ${detail || ""}`);
  };

  // 需要第二台设备 / 第三方聊天工具，本机无法代做
  const HUMAN_ONLY = {
    first_registration: "注册事件已过期，无法补做",
    multi_device_login: "需要第二台设备真实登录同一账号",
    cross_device_file: "需要两台在线设备之间传输文件",
    bind_chat_tool: "需要飞书/Telegram/钉钉等第三方账号授权",
    clawbot_command: "需要从已绑定的聊天工具里发一条消息",
  };

  // 各任务的「真实动作」
  const ACTIONS = {
    set_workspace: async () => {
      // 实测：服务端不校验，直接 complete 即得分
      return "无需真实动作";
    },
    upload_image: async () => {
      const f = await upload(token, PNG_1X1, "magpie-task.png", "image/png");
      await openclawChat({
        token, deviceId, agentId,
        message: "描述这张图片",
        attachments: [f],
      });
      return `已上传并分析 ${f.file_id}`;
    },
    upload_pdf: async () => {
      const f = await upload(token, MINIMAL_PDF, "magpie-task.pdf", "application/pdf");
      await openclawChat({
        token, deviceId, agentId,
        message: "这个 PDF 里写了什么",
        attachments: [f],
      });
      return `已上传并读取 ${f.file_id}`;
    },
    share_link_extract: async () => {
      const r = await openclawChat({ token, deviceId, agentId, message: `打开并总结这个网页 ${link}` });
      return `已提取 ${link}（回复 ${String(r.text).length} 字）`;
    },
    install_skill: async () => {
      const res = await api(token, "/skills", { query: { limit: 400 } });
      const list = res.json?.data?.list || [];
      const pick = list.find((s) => !s.is_installed) || list.find((s) => s.is_installed);
      if (!pick) throw new Error("技能列表为空");
      const r = await api(token, `/skills/${pick.id}/install`, { method: "POST", query: { agentId } });
      if (r.json?.code !== "SUCCESS" && r.json?.code !== 0) throw new Error(r.json?.message || "安装失败");
      return `已安装 ${pick.name}`;
    },
    create_schedule_task: async () => {
      // 实测：schedule 是严格 oneOf（多余字段会被拒），payload 必须是
      // {kind:"agentTurn", message:"..."}；name / enabled 为必填。
      const body = {
        name: "magpie 自检提醒",
        enabled: true,
        agentId,
        schedule: { kind: "cron", expr: cronExpr, tz },
        payload: { kind: "agentTurn", message: "说一句话证明定时任务跑起来了" },
      };
      const r = await api(token, "/openclaw/cron/jobs", { method: "POST", body });
      if (r.json?.code !== "SUCCESS" && r.json?.code !== 0) {
        throw new Error(`${r.json?.message || r.text.slice(0, 120)}`);
      }
      return `已创建任务 ${r.json?.data?.id ?? ""}`;
    },
    use_agent: async () => {
      // 「使用新 Agent」必须是**非默认** agent。先列出来，挑一个 id 不等于默认账号 id 的。
      const listed = await openclawRpc({
        token, deviceId, calls: [{ method: "agents.list", params: {} }],
      });
      const agents = listed?.data?.agents || listed?.agents || [];
      const pick = agents.find((a) => String(a.id || a.agentId || "") !== String(agentId));
      if (!pick) throw new Error(`没有非默认 agent（共 ${agents.length} 个），请先在 ToDesk AI 里新建`);
      const useId = String(pick.id || pick.agentId);
      const r = await openclawChat({
        token, deviceId, agentId: useId, clearSession: true,
        message: "只回复一个字：好",
      });
      return `已用 agent ${useId}（回复 ${String(r.text).slice(0, 12)}）`;
    },
  };

  for (const [id, task] of Object.entries(before)) {
    if (task.is_completed) { record(id, task.title, "skipped", "已完成"); continue; }
    if (HUMAN_ONLY[id]) { record(id, task.title, "needs_human", HUMAN_ONLY[id]); continue; }
    const act = ACTIONS[id];
    if (!act) { record(id, task.title, "needs_human", "暂无自动化方案"); continue; }
    try {
      const detail = await act();
      const m = await markComplete(token, id);
      const after = await readTasks(token);
      if (after[id]?.is_completed) {
        record(id, task.title, "done", `${detail}；+${m.points_granted ?? task.points} 积分`);
      } else {
        record(id, task.title, "failed", `${detail}，但服务端未记账`);
      }
    } catch (e) {
      record(id, task.title, "failed", String(e?.message || e).slice(0, 160));
    }
  }

  // 顺手领每日签到与可领积分
  for (const [name, path] of [["签到", "/user/signin/claim"], ["积分", "/user/scores/claim"]]) {
    const r = await api(token, path, { method: "POST" });
    log(`  ${name}: ${r.json?.message || r.json?.msg || r.json?.code || r.status}`);
  }

  const balanceAfter = await balance();
  return { results, balanceBefore, balanceAfter };
}

export const _fixtures = { PNG_1X1, MINIMAL_PDF };
