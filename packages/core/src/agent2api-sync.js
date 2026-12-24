/**
 * DSH Manager
 * (c) 2026 Jose AI (https://www.linhut.cn)
 * https://github.com/linhut/dsh-manager
 * Licensed under the MIT License. See the LICENSE file for details.
 */

/**
 * Agent2API 网关模型路由同步。
 *
 * 数据源：Agent2API 本地网关的模型目录接口
 *   GET <baseURL>/models?detail=1
 *   → 每个模型自带 kind / max_input_tokens / max_output_tokens / input_modalities /
 *     supports_tool_call / supports_reasoning / supports_images 等真实元数据
 *
 * 写入目标（增量补全，不删除、不覆盖已存在条目）：
 *   ① dsh profile patch：<DSH_HOME>/profiles/<profile>/cordis.patch.yml
 *      → 顶层 `- id: llm-pi-ai` 条目的 config.providers.<name>.models 数组
 *   ② WorkBuddy：<homedir>/.workbuddy/models.json 顶层数组
 *
 * 设计原则：
 *   - 只读网关 + 只做增量：本地已有条目原样保留（容量/能力差异只报告为 drift，不自动改）
 *   - 网关已下架但本地仍配置的模型 → 报告为 stale，绝不自动删除
 *   - 每次写盘前强制备份（.bak-<时间戳>-agent2api-sync）
 *   - dsh patch 采用「文本级插入」，保留文件头注释与其他 loader 条目原样
 */

