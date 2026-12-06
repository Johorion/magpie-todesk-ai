# 更新记录

## 0.4.0 — 2026-12-06

新增插件选项「自动任务」。

- 位置：供应商卡片 → 插件选项 → `auto_tasks`（默认**关闭**）。
  开启后额度刷新时在后台完成新手任务并领取签到/积分奖励。
- 按宿主规矩实现（选项必须在**使用点实时读**，拨开关只重拉模型列表、不重跑工厂）：
  工厂签名改为 `todeskAiPlugin(ctx = {})`，用
  `ctx?.magpie?.option?.(PROVIDER_ID, "auto_tasks") === true` 在 `usage()` 里实时判断，
  不在构造期缓存。
- 三道闸，避免高频 `usage()` 变成刷任务：
  ① 单飞（同一时刻只跑一轮）② 每自然日最多一轮 ③ 后台执行不阻塞额度返回。
- 实测：
  ```
  开关关：usage 83ms  windows=[AI 积分 3117 / 3200]  option 读取 1 次
  开关开：usage 70ms 立刻返回（未被任务阻塞）        option 读取 1 次
  后台任务：12 项 skipped（已完成）· 5 项 needs_human · 0 失败
  当日去重键：2026-12-06   单飞状态：已结束
  ```
- 顺带修一处真实缺陷：非流式 `chat/completions` 分支仍在读不存在的
  `binding.deviceId`，导致设备号为空、握手必失败；改为从令牌 `macid` 声明解出。
- 说明：`needs_human` 的 5 项（首次注册、多设备登录、跨设备文件、
  绑定聊天工具、从聊天工具发消息）受物理条件限制，插件不代做也不谎报成功。

## 0.3.2 — 2026-12-06

新增：ToDesk AI 新手任务自动化。

- 入口：`bun claim-tasks.mjs`（加 `--dry-run` 只看状态不做动作）。
- 实现：`lib/tasks.mjs`，凭证复用桌面端登录态。
- 关键实测结论：
  - `POST /aiApi/user/tasks/{id}/complete` **只对不校验行为的任务有效**
    （`set_workspace` 直接 complete 即 +100；其余返回 `completed:false`，必须先做出真实行为）。
  - 上传：`POST /aiApi/upload` multipart 字段名 `file`，返回 `{key,file_id,filename,size,url}`；
    上传本身即让 `upload_image` / `upload_pdf` 记账。
  - `chat.send` 的附件字段是 **`attachments`**（不是 files），另支持 `model`。
  - 定时任务：必填 `name` / `enabled` / `schedule` / `payload`；
    `schedule` 是严格 oneOf，多余字段直接拒（`timezone` 不行，必须 `tz`），
    实测可用 `{kind:"cron", expr:"0 10 * * *", tz:"Asia/Shanghai"}`；
    `payload` 必须是 `{kind:"agentTurn", message:"..."}`。
  - 技能：`GET /skills` 取 `data.list[].is_installed`，`POST /skills/{id}/install?agentId=`。
  - `use_agent` 要用**非默认 agent**：先 `agents.list`，挑 id 不等于账号 id 的（实测形如 `<agentId>_a1`）。
  - 领取：`POST /user/signin/claim`（每日一次）、`POST /user/scores/claim`。
- 结果：可自动化的任务全部完成，activity 积分 2900 → 3000，0 失败。
- 无法自动化（需本人，插件如实标记 `needs_human`，不假装成功）：
  `first_registration`（注册事件已过期）、`multi_device_login`、
  `cross_device_file`（需第二台设备）、`bind_chat_tool`、`clawbot_command`（需第三方聊天工具授权）。
- 顺带修正：`readWebviewTokens` 返回的是**候选列表**（leveldb 残留 16 枚历史令牌，
  只有部分能过鉴权），新增 `pickWorkingToken()` 逐个验 `/user/tasks` 后取可用的一枚。
- `openclaw.mjs`：新增通用 `openclawRpc()`；会话缓存键改为 `token::agentId`，
  并支持 `clearSession` 强制新建。
- 回归：网关并发 4 路 → `1 / 2 / 3 / 4` 全对。

## 0.3.1 — 2026-12-06

修复「连接中断 / 回复串台」。

- 现象：magpie 里调用 todesk 模型报连接中断，或回复内容错位——问「只回复数字 1」答「4」。
- 根因（实测，非推测）：0.3.0 复用 `sessions.list` 的第一个会话，且**不按 runId 过滤事件**。
  magpie 的 agent 默认并发 2，同一 sessionKey 上多个 run 的事件流互相穿插，
  每个请求都会读到别人的 delta，甚至读到空。
  并发 4 路复现：`[2]→2  [4]→空  [3]→4  [1]→3`，四条全错。
