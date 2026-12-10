/**
 * DSH Manager
 * (c) 2026 Jose AI (https://www.linhut.cn)
 * https://github.com/linhut/dsh-manager
 * Licensed under the MIT License. See the LICENSE file for details.
 */

import { existsSync, readFileSync, readdirSync, cpSync, mkdirSync, rmSync, lstatSync, realpathSync } from "node:fs";
import { join, dirname, resolve, sep } from "node:path";
import { execa } from "execa";
import { DSH_PATHS, getDSHPath } from "./dsh-utils.js";

const SYSTEM_NAMESPACES = ["@deepseek-ai/", "@dsh-manager/"];
const EXTERNAL_NAMESPACES = ["@linxin666/"];
const CORE_DSH_BUNDLES = [
  "@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "@deepseek-ai/dsh-llm",
  "@deepseek-ai/dsh-web-frontend", "@deepseek-ai/dsh-host-apiproxy",
  "@deepseek-ai/dsh-code-runtime", "@deepseek-ai/dsh-code-runtime-worker-thread",
];

export function isSystemComponent(name) {
  if (!name || typeof name !== "string") return false;
  for (const ns of SYSTEM_NAMESPACES) { if (name.startsWith(ns)) return true; }
  return CORE_DSH_BUNDLES.includes(name);
}

export function isExternalPlugin(name) {
  if (!name || typeof name !== "string") return false;
  for (const ns of EXTERNAL_NAMESPACES) { if (name.startsWith(ns)) return true; }
  return false;
}

export function classifyPackage(name) {
  if (isSystemComponent(name)) return "system";
  if (isExternalPlugin(name)) return "external";
  return "user";
}

function countFiles(dirPath) {
  if (!existsSync(dirPath)) return 0;
  let count = 0;
  try {
    const entries = readdirSync(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const fp = join(dirPath, entry.name);
      if (entry.isDirectory()) count += countFiles(fp);
      else if (entry.isFile()) count++;
    }
  } catch (e) { console.warn("[dsh-manager] 操作失败:", e?.message); }
  return count;
}

function getPackageJson(nmRoot, name) {
  try {
    const p = join(nmRoot, name, "package.json");
    if (existsSync(p)) return JSON.parse(readFileSync(p, "utf-8"));
  } catch (e) { console.warn("[dsh-manager] 操作失败:", e?.message); }
  return null;
}

function getEntryPath(pkg, nmRoot, name) {
  if (!pkg) return null;
  if (pkg.main) {
    const mp = join(nmRoot, name, pkg.main);
    if (existsSync(mp)) return mp;
  }
  if (pkg.exports && typeof pkg.exports === "object") {
    // 递归收集 exports 中所有字符串目标（含 "./core" 子路径、条件对象 unwasm/default/import 等）
    const targets = [];
    const collect = (obj) => {
      if (typeof obj === "string") { targets.push(obj); return; }
      if (obj && typeof obj === "object") {
        for (const v of Object.values(obj)) collect(v);
      }
    };
    collect(pkg.exports);
    for (const t of targets) {
      const ep = join(nmRoot, name, t);
      if (existsSync(ep)) return ep;
    }
  }
  const idx = join(nmRoot, name, "index.js");
  if (existsSync(idx)) return idx;
  return null;
}

export async function getGlobalDSHNodeModules() {
  try {
    const dshPath = await getDSHPath();
    if (!dshPath) return null;
    const nm = join(dshPath, "node_modules");
    if (existsSync(nm)) return nm;
    return null;
  } catch { return null; }
}

/** 校验 profile 名称合法性，防止路径穿越 */
function validateProfileName(profile) {
  if (typeof profile !== 'string' || !/^[a-zA-Z0-9_-]{1,32}$/.test(profile)) {
    throw new Error('非法的 profile 名称: ' + JSON.stringify(profile));
  }
}

export function getProfileNodeModules(profile) {
  if (profile === undefined) profile = "web";
  validateProfileName(profile);
  return join(DSH_PATHS.profiles, profile, "node_modules");
}

/**
 * 检查全局 DSH 安装自身的依赖完整性
 *
 * 全局安装（如 E:\npm-global\node_modules\@deepseek-ai\dsh）自身的 node_modules
 * 若缺失依赖（如 js-yaml），会导致 `dsh web` 启动即崩（ERR_MODULE_NOT_FOUND）。
 * 本函数列出 package.json 声明但未安装到位的依赖。
 * @returns {Promise<{valid: boolean, missing: string[]}>}
 */