import { existsSync, readFileSync, writeFileSync, copyFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

/** 网关默认地址（与 dsh patch 中 llm-pi-ai provider 的 baseURL 保持一致） */
export const DEFAULT_GATEWAY_BASE_URL = 'http://127.0.0.1:3065/v1';

/** dsh 侧默认 provider 名（llm-pi-ai 的 providers.<name>） */
export const DEFAULT_PROVIDER_NAME = 'agent2api';

/** dsh 侧默认 apiKeyEnv */
export const DEFAULT_API_KEY_ENV = 'AGENT2API_API_KEY';

/** WorkBuddy 侧默认厂商名 */
export const DEFAULT_WORKBUDDY_VENDOR = 'Agent2API';

/** 目标标识 */
export const SYNC_TARGETS = ['dsh', 'workbuddy'];

function getDshHome(dshHome) {
  return dshHome || process.env.DSH_HOME || join(homedir(), '.dsh');
}

function unquote(v) {
  return String(v || '').trim().replace(/^["']|["']$/g, '');
}

function detectEol(raw) {
  return /\r\n/.test(raw) ? '\r\n' : '\n';
}

function trimSlash(u) {
  return String(u || '').trim().replace(/\/+$/, '');
}

function timestamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

/**
 * 从 dsh 凭据文件读取顶层 KEY=VALUE 形式的 API Key（新版 versioned 布局里
 * 网关 key 仍作为顶层平铺键存在）。
 * @param {string} dshHome
 * @param {string} keyName
 * @returns {{value: string, source: string}}
 */
export function readCredentialKey(dshHome, keyName = DEFAULT_API_KEY_ENV) {
  const credPath = join(getDshHome(dshHome), '.credentials.yaml');
  if (!existsSync(credPath)) return { value: '', source: 'missing-credentials' };
  try {
    const raw = readFileSync(credPath, 'utf-8');
    // 兼容两种落盘形态：顶层 `KEY: value` 与 dsh 现用形态 `refs:` 下的缩进项 `  KEY: value`
    const esc = keyName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp('^[ \\t]*' + esc + '[ \\t]*:[ \\t]*(.+)$', 'm');
    const m = raw.match(re);
    if (m && unquote(m[1])) return { value: unquote(m[1]), source: 'credentials' };
  } catch (e) { console.warn('[dsh-manager] ignored error:', e?.message || e); }
  return { value: '', source: 'missing-key' };
}

/**
 * 遍历 dsh profiles，返回各 profile 的 cordis.patch.yml 路径。
 * @param {string} [dshHome]
 * @returns {string[]}
 */
export function listPatchTargets(dshHome) {
  const dir = join(getDshHome(dshHome), 'profiles');
  if (!existsSync(dir)) return [];
  const out = [];
  for (const name of readdirNames(dir)) {
    const f = join(dir, name, 'cordis.patch.yml');
    if (existsSync(f)) out.push({ profile: name, file: f });
  }
  return out;
}

function readdirNames(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
}

/**
 * 解析 dsh patch 中 llm-pi-ai 的某个 provider（含 models 数组的行位置信息）。
 * @param {string} raw - patch 文件原文
 * @param {string} [providerName] - 期望的 provider 名；为空则自动挑选带 baseURL 的第一个
 * @returns {null|object}
 */
export function parseDshPatch(raw, providerName = '') {
  const text = String(raw || '');
  const lines = text.split(/\r?\n/);
  const eol = detectEol(text);

  let llmStart = -1;
  let llmIndent = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*-\s*id:\s*llm-pi-ai\s*$/.test(lines[i])) {
      llmStart = i;
      llmIndent = (lines[i].match(/^(\s*)/) || ['', ''])[1].length;
      break;
    }
  }
  if (llmStart === -1) return null;

  // 该条目的结束行（下一个缩进 <= llmIndent 的 `- ` 条目或顶层键）
  let llmEnd = lines.length;
  for (let i = llmStart + 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const ind = (line.match(/^(\s*)/) || ['', ''])[1].length;
    if (ind <= llmIndent) { llmEnd = i; break; }
  }

  // 定位 providers: 与其下的 provider 键
  let providersIndent = -1;
  let providersLine = -1;
  for (let i = llmStart; i < llmEnd; i++) {
    if (/^\s*providers:\s*$/.test(lines[i])) {
      providersIndent = (lines[i].match(/^(\s*)/) || ['', ''])[1].length;
      providersLine = i;
      break;
    }
  }
  if (providersLine === -1) return null;

  const providerBlocks = [];
  let cur = null;
  for (let i = providersLine + 1; i < llmEnd; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    if (/^\s*#/.test(line)) continue;
    const ind = (line.match(/^(\s*)/) || ['', ''])[1].length;
    if (ind <= providersIndent) break;
    const mk = line.match(/^(\s+)([A-Za-z0-9_.:-]+)\s*:\s*$/);
    if (mk && mk[1].length === providersIndent + 2) {
      cur = { name: mk[2], startLine: i, keyIndent: mk[1].length, endLine: i, baseURL: '', apiKeyEnv: '', api: '', models: [], modelsIndent: -1, modelsLastLine: -1, itemIndent: -1 };
      providerBlocks.push(cur);
      continue;
    }
    if (!cur) continue;
    cur.endLine = i;
    const mb = line.match(/^\s*baseURL\s*:\s*(.+)$/);
    if (mb) cur.baseURL = unquote(mb[1]);
    const ma = line.match(/^\s*apiKeyEnv\s*:\s*(.+)$/);
    if (ma) cur.apiKeyEnv = unquote(ma[1]);
    const mp = line.match(/^\s*api\s*:\s*(.+)$/);
    if (mp) cur.api = unquote(mp[1]);
  }

  const chosen = providerName
    ? providerBlocks.find((p) => p.name === providerName)
    : (providerBlocks.find((p) => /127\.0\.0\.1:3065|agent2api/i.test(p.baseURL + ' ' + p.name)) || providerBlocks[0]);
  if (!chosen) return null;

  // 解析 models 数组
  for (let i = chosen.startLine; i <= chosen.endLine; i++) {
    if (/^\s*models:\s*$/.test(lines[i])) {
      chosen.modelsIndent = (lines[i].match(/^(\s*)/) || ['', ''])[1].length;
      chosen.modelsLine = i;
      break;
    }
  }
  if (chosen.modelsIndent === -1) {
    chosen.modelsIndent = chosen.keyIndent + 2;
    chosen.modelsLine = chosen.endLine;
    chosen.modelsLastLine = chosen.endLine;
    chosen.itemIndent = chosen.modelsIndent + 2;
    return { eol, lines, provider: chosen, providerBlocks, llmStart, llmEnd };
  }

  let item = null;
  for (let i = chosen.modelsLine + 1; i <= chosen.endLine; i++) {
    const line = lines[i];
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const ind = (line.match(/^(\s*)/) || ['', ''])[1].length;
    if (ind <= chosen.modelsIndent) break;
    chosen.modelsLastLine = i;
    if (/^\s*-\s*id:\s*(.+)$/.test(line)) {
      chosen.itemIndent = ind;
      item = { id: unquote(line.match(/^\s*-\s*id:\s*(.+)$/)[1]), name: '', contextWindow: null, maxTokens: null, input: [] };
      chosen.models.push(item);
      continue;
    }
    if (!item) continue;
    const mn = line.match(/^\s*name\s*:\s*(.+)$/);
    if (mn) item.name = unquote(mn[1]);
    const mc = line.match(/^\s*contextWindow\s*:\s*(\d+)/);
    if (mc) item.contextWindow = Number(mc[1]);
    const mt = line.match(/^\s*maxTokens\s*:\s*(\d+)/);
    if (mt) item.maxTokens = Number(mt[1]);
    const mi = line.match(/^\s*-\s*(text|image|video|audio)\s*$/);
    if (mi) item.input.push(mi[1]);
  }
  if (chosen.itemIndent === -1) chosen.itemIndent = chosen.modelsIndent + 2;

  return { eol, lines, provider: chosen, providerBlocks, llmStart, llmEnd };
}

/**
 * 读取 WorkBuddy models.json（顶层数组）
 * @param {string} [file]
 * @returns {{file: string, exists: boolean, models: object[], raw: string}}
 */
export function readWorkBuddyModels(file) {
  const target = file || join(homedir(), '.workbuddy', 'models.json');
  if (!existsSync(target)) return { file: target, exists: false, models: [], raw: '' };
  const raw = readFileSync(target, 'utf-8');
  try {
    const data = JSON.parse(raw);
    const models = Array.isArray(data) ? data : (Array.isArray(data.models) ? data.models : []);
    return { file: target, exists: true, models, raw };
  } catch (e) {
    return { file: target, exists: true, models: [], raw, error: 'models.json 解析失败: ' + (e.message || String(e)) };
  }
}

/**
 * 拉取网关模型目录（detail=1 带容量与能力字段）
 * @param {string} baseURL
 * @param {string} apiKey
 * @param {{timeoutMs?: number}} [opts]
 * @returns {Promise<object[]>}
 */
export async function fetchGatewayModelCatalog(baseURL, apiKey, opts = {}) {
  const base = trimSlash(baseURL || DEFAULT_GATEWAY_BASE_URL).replace(/\/chat\/completions$/i, '');
  if (!/^https?:\/\//i.test(base)) throw new Error('网关地址必须以 http(s):// 开头：' + baseURL);
  const url = base + '/models?detail=1';
  const timeoutMs = opts.timeoutMs || 15000;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: apiKey ? { Authorization: 'Bearer ' + apiKey } : {},
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error('网关返回 HTTP ' + res.status + '（' + url + '）');
    const body = await res.json();
    const list = Array.isArray(body) ? body : (Array.isArray(body.data) ? body.data : []);
    if (!list.length) throw new Error('网关模型列表为空：' + url);
    return list;
  } catch (e) {
    if (e?.name === 'AbortError') throw new Error('连接网关超时（' + timeoutMs + 'ms）：' + url);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/** 由 /v1 基址推导网关管理接口根地址（http://127.0.0.1:3065/v1 → http://127.0.0.1:3065） */
export function gatewayAdminBase(baseURL) {
  const base = trimSlash(baseURL || DEFAULT_GATEWAY_BASE_URL).replace(/\/chat\/completions$/i, '');
  return base.replace(/\/v1$/i, '');
}

/**
 * 拉取网关「已配置模型路由」的模型清单。
 *
 * 网关 GET /api/routing/workspace → data.configuredModels：
 * 只包含在网关里建过路由（绑定了 provider、设置过账号顺序）的对外模型。
 * 未出现在该清单中的模型只是网关账号池里的上游目录项，不应同步进 DSH/WorkBuddy。
 *
 * @param {string} baseURL
 * @param {string} apiKey
 * @param {{timeoutMs?: number}} [opts]
 * @returns {Promise<{models: string[], source: string}>}
 */
export async function fetchGatewayRoutedModels(baseURL, apiKey, opts = {}) {
  const routing = await fetchGatewayRouting(baseURL, apiKey, opts);
  return { models: routing.models, source: routing.source, routing };
}

/**
 * 拉取网关路由工作区快照（只读）：已设路由的模型、路由策略、provider 账号顺序、账号可用性、运行指标。
 *
 * 数据源 GET /api/routing/workspace —— 网关把本地 SQLite 中的路由配置投影成该结构，
 * 是「本机 Agent2API 路由」的唯一权威出口；本函数不做任何写入。
 *
 * @param {string} baseURL - 网关 /v1 基址
 * @param {string} apiKey
 * @param {{timeoutMs?: number}} [opts]
 * @returns {Promise<object>} 路由快照
 */
export async function fetchGatewayRouting(baseURL, apiKey, opts = {}) {
  const startedAt = Date.now();
  const url = gatewayAdminBase(baseURL) + '/api/routing/workspace';
  const timeoutMs = opts.timeoutMs || 15000;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: apiKey ? { Authorization: 'Bearer ' + apiKey } : {},
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error('网关路由接口返回 HTTP ' + res.status + '（' + url + '）');
    const body = await res.json();
    const data = (body && body.data) || body || {};
    const configured = Array.isArray(data.configuredModels) ? data.configuredModels : null;
    if (!configured) throw new Error('网关路由接口未返回 configuredModels（' + url + '）');
    const models = configured.map((x) => String(x || '').trim()).filter(Boolean);

    // 路由策略（settings 与 globalSettings 同构，优先取 settings）
    const raw = (data.settings && typeof data.settings === 'object' && Object.keys(data.settings).length)
      ? data.settings
      : (data.globalSettings && typeof data.globalSettings === 'object' ? data.globalSettings : {});
    const settings = {
      strategy: String(raw.routingStrategy || 'order'),
      priority: String(raw.routingPriority || 'sticky'),
      sticky: String(raw.routingSticky || 'auto'),
      breakerEnabled: raw.routingBreakerEnabled === true,
      breakerThreshold: Number(raw.routingBreakerThreshold) || 0,
      breakerSuccessThreshold: Number(raw.routingBreakerSuccessThreshold) || 0,
      breakerTimeoutSeconds: Number(raw.routingBreakerTimeoutSeconds) || 0,
      failoverBackoff: raw.routingFailoverBackoff !== false,
      sink: raw.routingSink !== false,
      providerPrefixedModels: raw.providerPrefixedModels === true,
    };

    // 账号顺序：profile.accountOrder（显式路由顺序），sorting.accountOrder 为兜底
    const order = (data.profile && data.profile.accountOrder && typeof data.profile.accountOrder === 'object')
      ? data.profile.accountOrder
      : ((data.sorting && data.sorting.accountOrder) || {});
    const accountById = new Map();
    for (const a of Array.isArray(data.accounts) ? data.accounts : []) {
      const id = String(a.id || a.accountId || '');
      if (!id) continue;
      accountById.set(id, {
        id,
        name: String(a.displayName || a.name || a.label || ''),
        enabled: a.enabled !== false,
        available: a.available !== false,
        provider: String(a.provider || a.providerId || ''),
      });
    }
    const providerMeta = new Map();
    for (const pv of Array.isArray(data.providers) ? data.providers : []) {
      const id = String(pv.id || '');
      if (!id) continue;
      providerMeta.set(id, { label: String(pv.label || id), available: pv.available !== false });
    }
    const providers = Object.keys(order)
      .map((id) => ({ id, list: Array.isArray(order[id]) ? order[id] : [] }))
      .filter((x) => x.list.length)
      .map((x) => {
        const meta = providerMeta.get(x.id) || {};
        const accounts = x.list.map((aid) => {
          const a = accountById.get(String(aid)) || {};
          return { id: String(aid), name: a.name || '', enabled: a.enabled !== false, available: a.available !== false };
        });
        return {
          id: x.id,
          label: meta.label || x.id,
          available: meta.available !== false,
          accountCount: accounts.length,
          enabledCount: accounts.filter((a) => a.enabled).length,
          availableCount: accounts.filter((a) => a.enabled && a.available).length,
          accounts,
        };
      })
      .sort((a, b) => (b.accountCount - a.accountCount) || a.id.localeCompare(b.id));

    const allAccounts = Array.isArray(data.accounts) ? data.accounts : [];
    const routedIds = new Set();
    for (const pv of providers) for (const a of pv.accounts) routedIds.add(a.id);
    const metrics = data.metrics && typeof data.metrics === 'object' ? data.metrics : {};
    const lastUsed = (data.modelLastUsed && typeof data.modelLastUsed === 'object') ? data.modelLastUsed : {};
    const queue = data.queue && typeof data.queue === 'object' ? data.queue : {};
    const nextAccount = Array.isArray(queue.ordered) && queue.ordered.length
      ? { id: String(queue.ordered[0].id || ''), name: String(queue.ordered[0].name || ''), provider: String(queue.ordered[0].provider || ''), providerLabel: String(queue.ordered[0].providerLabel || queue.ordered[0].provider || '') }
      : null;

    return {
      models,
      routeDetails: models.map((id) => ({ id, lastUsedAt: Number(lastUsed[id]) || 0 })),
      source: 'routing-workspace',
      url,
      fetchedAt: new Date().toISOString(),
      elapsedMs: Date.now() - startedAt,
      gateway: {
        baseURL: trimSlash(baseURL || DEFAULT_GATEWAY_BASE_URL),
        host: (data.gateway && data.gateway.host) || '',
        port: Number(data.gateway && data.gateway.port) || null,
      },
      settings,
      providers,
      accounts: {
        total: allAccounts.length,
        enabled: allAccounts.filter((a) => a.enabled !== false).length,
        available: allAccounts.filter((a) => a.enabled !== false && a.available !== false).length,
        routed: routedIds.size,
      },
      metrics: {
        todayRequests: Number(metrics.todayRequests) || 0,
        todaySuccessRate: Number.isFinite(Number(metrics.todaySuccessRate)) ? Number(metrics.todaySuccessRate) : null,
        averageDurationMs: Number(metrics.averageDurationMs) || 0,
        running: Number(metrics.running) || 0,
      },
      nextAccount,
      lastUsed,
      revision: String(data.revision || ''),
      updatedAt: Number(data.updatedAt) || 0,
    };
  } catch (e) {
    if (e?.name === 'AbortError') throw new Error('读取网关模型路由超时（' + timeoutMs + 'ms）：' + url);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 网关模型 → 归一化条目（只取 dsh/WorkBuddy 都能用的字段）
 * @param {object} m
 */
export function normalizeGatewayModel(m) {
  const modalities = Array.isArray(m.input_modalities) ? m.input_modalities : ['text'];
  const input = ['text', 'image'].filter((x) => modalities.includes(x));
  return {
    id: String(m.id || '').trim(),
    name: String(m.name || m.id || '').trim(),
    kind: String(m.kind || 'chat'),
    contextWindow: Number(m.max_input_tokens) || null,
    maxTokens: Number(m.max_output_tokens) || null,
    input: input.length ? input : ['text'],
    supportsToolCall: !!m.supports_tool_call,
    supportsReasoning: !!m.supports_reasoning,
    supportsImages: !!m.supports_images && modalities.includes('image'),
    supportsVideo: modalities.includes('video'),
    ownedBy: String(m.owned_by || ''),
  };
}

/**
 * 判定是否为网关内部别名/档位模型（账号池影子模型、速度档位、中文档位名）。
 * 这类条目通常不该出现在 DSH/WorkBuddy 的模型选择器里，默认不同步，
 * 但保留了显式 include 的能力。
 * @param {string} id
 * @returns {boolean}
 */
export function isAliasLikeModel(id) {
  const s = String(id || '');
  if (!s) return false;
  if (/^sn-/i.test(s)) return true;            // 账号池影子模型
  if (/^raccoon-/i.test(s)) return true;       // 内部探索模型
  if (/[\u4e00-\u9fa5]/.test(s)) return true;  // 中文档位名（标准/高级…）
  if (/^(speed|fast|auto|default|slow|turbo)$/i.test(s)) return true; // 速度档位
  return false;
}

/**
 * 筛选可同步模型：仅对话模型、必须声明容量、必须支持文本输入。
 * @param {object[]} catalog - 原始 /models?detail=1 数组
 * @returns {{accepted: object[], rejected: {id: string, reason: string}[]}}
 */
export function filterSyncableModels(catalog) {
  const accepted = [];
  const rejected = [];
  const seen = new Set();
  for (const raw of catalog || []) {
    const m = normalizeGatewayModel(raw);
    if (!m.id) { rejected.push({ id: '(空 id)', reason: '缺少模型 id' }); continue; }
    if (seen.has(m.id)) { rejected.push({ id: m.id, reason: '目录内重复' }); continue; }
    seen.add(m.id);
    if (m.kind !== 'chat') { rejected.push({ id: m.id, reason: '非对话模型（kind=' + m.kind + '）' }); continue; }
    if (!m.contextWindow || !m.maxTokens) { rejected.push({ id: m.id, reason: '网关未声明上下文/输出容量' }); continue; }
    if (!m.input.includes('text')) { rejected.push({ id: m.id, reason: '不支持文本输入' }); continue; }
    m.aliasLike = isAliasLikeModel(m.id);
    accepted.push(m);
  }
  return { accepted, rejected };
}

/** dsh patch models 条目（缩进由调用方注入） */
export function buildDshModelEntry(model) {
  return {
    id: model.id,
    name: model.name || model.id,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    input: model.input.slice(),
    supportsToolCall: !!model.supportsToolCall,
    supportsReasoning: !!model.supportsReasoning,
    supportsImages: !!model.supportsImages,
  };
}

/** WorkBuddy models.json 条目 */
export function buildWorkBuddyEntry(model, defaults = {}) {
  const entry = {
    id: model.id,
    name: model.name || model.id,
    vendor: defaults.vendor || DEFAULT_WORKBUDDY_VENDOR,
    url: defaults.url || (trimSlash(defaults.baseURL || DEFAULT_GATEWAY_BASE_URL) + '/chat/completions'),
    apiKey: defaults.apiKey || '',
    maxInputTokens: model.contextWindow,
    maxOutputTokens: model.maxTokens,
    supportsToolCall: !!model.supportsToolCall,
    supportsImages: !!model.supportsImages,
    supportsReasoning: !!model.supportsReasoning,
    useCustomProtocol: false,
    disabled: false,
  };
  if (model.supportsReasoning && Array.isArray(defaults.reasoningEfforts) && defaults.reasoningEfforts.length) {
    entry.reasoning = { supportedEfforts: defaults.reasoningEfforts.slice() };
  }
  return entry;
}

/**
 * 把新条目渲染成 dsh patch 文本块
 * @param {object[]} entries
 * @param {number} itemIndent
 * @param {string} eol
 */
export function renderDshModelBlock(entries, itemIndent, eol = '\n') {
  const pad = ' '.repeat(itemIndent);
  const pad2 = ' '.repeat(itemIndent + 2);
  const pad4 = ' '.repeat(itemIndent + 4);
  const out = [];
  for (const e of entries) {
    out.push(`${pad}- id: ${e.id}`);
    out.push(`${pad2}name: ${e.name}`);
    out.push(`${pad2}contextWindow: ${e.contextWindow}`);
    out.push(`${pad2}maxTokens: ${e.maxTokens}`);
    out.push(`${pad2}input:`);
    for (const m of e.input) out.push(`${pad4}- ${m}`);
    if (e.supportsToolCall) out.push(`${pad2}supportsToolCall: true`);
    if (e.supportsReasoning) out.push(`${pad2}supportsReasoning: true`);
    if (e.supportsImages) out.push(`${pad2}supportsImages: true`);
  }
  return out.join(eol);
}

/**
 * 在 patch 原文的 models 数组末尾插入新条目（文本级，保留其余内容原样）
 * @param {string} raw
 * @param {object} parsed - parseDshPatch 结果
 * @param {object[]} entries - buildDshModelEntry 结果
 * @returns {{text: string, insertLine: number}}
 */
export function insertDshModelBlock(raw, parsed, entries) {
  if (!entries.length) return { text: raw, insertLine: -1 };
  const lines = raw.split(/\r?\n/);
  const p = parsed.provider;
  const insertAt = (p.modelsLastLine >= 0 ? p.modelsLastLine + 1 : p.modelsLine + 1);
  const block = renderDshModelBlock(entries, p.itemIndent, parsed.eol).split(/\r?\n/);
  lines.splice(insertAt, 0, ...block);
  return { text: lines.join(parsed.eol), insertLine: insertAt + 1 };
}

function backupFile(file) {
  const bak = `${file}.bak-${timestamp()}-agent2api-sync`;
  copyFileSync(file, bak);
  return bak;
}

/**
 * 对比本地与网关模型差异。
 * @param {object[]} localList - 本地已配置条目
 * @param {object[]} syncList - 本次允许同步的网关条目（默认仅「已设账号顺序路由」的模型）
 * @param {object[]} knownList - 网关侧可同步全集（用于判定本地条目是否已被网关收录，避免误报下架）
 * @param {Set<string>} catalogIds - 网关目录原始 id 全集（用于区分「无容量声明」与「不存在」）
 */
function diffModels(localList, syncList, knownList, catalogIds) {
  const localIds = new Map(localList.map((x) => [x.id, x]));
  const sync = syncList || [];
  const knownIds = new Set(((knownList && knownList.length ? knownList : sync)).map((x) => x.id));
  const completeIds = catalogIds instanceof Set ? catalogIds : knownIds;
  const missingAll = sync.filter((x) => !localIds.has(x.id));
  const missing = missingAll.filter((x) => !x.aliasLike);
  const aliasMissing = missingAll.filter((x) => x.aliasLike).map((x) => ({ id: x.id, reason: '网关内部别名/档位模型' }));
  const stale = localList.filter((x) => !knownIds.has(x.id)).map((x) => ({
    id: x.id,
    name: x.name || '',
    reason: completeIds.has(x.id)
      ? '网关目录中存在但未声明上下文/输出容量'
      : '网关目录中不存在（虚拟路由模型或已下架）',
  }));
  const drift = [];
  for (const g of sync) {
    const l = localIds.get(g.id);
    if (!l) continue;
    const lc = Number(l.contextWindow || l.maxInputTokens) || null;
    const lt = Number(l.maxTokens || l.maxOutputTokens) || null;
    if ((lc && g.contextWindow && lc !== g.contextWindow) || (lt && g.maxTokens && lt !== g.maxTokens)) {
      drift.push({ id: g.id, local: { contextWindow: lc, maxTokens: lt }, gateway: { contextWindow: g.contextWindow, maxTokens: g.maxTokens } });
    }
  }
  return { missing, aliasMissing, stale, drift };
}

/**
 * 生成同步计划（不写盘）
 * @param {object} [options]
 * @param {string} [options.baseURL]
 * @param {string} [options.apiKey]
 * @param {string} [options.dshHome]
 * @param {string} [options.profile] - 默认 web；为空则扫描所有含 llm-pi-ai 的 profile
 * @param {string} [options.providerName]
 * @param {string} [options.workbuddyFile]
 * @param {boolean} [options.includeDsh]
 * @param {boolean} [options.includeWorkBuddy]
 * @returns {Promise<object>}
 */
export async function planAgent2APISync(options = {}) {
  const warnings = [];
  const dshHome = getDshHome(options.dshHome);
  const includeDsh = options.includeDsh !== false;
  const includeWorkBuddy = options.includeWorkBuddy !== false;

  // 1) 目标定位
  const patches = includeDsh ? listPatchTargets(dshHome) : [];
  const wantedProfile = options.profile || '';
  const dshTargets = [];
  for (const t of patches) {
    let parsed = null;
    try {
      parsed = parseDshPatch(readFileSync(t.file, 'utf-8'), options.providerName || '');
    } catch (e) {
      warnings.push(`读取 ${t.file} 失败：${e.message || e}`);
      continue;
    }
    if (!parsed) continue;
    if (wantedProfile && t.profile !== wantedProfile) continue;
    dshTargets.push({ profile: t.profile, file: t.file, parsed });
  }
  if (includeDsh && !dshTargets.length) {
    warnings.push(wantedProfile
      ? `profile "${wantedProfile}" 的 cordis.patch.yml 中未找到 llm-pi-ai 配置`
      : '未在任何 profile 的 cordis.patch.yml 中找到 llm-pi-ai 配置');
  }

  // 2) 网关地址与密钥：优先取 patch 里的 provider baseURL/apiKeyEnv
  let baseURL = trimSlash(options.baseURL || '');
  let apiKey = options.apiKey || '';
  let apiKeyEnv = DEFAULT_API_KEY_ENV;
  let providerName = options.providerName || DEFAULT_PROVIDER_NAME;
  for (const t of dshTargets) {
    const p = t.parsed.provider;
    if (!baseURL && p.baseURL) baseURL = trimSlash(p.baseURL);
    if (p.apiKeyEnv) apiKeyEnv = p.apiKeyEnv;
    if (p.name) providerName = p.name;
    break;
  }
  if (!baseURL) baseURL = DEFAULT_GATEWAY_BASE_URL;
  if (!apiKey) {
    apiKey = process.env[apiKeyEnv] || '';
    if (!apiKey) {
      const cred = readCredentialKey(dshHome, apiKeyEnv);
      apiKey = cred.value;
      if (!apiKey) warnings.push(`未能读取网关密钥（环境变量 ${apiKeyEnv} 与 .credentials.yaml 均未命中），将以无鉴权方式请求`);
    }
  }

  // 3) 拉取并筛选
  const catalog = await fetchGatewayModelCatalog(baseURL, apiKey, { timeoutMs: options.timeoutMs });
  const { accepted, rejected } = filterSyncableModels(catalog);
  const allGatewayIds = new Set((catalog || []).map((m) => String(m.id || '')));

  // 3.1) 收窄同步范围：默认只同步「网关里已配置模型路由」的模型（已绑定 provider 且设过账号顺序），
  //      其余仅是上游账号池目录项，不写入本地。传 routedOnly:false / allModels:true 可放开。
  const routedOnly = options.routedOnly !== false && options.allModels !== true;
  let routedModels = null;
  let routedSource = routedOnly ? '' : 'disabled';
  let routing = null;
  if (routedOnly) {
    try {
      routing = await fetchGatewayRouting(baseURL, apiKey, { timeoutMs: options.timeoutMs });
      routedModels = routing.models;
      routedSource = routing.source;
    } catch (e) {
      warnings.push(`未能读取网关已设路由的模型清单，本次回退为同步全部可同步模型：${(e && e.message) || e}`);
      routedSource = 'fallback-all';
      try {
        const r = await fetchGatewayRoutedModels(baseURL, apiKey, { timeoutMs: options.timeoutMs });
        routedModels = r.models;
        routedSource = r.source;
        routing = r.routing || null;
      } catch (e2) {
        routedModels = null;
        routedSource = 'fallback-all';
      }
    }
  }
  const routedSet = routedModels ? new Set(routedModels) : null;
  const acceptedAll = accepted;
  const acceptedForSync = routedSet ? accepted.filter((m) => routedSet.has(m.id)) : accepted;
  const unrouted = routedSet
    ? acceptedAll
        .filter((m) => !routedSet.has(m.id))
        .map((m) => ({ id: m.id, name: m.name, reason: '网关未配置模型路由（未绑定 provider / 未设账号顺序）' }))
    : [];
  const routedMissingInCatalog = routedSet ? routedModels.filter((id) => !allGatewayIds.has(id)) : [];

  const plan = {
    gateway: {
      baseURL,
      providerName,
      apiKeyEnv,
      totalModels: catalog.length,
      routed: routedModels ? routedModels.length : null,
      routedSource,
      syncable: acceptedForSync.length,
      catalogSyncable: acceptedAll.length,
      fetchedAt: new Date().toISOString(),
      strategy: routing ? routing.settings.strategy : '',
      routedProviders: routing ? routing.providers.length : 0,
      routedAccounts: routing ? routing.accounts.routed : 0,
      routingElapsedMs: routing ? routing.elapsedMs : null,
    },
    routing,
    routedOnly,
    routedModels: routedModels || [],
    routedMissingInCatalog,
    unrouted,
    filtered: rejected,
    warnings,
    targets: {},
  };

  // 4) dsh 差异
  if (includeDsh) {
    plan.targets.dsh = dshTargets.map((t) => {
      const local = t.parsed.provider.models.map((m) => ({ id: m.id, name: m.name, contextWindow: m.contextWindow, maxTokens: m.maxTokens, input: m.input }));
      const d = diffModels(local, acceptedForSync, acceptedAll, allGatewayIds);
      return { profile: t.profile, file: t.file, provider: t.parsed.provider.name, localCount: local.length, ...d };
    });
  }

  // 5) WorkBuddy 差异
  if (includeWorkBuddy) {
    const wb = readWorkBuddyModels(options.workbuddyFile);
    if (wb.error) warnings.push(wb.error);
    if (!wb.exists) warnings.push('未找到 WorkBuddy models.json：' + wb.file);
    const local = wb.models.map((m) => ({ id: m.id, name: m.name, maxInputTokens: m.maxInputTokens, maxOutputTokens: m.maxOutputTokens }));
    const d = diffModels(local, acceptedForSync, acceptedAll, allGatewayIds);
    plan.targets.workbuddy = { file: wb.file, exists: wb.exists, localCount: wb.models.length, ...d };
  }

  plan.models = acceptedForSync;
  plan.candidates = acceptedForSync.filter((m) => !m.aliasLike);
  plan.aliases = acceptedForSync.filter((m) => m.aliasLike).map((m) => ({ id: m.id, name: m.name }));
  return plan;
}

/**
 * 应用同步计划（写盘 + 备份）
 * @param {object} plan - planAgent2APISync 结果
 * @param {object} [options]
 * @param {boolean} [options.dryRun]
 * @returns {object}
 */
export function applyAgent2APISync(plan, options = {}) {
  if (!plan || !plan.targets) throw new Error('同步计划为空，无法应用');
  const dryRun = options.dryRun === true;
  const allow = Array.isArray(options.modelIds) && options.modelIds.length ? new Set(options.modelIds) : null;
  const result = { dryRun, dsh: [], workbuddy: null, backups: [], written: 0 };

  const byId = new Map((plan.models || []).map((m) => [m.id, m]));

  /** 某目标本次要写入的模型：默认取该目标的 missing（已排除别名），允许 modelIds 白名单精确指定 */
  const pickFor = (target) => {
    const miss = (target.missing || []).map((m) => m.id);
    const alias = allow ? (target.aliasMissing || []).map((m) => m.id) : [];
    const ids = allow ? miss.concat(alias).filter((id) => allow.has(id)) : miss;
    return ids.map((id) => byId.get(id)).filter(Boolean);
  };

  // ① dsh patch
  for (const t of plan.targets.dsh || []) {
    const picks = pickFor(t);
    if (!picks.length) {
      result.dsh.push({ profile: t.profile, file: t.file, added: 0, skipped: '无待写入模型' });
      continue;
    }
    const entries = picks.map(buildDshModelEntry);
    const raw = readFileSync(t.file, 'utf-8');
    const parsed = parseDshPatch(raw, t.provider);
    if (!parsed) {
      result.dsh.push({ profile: t.profile, file: t.file, added: 0, error: 'patch 解析失败，已跳过' });
      continue;
    }
    const { text, insertLine } = insertDshModelBlock(raw, parsed, entries);
    if (!dryRun) {
      const bak = backupFile(t.file);
      writeFileSync(t.file, text, 'utf-8');
      result.backups.push(bak);
      result.written += entries.length;
    }
    result.dsh.push({ profile: t.profile, file: t.file, added: entries.length, insertLine, ids: entries.map((e) => e.id) });
  }

  // ② WorkBuddy
  const wbTarget = plan.targets.workbuddy;
  if (wbTarget && wbTarget.exists) {
    const wb = readWorkBuddyModels(wbTarget.file);
    const entriesRaw = pickFor(wbTarget);
    if (entriesRaw.length) {
      const first = wb.models[0] || {};
      const defaults = {
        vendor: first.vendor || DEFAULT_WORKBUDDY_VENDOR,
        url: first.url,
        apiKey: first.apiKey || '',
        baseURL: plan.gateway.baseURL,
        reasoningEfforts: (first.reasoning && Array.isArray(first.reasoning.supportedEfforts)) ? first.reasoning.supportedEfforts : [],
      };
      const entries = entriesRaw.map((m) => buildWorkBuddyEntry(m, defaults));
      const merged = wb.models.concat(entries);
      if (!dryRun) {
        const bak = backupFile(wbTarget.file);
        writeFileSync(wbTarget.file, JSON.stringify(merged, null, 2) + '\n', 'utf-8');
        result.backups.push(bak);
        result.written += entries.length;
      }
      result.workbuddy = { file: wbTarget.file, added: entries.length, ids: entries.map((e) => e.id) };
    } else {
      result.workbuddy = { file: wbTarget.file, added: 0, skipped: '无待写入模型' };
    }
  } else if (wbTarget) {
    result.workbuddy = { file: wbTarget.file, added: 0, skipped: '文件不存在' };
  }

  return result;
}

/**
 * 一站式：预览或执行同步
 * @param {object} [options] - 见 planAgent2APISync；apply=true 时写盘
 * @returns {Promise<{plan: object, result: object|null}>}
 */
export async function syncAgent2APIRoutes(options = {}) {
  const plan = await planAgent2APISync(options);
  const result = options.apply ? applyAgent2APISync(plan, { dryRun: options.dryRun === true }) : null;
  return { plan, result };
}
