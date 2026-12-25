// Marvis 网关插件补丁管理器
//
// 背景（2026-12-23 两次线上故障的固化修复）：
//   ① SSE 尾帧粘连：Marvis 上游 tool-call 收尾时最后一个 `data: [DONE]` **不带换行**，
//      Agent2API 的 UsageSniffer 只认空行结尾的完整事件，Done(Ok) 时又补 `data: [DONE]\n\n`，
//      两段粘成 `data: [DONE]data: [DONE]\n\n` → OpenAI SDK 严格 JSON.parse 报
//      malformed server-sent event JSON → DSH 中断（网关侧仍记 200）。
//   ② 原生上下文签名：插件只给 SDK 默认 user 上下文，且 llmHeaders 的 model/conversation/
//      response/nonce 没有和签名上下文绑定，模型级头缺失 → QQ hy3 一类模型直接 4100404。
//
// 为什么放在这里而不是直接改插件：
//   `~/.agent2api/script-plugins/packages/script-<hash>/<hash>/src` 会随插件更新整包替换，
//   手工补丁会被覆盖。本模块把补丁固化成「检测 + 应用 + 记录基线 + 一键回滚」，
//   每次插件更新后跑一次 status 就能发现「补丁已被覆盖」。

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

const PLUGIN_ROOT = path.join(os.homedir(), '.agent2api', 'script-plugins', 'packages');
const MANAGER_DIR = path.join(os.homedir(), '.dsh', 'manager');
const STATE_FILE = path.join(MANAGER_DIR, 'marvis-plugin-patch.json');
const BACKUP_DIR = path.join(MANAGER_DIR, 'marvis-plugin-patch-backup');

const FILES = {
  loader: path.join('src', 'hooks', 'loader.mjs'),
  protocol: path.join('src', 'marvis', 'protocol.mjs'),
  fingerprint: path.join('src', 'marvis', 'fingerprint.mjs'),
  methods: path.join('src', 'hooks', 'methods.mjs'),
  login: path.join('src', 'marvis', 'login.mjs'),
};

// ---------------------------------------------------------------------------
// 文件读写
// ---------------------------------------------------------------------------

function readText(file) {
  return fs.readFileSync(file, 'utf8');
}

function readTextSafe(file) {
  try {
    return readText(file);
  } catch {
    return null;
  }
}

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16);
}

function writeTextAtomic(file, text) {
  const tmp = `${file}.patchtmp`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, file);
}