export async function checkGlobalDSHIntegrity() {
  try {
    const dshPath = await getDSHPath();
    if (!dshPath) return { valid: true, missing: [] };
    const pkgFile = join(dshPath, "package.json");
    if (!existsSync(pkgFile)) return { valid: true, missing: [] };
    const pkg = JSON.parse(readFileSync(pkgFile, "utf-8"));
    const deps = { ...(pkg.dependencies || {}), ...(pkg.optionalDependencies || {}) };
    const nmRoot = join(dshPath, "node_modules");
    const missing = Object.keys(deps).filter(d => !existsSync(join(nmRoot, d)));
    return { valid: missing.length === 0, missing };
  } catch {
    return { valid: true, missing: [] };
  }
}

/**
 * 修复全局 DSH 安装自身的缺失依赖
 *
 * 通过在全局 DSH 安装目录内执行 `npm install` 恢复缺失模块
 * （npm 全局包被错误删除/中断后 node_modules 不完整时使用）。
 * @returns {Promise<{fixed: string[], failed: string[], summary: string}>}
 */
export async function repairGlobalDSHInstall() {
  const { valid, missing } = await checkGlobalDSHIntegrity();
  if (valid) {
    return { fixed: [], failed: [], summary: "全局 DSH 依赖完整，无需修复" };
  }
  try {
    const dshPath = await getDSHPath();
    await execa("npm", ["install", "--no-audit", "--no-fund", "--loglevel=error"], {
      cwd: dshPath,
      timeout: 180_000,
      reject: false,
      windowsHide: true,
    });
    const after = await checkGlobalDSHIntegrity();
    const stillMissing = new Set(after.missing);
    return {
      fixed: missing.filter(d => !stillMissing.has(d)),
      failed: after.missing,
      summary: after.valid
        ? "全局 DSH 依赖已全部修复"
        : `仍有 ${after.missing.length} 个依赖缺失: ${after.missing.join(", ")}`,
    };
  } catch (error) {
    return { fixed: [], failed: missing, summary: "全局 DSH 依赖修复失败: " + (error.message || error) };
  }
}

/**
 * 判断包是否已完整安装（目录存在且入口文件可用）
 * 仅目录存在但入口缺失（如 shiki dist/core.mjs 被删）应视为"未安装/损坏"，
 * 否则 copyModuleToProfile 会误判 already-exists 而不做修复。
 */
function isPackageUsable(nmRoot, name) {
  try {
    const pkgDir = join(nmRoot, name);
    if (!existsSync(pkgDir)) return false;
    const pkg = getPackageJson(nmRoot, name);
    if (!pkg) return false;
    return !!getEntryPath(pkg, nmRoot, name);
  } catch {
    return false;
  }
}

/**
 * 在全局 DSH node_modules 中递归查找模块（支持 hoisted / 嵌套两层布局）
 * pnpm/npm 可能把 shiki 放在 node_modules/shiki（hoisted），也可能嵌套在
 * node_modules/@deepseek-ai/<某包>/node_modules/shiki 下。
 */
function findInNodeModules(nmRoot, name, depth = 0) {
  if (!nmRoot || !existsSync(nmRoot)) return null;
  const direct = join(nmRoot, name);
  if (existsSync(direct) && getPackageJson(nmRoot, name)) return direct;
  if (depth >= 2) return null;
  try {
    const entries = readdirSync(nmRoot, { withFileTypes: true });
    for (const e of entries) {
      if (!e.isDirectory() || e.name === ".pnpm" || e.name === ".bin") continue;
      const childNm = join(nmRoot, e.name, "node_modules");
      if (existsSync(childNm)) {
        const found = findInNodeModules(childNm, name, depth + 1);
        if (found) return found;
      }
    }
  } catch (e) { console.warn("[dsh-manager] 操作失败:", e?.message); }
  return null;
}

/**
 * 定向修复单个缺失/损坏模块：从全局 DSH 安装复制到指定 profile
 *
 * 用于 stderr 中 ERR_MODULE_NOT_FOUND 指向的传递依赖（如 shiki 不在
 * profile package.json 的 dependencies/bundles 中，常规完整性检查覆盖不到）。
 * 修复顺序：① 已完整 → ② 删残留 → ③ 全局 hoisted/嵌套复制 →
 * ④ 全局也无源时，直接在 profile 内 pnpm add / npm install 按包名安装
 *    （覆盖"既不在全局副本、也不在 profile 锁文件"的场景，如 shiki 缺失）。
 * @param {string} profile - profile 名称（如 'web'）
 * @param {string} moduleName - 缺失的包名（如 'shiki'）
 * @returns {Promise<{success: boolean, method: string, error?: string}>}
 */
