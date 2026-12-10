/**
 * DSH Manager
 * (c) 2026 Jose AI (https://www.linhut.cn)
 * https://github.com/linhut/dsh-manager
 * Licensed under the MIT License. See the LICENSE file for details.
 */

import { execa } from 'execa';
import { existsSync, mkdirSync, writeFileSync, readFileSync, rmSync, readdirSync, renameSync, copyFileSync } from 'node:fs';
import { join, dirname, basename, delimiter } from 'node:path';
import { DSHError, DSHErrorCodes } from './errors.js';
import { DSH_PATHS, DSH_PACKAGE_NAME, isDSHInstalled, getDSHVersion, getDSHPath, resolveDSHCommand, listDSHVersions, buildCommandEnv, compareDSHVersions } from './dsh-utils.js';
import { requireNodeAndNpm, checkNode } from './env-check.js';
import { meetsMinNodeVersion, parseNodeVersion, getNodeUpgradeHint, MIN_NODE_VERSION } from './node-requirement.js';
import { parseYAML } from './yaml-utils.js';

/**
 * 安装器配置
 */
const INSTALL_OPTIONS = {
  /** npm 安装超时（毫秒） */
  npmInstallTimeout: 300_000,
  /** 默认 npm registry */
  defaultRegistry: 'https://registry.npmjs.org',
  /** 镜像 registry */
  mirrors: {
    npm: 'https://registry.npmjs.org',
    npmmirror: 'https://registry.npmmirror.com',
  },
};

export class DSHInstaller {
  /**
   * @param {object} [options]
   * @param {string} [options.registry] - npm registry URL
   * @param {boolean} [options.verbose] - 是否显示详细日志
   * @param {function} [options.onProgress] - 进度回调
   */
  constructor(options = {}) {
    this.options = {
      ...INSTALL_OPTIONS,
      ...options,
    };
    this.logs = [];
    // 便携版 Node（最小化安装）bin 目录注入 PATH，供 npm/pnpm/corepack 子进程使用；
    // 便携版未安装时等于进程环境，不影响系统 npm 调用
    this._commandEnv = buildCommandEnv().env;
  }

  /**
   * 安装 DSH
   * @param {string} [version] - 指定版本，默认最新
   * @param {object} [opts]
   * @param {boolean} [opts.global] - 全局安装
   * @param {string} [opts.tool] - 安装工具 'auto' | 'npm' | 'pnpm' | 'mirror'（默认 auto：npm 失败自动切 pnpm）
   * @returns {Promise<{success: boolean, version: string, path: string, tool: string}>}
   */
  async install(version, opts = {}) {
    const { global = true, tool = 'auto' } = opts;
    
    this._log('开始安装 DSH...');

    // 基础环境检测：npm 未安装时给出 Node.js 安装引导，而非 ENOENT 报错
    try {
      await requireNodeAndNpm('安装 DSH');
    } catch (error) {
      throw new DSHError(DSHErrorCodes.DSH_INSTALL_FAILED, error.message);
    }

    // 版本归一化：空 / 'latest' / 'next' 均按"取最新"处理，但 npm latest tag 常滞后于
    // 语义最高版本（如 next 领先）。此处主动解析 dist-tags 语义最高版本精确安装，
    // 避免出现"提示 0.1.2-rc.1、实际却装了 latest 指向的 0.1.0-rc.7"的版本倒退。
    if (!version || version === 'latest' || version === 'next') {
      const resolved = await this._resolveLatestVersion();
      if (resolved) {
        this._log(`未指定精确版本，解析 dist-tags 语义最高版本: ${resolved}`);
        version = resolved;
      }
    }

    // Node 版本门槛提示：低于门槛时安装仍可完成，但装完起不来，
    // 提前在日志中说明原因，避免用户误判为"安装损坏"
    try {
      const node = await checkNode();
      const nodeVersion = node && node.installed ? node.version : process.version;
      if (!meetsMinNodeVersion(nodeVersion)) {
        this._log(`当前 Node.js ${nodeVersion} 低于 DSH 最低要求 ${MIN_NODE_VERSION}，安装后可能无法启动。${getNodeUpgradeHint()}`, 'warn');
      }
    } catch (e) { console.warn('[dsh-manager] Node 版本检测失败:', e?.message); }

    // 检查是否已安装
    const alreadyInstalled = await isDSHInstalled();
    let configBackup = null;
    if (alreadyInstalled) {
      const currentVersion = await getDSHVersion();
      this._log(`DSH ${currentVersion} 已安装`);
      // 升级/重装会改动 profile 依赖链路，先备份用户配置，失败后可回退
      configBackup = this._backupProfileConfigs('upgrade');
    }

    // 尝试的安装工具列表
    let tools = [];
    if (tool === 'auto') tools = ['npm', 'pnpm', 'corepack'];
    else if (tool === 'mirror') tools = ['npm-mirror', 'pnpm'];
    else tools = [tool];

    let errors = [];
    for (const t of tools) {
      try {
        const result = await this._installWithTool(version, t);
        // 安装后校验 profile 配置；被损坏时用备份就地恢复，避免"装成功但起不来"
        const guard = this._guardProfileConfigs(configBackup);
        return { ...result, tool: t, ...guard, backupDir: configBackup?.dir || null };
      } catch (error) {
        errors.push({ tool: t, message: error.message });
        this._log(`${t} 安装尝试失败: ${error.message}`, 'warn');
      }
    }

    // 汇总所有工具的失败原因，便于用户排查
    const summary = errors.map(e => `  - ${e.tool}: ${e.message}`).join('\n');
    throw new DSHError(
      DSHErrorCodes.DSH_INSTALL_FAILED,
      `DSH 安装失败（已尝试 ${tools.join(' / ')}）:\n${summary}\n\n请检查网络连接、npm 全局安装权限，或更换镜像源后重试。`
    );
  }

