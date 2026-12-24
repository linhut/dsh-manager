#!/usr/bin/env node
/**
 * DSH Manager
 * (c) 2026 Jose AI (https://www.linhut.cn)
 * https://github.com/linhut/dsh-manager
 * Licensed under the MIT License. See the LICENSE file for details.
 */

/**
 * Agent2API 模型路由同步 CLI
 *
 * 用法：
 *   node scripts/sync-agent2api-routes.mjs                  # 预览差异（不写盘）
 *   node scripts/sync-agent2api-routes.mjs --apply          # 执行同步（自动备份）
 *   node scripts/sync-agent2api-routes.mjs --json           # 输出 JSON 供程序消费
 *   node scripts/sync-agent2api-routes.mjs --profile=web --target=dsh
 *
 * 参数：
 *   --apply              写盘（默认只预览）
 *   --json               以 JSON 输出结果
 *   --profile=<name>     只处理指定 dsh profile（默认全部含 llm-pi-ai 的 profile）
 *   --target=dsh,workbuddy  只处理指定目标（默认两个都处理）
 *   --base-url=<url>     覆盖网关地址（默认取 patch 中 provider.baseURL）
 *   --api-key=<key>      覆盖网关密钥（默认读环境变量/凭据文件）
 *   --any-model          放开路由过滤，同步网关目录内全部可同步模型
 *                        （默认只同步网关里已配置模型路由 / 已设账号顺序的模型）
 */

import { planAgent2APISync, applyAgent2APISync } from '../packages/core/src/agent2api-sync.js';

function parseArgs(argv) {
  const out = { apply: false, json: false, all: false };
  for (const arg of argv) {
    if (arg === '--apply') out.apply = true;
    else if (arg === '--json') out.json = true;
    else if (arg === '--all') out.all = true;
    else if (arg === '--any-model') out.anyModel = true;
    else if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg.startsWith('--profile=')) out.profile = arg.slice(10).trim();
    else if (arg.startsWith('--include=')) out.include = arg.slice(10).split(',').map((s) => s.trim()).filter(Boolean);
    else if (arg.startsWith('--target=')) out.target = arg.slice(9).split(',').map((s) => s.trim()).filter(Boolean);
    else if (arg.startsWith('--base-url=')) out.baseURL = arg.slice(11).trim();
    else if (arg.startsWith('--api-key=')) out.apiKey = arg.slice(10).trim();
    else if (arg.startsWith('--workbuddy=')) out.workbuddyFile = arg.slice(12).trim();
  }
  return out;
}

function line(icon, text) { return `${icon} ${text}`; }