- 修复三处：
  1. **按 runId 过滤**：从 `chat.send` 响应里取 `data.runId`，
     只接收 `payload.runId` 相同的 `agent` / `chat` 事件。
  2. **专用会话**：首次使用调 `sessions.create {agentId, title:"magpie"}` 并缓存，
     不再占用用户真实会话（副作用：对话不再写进 ToDesk AI 的历史记录）。
  3. **串行队列**：同一时刻只跑一个 openclaw run，彻底消除同会话并发。
- 另外把 RPC 响应改为按帧 id 精确唤醒（`k1 === 0x1c`），不再靠到达顺序猜。
- 验证：干净进程并发 4 路 `只回复数字N` → `1 / 2 / 3 / 4` 全对，会话数 1。

## 0.3.0 — 2026-12-06

**对话打通。** 7 个模型全部可用，流式与非流式都支持。

- 根因：ToDesk AI 的对话**不是 HTTP 接口**。之前插件按 OpenAI 规范 POST
  `/aiApi/chat/completions`，服务端根本没有这个路由，所以稳定 404。
  实测 `/aiApi` 下 45 个接口里没有任何 chat 端点。
- 真实通道：`wss://ai.todeskai.com/api/openclaw`，WebSocket + MessagePack 二进制 RPC。
  由本地 agent 运行时（`zagent.exe`，明文 Node 包）承载，前端只做展示。
- 协议细节（全部来自抓包实测，非推测）：
  - 帧头：4 字节 id（大端）+ 1 字节类型 + 1 字节子类型；
    类型 `0x0c/0x18/0x28/0x30/0x38` 不带长度字段，msgpack 紧跟第 6 字节；
    其余类型带 4 字节**小端**长度，msgpack 从第 10 字节开始。
  - 客户端请求 id 必须为**奇数且非零**，否则服务端回
    `client streamId must be odd & non-zero`。
  - 握手：服务端下发 `connect.challenge` → 客户端回 connect 帧
    （`capabilities` / `minProtocol:3` / `client` / `role:operator` /
    `scopes:["operator.admin"]` / `device.id` / `auth.token`）。
  - 鉴权：桌面端 `ToDesk-Token-AI` 可直接作为 `auth.token`，无需另取令牌。
    设备号取令牌声明里的 `macid`。
  - 发消息：`chat.send { sessionKey, message, idempotencyKey }`；
    回复以 `agent` 事件逐帧 `data.delta` 流式返回，`data.messageEnd` 收尾。
- 实现：新增 `lib/openclaw.mjs`，自带极简 msgpack 编解码，零第三方依赖；
  `loader.fetch` 拦截 `/chat/completions` 改走该通道，再转成标准
  OpenAI SSE / JSON 返回给 magpie。
- 实测（magpie 网关 `127.0.0.1:3425`）：
  - 非流式 7/7 通过，单条 1.7–2.2s：
    `deepseek-v4.1-flash` / `glm-5.3-flash` / `qwen3.8-flash` /
    `kimi-k2.7-code` / `step-5-preview` / `glm-5v-turbo` / `kimi-k3.1-pro`
  - 流式：`content-type: text/event-stream`，delta 逐段到达，`data: [DONE]` 收尾，2.0s
  - 额度真实扣减：daily `200 → 173`

## 0.2.2 — 2026-12-06

修复浏览器登录时「手机号还没输完，浏览器自己关掉」。

- 根因：登录页一打开就会通过 JS 写入统计/设备类 cookie（`_ga`、`_gid`、`Hm_*`、`HMACCOUNT`，实测 7 个），
  旧代码用「有任意 todeskai.com cookie」就当作登录完成，立刻去调接口验证；
  验证自然失败，10 秒后抛错并结束 `authorize`，浏览器随之被关掉。
- 改法：只在拿到真实登录凭证后才验证 —— `localStorage` 里的 `ToDesk-Token` / `Refresh-Token` /
  `_lToken` / `loginToken` / `appToken`、抓到的 `Authorization: Bearer`、或名字像鉴权的 cookie
  （`XSRF-TOKEN` 这类 CSRF 标记排除）。没有凭证就一直等，不验证、不计时。
- 验证宽限期 10s → 60s，单次校验超时 15s → 8s，避免三次尝试本身撑爆宽限期。
- 实测：干净档案打开登录页，cookie 7 个全是统计类、localStorage 无 token，判定 `hasEvidence=false`；
  调 `browserLogin()` 观察 45 秒，全程不返回、不关浏览器，到主动中止才结束。

## 0.2.1 — 2026-12-06

- 浏览器登录（CDP 接管 Chrome/Edge）、从 ToDesk AI 桌面端读 WebView2 会话、粘贴 cURL/Cookie 三种登录方式。
- 7 个模型，走 `https://ai.todeskai.com/api/v1`。