function readState() {
  const raw = readTextSafe(STATE_FILE);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function writeState(state) {
  fs.mkdirSync(MANAGER_DIR, { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf8');
}

// ---------------------------------------------------------------------------
// 插件定位
// ---------------------------------------------------------------------------

/**
 * 列出所有可识别的 Marvis 网关插件（按 loader.mjs 修改时间倒序）。
 * @returns {Array<{ dir: string, name: string, mtime: string, files: Record<string, string|null> }>}
 */
export function listMarvisPlugins() {
  const found = [];
  let entries = [];
  try {
    entries = fs.readdirSync(PLUGIN_ROOT, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const e of entries) {
    if (!e.isDirectory() || !e.name.startsWith('script-')) continue;
    const outer = path.join(PLUGIN_ROOT, e.name);
    let inner = [];
    try {
      inner = fs.readdirSync(outer, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const i of inner) {
      if (!i.isDirectory()) continue;
      const dir = path.join(outer, i.name);
      const files = {};
      let ok = 0;
      let latest = 0;
      for (const [key, rel] of Object.entries(FILES)) {
        const abs = path.join(dir, rel);
        const txt = readTextSafe(abs);
        files[key] = txt;
        if (txt !== null) {
          ok += 1;
          try {
            latest = Math.max(latest, fs.statSync(abs).mtimeMs);
          } catch {
            /* ignore */
          }
        }
      }
      // loader 是判定插件的锚点
      if (files.loader === null) continue;
      found.push({
        dir,
        name: `${e.name}/${i.name}`,
        mtime: latest ? new Date(latest).toISOString() : '',
        files,
        _ok: ok,
      });
    }
  }
  found.sort((a, b) => String(b.mtime).localeCompare(String(a.mtime)));
  return found.map(({ _ok, ...rest }) => rest);
}

/** 选中生效的插件（默认最新修改的那份） */
function pickPlugin(pluginDir) {
  if (pluginDir) {
    const files = {};
    for (const [key, rel] of Object.entries(FILES)) files[key] = readTextSafe(path.join(pluginDir, rel));
    return { dir: pluginDir, name: path.basename(path.dirname(pluginDir)) + '/' + path.basename(pluginDir), files };
  }
  const all = listMarvisPlugins();
  return all[0] ?? null;
}

// ---------------------------------------------------------------------------
// 补丁定义
// ---------------------------------------------------------------------------

const SSE_ANCHOR_OLD = '/** 上游给流式响应时带的是 text/plain，但 body 是标准 SSE —— 归一化 content-type */';

const SSE_BLOCK = `/**
 * 上游 Marvis 在 tool-call 收尾时，最后一个 \`data: [DONE]\` **不带换行**就结束流；
 * Agent2API 的 UsageSniffer 只认「空行结尾」的完整事件，Done(Ok) 时又补一段
 * \`data: [DONE]\\n\\n\` —— 两段粘成 \`data: [DONE]data: [DONE]\\n\\n\`，
 * OpenAI SDK 严格 JSON.parse 直接报 malformed server-sent event JSON（DSH 侧中断）。
 *
 * 这里只做一件事：字节照常透传，**仅在流末尾补上被漏掉的换行**（不缓冲、不聚合，保留流式）。
 */
const completeTrailingSseDone = () => {
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()
  let tail = ""
  return new TransformStream({
    transform(chunk, controller) {
      controller.enqueue(chunk)
      if (chunk instanceof Uint8Array) {
        tail = (tail + decoder.decode(chunk, { stream: true })).slice(-64)
      }
    },
    flush(controller) {
      const t = tail + decoder.decode()
      if (!t || t.endsWith("\\n\\n")) return
      controller.enqueue(encoder.encode(t.endsWith("\\n") ? "\\n" : "\\n\\n"))
    },
  })
}

/** 上游给流式响应时带的是 text/plain，但 body 是标准 SSE —— 归一化 content-type 并补齐尾帧换行 */
const normalizeStreaming = (res) => {
  if (!res.body) return res
  const headers = new Headers(res.headers)
  if (!/event-stream/i.test(res.headers.get("content-type") ?? "")) {
    headers.set("content-type", "text/event-stream; charset=utf-8")
  }
  return new Response(res.body.pipeThrough(completeTrailingSseDone()), {
    status: res.status,
    headers,
  })
}`;

const SSE_NORMALIZE_OLD = `${SSE_ANCHOR_OLD}
        const normalizeStreaming = (res) => {
          const ct = res.headers.get("content-type") ?? ""
          if (res.body && !/event-stream/i.test(ct)) {
            const headers = new Headers(res.headers)
            headers.set("content-type", "text/event-stream; charset=utf-8")
            return new Response(res.body, { status: res.status, headers })
          }
          return res
        }`;

const SSE_NORMALIZE_NEW = SSE_BLOCK
  .split('\n')
  .map((line) => (line ? `        ${line}` : line))
  .join('\n');

const HEADER_OLD = `            headers = llmHeaders(creds, { scene: "preload_summary", agentTag: "auto_discovery" })`;

const HEADER_NEW = `            headers = llmHeaders(creds, { scene: "agent_chat", agentTag: "main", model: reqModel })`;

const HEADER_PREP_OLD = `        const callUpstream = async (payload) => {
          let headers
          try {`;

const HEADER_PREP_NEW = `        const callUpstream = async (payload) => {
          let headers
          // \`Marvis-Model\` 必须来自**本次真正发出去的请求体**：模型头、会话/响应 id、nonce
          // 与 uskey 是同一套签名上下文，任何一项取默认值都会让上游判成上下文不一致。
          let reqModel = ""
          if (typeof payload === "string") {
            try {
              const m = JSON.parse(payload)?.model
              if (typeof m === "string") reqModel = m
            } catch {
              /* 非 JSON 请求体：不带模型头，避免签名上下文错位 */
            }
          }
          try {`;

const PROTOCOL_EXT_OLD = `export function marvisExt(acct) {
  // qimei36 要求与设备一致：拿不到真值就整条字段不发，不要用占位值代替。
  const qimei = qimei36()
  return JSON.stringify({
    ...(qimei ? { qimei36: qimei } : {}),
    osVersion: "Windows-10-10.0.26200",
    guid: acct.guid ?? "",
    uskey: uskeyOf(BUSINESS_ID),
    nonce: randomUUID(),
    reqScene: 1,
    taskType: "user",
    clientVersion: acct.clientVersion ?? "1.60.3300.765",
    isIoa: false,
  })
}`;

const PROTOCOL_HEADERS_OLD = `export function llmHeaders(acct, opts = {}) {
  const ext = marvisExt(acct)
  return {`;

const PROTOCOL_HEADERS_TAIL_OLD = `    "Marvis-AgentTag": opts.agentTag ?? "auto_discovery",
    "Marvis-Conversation-ID": opts.conversationId ?? "",
    "Marvis-Response-ID": opts.responseId ?? "",
    "Marvis-Scene": opts.scene ?? "preload_summary",
    "Marvis-Protocol-Version": "1000",
    "X-Device-GUID": acct.guid ?? "",
    "Ual-Access-MarvisExt": ext,
  }
}`;

const ID_HELPERS = `/**
 * 现生成一个 Marvis 会话 id：\`conv_\` + 32 位小写 hex。
 * 上游按会话维度校验上下文，**每次请求现生成**，不要跨请求复用。
 * @returns {string}
 */
export function newConversationId() {
  return \`conv_\${randomUUID().replace(/-/g, "").toLowerCase()}\`
}

/**
 * 现生成一个 Marvis 响应 id：\`resp_\` + 32 位小写 hex。
 * @returns {string}
 */
export function newResponseId() {
  return \`resp_\${randomUUID().replace(/-/g, "").toLowerCase()}\`
}

`;

const PROTOCOL_EXT_NEW = ID_HELPERS + `/**
 * 模型网关要求的 \`Ual-Access-MarvisExt\` 值。
 *
 * 字段来源（照抄 Marvis agent 的 \`build_llm_auth_headers\`）：
 *   qimei36 / osVersion / guid / uskey（现签）/ nonce（uuid）/ reqScene / taskType / clientVersion / isIoa
 *
 * ⚠ **上下文绑定**：uskey 必须与同一套 nonce / 模型 / 会话 / 响应一起签，
 *   否则 SDK 只按默认 user 上下文出指纹，而请求头里带的是别的模型/会话 ——
 *   上游判定签名上下文不一致，QQ hy3 一类模型直接回 4100404。
 *
 * @param {{ guid: string, clientVersion?: string }} acct
 * @param {{ nonce?: string, model?: string, conversationId?: string, responseId?: string }} [ctx]
 * @returns {string} 紧凑 JSON（不能有空格，服务端按原文字符串校验）
 */
export function marvisExt(acct, ctx = {}) {
  // qimei36 要求与设备一致：拿不到真值就整条字段不发，不要用占位值代替。
  const qimei = qimei36()
  const nonce = ctx.nonce ?? randomUUID()
  const busInfo = {
    reqScene: 1,
    taskType: "user",
    nonce,
    clientPlatform: "win32",
    ...(ctx.model ? { model: ctx.model } : {}),
    ...(ctx.conversationId ? { conversationId: ctx.conversationId } : {}),
    ...(ctx.responseId ? { responseId: ctx.responseId } : {}),
  }
  return JSON.stringify({
    ...(qimei ? { qimei36: qimei } : {}),
    osVersion: "Windows-10-10.0.26200",
    guid: acct.guid ?? "",
    uskey: uskeyOf(BUSINESS_ID, busInfo),
    nonce,
    reqScene: 1,
    taskType: "user",
    clientVersion: acct.clientVersion ?? "1.60.3800.813",
    isIoa: false,
    clientPlatform: "win32",
  })
}`;

const PROTOCOL_HEADERS_NEW = `export function llmHeaders(acct, opts = {}) {
  const nonce = opts.nonce ?? randomUUID()
  const conversationId = opts.conversationId ?? newConversationId()
  const responseId = opts.responseId ?? newResponseId()
  const model = typeof opts.model === "string" ? opts.model.trim() : ""
  const ext = marvisExt(acct, { nonce, conversationId, responseId, model })
  return {`;

const PROTOCOL_HEADERS_TAIL_NEW = `    "Marvis-AgentTag": opts.agentTag ?? "main",
    "Marvis-Conversation-ID": conversationId,
    "Marvis-Response-ID": responseId,
    "Marvis-Scene": opts.scene ?? "agent_chat",
    "Marvis-Protocol-Version": "1000",
    ...(model ? { "Marvis-Model": model } : {}),
    "Model-Level": "1",
    "Ual-Access-Requestid": nonce,
    "X-Device-GUID": acct.guid ?? "",
    "Ual-Access-MarvisExt": ext,
  }
}`;

const FP_VERSION_OLD = 'const APP_VERSION = "1.60.3300.408"';
const FP_VERSION_NEW = 'const APP_VERSION = "1.60.3800.813"';

const FP_USKEY_OLD = `export function uskeyOf(businessId = "marvis_client") {
  const b = tryBeacon()
  if (b) {
    try {
      const real = String(b.getUskey(businessId, { reqScene: 1, taskType: "user" }) ?? "")`;

const FP_USKEY_NEW = `export function uskeyOf(businessId = "marvis_client", busInfo = null) {
  const b = tryBeacon()
  if (b) {
    try {
      const info = busInfo && typeof busInfo === "object" ? busInfo : { reqScene: 1, taskType: "user" }
      const real = String(b.getUskey(businessId, info) ?? "")`;

// ---------------------------------------------------------------------------
// ⑤ 手动粘贴回调：state 解析加固 + 可读错误（2026-12-25）
//
// 现象：面板「QQ 登录（粘贴回调地址）」提交完整回调地址报
//   「粘贴的内容里没有 state：请重新复制地址栏里那条回调地址。」
//
// 根因（读宿主源码确认，不是猜测）：
//   host/<hash>/login.mjs: `const code = cookieCapture ? params.url : params.code`
//   Marvis 登录方法没有 cookieCapture，所以宿主传的是 **params.code = 用户粘贴原文**。
//   面板的 `callbackInput: "code"` 只是输入框语义，不改变原文。也就是说粘贴完整 URL 时
//   state 是**完好保留**的 —— 正常路径本就能工作。
//
// ⚠ 因此**不能**用「取最近一条暂存（takeLatest）」兜底（早期补丁的错误做法）：
//   它不是兜底而是经常性路径，多账号时会把别人的 guid 取走，token 绑到别人设备，
//   表现为「新号登录成功、旧号莫名掉线」，且几乎无法溯源。
//   取不到 state 就明确报错让用户重点一次，也不串号。
//
// 真因是地址不完整/被破坏：粘贴截断、只复制了 code、`&amp;` 转义（聊天软件转发常见）、
// 超过 30 分钟或地址已被用过。
// ---------------------------------------------------------------------------

const MP_STATEOF_OLD = `export function stateOf(callbackUrl) {
  try {
    return new URL(String(callbackUrl)).searchParams.get("state") ?? ""
  } catch {
    const m = /[?&]state=([^&\\s#]+)/.exec(String(callbackUrl ?? ""))
    return m ? m[1] : ""
  }
}`;

const MP_STATEOF_NEW = `export function stateOf(callbackUrl) {
  // [PATCH-MARVIS-CALLBACK-WIN]
  const raw = String(callbackUrl ?? "").trim()
  if (!raw) return ""
  // 先把 HTML 实体还原：从聊天软件/邮件转发的回调地址常被转成 \`&amp;\`，
  // 这会让 searchParams 把参数名解析成 \`amp;state\`，取值结果为空。
  const text = raw.replace(/&amp;/gi, "&").replace(/&#0*38;/g, "&")
  try {
    const v = new URL(text).searchParams.get("state")
    if (v) return v
  } catch {
    /* 不是合法 URL，走下面的正则兜底 */
  }
  const m = /[?&]state=([^&\\s#]+)/.exec(text)
  return m ? m[1] : ""
}`;

const MP_CALLBACK_OLD = `          const state = stateOf(pasted)
          if (!state) {
            throw new Error("粘贴的内容里没有 state：请重新复制地址栏里那条回调地址。")
          }
          // 微信的 state 本身就是 guid，QQ 的只能靠 authorize() 那次暂存
          const guid =
            pendingManual.take(state) || (loginType === "WX" && /^[0-9a-f]{32}$/i.test(state) ? state : "")
          if (!guid) {
            throw new Error("登录流程已失效（找不到这次登录的设备标识）。请重新点一次登录。")
          }`;

const MP_CALLBACK_NEW = `          // [PATCH-MARVIS-CALLBACK-WIN] 宿主在 method==="code" 时把「用户提交的原文」当第一个
          //   参数传进来（login.mjs：\`params.code\`；面板的 \`callbackInput: "code"\` 只是输入框语义，
          //   粘贴完整 URL 时原文就是那条 URL，state 完好保留）。
          //
          //   ⚠ 绝不能用「取最近一条暂存」兜底：多账号时会把别人的 guid 拿走，token 绑到别人
          //     的设备上 → 表现为「新号登录成功、旧号莫名掉线」（见 newDeviceGuid() 顶部注释）。
          //     取不到 state 就明确报错让用户重点一次，也不串号。
          const state = stateOf(pasted)
          let guid = state ? pendingManual.take(state) : ""
          // 微信的 state 本身就是 guid（authorizeUrl("WX") 把 guid 直接当 state）
          if (!guid && loginType === "WX" && /^[0-9a-f]{32}$/i.test(state)) guid = state
          if (!guid) {
            const pending = pendingManual.size
            throw new Error(
              pending === 0
                ? "登录流程已失效（当前没有待处理的登录，或已超过 30 分钟）。请在面板里重新点一次登录。"
                : "登录流程已失效：这条回调与待处理的登录对不上（state 不匹配，可能是粘错了、或那条地址已用过）。" +
                  "请重新点一次登录，并把**这次**地址栏里的完整回调地址粘回来。",
            )
          }`;

/** 补丁条目：id / 标题 / 目标文件 / 已应用特征 / 替换对 */
const PATCHES = [
  {
    id: 'sse-trailing-done',
    title: 'SSE 尾帧补齐（消除 data: [DONE]data: [DONE]）',
    file: 'loader',
    detect: (txt) => txt.includes('completeTrailingSseDone'),
    rules: [
      { name: 'normalizeStreaming', from: SSE_NORMALIZE_OLD, to: SSE_NORMALIZE_NEW },
    ],
  },
  {
    id: 'native-context-signature',
    title: '原生上下文签名（model/conv/resp/nonce 与 uskey 同源）',
    file: 'protocol',
    detect: (txt) => txt.includes('"Marvis-Model"') && txt.includes('clientPlatform: "win32"'),
    rules: [
      { name: 'marvisExt', from: PROTOCOL_EXT_OLD, to: PROTOCOL_EXT_NEW },
      { name: 'llmHeaders-head', from: PROTOCOL_HEADERS_OLD, to: PROTOCOL_HEADERS_NEW },
      { name: 'llmHeaders-tail', from: PROTOCOL_HEADERS_TAIL_OLD, to: PROTOCOL_HEADERS_TAIL_NEW },
    ],
  },
  {
    id: 'fingerprint-businfo',
    title: 'uskey 签名接受 busInfo + 客户端版本对齐',
    file: 'fingerprint',
    detect: (txt) => txt.includes('busInfo = null'),
    rules: [
      { name: 'APP_VERSION', from: FP_VERSION_OLD, to: FP_VERSION_NEW },
      { name: 'uskeyOf', from: FP_USKEY_OLD, to: FP_USKEY_NEW },
    ],
  },
  {
    id: 'loader-header-binding',
    title: '请求头绑定实际 model（scene=agent_chat / agentTag=main）',
    file: 'loader',
    detect: (txt) => txt.includes('scene: "agent_chat", agentTag: "main", model: reqModel'),
    rules: [
      { name: 'callUpstream-prep', from: HEADER_PREP_OLD, to: HEADER_PREP_NEW },
      { name: 'callUpstream-headers', from: HEADER_OLD, to: HEADER_NEW },
    ],
  },
  {
    id: 'manual-paste-state',
    title: '手动粘贴回调：state 解析加固（&amp; 实体）+ 可读错误',
    file: 'login',
    detect: (txt) => txt.includes('PATCH-MARVIS-CALLBACK-WIN'),
    rules: [
      { name: 'stateOf', from: MP_STATEOF_OLD, to: MP_STATEOF_NEW },
    ],
  },
  {
    id: 'manual-paste-callback',
    title: '手动粘贴回调：错误提示区分「无待处理登录 / state 不匹配」',
    file: 'methods',
    detect: (txt) => txt.includes('当前没有待处理的登录，或已超过 30 分钟'),
    rules: [
      { name: 'callback', from: MP_CALLBACK_OLD, to: MP_CALLBACK_NEW },
    ],
  },
];

// ---------------------------------------------------------------------------
// 状态
// ---------------------------------------------------------------------------

/**
 * 检查插件补丁状态。
 * @param {{ pluginDir?: string }} [options]
 */
export function inspectMarvisPluginPatch(options = {}) {
  const plugin = pickPlugin(options.pluginDir);
  if (!plugin) {
    return {
      ok: false,
      reason: 'plugin_not_found',
      message: `未找到 Marvis 网关插件目录：${PLUGIN_ROOT}`,
      pluginRoot: PLUGIN_ROOT,
      patches: [],
    };
  }
  const state = readState();
  const patches = PATCHES.map((p) => {
    const txt = plugin.files[p.file];
    const applied = txt ? p.detect(txt) : false;
    const baseline = state?.files?.[p.file]?.hash;
    const current = txt ? sha256(txt) : null;
    return {
      id: p.id,
      title: p.title,
      file: FILES[p.file].replace(/\\/g, '/'),
      applied,
      missingFile: txt === null,
      // 插件被重新安装 / 升级后，文件哈希会与基线不同 —— 此时补丁可能被覆盖
      diverged: Boolean(baseline && current && baseline !== current),
    };
  });
  const appliedCount = patches.filter((p) => p.applied).length;
  const status =
    appliedCount === patches.length ? 'patched' : appliedCount === 0 ? 'unpatched' : 'partial';
  return {
    ok: true,
    status,
    pluginDir: plugin.dir,
    pluginName: plugin.name,
    pluginMtime: plugin.mtime,
    appliedCount,
    total: patches.length,
    baselineAt: state?.appliedAt ?? null,
    baselinePlugin: state?.pluginName ?? null,
    diverged: patches.some((p) => p.diverged),
    patches,
    files: Object.fromEntries(
      Object.entries(plugin.files).map(([k, v]) => [FILES[k].replace(/\\/g, '/'), v ? sha256(v) : null]),
    ),
  };
}

// ---------------------------------------------------------------------------
// 应用 / 回滚
// ---------------------------------------------------------------------------

function backupPlugin(plugin, tag) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dir = path.join(BACKUP_DIR, `${stamp}-${tag}`);
  for (const [key, rel] of Object.entries(FILES)) {
    const src = path.join(plugin.dir, rel);
    const txt = readTextSafe(src);
    if (txt === null) continue;
    const dst = path.join(dir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, txt, 'utf8');
  }
  return dir;
}

/**
 * 应用补丁（幂等）。dryRun 只返回将要做的改动，不落盘。
 * @param {{ dryRun?: boolean, pluginDir?: string }} [options]
 */
export function applyMarvisPluginPatch(options = {}) {
  const dryRun = Boolean(options.dryRun);
  const plugin = pickPlugin(options.pluginDir);
  if (!plugin) {
    return { ok: false, reason: 'plugin_not_found', message: `未找到 Marvis 网关插件目录：${PLUGIN_ROOT}` };
  }
  const next = { ...plugin.files };
  const results = [];

  for (const patch of PATCHES) {
    const before = next[patch.file];
    if (before === null || before === undefined) {
      results.push({ id: patch.id, title: patch.title, status: 'skipped', message: '目标文件缺失' });
      continue;
    }
    if (patch.detect(before)) {
      results.push({ id: patch.id, title: patch.title, status: 'already' });
      continue;
    }
    let txt = before;
    let failed = null;
    for (const rule of patch.rules) {
      if (rule.from === rule.to) continue;
      if (!txt.includes(rule.from)) {
        failed = rule.name;
        break;
      }
      txt = txt.split(rule.from).join(rule.to);
    }
    if (failed) {
      results.push({
        id: patch.id,
        title: patch.title,
        status: 'manual',
        message: `插件版本已变化，规则「${failed}」未匹配（无法自动应用）`,
      });
      continue;
    }
    next[patch.file] = txt;
    results.push({ id: patch.id, title: patch.title, status: 'applied' });
  }

  const changed = Object.keys(FILES).filter((k) => next[k] !== plugin.files[k]);
  if (!changed.length) {
    return { ok: true, dryRun, status: 'noop', pluginDir: plugin.dir, pluginName: plugin.name, results, changed: [] };
  }
  if (dryRun) {
    return { ok: true, dryRun: true, status: 'planned', pluginDir: plugin.dir, pluginName: plugin.name, results, changed: changed.map((k) => FILES[k].replace(/\\/g, '/')) };
  }

  const backupDir = backupPlugin(plugin, 'manual-apply');
  for (const key of changed) {
    writeTextAtomic(path.join(plugin.dir, FILES[key]), next[key]);
  }
  const files = {};
  for (const [key, rel] of Object.entries(FILES)) {
    files[key] = { path: rel.replace(/\\/g, '/'), hash: next[key] ? sha256(next[key]) : null };
  }
  writeState({
    appliedAt: new Date().toISOString(),
    pluginDir: plugin.dir,
    pluginName: plugin.name,
    pluginMtime: plugin.mtime,
    backupDir,
    baselineVersion: 'marvis-plugin-patch@2026-12-23',
    files,
  });

  return {
    ok: true,
    dryRun: false,
    status: 'applied',
    pluginDir: plugin.dir,
    pluginName: plugin.name,
    backupDir,
    results,
    changed: changed.map((k) => FILES[k].replace(/\\/g, '/')),
    needReload: true,
    note: '写盘完成。需要在 Agent2API 网关里关闭再打开该插件（或有更新时重新安装），进程重启后补丁才生效。',
  };
}

/**
 * 从最近一次备份回滚。
 * @param {{ backupDir?: string, pluginDir?: string }} [options]
 */
export function restoreMarvisPluginPatch(options = {}) {
  const state = readState();
  let backupDir = options.backupDir ?? state?.backupDir ?? null;
  if (!backupDir || !fs.existsSync(backupDir)) {
    // 退化为「取最新备份目录」
    let dirs = [];
    try {
      dirs = fs.readdirSync(BACKUP_DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    } catch {
      dirs = [];
    }
    dirs.sort();
    if (!dirs.length) return { ok: false, reason: 'no_backup', message: `没有可用的备份目录：${BACKUP_DIR}` };
    backupDir = path.join(BACKUP_DIR, dirs[dirs.length - 1]);
  }
  const plugin = pickPlugin(options.pluginDir ?? state?.pluginDir);
  if (!plugin) return { ok: false, reason: 'plugin_not_found', message: `未找到 Marvis 网关插件目录：${PLUGIN_ROOT}` };

  const restored = [];
  for (const [key, rel] of Object.entries(FILES)) {
    const src = path.join(backupDir, rel);
    const txt = readTextSafe(src);
    if (txt === null) continue;
    writeTextAtomic(path.join(plugin.dir, rel), txt);
    restored.push(rel.replace(/\\/g, '/'));
  }
  if (!restored.length) return { ok: false, reason: 'empty_backup', message: `备份目录里没有可还原的文件：${backupDir}` };

  writeState({
    appliedAt: null,
    restoredAt: new Date().toISOString(),
    pluginDir: plugin.dir,
    pluginName: plugin.name,
    backupDir,
    files: {},
  });
  return { ok: true, status: 'restored', pluginDir: plugin.dir, pluginName: plugin.name, backupDir, restored, needReload: true };
}