  /**
   * 解析 npm dist-tags 中的语义最高版本
   * 口径与版本管理页"最新版"（getLatestVersion）一致：取全部 dist-tags 指向版本的最高者，
   * 而非仅 latest tag。解析失败返回 null，由调用方决定兜底策略。
   * @returns {Promise<string|null>}
   * @private
   */
  async _resolveLatestVersion() {
    const args = ['view', DSH_PACKAGE_NAME, 'dist-tags', '--json'];
    if (this.options.registry && this.options.registry !== INSTALL_OPTIONS.defaultRegistry) {
      args.push('--registry', this.options.registry);
    }
    try {
      const { stdout } = await execa('npm', args, {
        timeout: this.options.npmInstallTimeout,
        env: this._commandEnv,
      });
      const tags = JSON.parse(stdout);
      const versions = Object.values(tags).filter(
        (v) => typeof v === 'string' && /^\d+\.\d+\.\d+/.test(v)
      );
      if (!versions.length) return null;
      return versions.reduce((best, v) => (compareDSHVersions(v, best) > 0 ? v : best));
    } catch {
      return null;
    }
  }

  /**
   * 使用指定工具安装 DSH
   * @private
   */
  async _installWithTool(version, tool) {
    // 构建包名
    const packageName = version
      ? `${DSH_PACKAGE_NAME}@${version}`
      : DSH_PACKAGE_NAME;

    this._ensureDSHHome();

    // 清理上次失败卸载/安装遗留的损坏全局目录（避免 TAR_ENTRY_ERROR / ENOTEMPTY）
    await this._cleanupBrokenGlobalDSH();

    if (tool === 'npm' || tool === 'npm-mirror') {
      const args = ['install', '-g', packageName];
      if (tool === 'npm-mirror') {
        args.push('--registry', INSTALL_OPTIONS.mirrors.npmmirror);
      } else if (this.options.registry && this.options.registry !== INSTALL_OPTIONS.defaultRegistry) {
        args.push('--registry', this.options.registry);
      }
      this._log(`⏳ 正在执行: npm ${args.join(' ')}`);
      this._log('⏳ 正在下载并安装 DSH，可能需要几分钟，请耐心等待...', 'info');
      await this._runStreaming('npm', args, {
        timeout: this.options.npmInstallTimeout,
      });
    } else if (tool === 'pnpm') {
      // pnpm 全局安装
      const args = ['add', '-g', packageName];
      if (this.options.registry) {
        args.push('--registry', this.options.registry);
      }
      this._log(`⏳ 正在执行: pnpm ${args.join(' ')}`);
      // 注入 pnpm 全局 bin 目录到 PATH（避免 "global bin directory is not in PATH"）
      const pnpmEnv = await this._pnpmPathEnv();
      await this._runStreaming('pnpm', args, {
        timeout: this.options.npmInstallTimeout,
        env: pnpmEnv,
      });
    } else if (tool === 'corepack') {
      // corepack 引导 + pnpm 安装组合：
      // corepack 只能分发 yarn/pnpm 等包管理器，故先用 corepack enable 启用 pnpm，再走 pnpm 全局安装
      this._log('⏳ 执行: corepack enable（启用 Node 内置包管理器）');
      try {
        await execa('corepack', ['enable'], { windowsHide: true,
          timeout: 60_000,
          env: this._commandEnv,
          stdio: this.options.verbose ? 'inherit' : 'pipe',
        });
      } catch (error) {
        // Node.js 16.9+ 自带 corepack，失败多为 PATH/权限问题，给出明确提示而非再次尝试安装
        throw new DSHError(
          DSHErrorCodes.DSH_INSTALL_FAILED,
          `corepack 不可用: ${error.shortMessage || error.message}\nNode.js 16.9+ 已内置 corepack，请确认 Node 版本与 PATH 配置，或改用 npm/pnpm 安装。`
        );
      }
      // 复用 pnpm 安装逻辑
      const args = ['add', '-g', packageName];
      if (this.options.registry) {
        args.push('--registry', this.options.registry);
      }
      this._log(`⏳ 正在执行: pnpm ${args.join(' ')}`);
      const pnpmEnv = await this._pnpmPathEnv();
      await this._runStreaming('pnpm', args, {
        timeout: this.options.npmInstallTimeout,
        env: pnpmEnv,
      });
    }

    // 验证安装
    this._log('🔍 正在验证 DSH 安装结果...', 'info');
    const installed = await isDSHInstalled();
    if (!installed) {
      throw new DSHError(
        DSHErrorCodes.DSH_INSTALL_FAILED,
        'DSH 安装验证失败，dsh 命令不可用'
      );
    }

    const newVersion = await getDSHVersion();
    this._log(`DSH ${newVersion} 安装成功！`);

    return {
      success: true,
      version: newVersion,
      path: await this._getDSHPath(),
    };
  }

