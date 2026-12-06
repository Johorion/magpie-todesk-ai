#!/usr/bin/env bun
// ToDesk AI 新手任务一键自动化
//   bun claim-tasks.mjs              正常执行
//   bun claim-tasks.mjs --dry-run    只读任务表，不做任何动作
import { readWebviewTokens } from "./lib/webview-token.mjs";
import { runOnboardingTasks, pickWorkingToken } from "./lib/tasks.mjs";

const dryRun = process.argv.includes("--dry-run");

const t = readWebviewTokens({});
const token = await pickWorkingToken(t.tokens, console.log);
if (!token) {
  console.error("读不到可用的 ToDesk AI 登录态。请先登录 ToDesk AI，然后完全退出它（它的凭证库是独占锁的）。");
  process.exit(1);
}
console.log(`凭证 ok（候选 ${t.tokens.length} 枚，来源 ${t.source || "webview-token"}）\n`);

if (dryRun) {
  const { results, balanceBefore } = await runOnboardingTasks({ token, log: console.log });
  console.log("\n[dry-run] 上面已列出全部任务状态；余额:", JSON.stringify(balanceBefore));
  process.exit(0);
}

const out = await runOnboardingTasks({ token, log: console.log });

const done = out.results.filter((r) => r.status === "done").length;
const skipped = out.results.filter((r) => r.status === "skipped").length;
const human = out.results.filter((r) => r.status === "needs_human").length;
const failed = out.results.filter((r) => r.status === "failed").length;

console.log(`\n合计：新完成 ${done} · 原本已完成 ${skipped} · 需人工 ${human} · 失败 ${failed}`);
console.log("余额 前:", JSON.stringify(out.balanceBefore?.detail ?? out.balanceBefore));
console.log("余额 后:", JSON.stringify(out.balanceAfter?.detail ?? out.balanceAfter));
if (human) {
  console.log("\n需要你本人完成的：");
  for (const r of out.results.filter((x) => x.status === "needs_human")) console.log(`  ⚠ ${r.id}  ${r.detail}`);
}