function printHuman(plan, result) {
  const g = plan.gateway;
  console.log('Agent2API 模型路由同步');
  console.log('─'.repeat(56));
  console.log(`网关        ${g.baseURL}`);
  console.log(`provider    ${g.providerName}（apiKeyEnv: ${g.apiKeyEnv}）`);
  console.log(`模型目录    ${g.totalModels} 个可同步 ${g.syncable} 个${g.routed != null ? `｜已设路由 ${g.routed} 个` : '｜未收窄（--any-model）'}`);
  if (plan.unrouted && plan.unrouted.length) {
    console.log(`未设路由    ${plan.unrouted.length} 个不参与同步（网关未绑定 provider / 未设账号顺序；需要时加 --any-model）`);
  }
  if (plan.filtered.length) {
    console.log(`已跳过      ${plan.filtered.length} 个（非对话/无容量声明）`);
    for (const f of plan.filtered.slice(0, 8)) console.log(`            - ${f.id}：${f.reason}`);
    if (plan.filtered.length > 8) console.log(`            ... 其余 ${plan.filtered.length - 8} 个略`);
  }

  if (plan.targets.dsh) {
    console.log('\ndsh profile patch');
    if (!plan.targets.dsh.length) console.log(line('✗', '未找到含 llm-pi-ai 的 cordis.patch.yml'));
    for (const t of plan.targets.dsh) {
      console.log(`  [${t.profile}] ${t.file}`);
      console.log(`    本地 ${t.localCount} 条｜待新增 ${t.missing.length}｜别名跳过 ${(t.aliasMissing || []).length}｜网关无对应 ${t.stale.length}｜参数差异 ${t.drift.length}`);
      for (const m of t.missing) console.log(`    + ${m.id}  (ctx ${m.contextWindow} / out ${m.maxTokens})`);
      for (const s of t.stale) console.log(`    ! ${s.id}：${s.reason}（保留不删）`);
      for (const d of t.drift) console.log(`    ~ ${d.id}：本地 ${d.local.contextWindow}/${d.local.maxTokens}，网关 ${d.gateway.contextWindow}/${d.gateway.maxTokens}（不自动改）`);
    }
  }

  if (plan.targets.workbuddy) {
    const t = plan.targets.workbuddy;
    console.log('\nWorkBuddy models.json');
    console.log(`  ${t.file}${t.exists ? '' : '（不存在）'}`);
    console.log(`    本地 ${t.localCount} 条｜待新增 ${t.missing.length}｜别名跳过 ${(t.aliasMissing || []).length}｜网关无对应 ${t.stale.length}｜参数差异 ${t.drift.length}`);
    for (const m of t.missing) console.log(`    + ${m.id}  (in ${m.contextWindow} / out ${m.maxTokens})`);
    for (const s of t.stale) console.log(`    ! ${s.id}：${s.reason}（保留不删）`);
  }

  if (plan.aliases && plan.aliases.length) {
    console.log('\n已识别但默认不同步的别名/档位模型　（如需同步用 --include=id1,id2 或 --all）');
    console.log('  ' + plan.aliases.map((a) => a.id).join('、'));
  }

  if (plan.warnings.length) {
    console.log('\n提示');
    for (const w of plan.warnings) console.log('  · ' + w);
  }

  if (result) {
    console.log('\n执行结果');
    console.log(`  写入条目    ${result.written}`);
    for (const b of result.backups) console.log(`  备份        ${b}`);
    if (!result.written) console.log('  状态        无变更（本地已是最新）');
  } else {
    console.log('\n预览模式：未写盘。加 --apply 执行同步。');
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('用法：node scripts/sync-agent2api-routes.mjs [--apply] [--json] [--all] [--include=id1,id2] [--any-model] [--profile=web] [--target=dsh,workbuddy] [--base-url=URL] [--api-key=KEY]');
    return;
  }
  const targets = args.target;
  const options = {
    baseURL: args.baseURL,
    apiKey: args.apiKey,
    profile: args.profile,
    workbuddyFile: args.workbuddyFile,
    routedOnly: !args.anyModel,
    includeDsh: !targets || targets.includes('dsh'),
    includeWorkBuddy: !targets || targets.includes('workbuddy'),
  };

  let plan;
  try {
    plan = await planAgent2APISync(options);
  } catch (err) {
    const msg = '同步失败：' + (err?.message || String(err));
    if (args.json) console.log(JSON.stringify({ ok: false, error: msg }, null, 2));
    else console.error(msg);
    process.exitCode = 1;
    return;
  }

  let result = null;
  if (args.apply) {
    try {
      let modelIds;
      if (args.all) {
        const all = new Set();
        const addAll = (t) => {
          if (!t) return;
          (t.missing || []).forEach((m) => all.add(m.id));
          (t.aliasMissing || []).forEach((m) => all.add(m.id));
        };
        (plan.targets.dsh || []).forEach(addAll);
        addAll(plan.targets.workbuddy);
        modelIds = [...all];
      } else if (args.include && args.include.length) {
        modelIds = args.include;
      }
      result = applyAgent2APISync(plan, { modelIds });
    } catch (err) {
      const msg = '写盘失败：' + (err?.message || String(err));
      if (args.json) console.log(JSON.stringify({ ok: false, error: msg, plan }, null, 2));
      else console.error(msg);
      process.exitCode = 1;
      return;
    }
  }

  if (args.json) {
    console.log(JSON.stringify({ ok: true, plan, result }, null, 2));
  } else {
    printHuman(plan, result);
  }
}

main().catch((err) => {
  console.error('未预期错误：' + (err?.stack || err?.message || String(err)));
  process.exitCode = 1;
});