  /**
   * 卸载 DSH
   * 
   * Windows 下 `npm uninstall -g` 常因 DSH 进程仍持有文件句柄报 ENOTEMPTY，
   * 因此依次：① 停止 DSH 进程（含按命令行终止残留 node 进程）→ ② npm uninstall →
   * ③ ENOTEMPTY 时等待锁释放重试 → ④ 仍失败则手动删除全局安装目录
   * （npm uninstall 的可靠降级方案，删除前先重命名以解除路径锁）。
   * @returns {Promise<{success: boolean, method: string}>}
   */
  async uninstall() {
    this._log('开始卸载 DSH...');

    const installed = await isDSHInstalled();
    if (!installed) {
      this._log('DSH 未安装，无需卸载');
      return { success: true, method: 'not-installed' };
    }

    // ① 停止可能正在运行的 DSH 进程，释放文件句柄（避免 Windows ENOTEMPTY）
    try {
      const dshCmd = await resolveDSHCommand();
      await execa(dshCmd, ['stop'], { reject: false, timeout: 15_000, windowsHide: true });
      this._log('已尝试停止 DSH 进程');
    } catch (e) { console.warn("[dsh-manager] 操作失败:", e?.message); }
    try {
      const { stopProcessByPort } = await import('./process-manager.js');
      await stopProcessByPort(3080);
    } catch (e) { console.warn("[dsh-manager] 操作失败:", e?.message); }
    // ①.5 终止所有命令行匹配 @deepseek-ai/dsh 的残留 node 进程：
    //      detached 启动的 web 子进程可能不随 `dsh stop` 退出，
    //      仍持有 node_modules 内文件句柄，是 npm uninstall ENOTEMPTY 的主因
    try {
      const killed = await this._killDSHProcesses();
      if (killed > 0) this._log(`已终止 ${killed} 个残留 DSH 进程`);
    } catch (e) { console.warn("[dsh-manager] 操作失败:", e?.message); }

    // ② npm uninstall（失败时自动重试一次，规避瞬时文件锁）
    // 注意：DSH 含 400+ 个依赖包，实测完整卸载需约 4 分钟，超时不可设太短
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        await execa('npm', ['uninstall', '-g', DSH_PACKAGE_NAME], { windowsHide: true,
          timeout: this.options.npmUninstallTimeout || this.options.npmInstallTimeout,
          env: this._commandEnv,
          stdio: this.options.verbose ? 'inherit' : 'pipe',
        });
        this._log('DSH 卸载成功');
        return { success: true, method: 'npm' };
      } catch (error) {
        const msg = error.message || '';
        const isLocked = /ENOTEMPTY|EPERM|EBUSY|EEXIST|ENOENT/.test(msg);
        this._log(`npm 卸载尝试 ${attempt}/2 失败: ${error.message}`, 'warn');
        if (attempt === 1 && isLocked) {
          // 再次终止残留进程，等待文件锁释放（杀毒软件/索引服务可能短暂持有句柄）
          try { await this._killDSHProcesses(); } catch (e) { console.warn("[dsh-manager] 操作失败:", e?.message); }
          await new Promise(r => setTimeout(r, 3000));
          continue;
        }
        // ③ 手动删除全局安装目录作为兜底
        try {
          const dshPath = await getDSHPath();
          if (dshPath && existsSync(dshPath)) {
            this._log('npm 卸载失败，尝试手动删除全局安装目录...', 'warn');
            const removed = await this._forceRemoveDir(dshPath);
            if (!removed) {
              throw new Error('目录删除失败（文件可能仍被其他进程占用）: ' + dshPath);
            }
            // 清理 npm 全局 bin 中的 dsh 命令（Windows: dsh / dsh.cmd / dsh.ps1）
            try {
              const { stdout: globalRoot } = await execa('npm', ['root', '-g'], { reject: false, timeout: 10_000, windowsHide: true, env: this._commandEnv });
              if (globalRoot && globalRoot.trim()) {
                const prefix = process.platform === 'win32' ? dirname(globalRoot.trim()) : dirname(dirname(globalRoot.trim()));
                const bins = process.platform === 'win32'
                  ? ['dsh', 'dsh.cmd', 'dsh.ps1', 'dsh.exe']
                  : ['dsh'];
                for (const b of bins) {
                  const bp = process.platform === 'win32' ? join(prefix, b) : join(prefix, 'bin', b);
                  if (existsSync(bp)) rmSync(bp, { force: true, maxRetries: 5, retryDelay: 300 });
                }
              }
            } catch (e) { console.warn("[dsh-manager] 操作失败:", e?.message); }
            this._log('已手动删除 DSH 全局目录');
            return { success: true, method: 'manual' };
          }
        } catch (manualError) {
          this._log(`手动删除失败: ${manualError.message}`, 'error');
        }
        throw new DSHError(
          DSHErrorCodes.DSH_UNINSTALL_FAILED,
          `DSH 卸载失败: ${error.message}`,
          { originalError: error.message }
        );
      }
    }
  }

  /**
   * 升级 DSH 到最新版本
   * @returns {Promise<{success: boolean, oldVersion: string|null, newVersion: string}>}
   */
  async upgrade() {
    const oldVersion = await getDSHVersion();
    this._log(`当前版本: ${oldVersion || '未安装'}`);

    // 升级前先校验 Node 门槛：装完跑不起来等于把可用环境换成不可用环境
    await this._requireNodeForSwitch(null);

    const result = await this.install('latest');
    return {
      success: result.success,
      oldVersion,
      newVersion: result.version,
      warnings: result.warnings || [],
      configRestored: result.configRestored || [],
      configProblems: result.configProblems || [],
      backupDir: result.backupDir || null,
    };
  }

  /**
   * 切换 DSH 版本
   *
   * 切换的实际动作是"卸载旧版 → 安装新版"，破坏面最大，因此按以下顺序加固：
   * ① 目标版本与当前版本一致时直接返回（避免不必要的卸载重装）；
   * ② Node 门槛不达标时在卸载**之前**中止，防止"旧版已删、新版起不来"；
   * ③ 卸装前备份 profile 配置（cordis.patch.yml / package.json / pnpm-lock.yaml）；
   * ④ 安装成功后校验配置结构，发现损坏就地用备份恢复；
   * ⑤ 安装失败回滚旧版本，并无论如何把配置恢复到切换前状态。
   * @param {string} version - 目标版本
   * @returns {Promise<{success: boolean, oldVersion: string|null, newVersion: string|null, warnings?: string[], skipped?: boolean}>}
   */
  async switchVersion(version) {
    const oldVersion = await getDSHVersion();
    const target = String(version || '').trim();
    const warnings = [];
    if (!target) {
      throw new DSHError(DSHErrorCodes.DSH_INSTALL_FAILED, '未指定目标版本，已中止版本切换');
    }

    // ① 幂等：同一版本不重复卸载重装
    if (oldVersion && target === oldVersion) {
      const message = `目标版本 ${target} 与当前版本一致，已跳过卸载/重装`;
      this._log(message, 'info');
      return {
        success: true,
        oldVersion,
        newVersion: oldVersion,
        skipped: true,
        warnings: [message],
        configRestored: [],
        configProblems: [],
        backupDir: null,
      };
    }

    // ② Node 门槛前置校验（在任何破坏性操作之前）
    const node = await this._requireNodeForSwitch(/^\d+\.\d+/.test(target) ? target : null);

    // ③ 配置备份
    const backup = this._backupProfileConfigs('switch-' + target);
    if (backup.errors.length) {
      warnings.push(...backup.errors.map((e) => `配置备份告警: ${e}`));
    }
    if (!backup.dir) {
      warnings.push('未找到可备份的 profile 配置（可能是全新环境），切换将不带配置回退');
    }

    this._log(`版本切换: ${oldVersion || '未安装'} → ${target}`);

    // 先卸载旧版本；卸载失败不阻断切换——
    // 残留的损坏目录会由安装流程的 _cleanupBrokenGlobalDSH 识别并清理，
    // 避免"卸载失败 → 整个切换中止，旧版已半删"的最坏状态
    try {
      await this.uninstall();
    } catch (error) {
      this._log(`旧版本卸载失败（残留目录将由安装流程清理）: ${error.message}`, 'warn');
      warnings.push(`旧版本卸载未干净: ${error.message}`);
    }

    // 安装指定版本（失败时回滚到旧版本并恢复配置）
    try {
      const result = await this.install(target);
      // ④ 安装后配置结构校验 + 就地恢复
      const guard = this._guardProfileConfigs(backup);
      if (guard.configRestored.length) {
        const message = `检测到配置损坏，已从备份恢复: ${guard.configRestored.map((f) => basename(f)).join(', ')}`;
        this._log(message, 'warn');
        warnings.push(message);
      }
      if (guard.configProblemsRemaining?.length) {
        const message = `配置校验仍有异常（无备份可恢复）: ${guard.configProblemsRemaining.map((p) => `${p.file} - ${p.reason}`).join('; ')}`;
        this._log(message, 'warn');
        warnings.push(message);
      }
      return {
        success: result.success,
        oldVersion,
        newVersion: result.version,
        nodeVersion: node.version,
        warnings,
        configRestored: guard.configRestored,
        configProblems: guard.configProblems,
        backupDir: backup.dir,
      };
    } catch (error) {
      this._log(`版本切换失败，尝试恢复旧版本 ${oldVersion}...`, 'warn');
      let rolledBack = false;
      if (oldVersion) {
        try {
          await this.install(oldVersion);
          rolledBack = true;
          this._log(`已恢复旧版本 ${oldVersion}`, 'info');
        } catch (restoreError) {
          this._log(`恢复旧版本失败: ${restoreError.message}。DSH 当前可能已卸载。`, 'error');
        }
      } else {
        this._log('切换前未检测到已安装版本，跳过回滚', 'warn');
      }
      // ⑤ 无论回滚结果如何，尽量把配置恢复到切换前
      const restored = this._restoreProfileConfigs(backup);
      if (restored.length) {
        this._log(`已从备份恢复 ${restored.length} 个配置文件`, 'info');
      }
      error.rolledBack = rolledBack;
      error.configRestored = restored;
      error.backupDir = backup.dir;
      throw error;
    }
  }

  /**
   * 获取可用的 DSH 版本列表
   * @returns {Promise<string[]>}
   */
  async getAvailableVersions() {
    try {
      const registry = this.options.registry || INSTALL_OPTIONS.defaultRegistry;
      // 复用 dsh-utils 的 listDSHVersions，传入 registry 保持一致
      return await listDSHVersions(registry);
    } catch {
      return [];
    }
  }

  /**
   * 获取安装日志
   * @returns {string[]}
   */
  getLogs() {
    return [...this.logs];
  }

  /** @private */
  _log(message, level = 'info') {
    this.logs.push({ level, message, timestamp: new Date().toISOString() });
    if (this.options.onProgress) {
      this.options.onProgress({ level, message });
    }
  }

  /**
   * 流式执行安装命令，并把子进程实时输出逐行转发到进度日志
   *
   * 旧实现用 stdio:'pipe' 静默等待，用户在安装过程中看不到任何进展，
   * 容易被误判为"卡死"。这里改为边执行边把 npm/pnpm 的 stdout/stderr
   * 逐行推送给 onProgress，驱动界面的步骤日志与进度条。
   * @param {string} cmd - 命令名（npm / pnpm）
   * @param {string[]} args - 参数
   * @param {{timeout?: number, env?: object}} [options]
   * @private
   */
  async _runStreaming(cmd, args, options = {}) {
    const { timeout, env } = options;
    // 始终合并便携版 Node（最小化安装）bin 目录到子进程 PATH，
    // 保证 npm/pnpm 在便携版场景下可被找到（系统 PATH 不含 ~/.dsh/env/node）
    const commandEnv = { ...this._commandEnv, ...(env || {}) };
    const child = execa(cmd, args, {
      timeout,
      env: commandEnv,
      reject: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    // 逐行转发实时输出（含 npm 的进度行如 "added 123 packages"）
    const pump = (stream, level) => {
      if (!stream) return;
      let buffer = '';
      stream.on('data', (chunk) => {
        buffer += String(chunk);
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() || '';
        for (const line of lines) {
          const text = line.trim();
          if (text) this._log(text, level);
        }
      });
      stream.on('end', () => {
        const text = buffer.trim();
        if (text) this._log(text, level);
      });
    };
    pump(child.stdout, 'info');
    pump(child.stderr, 'warn');
    const result = await child;
    if (result.exitCode !== 0) {
      throw new Error(
        `${cmd} 执行失败（exit=${result.exitCode}）: ${(result.stderr || result.stdout || '').trim().slice(0, 500)}`
      );
    }
    return result;
  }

  /** @private */
  _ensureDSHHome() {
    const dirs = [
      DSH_PATHS.home,
      DSH_PATHS.profiles,
      DSH_PATHS.sessions,
      DSH_PATHS.skills,
      DSH_PATHS.storages,
      DSH_PATHS.managerDir,
      DSH_PATHS.pluginCache,
    ];

    for (const dir of dirs) {
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
        this._log(`创建目录: ${dir}`);
      }
    }
  }

  /**
   * 终止所有与 DSH 相关的残留 node 进程（Windows: 按命令行匹配；POSIX: 按匹配串 pgrep）
   *
   * `dsh web` 以 detached 方式启动后，其子进程/孙进程可能不随 `dsh stop` 退出，
   * 继续持有全局 node_modules 内文件句柄，是 `npm uninstall -g` 报
   * ENOTEMPTY/EPERM 的直接原因。这里按命令行特征串定位并强制结束，
   * 只精确匹配 DSH 相关进程，不影响用户自己的 node 服务。
   * @returns {Promise<number>} 实际终止的进程数
   * @private
   */
  async _killDSHProcesses() {
    let killed = 0;
    try {
      if (process.platform === 'win32') {
        // wmic 已弃用/权限受限，用 PowerShell 查询命令行含 @deepseek-ai\dsh 的进程
        const script = [
          "Get-CimInstance Win32_Process |",
          "Where-Object { $_.CommandLine -match '@deepseek-ai[\\\\/]dsh(?=[\\\\/\\\\s]|$)' } |",
          "ForEach-Object { $_.ProcessId }",
        ].join(' ');
        const { stdout } = await execa('powershell.exe', [
          '-NoProfile', '-NonInteractive', '-Command', script,
        ], { reject: false, timeout: 15_000, windowsHide: true });
        const pids = stdout.split(/\r?\n/).map(s => s.trim()).filter(s => /^\d+$/.test(s));
        for (const pid of pids) {
          try {
            await execa('taskkill', ['/PID', pid, '/F', '/T'], { reject: false, timeout: 10_000, windowsHide: true });
            killed++;
          } catch (e) { console.warn("[dsh-manager] 操作失败:", e?.message); }
        }
      } else {
        // POSIX：pgrep 按命令行特征匹配，kill -9 结束
        const { stdout } = await execa('pgrep', ['-f', DSH_PACKAGE_NAME + '[/\\s]'], { reject: false, timeout: 10_000, windowsHide: true });
        const pids = stdout.split(/\r?\n/).map(s => s.trim()).filter(s => /^\d+$/.test(s));
        for (const pid of pids) {
          try {
            await execa('kill', ['-9', pid], { reject: false, timeout: 10_000, windowsHide: true });
            killed++;
          } catch (e) { console.warn("[dsh-manager] 操作失败:", e?.message); }
        }
      }
    } catch {
      // 进程查询/终止失败不阻断卸载，后续 rmSync 兜底会再尝试
    }
    return killed;
  }

  /**
   * 递归检查目录下是否存在 .DELETE. 标记文件（手动遍历，兼容 Node <20.1 无 recursive 选项）
   * @param {string} dir - 起始目录
   * @param {number} [depth] - 剩余递归深度（防深层遍历拖慢）
   * @returns {boolean}
   * @private
   */
  _hasDeleteMarker(dir, depth = 8) {
    if (!dir || depth <= 0) return false;
    let entries = [];
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return false; }
    for (const e of entries) {
      if (e.name.includes('.DELETE.')) return true;
      if (e.isDirectory() && this._hasDeleteMarker(join(dir, e.name), depth - 1)) return true;
    }
    return false;
  }

  /**
   * 强制删除目录（Windows 文件锁兜底）
   *
   * 直接 rmSync 在目录被进程/杀毒软件短暂占用时同样会抛 ENOTEMPTY，
   * 这里先尝试把目录整体重命名为临时名（解除路径级锁），再递归删除；
   * 仍失败则稍后重试，最终放弃时返回 false 由调用方决定是否报错。
   * @param {string} dir - 目标目录绝对路径
   * @returns {Promise<boolean>} 删除是否成功（目录已不存在）
   * @private
   */
  async _forceRemoveDir(dir) {
    // 先快速尝试一次直接删除（多数场景一次成功）
    try {
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
      if (!existsSync(dir)) return true;
    } catch (e) { console.warn("[dsh-manager] 操作失败:", e?.message); }

    // 重命名到临时名，解除路径级句柄后删除
    const tmp = join(dirname(dir), '.dsh-uninstall-' + Date.now());
    try {
      renameSync(dir, tmp);
      rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 });
      if (!existsSync(dir)) return true;
    } catch (e) { console.warn("[dsh-manager] 操作失败:", e?.message); }

    // 最后：等待句柄释放后重试几次
    for (let i = 0; i < 5; i++) {
      await new Promise(r => setTimeout(r, 1000));
      try {
        if (existsSync(dir)) rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 });
        if (!existsSync(dir)) return true;
      } catch (e) { console.warn("[dsh-manager] 操作失败:", e?.message); }
    }
    return !existsSync(dir);
  }

  /**
   * 清理上次失败卸载/安装遗留的损坏全局目录
   *
   * 新日志显示：npm uninstall 在 60s 超时被杀后，E:\npm-global\node_modules\@deepseek-ai\dsh
   * 残留半删除状态（node_modules 不完整、含 .DELETE. 临时文件），后续 npm install -g
   * 在同一目录上重装时疯狂报 TAR_ENTRY_ERROR / ENOTEMPTY / EPERM。
   * 因此在安装前主动识别并删除这类损坏目录，确保从干净状态重装。
   * @returns {Promise<{cleaned: boolean, reason: string|null}>}
   * @private
   */
  async _cleanupBrokenGlobalDSH() {
    try {
      // 直接按 npm root -g 定位全局 @deepseek-ai/dsh 目录，
      // 不依赖 getDSHPath()（package.json 已被删时该函数返回 null，会漏掉残留目录）
      let dshPath = null;
      try {
        const { stdout: globalRoot } = await execa('npm', ['root', '-g'], { reject: false, timeout: 10_000, windowsHide: true, env: this._commandEnv });
        if (globalRoot && globalRoot.trim()) {
          const candidate = join(globalRoot.trim(), '@deepseek-ai', 'dsh');
          if (existsSync(candidate)) dshPath = candidate;
        }
      } catch (e) { console.warn("[dsh-manager] 操作失败:", e?.message); }
      if (!dshPath) dshPath = await getDSHPath();
      if (!dshPath || !existsSync(dshPath)) return { cleaned: false, reason: null };

      let reason = null;
      // ① package.json 缺失/损坏 → 目录不完整
      const pkgFile = join(dshPath, 'package.json');
      if (!existsSync(pkgFile)) {
        reason = 'package.json 缺失';
      } else {
        try {
          JSON.parse(readFileSync(pkgFile, 'utf-8'));
        } catch {
          reason = 'package.json 损坏';
        }
      }
      // ② 存在 npm 清理残留的 .DELETE. 临时文件 → 上次卸载被中断
      if (!reason) {
        try {
          if (this._hasDeleteMarker(join(dshPath, 'node_modules'))) {
            reason = '残留 .DELETE. 临时文件';
          }
        } catch (e) { console.warn("[dsh-manager] 操作失败:", e?.message); }
      }
      if (reason) {
        this._log(`检测到损坏的 DSH 全局目录（${reason}），安装前先清理: ${dshPath}`, 'warn');
        rmSync(dshPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
        // 同步清理 npm 全局 bin 中的 dsh 命令（Windows: dsh / dsh.cmd / dsh.ps1）
        try {
          const { stdout: globalRoot } = await execa('npm', ['root', '-g'], { reject: false, timeout: 10_000, windowsHide: true, env: this._commandEnv });
          if (globalRoot && globalRoot.trim()) {
            const prefix = process.platform === 'win32' ? dirname(globalRoot.trim()) : dirname(dirname(globalRoot.trim()));
            const bins = process.platform === 'win32'
              ? ['dsh', 'dsh.cmd', 'dsh.ps1', 'dsh.exe']
              : ['dsh'];
            for (const b of bins) {
              const bp = process.platform === 'win32' ? join(prefix, b) : join(prefix, 'bin', b);
              if (existsSync(bp)) rmSync(bp, { force: true, maxRetries: 5, retryDelay: 300 });
            }
          }
        } catch (e) { console.warn("[dsh-manager] 操作失败:", e?.message); }
        return { cleaned: true, reason };
      }
      return { cleaned: false, reason: null };
    } catch (error) {
      this._log(`清理损坏目录异常: ${error.message}`, 'warn');
      return { cleaned: false, reason: null };
    }
  }

  /**
   * 构建包含 pnpm 全局 bin 目录的 PATH 环境
   *
   * 新日志显示 pnpm 安装失败：`The configured global bin directory
   * "C:\Users\Administrator\AppData\Local\pnpm\bin" is not in PATH`。
   * pnpm v10 起要求全局 bin 目录在 PATH 中才允许 `pnpm add -g`，
   * 这里动态查询（pnpm config get global-bin-dir）并注入子进程 PATH，
   * 避免用户手动执行 `pnpm setup`。
   * @returns {Promise<object>} 注入后的环境变量
   * @private
   */
  async _pnpmPathEnv() {
    const env = { ...process.env };
    try {
      const { stdout } = await execa('pnpm', ['config', 'get', 'global-bin-dir'], {
        reject: false,
        timeout: 10_000,
        windowsHide: true,
        env: this._commandEnv,
      });
      const binDir = stdout ? stdout.trim() : '';
      if (binDir && existsSync(binDir)) {
        env.PATH = binDir + delimiter + (env.PATH || '');
        this._log(`已将 pnpm 全局 bin 目录加入 PATH: ${binDir}`);
      }
    } catch (e) { console.warn("[dsh-manager] 操作失败:", e?.message); }
    return env;
  }

  /** @private */
  async _getDSHPath() {
    // 复用 dsh-utils 的共享实现，避免重复
    return getDSHPath();
  }

  /**
   * 校验当前 Node.js 是否满足 DSH 运行门槛（升级/切换前置）
   *
   * 版本切换会先卸载再安装，Node 不达标时切换必然失败但旧版已被删，
   * 属于"越修越坏"的典型路径，因此必须在任何破坏性步骤之前拦住。
   * @param {string|null} targetVersion - 目标 DSH 版本（用于附加兼容性提示）
   * @returns {Promise<{version: string, source: string}>}
   * @private
   */
  async _requireNodeForSwitch(targetVersion) {
    let node = null;
    try {
      node = await checkNode();
    } catch (e) {
      console.warn('[dsh-manager] Node 版本检测失败:', e?.message);
    }
    const version = node && node.installed && node.version ? node.version : process.version;
    if (!meetsMinNodeVersion(version)) {
      throw new DSHError(
        DSHErrorCodes.DSH_INSTALL_FAILED,
        `当前 Node.js ${version} 低于 DSH 最低要求 ${MIN_NODE_VERSION}，已中止${targetVersion ? `切换到 ${targetVersion}` : '升级'}，现有安装未做任何改动。${getNodeUpgradeHint()}`
      );
    }
    // DSH 0.2.x 起入口使用 import.meta.main（Node >= 24 才支持），低于 24 仅提示不阻断
    if (targetVersion && /^\d+\.\d+/.test(targetVersion)) {
      const { major } = parseNodeVersion(version);
      if (major < 24 && compareDSHVersions(targetVersion, '0.2.0') >= 0) {
        this._log(`提示：DSH ${targetVersion} 入口使用 import.meta.main（需 Node >= 24），当前 Node ${version} 可能无法启动，建议先升级 Node 再切换`, 'warn');
      }
    }
    return { version, source: (node && node.source) || 'process' };
  }

  /**
   * 本地时间戳（备份目录名用，避免中文与非法路径字符）
   * @returns {string} 如 20261210-160412
   * @private
   */
  _timestamp() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  }

  /**
   * 备份 DSH 用户配置（机器级 cordis.patch.yml + 各 profile 的关键文件）
   *
   * 升级/切换版本会重写 profile 依赖链路（package.json / pnpm-lock.yaml），
   * 而 cordis.patch.yml 承载模型与插件配置，一旦被剥坏，用户侧的损失是
   * "DSH 无法启动 + 模型配置丢失"。因此每次破坏性操作前先做一份快照。
   * @param {string} tag - 备份用途标记（switch-<版本> / upgrade）
   * @returns {{dir: string|null, files: Array<{src: string, dest: string}>, errors: string[]}}
   * @private
   */
  _backupProfileConfigs(tag) {
    const files = [];
    const errors = [];
    const names = ['cordis.patch.yml', 'package.json', 'pnpm-lock.yaml'];
    const dest = join(DSH_PATHS.managerDir, 'config-backup', `${this._timestamp()}-${String(tag || 'snapshot').replace(/[^\w.-]+/g, '_')}`);
    const candidates = [join(DSH_PATHS.home, 'cordis.patch.yml')];
    try {
      if (existsSync(DSH_PATHS.profiles)) {
        for (const entry of readdirSync(DSH_PATHS.profiles, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          for (const name of names) {
            candidates.push(join(DSH_PATHS.profiles, entry.name, name));
          }
        }
      }
    } catch (e) {
      errors.push(`扫描 profile 失败: ${e.message}`);
    }

    for (const src of candidates) {
      try {
        if (!existsSync(src)) continue;
        const rel = src.startsWith(DSH_PATHS.home)
          ? src.slice(DSH_PATHS.home.length).replace(/^[\\/]+/, '')
          : basename(src);
        const out = join(dest, rel);
        mkdirSync(dirname(out), { recursive: true });
        copyFileSync(src, out);
        files.push({ src, dest: out });
      } catch (e) {
        errors.push(`${src}: ${e.message}`);
      }
    }

    if (files.length) {
      this._pruneConfigBackups();
      this._log(`已备份 ${files.length} 个配置文件到 ${dest}`, 'info');
      return { dir: dest, files, errors };
    }
    if (errors.length) {
      this._log(`配置备份失败: ${errors[0]}`, 'warn');
    }
    return { dir: null, files, errors };
  }

  /**
   * 轮转配置备份目录：只保留最近 N 份
   *
   * 每次升级/切换都会新建 `config-backup/<时间戳>-<tag>/`，长期使用会无限累积。
   * 只处理严格符合 `YYYYMMDD-HHMMSS-<tag>` 命名的子目录，其余内容一律不触碰。
   * @param {number} [keep=20] - 保留份数
   * @returns {string[]} 已清理的目录名
   * @private
   */
  _pruneConfigBackups(keep = 20) {
    const base = join(DSH_PATHS.managerDir, 'config-backup');
    if (!existsSync(base)) return [];
    let names = [];
    try {
      names = readdirSync(base, { withFileTypes: true })
        .filter((e) => e.isDirectory() && /^\d{8}-\d{6}-[\w.-]+$/.test(e.name))
        .map((e) => e.name)
        .sort(); // 定宽时间戳前缀，字典序即时间序
    } catch (e) {
      console.warn('[dsh-manager] 扫描配置备份目录失败:', e?.message);
      return [];
    }
    const victims = names.slice(0, Math.max(0, names.length - keep));
    const removed = [];
    for (const name of victims) {
      const target = join(base, name);
      if (dirname(target) !== base) continue; // 确保只删 config-backup 的直接子目录
      try {
        rmSync(target, { recursive: true, force: true });
        removed.push(name);
      } catch (e) {
        console.warn('[dsh-manager] 清理旧配置备份失败:', e?.message);
      }
    }
    if (removed.length) {
      this._log(`已清理 ${removed.length} 份过期配置备份（保留最近 ${keep} 份）`, 'info');
    }
    return removed;
  }

  /**
   * 从备份恢复配置文件
   * @param {{dir: string|null, files: Array<{src: string, dest: string}>}|null} backup
   * @param {string[]} [onlyFiles] - 仅恢复指定源路径（缺省恢复全部）
   * @returns {string[]} 已恢复的源文件路径列表
   * @private
   */
  _restoreProfileConfigs(backup, onlyFiles) {
    const restored = [];
    if (!backup || !Array.isArray(backup.files) || !backup.files.length) return restored;
    const filter = Array.isArray(onlyFiles) && onlyFiles.length ? new Set(onlyFiles) : null;
    for (const item of backup.files) {
      if (filter && !filter.has(item.src)) continue;
      try {
        mkdirSync(dirname(item.src), { recursive: true });
        copyFileSync(item.dest, item.src);
        restored.push(item.src);
      } catch (e) {
        this._log(`恢复配置失败 ${item.src}: ${e.message}`, 'warn');
      }
    }
    if (restored.length) {
      this._log(`已从备份恢复 ${restored.length} 个配置文件: ${restored.map((f) => basename(f)).join(', ')}`, 'info');
    }
    return restored;
  }

  /**
   * 校验单个 patch 文本的结构完整性
   *
   * 只做"可安全判定"的检查，不做语义猜测：
   * ① 顶层条目必须存在（文件被截断时会出现"只有注释"或空文件）；
   * ② 每个顶层「- 」条目必须至少带 id / name / include / insert 之一，
   *    用于识别 2026-12-04 事故那类"只删掉 `- id:` 行、留下悬空配置块"的剥坏形态；
   * ③ 能被内置 YAML 解析器解析出非空结构。
   * @param {string} text - 文件内容
   * @returns {string|null} 问题描述；null 表示通过
   * @private
   */
  _inspectPatchText(text) {
    const raw = String(text || '').split(/\r?\n/);
    const lines = [];
    raw.forEach((t, idx) => {
      if (t.trim() && !t.trim().startsWith('#')) lines.push({ no: idx + 1, text: t });
    });
    if (!lines.length) return null; // 空文件 / 纯注释：视为合法

    // 顶层条目：零缩进的「- 内容」或「- 单独一行」（后者是块式写法，内容在缩进子行）
    const ENTRY_HEAD = /^-(?:[ \t]+\S|[ \t]*$)/;
    let entries = 0;
    const brokenLines = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i].text;
      if (!ENTRY_HEAD.test(line)) { i++; continue; }
      entries++;
      const head = line.replace(/^-[ \t]*/, '').trim();
      let hasKey = /^(id|name|include|insert)\s*:/.test(head);
      let j = i + 1;
      while (j < lines.length && !ENTRY_HEAD.test(lines[j].text) && !/^\S/.test(lines[j].text)) {
        if (/^[ \t]{2}(id|name|include|insert)\s*:/.test(lines[j].text)) hasKey = true;
        j++;
      }
      if (!hasKey) brokenLines.push(lines[i].no);
      i = j;
    }

    // 注意：`[]`（空清单）是合法写法（机器级 patch 常见），不能因"没有条目"判为异常
    if (brokenLines.length) {
      return `第 ${brokenLines.slice(0, 5).join(' / ')} 行的顶层条目缺少 id/name/include 字段（疑似悬空条目）`;
    }
    let parsed;
    try {
      parsed = parseYAML(text);
    } catch (e) {
      return `YAML 解析失败: ${e.message}`;
    }
    if (parsed === null || parsed === undefined) return 'YAML 解析结果为空';
    if (typeof parsed !== 'object') {
      return `顶层结构不是列表/映射（解析为 ${typeof parsed}），无法作为 patch 使用`;
    }
    if (entries && !Array.isArray(parsed)) {
      return `顶层存在「- 」条目但解析结果不是列表（实际为 ${Array.isArray(parsed) ? 'list' : 'mapping'}）`;
    }
    return null;
  }

  /**
   * 校验全部 profile（含机器级）的 cordis.patch.yml
   * @returns {Array<{file: string, reason: string}>} 问题清单（空数组表示全部通过）
   * @private
   */
  _inspectProfileConfigs() {
    const problems = [];
    const targets = [join(DSH_PATHS.home, 'cordis.patch.yml')];
    try {
      if (existsSync(DSH_PATHS.profiles)) {
        for (const entry of readdirSync(DSH_PATHS.profiles, { withFileTypes: true })) {
          if (entry.isDirectory()) targets.push(join(DSH_PATHS.profiles, entry.name, 'cordis.patch.yml'));
        }
      }
    } catch (e) {
      console.warn('[dsh-manager] 扫描 profile 配置失败:', e?.message);
    }
    for (const file of targets) {
      if (!existsSync(file)) continue;
      try {
        const reason = this._inspectPatchText(readFileSync(file, 'utf-8'));
        if (reason) problems.push({ file, reason });
      } catch (e) {
        problems.push({ file, reason: `读取失败: ${e.message}` });
      }
    }
    return problems;
  }

  /**
   * 安装完成后守护 profile 配置：校验 → 就地恢复 → 复核
   * @param {{dir: string|null, files: Array<{src: string, dest: string}>}|null} backup
   * @returns {{configProblems: Array, configRestored: string[], configProblemsRemaining: Array}}
   * @private
   */
  _guardProfileConfigs(backup) {
    const problems = this._inspectProfileConfigs();
    if (!problems.length) {
      return { configProblems: [], configRestored: [], configProblemsRemaining: [] };
    }
    for (const p of problems) {
      this._log(`配置校验未通过: ${p.file} —— ${p.reason}`, 'warn');
    }
    const restored = this._restoreProfileConfigs(backup, problems.map((p) => p.file));
    // 恢复不等于修好（备份本身也可能已损坏），恢复后再复核一次
    const remaining = this._inspectProfileConfigs();
    for (const p of remaining) {
      this._log(`配置仍异常: ${p.file} —— ${p.reason}`, 'warn');
    }
    return { configProblems: problems, configRestored: restored, configProblemsRemaining: remaining };
  }
}