export async function copyModuleToProfile(profile, moduleName) {
  try {
    if (!moduleName) return { success: false, method: 'none', error: '模块名为空' };
    // 安全校验：moduleName 必须是合法 npm 包名（含 @scope 形式），禁止路径穿越
    const PKG_NAME_RE = /^@[a-z0-9-~][a-z0-9-._~]*\/[a-z0-9-~][a-z0-9-._~]*$|^[a-z0-9-~][a-z0-9-._~]*$/;
    if (!PKG_NAME_RE.test(moduleName)) {
      return { success: false, method: 'none', error: '非法的包名: ' + moduleName };
    }
    // 安全校验：profile 必须是合法名称（禁止路径穿越）
    if (!/^[a-zA-Z0-9_-]+$/.test(profile)) {
      return { success: false, method: 'none', error: '非法的 profile 名称: ' + profile };
    }
    const profileDir = resolve(join(DSH_PATHS.profiles, profile));
    const profileNm = join(profileDir, "node_modules");
    const target = resolve(join(profileNm, moduleName));
    // 防御：确保 target 仍位于预期的 profile node_modules 内
    if (!target.startsWith(profileNm + sep)) {
      return { success: false, method: 'none', error: '安全校验失败: 路径已逃逸' };
    }

    // ① 已完整安装 → 无需处理
    if (isPackageUsable(profileNm, moduleName)) {
      return { success: true, method: 'already-exists' };
    }
    // ② 目录存在但损坏（入口缺失）→ 删除残留，避免 cpSync 与残留混叠
    if (existsSync(target)) {
      rmSync(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
    }

    // ③ 从全局副本复制（hoisted 顶层 + 嵌套查找）
    const globalNm = await getGlobalDSHNodeModules();
    let src = globalNm ? findInNodeModules(globalNm, moduleName) : null;
    if (src) {
      mkdirSync(profileNm, { recursive: true });
      cpSync(src, target, { recursive: true, force: true });
      const ok = isPackageUsable(profileNm, moduleName);
      if (ok) return { success: true, method: 'copied-from-global' };
    }

    // ④ 全局也无源 → 直接在 profile 内按包名安装（pnpm add，兜底 npm install）
    //    实测：shiki 不在 profile 锁文件时，pnpm install 无法恢复，须显式 add
    const env = { ...process.env };
    try {
      const { stdout } = await execa("pnpm", ["config", "get", "global-bin-dir"], { reject: false, timeout: 10_000, windowsHide: true });
      const binDir = stdout ? stdout.trim() : "";
      if (binDir && existsSync(binDir)) {
        env.PATH = binDir + (process.platform === "win32" ? ";" : ":") + (env.PATH || "");
      }
    } catch (e) { console.warn("[dsh-manager] 操作失败:", e?.message); }
    // ① pnpm add（安装到 profile 并更新锁文件，符合 DSH 官方 pnpm 管理方式）
    try {
      const pnpmRes = await execa("pnpm", ["add", moduleName, "--loglevel=error"], {
        cwd: profileDir,
        timeout: 180_000,
        reject: false,
        windowsHide: true,
        env,
      });
      if (pnpmRes.exitCode === 0 && isPackageUsable(profileNm, moduleName)) {
        return { success: true, method: 'installed-in-profile' };
      }
    } catch (e) { console.warn("[dsh-manager] 操作失败:", e?.message); }
    // ② 兜底 npm install
    try {
      const npmRes = await execa("npm", ["install", moduleName, "--no-audit", "--no-fund", "--loglevel=error"], {
        cwd: profileDir,
        timeout: 180_000,
        reject: false,
        windowsHide: true,
      });
      if (npmRes.exitCode === 0 && isPackageUsable(profileNm, moduleName)) {
        return { success: true, method: 'installed-in-profile' };
      }
    } catch (e) { console.warn("[dsh-manager] 操作失败:", e?.message); }

    return { success: false, method: 'none', error: `全局无该模块且 profile 内安装失败: ${moduleName}` };
  } catch (error) {
    return { success: false, method: 'none', error: error.message || String(error) };
  }
}

/**
 * 在 profile 目录内重新安装依赖（pnpm/npm install）
 *
 * profile 由 pnpm 管理（含 pnpm-lock.yaml / pnpm-workspace.yaml），当依赖树整体
 * 残缺（shiki 等传递依赖缺失、全局副本也没有）时，唯一可靠修复是在 profile 内
 * 执行 pnpm install 按锁文件重建完整依赖树。优先 pnpm，失败降级 npm。
 * @param {string} profile - profile 名称（如 'web'）
 * @returns {Promise<{success: boolean, tool: string, summary: string, error?: string}>}
 */
export async function repairProfileDependencies(profile) {
  if (profile === undefined) profile = "web";
  validateProfileName(profile);
  const profileDir = join(DSH_PATHS.profiles, profile);
  const pkgFile = join(profileDir, "package.json");
  if (!existsSync(pkgFile)) {
    return { success: false, tool: 'none', summary: `profile ${profile} 无 package.json` };
  }
  const hasPnpmLock = existsSync(join(profileDir, "pnpm-lock.yaml"));
  const hasNpmLock = existsSync(join(profileDir, "package-lock.json"));

  // pnpm 全局 bin 目录注入 PATH（避免 "global bin directory is not in PATH"）
  const buildEnv = async () => {
    const env = { ...process.env };
    try {
      const { stdout } = await execa("pnpm", ["config", "get", "global-bin-dir"], { reject: false, timeout: 10_000, windowsHide: true });
      const binDir = stdout ? stdout.trim() : "";
      if (binDir && existsSync(binDir)) {
        env.PATH = binDir + (process.platform === "win32" ? ";" : ":") + (env.PATH || "");
      }
    } catch (e) { console.warn("[dsh-manager] 操作失败:", e?.message); }
    return env;
  };

  const run = async (tool, args) => {
    try {
      const env = tool === "pnpm" ? await buildEnv() : undefined;
      const res = await execa(tool, args, {
        cwd: profileDir,
        timeout: 300_000,
        reject: false,
        windowsHide: true,
        env,
      });
      return res.exitCode === 0 ? null : (res.stderr || res.stdout || "退出码 " + res.exitCode);
    } catch (e) {
      return e.message || String(e);
    }
  };

  // ① 优先 pnpm（profile 官方由 pnpm 管理）
  // 注意：pnpm 11+ 不支持 npm 风格的 --no-audit/--no-fund，仅保留通用选项，避免 "Unknown options"
  if (hasPnpmLock) {
    const err = await run("pnpm", ["install", "--loglevel=error"]);
    if (!err) {
      return { success: true, tool: 'pnpm', summary: "profile 依赖已通过 pnpm install 重建" };
    }
  }
  // ② 降级 npm（有 package-lock.json 或任意可安装的 package.json）
  if (hasNpmLock || !hasPnpmLock) {
    const err = await run("npm", ["install", "--no-audit", "--no-fund", "--loglevel=error"]);
    if (!err) {
      return { success: true, tool: 'npm', summary: "profile 依赖已通过 npm install 重建" };
    }
    return { success: false, tool: 'npm', summary: "profile 依赖修复失败", error: err };
  }
  return { success: false, tool: 'none', summary: "profile 无锁文件，跳过依赖重建" };
}

export async function checkProfileIntegrity(profile, options) {
  if (profile === undefined) profile = "web";
  validateProfileName(profile);
  if (options === undefined) options = {};
  const { includeSystem = false } = options;
  const issues = [];
  let total = 0, ok = 0;
  const pd = join(DSH_PATHS.profiles, profile);
  const pkgFile = join(pd, "package.json");
  const nmRoot = join(pd, "node_modules");
  if (!existsSync(pkgFile)) return { valid: true, total: 0, ok: 0, issues: [], summary: "Profile not found" };
  if (!existsSync(nmRoot)) return { valid: false, total: 0, ok: 0, issues: [{ name: "nm", status: "missing", reason: "nm dir missing", fileCount: 0, refFileCount: null, category: "system" }], summary: "nm dir missing" };
  let pkg;
  try { pkg = JSON.parse(readFileSync(pkgFile, "utf-8")); }
  catch { return { valid: false, total: 0, ok: 0, issues: [{ name: "pkg.json", status: "corrupted", reason: "parse failed", fileCount: 0, refFileCount: null, category: "system" }], summary: "pkg.json parse failed" }; }
  const deps = pkg.dependencies || {};
  const bundles = (pkg.dsh && pkg.dsh.profile && pkg.dsh.profile.bundles) || [];
  const allDeps = new Set([...Object.keys(deps), ...bundles]);
  const globalNm = await getGlobalDSHNodeModules();
  for (const name of allDeps) {
    if (!includeSystem && isSystemComponent(name)) continue;
    total++;
    const cat = classifyPackage(name);
    const pkgDir = join(nmRoot, name);
    const nmPkg = getPackageJson(nmRoot, name);
    if (!existsSync(pkgDir)) { issues.push({ name, status: "missing", reason: "not installed", fileCount: 0, refFileCount: null, category: cat }); continue; }
    const ep = getEntryPath(nmPkg, nmRoot, name);
    // 入口缺失即损坏（getEntryPath 已遍历 main/exports 全部目标/index.js；
    // 不能因"声明了 exports"就放行——exports 目标文件可能全缺，如 shiki dist/core.mjs 缺失）
    if (!ep) { issues.push({ name, status: "corrupted", reason: "entry missing", fileCount: countFiles(pkgDir), refFileCount: null, category: cat }); continue; }
    if (globalNm) {
      const refDir = join(globalNm, name);
      if (existsSync(refDir)) {
        const refCount = countFiles(refDir);
        const localCount = countFiles(pkgDir);
        if (localCount < refCount) {
          issues.push({ name, status: "incomplete", reason: "files: " + localCount + " < " + refCount, fileCount: localCount, refFileCount: refCount, category: cat });
          continue;
        }
      }
    }
    ok++;
  }
  const valid = issues.length === 0;
  return { valid, total, ok, issues, summary: valid ? "OK: " + ok + "/" + total : "Issues: " + issues.length + " / " + total };
}

export async function repairProfileFromGlobal(profile, options) {
  if (profile === undefined) profile = "web";
  validateProfileName(profile);
  if (options === undefined) options = {};
  const { dryRun = false, includeSystem = false, onProgress } = options;
  const repaired = [], failed = [], skipped = [];
  const log = (msg, level) => { if (onProgress) onProgress(msg, level || "info"); };
  log("Repairing " + profile + "...", "info");
  const integrity = await checkProfileIntegrity(profile, { includeSystem });
  if (integrity.issues.length === 0) {
    log("All good, no repair needed", "info");
    return { repaired, failed, skipped, summary: "No repair needed" };
  }
  log("Found " + integrity.issues.length + " issues", "info");
  const globalNm = await getGlobalDSHNodeModules();
  if (!globalNm) log("Warning: no global DSH copy found", "warn");
  const nmRoot = join(DSH_PATHS.profiles, profile, "node_modules");
  if (!dryRun && !existsSync(nmRoot)) mkdirSync(nmRoot, { recursive: true });
  for (const issue of integrity.issues) {
    const { name, status, category } = issue;
    if (!includeSystem && category === "system") { skipped.push({ name, reason: "system component" }); continue; }
    if (globalNm) {
      const gpd = join(globalNm, name);
      if (existsSync(gpd)) {
        const gfc = countFiles(gpd);
        if (gfc > 0) {
          try {
            if (!dryRun) {
              const td = join(nmRoot, name);
              const pdir = dirname(td);
              if (!existsSync(pdir)) mkdirSync(pdir, { recursive: true });
              if (existsSync(td) && status === "incomplete") rmSync(td, { recursive: true, force: true });
              cpSync(gpd, td, { recursive: true, force: true });
              repaired.push({ name, action: "copied from global (" + gfc + " files)", size: countFiles(td) });
            } else {
              repaired.push({ name, action: "[dry-run] copy from global (" + gfc + " files)", size: gfc });
            }
            continue;
          } catch (err) { failed.push({ name, error: err.message }); continue; }
        }
      }
    }
    if (status === "missing" || status === "incomplete") { skipped.push({ name, reason: "not in global copy" }); }
    else { failed.push({ name, error: "status: " + status }); }
  }
  if (!dryRun) {
    const v = await checkProfileIntegrity(profile, { includeSystem });
    log("Repair done: " + repaired.length + " fixed, " + failed.length + " failed, " + skipped.length + " skipped", v.valid ? "info" : "warn");
  }
  return { repaired, failed, skipped, summary: "Repaired " + repaired.length + " packages" };
}

export async function repairAllProfiles(options) {
  if (options === undefined) options = {};
  const profiles = []; const results = {};
  const pd = DSH_PATHS.profiles;
  if (existsSync(pd)) {
    try {
      const entries = readdirSync(pd, { withFileTypes: true });
      for (const e of entries) { if (e.isDirectory()) { const pf = join(pd, e.name, "package.json"); if (existsSync(pf)) profiles.push(e.name); } }
    } catch (e) { console.warn("[dsh-manager] 操作失败:", e?.message); }
  }
  for (const p of profiles) results[p] = await repairProfileFromGlobal(p, options);
  const tr = Object.values(results).reduce((s, r) => s + r.repaired.length, 0);
  return { profiles, results, summary: "Checked " + profiles.length + " profiles, repaired " + tr + " packages" };
}

/**
 * 同步 profile 内官方 bundle 副本的版本（对齐全局 DSH 安装）。
 *
 * 背景：profile node_modules 里的 @deepseek-ai/dsh-web-app / dsh-base 等旧副本会
 * 遮蔽全局新版（模块解析先命中 profile 本地目录）。全局 DSH 升级后若不同步，
 * 旧副本与新核心版本不满足彼此 requirements，loader 直接禁用 web-startup 等行，
 * 导致 webserver/connection 两个 required 插件等待 webStartup 服务失败，
 * 启动报 "2 required plugins did not activate"（2026-11-23 与 12-03 两次升级后均复现）。
 *
 * 只同步 dsh.profile.bundles 中声明的 @deepseek-ai/* 包；link 插件 / 用户插件 /
 * 第三方包一律不触碰。覆盖前把旧目录备份到 profile 的 _bak-bundle-sync/ 下。
 * @param {string} profile - profile 名称（如 'web'）
 * @param {object} [options] - { dryRun?: boolean, onProgress?: (msg, level) => void }
 * @returns {Promise<{synced: Array, skipped: Array, failed: Array, summary: string}>}
 */
export async function syncProfileBundlesFromGlobal(profile, options) {
  if (profile === undefined) profile = "web";
  validateProfileName(profile);
  if (options === undefined) options = {};
  const { dryRun = false, onProgress } = options;
  const log = (msg, level) => { if (onProgress) onProgress(msg, level || "info"); };
  const result = { synced: [], skipped: [], failed: [], summary: "" };
  const pd = join(DSH_PATHS.profiles, profile);
  const pkgFile = join(pd, "package.json");
  if (!existsSync(pkgFile)) { result.summary = "profile 无 package.json，跳过同步"; return result; }
  let manifest;
  try { manifest = JSON.parse(readFileSync(pkgFile, "utf-8")); }
  catch (err) { result.summary = "package.json 解析失败，跳过同步"; return result; }
  const bundles = (manifest.dsh && manifest.dsh.profile && Array.isArray(manifest.dsh.profile.bundles))
    ? manifest.dsh.profile.bundles
    : [];
  const globalNm = await getGlobalDSHNodeModules();
  if (!globalNm) { result.summary = "全局 DSH 未识别，跳过同步"; return result; }
  const nmRoot = join(pd, "node_modules");
  for (const name of bundles) {
    // 只同步官方 @deepseek-ai 包；link:/用户/第三方插件不触碰
    if (!name || typeof name !== "string" || !name.startsWith("@deepseek-ai/")) continue;
    const localDir = join(nmRoot, name);
    const globalDir = join(globalNm, name);
    let globalVer = null;
    try { globalVer = JSON.parse(readFileSync(join(globalDir, "package.json"), "utf-8")).version || null; }
    catch { globalVer = null; }
    if (!globalVer || !existsSync(globalDir)) { result.skipped.push({ name, reason: "全局无该包副本" }); continue; }
    if (!existsSync(join(localDir, "package.json"))) { result.skipped.push({ name, reason: "profile 未安装本地副本（依赖解析走全局），无需同步" }); continue; }
    // link / symlink 安装的包绝不动（如 dsh-stock-terminal 用 link: 声明）
    try { if (lstatSync(localDir).isSymbolicLink()) { result.skipped.push({ name, reason: "symlink 安装，跳过" }); continue; } }
    catch { /* lstat 失败按普通目录处理 */ }
    const localPkg = getPackageJson(nmRoot, name);
    const localVer = localPkg && localPkg.version ? localPkg.version : null;
    if (localVer === globalVer) { result.skipped.push({ name, reason: "版本一致 (" + localVer + ")" }); continue; }
    log("同步 " + name + ": " + (localVer || "?") + " → " + globalVer, "info");
    if (dryRun) { result.synced.push({ name, from: localVer, to: globalVer, action: "[dry-run] copy from global" }); continue; }
    try {
      // 备份旧目录（失败不阻断同步）
      let backup = null;
      try {
        backup = join(pd, "_bak-bundle-sync", name.replace(/[\\/]+/g, "_") + "-" + (localVer || "unknown") + "-" + Date.now());
        mkdirSync(dirname(backup), { recursive: true });
        cpSync(localDir, backup, { recursive: true });
      } catch (bErr) { backup = null; console.warn("[dsh-manager] bundle 备份失败:", bErr?.message); }
      rmSync(localDir, { recursive: true, force: true });
      cpSync(globalDir, localDir, { recursive: true, force: true });
      result.synced.push({ name, from: localVer, to: globalVer, action: "copied from global", backup: backup || undefined });
    } catch (err) {
      result.failed.push({ name, error: err.message || String(err) });
    }
  }
  result.summary = result.synced.length
    ? "已同步 " + result.synced.map((s) => s.name + " " + (s.from || "?") + "→" + s.to).join(", ")
    : "bundle 版本一致，无需同步";
  return result;
}

/**
 * 在 profile 依赖树中定位一个包的真实目录（多级查找，兼容 npm hoisted / pnpm 严格布局）。
 * 查找顺序：
 *   ① profile 顶层 node_modules/<pkg>（npm hoisted 布局；symlink 会 realpath 到 .pnpm 真实目录）
 *   ② pnpm 虚拟店 node_modules/.pnpm/<scope>+<name>@<ver>/node_modules/<pkg>（pnpm 严格布局）
 *   ③ 宿主包嵌套 node_modules（@deepseek-ai/dsh 等 DSH 核心包的 node_modules/<pkg>）
 *   ④ 全局 DSH 安装目录 node_modules/<pkg>
 * @param {string} nmRoot - profile 的 node_modules 根
 * @param {string} pkgName - 包名（支持 @scope/name）
 * @param {string|null} globalNm - 全局 DSH node_modules（可空）
 * @returns {string|null} 包的真实目录（含 package.json），找不到返回 null
 */
function resolvePackageSourceDir(nmRoot, pkgName, globalNm) {
  const candidates = [];
  // ① 顶层（npm hoisted）
  candidates.push(join(nmRoot, pkgName));
  // ② pnpm 虚拟店
  const pnpmDir = join(nmRoot, '.pnpm');
  if (existsSync(pnpmDir)) {
    try {
      const slash = pkgName.indexOf('/');
      const scope = slash > 0 ? pkgName.slice(0, slash) : '';
      const base = scope ? pkgName.slice(slash + 1) : pkgName;
      // pnpm 虚拟店目录命名：scoped 包为 `@scope+name@ver`（带前导 @），非 scoped 为 `name@ver`
      const prefix = (scope ? scope + '+' : '') + base + '@';
      for (const e of readdirSync(pnpmDir)) {
        if (e.startsWith(prefix)) {
          candidates.push(join(pnpmDir, e, 'node_modules', pkgName));
        }
      }
    } catch { /* 虚拟店不可读时忽略 */ }
  }
  // ③ 宿主包嵌套（DSH 核心依赖通常在这些包的 node_modules 下）
  const hosts = ['@deepseek-ai/dsh', '@deepseek-ai/dsh-app-boot', '@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-base'];
  for (const h of hosts) candidates.push(join(nmRoot, h, 'node_modules', pkgName));
  // ④ 全局 DSH
  if (globalNm) candidates.push(join(globalNm, pkgName));

  for (const c of candidates) {
    try {
      if (c && existsSync(join(c, 'package.json'))) {
        return realpathSync(c) || c;
      }
    } catch { /* 单个候选失败继续 */ }
  }
  return null;
}

/**
 * 读取包的依赖声明（dependencies + peerDependencies 合并）。
 * @param {string} dir - 包的真实目录
 * @returns {Record<string, string>} 依赖名 → 版本范围
 */
function readPkgDeps(dir) {
  try {
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf-8'));
    return Object.assign({}, pkg.dependencies || {}, pkg.peerDependencies || {});
  } catch {
    return {};
  }
}

/**
 * 修复 link 安装插件缺失的宿主依赖（多级来源查找 + 递归闭包注入）。
 *
 * 背景：DSH 插件以 `link:` 方式安装时（如 npm 安装失败降级 git clone + link），
 * 插件包位于 profile 外部（如 ~/.dsh/manager/plugin-cache/xxx），其 lib 代码 import
 * 宿主依赖（@deepseek-ai/schemastery、@deepseek-ai/cosmokit 等）时，Node ESM 从
 * link 目标向上查找 node_modules 找不到 → DSH 启动报 ERR_MODULE_NOT_FOUND。
 *
 * 修复策略：
 *   1. 找出 profile 中所有指向外部的 link 插件（symlink 且 realpath 不在 profile 内）；
 *   2. 从插件 dependencies ∪ peerDependencies 出发 BFS，把每个缺失依赖及其自身依赖
 *      （递归闭包，不限 @deepseek-ai 命名空间）从 profile 依赖树复制到 link 目标的
 *      node_modules/ 下，直到闭包闭合；
 *   3. 来源查找兼容 npm hoisted（顶层）、pnpm 严格（.pnpm 虚拟店）、宿主嵌套、全局 DSH。
 *   4. visited 防循环、maxPackages 上限防异常闭包。
 * @param {string} profile
 * @returns {Promise<{checked: string[], injected: string[], skipped: Array<{id: string, reason: string}>, failed: Array<{id: string, error: string}>, summary: string}>}
 */
export async function repairLinkPluginHostDeps(profile = "web") {
  validateProfileName(profile);
  const nmRoot = join(DSH_PATHS.profiles, profile, "node_modules");
  const pkgFile = join(DSH_PATHS.profiles, profile, "package.json");
  const checked = [], injected = [], skipped = [], failed = [];
  if (!existsSync(nmRoot) || !existsSync(pkgFile)) {
    return { checked, injected, skipped, failed, summary: "profile 不存在，跳过 link 宿主依赖检查" };
  }
  let pkg;
  try { pkg = JSON.parse(readFileSync(pkgFile, "utf-8")); }
  catch (e) { return { checked, injected, skipped, failed, summary: "读取 profile package.json 失败: " + e.message }; }

  // 全局 DSH node_modules（兜底来源）
  let globalNm = null;
  try { globalNm = await getGlobalDSHNodeModules(); } catch { /* 忽略 */ }

  // 候选：profile dependencies + bundles 中登记的非系统插件
  const candidates = [];
  const seen = new Set();
  const addCand = (id) => { if (id && !seen.has(id)) { seen.add(id); candidates.push(id); } };
  if (pkg.dependencies) for (const id of Object.keys(pkg.dependencies)) addCand(id);
  if (pkg.bundles) for (const b of pkg.bundles) { const id = typeof b === "string" ? b : (b.id || b.name); addCand(id); }

  const MAX_PACKAGES = 100; // 单个插件的闭包注入上限，防异常超大依赖树
  for (const id of candidates) {
    if (isSystemComponent(id)) continue; // 系统组件由 repairGlobalDSHInstall 治理
    const p = join(nmRoot, id);
    if (!existsSync(p)) continue;
    let st;
    try { st = lstatSync(p); } catch (e) { failed.push({ id, error: "lstat: " + e.message }); continue; }
    if (!st.isSymbolicLink()) continue; // 非 link 安装不归本函数治理
    let real;
    try { real = realpathSync(p); } catch (e) { failed.push({ id, error: "realpath: " + e.message }); continue; }
    // pnpm 常规安装也是 symlink，但指向 profile 内部 .pnpm 虚拟店；只有指向外部的才是 link: 源
    if (real === p || real.startsWith(nmRoot)) continue;
    // 校验 link 目标可读（package.json 缺失/损坏视为失败，不阻塞其它插件）
    if (!existsSync(join(real, "package.json"))) {
      failed.push({ id, error: "link 目标缺少 package.json" });
      continue;
    }
    checked.push(id);

    const linkNm = join(real, "node_modules");
    const visited = new Set([id]);
    const queue = Object.keys(readPkgDeps(real));
    let pluginInjected = 0;
    while (queue.length > 0 && pluginInjected < MAX_PACKAGES) {
      const dep = queue.shift();
      if (!dep || visited.has(dep)) continue;
      visited.add(dep);
      const dstDir = join(linkNm, dep);
      if (existsSync(join(dstDir, "package.json"))) continue; // 已满足
      const srcDir = resolvePackageSourceDir(nmRoot, dep, globalNm);
      if (!srcDir) {
        skipped.push({ id, reason: "宿主依赖树中找不到: " + dep });
        continue;
      }
      try {
        mkdirSync(dirname(dstDir), { recursive: true });
        cpSync(srcDir, dstDir, { recursive: true, force: true });
        injected.push(id + "@" + dep);
        pluginInjected += 1;
        // 递归闭包：该包自己的依赖也入队（peer 大包若宿主有则一并复制）
        for (const d of Object.keys(readPkgDeps(srcDir))) {
          if (!visited.has(d)) queue.push(d);
        }
      } catch (e) {
        failed.push({ id, error: "注入 " + dep + " 失败: " + e.message });
      }
    }
    if (pluginInjected >= MAX_PACKAGES && queue.length > 0) {
      skipped.push({ id, reason: "闭包超过上限（" + MAX_PACKAGES + "），剩余未注入: " + queue.slice(0, 5).join("、") });
    }
  }
  const summary = injected.length
    ? "link 宿主依赖注入 " + injected.length + " 处（" + injected.join("、") + "）"
    : "link 宿主依赖无需注入（checked " + checked.length + ", skipped " + skipped.length + ", failed " + failed.length + "）";
  return { checked, injected, skipped, failed, summary };
}

export async function getDependencyHealth(profile) {
  if (profile === undefined) profile = "web";
  const integrity = await checkProfileIntegrity(profile, { includeSystem: true });
  return { healthy: integrity.valid, total: integrity.total, ok: integrity.ok, issues: integrity.issues.length, summary: integrity.summary };
}