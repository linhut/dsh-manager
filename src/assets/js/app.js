/**
 * (c) 2026 Jose AI (https://www.linhut.cn)
 * https://github.com/linhut/dsh-manager
 * Licensed under the MIT License. See the LICENSE file for details.
 * DSH Manager - 主应用逻辑
 * 
 * 架构说明：
 * - modules/state.js       → 全局状态（含响应式订阅）
 * - modules/utils.js       → 工具函数 + Toast 通知 + 模态确认 + 请求缓存 + 超时管理
 * - modules/debug.js       → 调试日志系统
 * - modules/theme.js       → 主题系统
 * - modules/dsh-status.js  → DSH/npm/pnpm/依赖状态检测
 * - modules/dsh-control.js → DSH Webview/启动/停止/诊断
 * - modules/page-manager.js → 页面管理器（懒加载/生命周期）
 * - app.js                 → 初始化 + 页面渲染（Install/Plugins/Skills/Versions/Settings/Prompts/About）
 */

// ====== 全局错误处理 ======
window.addEventListener('error', function(event) {
  console.error('[全局错误]', event.error?.message || event.message, 'at', event.filename, 'line', event.lineno);
  // 尝试显示 Toast 通知（如果 Toast 系统已加载）
  if (typeof showToast === 'function') {
    showToast('发生错误: ' + (event.error?.message || event.message || '未知错误'), 'error', 5000);
  }
});

window.addEventListener('unhandledrejection', function(event) {
  console.error('[未处理的 Promise 拒绝]', event.reason?.message || event.reason);
  if (typeof showToast === 'function') {
    showToast('未处理的 Promise 错误: ' + (event.reason?.message || '未知错误'), 'error', 5000);
  }
});

document.addEventListener('DOMContentLoaded', async () => {
  debugLog.log('info', 'DOMContentLoaded 触发');
  // 应用主题（在渲染页面之前）
  applyTheme();

  // 恢复侧边栏折叠状态（用户偏好持久化）
  restoreSidebarCollapseState();

  // 监听系统主题变化（system 模式下自动切换）
  const mq = window.matchMedia('(prefers-color-scheme: dark)');
  mq.addEventListener('change', () => {
    if ((localStorage.getItem(THEME_KEY) || 'system') === 'system') {
      applyTheme();
    }
  });

  // 主题切换按钮
  const themeToggle = document.getElementById('themeToggle');
  if (themeToggle) {
    themeToggle.addEventListener('click', () => {
      const current = getCurrentTheme();
      // 切换后固定为用户选择（不再跟随系统）
      setThemeChoice(current === 'dark' ? 'light' : 'dark');
    });
  }

  // 窗口最大化监听
  if (window.dshManager) {
    window.dshManager.onMaximizeChange((isMax) => {
      document.getElementById('maxBtn').innerHTML = isMax
        ? '<svg viewBox="0 0 12 12" width="12" height="12"><rect x="2" y="2" width="8" height="8" stroke="currentColor" stroke-width="1.5" fill="none"/></svg>'
        : '<svg viewBox="0 0 12 12" width="12" height="12"><rect x="1" y="1" width="10" height="10" stroke="currentColor" stroke-width="1.5" fill="none"/></svg>';
    });
    // 初始化最大化按钮状态
    try {
      const isMax = await window.dshManager.isMaximized();
      document.getElementById('maxBtn').innerHTML = isMax
        ? '<svg viewBox="0 0 12 12" width="12" height="12"><rect x="2" y="2" width="8" height="8" stroke="currentColor" stroke-width="1.5" fill="none"/></svg>'
        : '<svg viewBox="0 0 12 12" width="12" height="12"><rect x="1" y="1" width="10" height="10" stroke="currentColor" stroke-width="1.5" fill="none"/></svg>';
    } catch (e) { console.warn('[dsh-manager] ignored error:', e?.message || e); }
  }

  // 插件崩溃自动隔离：实时接收主进程广播（不限当前页面），toast 提示
  if (window.dshManager && typeof window.dshManager.onPluginQuarantineEvent === 'function') {
    window.dshManager.onPluginQuarantineEvent((ev) => {
      try {
        if (!ev) return;
        const who = ev.pluginId || ev.provider;
        if (ev.autoPaused) {
          const note = ev.alreadyDisabled ? '（该插件此前已禁用，重启 DSH 会话后生效）' : '（可在插件管理页恢复）';
          showToast(`插件保护：${who} 触发 LLM 崩溃，已自动暂停${note}`, 'warning', 8000);
        } else if (ev.reason === 'system-provider') {
          showToast(`LLM 核心 provider ${ev.provider} 异常（系统适配器，不自动暂停），已写入隔离日志`, 'warning', 8000);
        } else if (ev.reason === 'unresolved') {
          showToast(`LLM provider ${ev.provider} 异常，但未能定位到本地插件，已写入隔离日志`, 'warning', 8000);
        } else {
          showToast(`插件保护：${who} 检测到异常，请到插件管理页查看隔离详情`, 'warning', 6000);
        }
      } catch (e) { console.warn('[dsh-manager] ignored error:', e?.message || e); }
    });
  }

  // 初始化键盘快捷键（模块化后由 shortcuts.js 提供）
  if (typeof initKeyboardShortcuts === 'function') {
    initKeyboardShortcuts();
  }

  // 读取 Manager 设置（自动打开控制台 / 启动时检查更新）
  // TDZ 修复：在异步检测之前声明，避免 Promise 回调读到未初始化变量
  let autoStartConsole = true;
  let checkUpdatesOnStartup = true;
  try {
    autoStartConsole = (await window.dshManager.getConfig('manager.auto-start-dsh')) !== false;
    checkUpdatesOnStartup = (await window.dshManager.getConfig('manager.check-updates')) !== false;
  } catch (e) { console.warn('[dsh-manager] ignored error:', e?.message || e); }

  // 运行配置：自定义 DSH Web 端口 → 同步 state.dshUrl（控制台区域用）
  try {
    const rt = (await window.dshManager.getConfig('manager.runtime')) || {};
    const rtPort = Number(rt.port);
    if (rtPort && rtPort !== 3080) {
      state.dshUrl = 'http://127.0.0.1:' + rtPort;
    }
  } catch (e) { console.warn('[dsh-manager] ignored error:', e?.message || e); }

  // 查询主进程记录的带 token 的 DSH web URL（DSH 0.1.2-alpha.4+ 需要鉴权，裸 URL 会 401）
  // 以及上次实际启动端口（自动切换过端口时同步到 UI）
  try {
    if (typeof window.dshManager.getDSHWebUrl === 'function') {
      const wu = await window.dshManager.getDSHWebUrl();
      if (wu && wu.url) {
        state.dshUrl = wu.url;
      }
    }
  } catch (e) { console.warn('[dsh-manager] ignored error:', e?.message || e); }
  if (!/token=/.test(state.dshUrl)) {
    try {
      const actual = await window.dshManager.getDSHActualPort();
      if (actual && actual.port && actual.port !== 3080) {
        state.dshUrl = 'http://127.0.0.1:' + actual.port;
      }
    } catch (e) { console.warn('[dsh-manager] ignored error:', e?.message || e); }
  }

  // 注册页面到 PageManager（修复导航：此前从未调用 register，导航实际无效）
  if (window.pageManager) {
    pageManager.register('dashboard', { render: () => { tryLoadDSHWeb(); } });
    pageManager.register('install', { render: () => renderInstallPage() });
    pageManager.register('plugins', { render: () => renderPluginsPage() });
    pageManager.register('skills', { render: () => renderSkillsPage() });
    pageManager.register('versions', { render: () => renderVersionsPage() });
    pageManager.register('settings', { render: () => renderSettingsPage() });
    pageManager.register('imagegen', { render: () => renderImageGenPage() });
    pageManager.register('prompts', { render: () => renderPromptsPage() });
    pageManager.register('modelconfig', { render: () => renderModelConfigPage() });
    pageManager.register('about', { render: () => renderAboutPage() });
  }

  // 首次渲染页面（让用户尽快看到内容，不因检测阻塞）
  // 低配置优化：plugins/skills/versions 为重型页面，进入时由 PageManager 懒加载
  if (window.pageManager) {
    pageManager.navigate('install');
  } else {
    renderInstallPage();
    renderSettingsPage();
    renderAboutPage();
  }

  // 异步检测 DSH 状态（带超时保护，统一使用 timeoutManager）
  const dshStatusCheck = timeoutManager.timeoutPromise(checkDSHStatus(), 30_000, 'DSH 状态检测')
    .catch(() => {
      console.warn('checkDSHStatus 超时，跳过');
      updateStatusToError('dshStatus', 'DSH 检测超时');
    });

  // 等 checkDSHStatus 完成后尝试加载 DSH Web（只有首次安装/启动成功才自动打开控制台）
  (async () => {
    try {
      await dshStatusCheck;
      if (state.dshInstalled && autoStartConsole) {
        tryLoadDSHWeb();
      }
    } catch (e) { console.warn('[dsh-manager] ignored error:', e?.message || e); }
  })();

  // 异步检测 pnpm 状态（带超时保护）
  timeoutManager.timeoutPromise(checkPnpmStatus(), 30_000, 'pnpm 状态检测')
    .catch(() => {
      console.warn('checkPnpmStatus 超时，跳过');
      updateStatusToError('pnpmStatus', 'pnpm 检测超时');
    });

  // 异步检测 npm 状态（带超时保护）
  timeoutManager.timeoutPromise(checkNpmStatus(), 30_000, 'npm 状态检测')
    .catch(() => {
      console.warn('checkNpmStatus 超时，跳过');
      updateStatusToError('npmStatus', 'npm 检测超时');
    });

  // 异步检测依赖完整性（带超时保护）
  timeoutManager.timeoutPromise(checkDepsHealth(), 30_000, '依赖完整性检测')
    .catch(() => {
      console.warn('checkDepsHealth 超时，跳过');
      const el = document.getElementById('depsHealthStatus');
      if (el) { el.querySelector('.status-text').textContent = '依赖检测超时'; }
    });

  // 开启"启动时检查 DSH 更新"则静默检查一次
  // 低配置优化：延迟 15 秒执行，避开启动高峰期（dsh 状态检测等子进程并发）
  if (checkUpdatesOnStartup) {
    setTimeout(() => { try { checkDSHUpdateStartup(); } catch (e) { console.warn('[dsh-manager] ignored error:', e?.message || e); } }, 15_000);
  }

  // 定期检查 DSH 进程状态（30 秒轮询，确保 sidebar 状态始终准确）
  setInterval(async () => {
    try {
      const info = await window.dshManager.getDSHProcessInfo();
      state.dshRunning = info && info.portInUse ? true : false;
      // 更新 sidebar 状态指示
      const statusEl = document.getElementById('dshStatus');
      if (statusEl) {
        const dot = statusEl.querySelector('.status-dot');
        const text = statusEl.querySelector('.status-text');
        if (dot) {
          dot.className = 'status-dot ' + (state.dshRunning ? 'status-online' : (state.dshInstalled ? 'status-ok' : 'status-error'));
        }
        if (text) {
          text.textContent = state.dshRunning ? (state.dshVersion ? 'DSH ' + state.dshVersion + ' 运行中' : '运行中') : (state.dshInstalled ? (state.dshVersion ? 'DSH ' + state.dshVersion : '已安装') : '未安装');
        }
      }
    } catch (e) { console.warn('[dsh-manager] ignored error:', e?.message || e); }
  }, 30_000);
});

// ====== 侧边栏折叠 ======
const SIDEBAR_COLLAPSED_KEY = 'dshm-sidebar-collapsed';

/** 切换侧边栏折叠状态并持久化 */
function toggleSidebarCollapse() {
  const sidebar = document.querySelector('.sidebar');
  if (!sidebar) return;
  const collapsed = sidebar.classList.toggle('collapsed');
  try {
    localStorage.setItem(SIDEBAR_COLLAPSED_KEY, collapsed ? '1' : '0');
  } catch (e) { console.warn('[dsh-manager] ignored error:', e?.message || e); }
}

/** 恢复侧边栏折叠状态（启动时调用） */
function restoreSidebarCollapseState() {
  const sidebar = document.querySelector('.sidebar');
  if (!sidebar) return;
  try {
    if (localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === '1') {
      sidebar.classList.add('collapsed');
    }
  } catch (e) { console.warn('[dsh-manager] ignored error:', e?.message || e); }
}

// ====== 页面切换 ======
function switchPage(page) {
  if (window.pageManager) {
    // navigate 是异步的（离开页的 unmount/资源回收要 await），失败不能静默吞掉
    pageManager.navigate(page).catch((e) => console.error('[page-manager] 页面切换失败:', e));
    return;
  }
  // Fallback to old implementation
  state.currentPage = page;

  // 更新导航高亮
  document.querySelectorAll('.nav-item').forEach(el => el.classList.remove('active'));
  document.querySelector(`.nav-item[data-page="${page}"]`)?.classList.add('active');

  // 显示对应页面
  document.querySelectorAll('.page').forEach(el => el.classList.remove('active'));
  document.getElementById(`page-${page}`)?.classList.add('active');

  // 刷新页面数据
  if (page === 'dashboard') tryLoadDSHWeb();
  if (page === 'plugins') renderPluginsPage();
  if (page === 'skills') renderSkillsPage();
  if (page === 'versions') renderVersionsPage();
  if (page === 'prompts') renderPromptsPage();
  if (page === 'modelconfig') renderModelConfigPage();
}

// ====== 状态更新辅助函数 ======
// updateStatusToError 已移到 modules/dsh-status.js

// ====== DSH 状态检测 ======
// dsh-status (status checks) moved to modules/dsh-status.js
// dsh-control (webview/start/stop) moved to modules/dsh-control.js

function renderInstallPage() {
  const el = document.getElementById('installContent');
  if (!el) return;

  el.innerHTML = `
    <div class="card" style="margin-bottom:16px;">
      <div class="card-header">
        <span class="card-title">🧪 基础环境检测</span>
      </div>
      <div class="card-body" id="envStatus">
        <p style="color:var(--text-dim);">检测中...</p>
      </div>
    </div>
    <div class="grid-2" style="margin-bottom:24px;">
      <div class="card">
        <div class="card-header">
          <span class="card-title">DSH 安装状态</span>
          <span class="badge ${state.dshInstalled ? 'badge-green' : 'badge-red'}">
            ${state.dshInstalled ? '已安装' : '未安装'}
          </span>
        </div>
        <div class="card-body">
          ${state.dshInstalled
            ? `<p>当前版本: <strong>${escapeHtml(state.dshVersion)}</strong></p>
               <p style="margin-top:8px;color:var(--text-dim);">DSH 已就绪，可以开始使用</p>`
            : `<p>DeepSeek Harness 尚未安装。</p>
               <p style="margin-top:8px;color:var(--text-dim);">点击下方按钮一键安装</p>`
          }
        </div>
        <div style="margin-top:16px;display:flex;gap:8px;">
          ${!state.dshInstalled
            ? `<button class="btn btn-primary btn-lg" onclick="installDSH('auto')" id="installBtn">
                 📥 安装 DSH
               </button>`
            : `<button class="btn btn-success" onclick="upgradeDSH()" id="upgradeBtn">
                 🔄 检查更新
               </button>
               <button class="btn btn-danger" onclick="uninstallDSH()" id="uninstallBtn">
                 🗑️ 卸载
               </button>`
          }
        </div>
        ${!state.dshInstalled ? `
        <div style="margin-top:12px;">
          <p style="font-size:12px;color:var(--text-dim);margin-bottom:6px;">安装方式（npm 失败自动切换 pnpm/镜像）：</p>
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            <button class="btn btn-sm btn-secondary" onclick="installDSH('auto')">🔄 自动</button>
            <button class="btn btn-sm btn-secondary" onclick="installDSH('mirror')">🇨🇳 镜像源</button>
            <button class="btn btn-sm btn-secondary" onclick="installDSH('pnpm')">📦 pnpm</button>
            <button class="btn btn-sm btn-secondary" onclick="installDSH('corepack')">📦 corepack</button>
          </div>
          <div style="display:flex;gap:8px;margin-top:8px;flex-wrap:wrap;">
            <input class="input" id="installVersion" placeholder="版本号（留空=最新）" style="flex:1;min-width:140px;max-width:200px;">
            <select class="input" id="installRegistry" style="flex:1;min-width:180px;max-width:260px;">
              <option value="">镜像：自动（官方）</option>
              <option value="https://registry.npmjs.org">官方 registry.npmjs.org</option>
              <option value="https://registry.npmmirror.com">npmmirror（国内）</option>
              <option value="https://mirrors.cloud.tencent.com/npm/">腾讯云镜像</option>
              <option value="https://repo.huaweicloud.com/repository/npm/">华为云镜像</option>
            </select>
          </div>
        </div>` : ''}
        <div id="installProgress" style="display:none;margin-top:16px;">
          <div class="progress-bar"><div class="progress-bar-fill" id="progressFill" style="width:0%"></div></div>
          <p id="progressText" style="margin-top:8px;font-size:13px;color:var(--text-muted);"></p>
          <div id="installLog" style="display:none;margin-top:10px;max-height:200px;overflow-y:auto;background:var(--bg-input);border:1px solid var(--border);border-radius:8px;padding:8px 10px;font-size:12px;color:var(--text-dim);font-family:var(--font-mono);line-height:1.7;"></div>
        </div>
      </div>
      <div class="card">
        <div class="card-header">
          <span class="card-title">快速启动</span>
        </div>
        <div class="card-body" style="display:flex;flex-direction:column;gap:12px;">
          <button class="btn btn-primary btn-lg" onclick="switchPage('dashboard')" ${!state.dshInstalled ? 'disabled' : ''}>
            🚀 打开 DSH 控制台
          </button>
          <button class="btn btn-secondary" onclick="switchPage('plugins')" ${!state.dshInstalled ? 'disabled' : ''}>
            🔌 管理插件
          </button>
          <button class="btn btn-secondary" onclick="switchPage('versions')" ${!state.dshInstalled ? 'disabled' : ''}>
            📦 版本管理
          </button>
        </div>
      </div>
    </div>
    <div class="card">
      <div class="card-header">
        <span class="card-title">安装说明</span>
      </div>
      <div class="card-body" style="line-height:1.8;">
        <p>📋 <strong>DSH Manager</strong> 会自动完成以下操作：</p>
        <ol style="margin-top:8px;padding-left:20px;color:var(--text-muted);">
          <li>检测 Node.js 环境</li>
          <li>通过 npm 全局安装 <code>@deepseek-ai/dsh</code></li>
          <li>创建 DSH 配置文件目录</li>
          <li>安装完成后即可启动 DSH Web 界面</li>
        </ol>
        <p style="margin-top:12px;color:var(--text-dim);">
          💡 安装需要 Node.js 22+ 和网络连接。如果遇到问题，请使用"系统诊断"功能。
        </p>
        <div style="margin-top:12px;">
          <button class="btn btn-secondary" onclick="runDoctor()">🩺 系统诊断</button>
        </div>
      </div>
    </div>
  `;

  // 基础环境检测（空白环境部署支持）
  renderEnvStatus();
}

// ====== 基础环境检测 ======
async function renderEnvStatus() {
  const el = document.getElementById('envStatus');
  if (!el) return;
  let env = null;
  try {
    // 带超时保护的环境检测（15秒超时，低配机器更快反馈；防止挂死）
    env = await Promise.race([
      window.dshManager.checkEnvironment(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('环境检测超时')), 15_000))
    ]);
  } catch (e) {
    console.warn('环境检测失败:', e.message);
  }
  if (!env) {
    el.innerHTML = '<p style="color:var(--error);font-size:13px;">⚠️ 环境检测失败，请点击「🔄 重新检测」重试</p>';
    return;
  }

  const node = env.node || {};
  const npm = env.npm || {};
  const pnpm = env.pnpm || {};
  const git = env.git || {};
  const row = (icon, label, info) => `
    <div style="display:flex;align-items:center;gap:8px;padding:6px 0;border-bottom:1px solid var(--border);font-size:13px;">
      <span>${icon}</span>
      <span style="min-width:110px;">${label}</span>
      <span>${info}</span>
    </div>`;

  const nodeVersion = (node.version || '').replace(/^v/, '');
  const nodeRow = node.installed
    ? row('✅', 'Node.js', `<strong>${nodeVersion}</strong>${node.source === 'portable' ? ' <span class="badge badge-blue">便携版</span>' : ''}`)
    : row('❌', 'Node.js', '<span style="color:var(--error);">未安装（DSH 依赖 Node.js 22+）</span>');
  const npmRow = npm.installed
    ? row('✅', 'npm', `<strong>${(npm.version || '').replace(/^v/, '')}</strong>${npm.source === 'portable' ? ' <span class="badge badge-blue">便携版</span>' : ''}`)
    : row('❌', 'npm', '<span style="color:var(--error);">未安装（随 Node.js 一起提供）</span>');
  const pnpmRow = pnpm.installed
    ? row('✅', 'pnpm', `<strong>${(pnpm.version || '').replace(/^v/, '')}</strong>`)
    : row('⚠️', 'pnpm', '<span style="color:var(--warning);">未安装（插件管理需要，可一键安装）</span>');
  const gitRow = git.installed
    ? row('✅', 'git', `<strong>${(git.version || '').replace(/^git version /, '')}</strong>`)
    : row('❌', 'git', '<span style="color:var(--error);">未安装（GitHub 插件安装需要，可一键安装）</span>');

  const missingNode = !node.installed;
  const missingNpm = !npm.installed;
  const missingGit = !git.installed;
  // 便携版 Node 状态（低配置最小化安装）与 env 检测并行获取，减少等待
  let portable = { installed: false, version: null };
  try { portable = await window.dshManager.getPortableNode(); } catch (e) { console.warn('[dsh-manager] ignored error:', e?.message || e); }
  const portableRow = portable.installed
    ? row('📦', '便携版 Node', `<strong>${(portable.version || '').replace(/^v/, '')}</strong> <span class="badge badge-blue">低配推荐</span>`)
    : row('📦', '便携版 Node', '<span style="color:var(--text-dim);">未安装（镜像下载、免安装、不污染系统）</span>');
  el.innerHTML = `
    ${nodeRow}${npmRow}${pnpmRow}${gitRow}${portableRow}
    <div style="display:flex;gap:8px;margin-top:12px;flex-wrap:wrap;">
      <button class="btn btn-sm btn-ghost" onclick="renderEnvStatus()" title="重新检测基础环境">🔄 重新检测</button>
      ${(missingNode || missingNpm) ? `
        <button class="btn btn-sm btn-primary" onclick="installNodejs()" id="installNodeBtn">⬇️ 安装 Node.js（必需）</button>
        <button class="btn btn-sm btn-secondary" onclick="window.dshManager.openExternal('https://nodejs.org')">🌐 官网下载</button>` : ''}
      ${!portable.installed ? `
        <button class="btn btn-sm btn-primary" onclick="installPortableNode()" id="installPortableBtn" title="最小化运行环境：仅需镜像下载官方 Node zip 解压到 ~/.dsh/env/node 即可启动 DSH">📦 便携版 Node（最小化，推荐）</button>`
        : `<button class="btn btn-sm btn-ghost" onclick="uninstallPortableNode()" id="uninstallPortableBtn" title="删除 ~/.dsh/env/node，无系统残留">🗑️ 卸载便携版</button>`}
    </div>
    <div style="margin-top:10px;padding-top:10px;border-top:1px dashed var(--border);font-size:12px;color:var(--text-dim);">
      <strong style="color:var(--text-secondary);">按需可选（不影响 DSH 启动）：</strong>
      <div style="display:flex;gap:6px;margin-top:6px;flex-wrap:wrap;">
        ${!pnpm.installed ? `<button class="btn btn-sm btn-secondary" onclick="installPnpm()">安装 pnpm（插件管理）</button>` : `<span class="badge badge-green">pnpm ${(pnpm.version || '').replace(/^v/, '')} 已安装</span>`}
        ${missingGit ? `
          <button class="btn btn-sm btn-secondary" onclick="installGit()" id="installGitBtn">安装 git（GitHub 插件）</button>
          <button class="btn btn-sm btn-secondary" onclick="window.dshManager.openExternal('https://git-scm.com/downloads')">🌐 官网下载</button>` : `<span class="badge badge-green">git 已安装</span>`}
      </div>
      <p style="margin:8px 0 0;">💡 DSH 启动仅需 <strong>Node.js（含 npm）</strong>；pnpm 用于插件安装，git 仅 GitHub 插件需要，均可按需延后安装。低配机器推荐「便携版 Node」最小化安装。</p>
    </div>
    <div id="envInstallLog" style="display:none;margin-top:10px;background:var(--bg-primary);border-radius:var(--radius-sm);padding:10px;font-family:var(--font-mono);font-size:11px;color:var(--text-muted);max-height:180px;overflow-y:auto;line-height:1.6;"></div>
    <div style="margin-top:10px;padding-top:8px;border-top:1px dashed var(--border);font-size:11px;color:var(--text-dim);">
      安装后命令仍不可用？点击 <button class="btn btn-xs btn-ghost" onclick="copyDebugLog()">📋 复制调试日志</button> 粘贴发给开发者排查（详细安装日志已写入 ~/.dsh/manager/debug.log，含架构/PATH/安装结果）。
    </div>
  `;
}

// ====== 便携版 Node（低配置最小化安装） ======
async function installPortableNode() {
  const btn = document.getElementById('installPortableBtn');
  clearEnvInstallLog();
  appendEnvInstallLog('开始安装便携版 Node.js（镜像下载）...');
  showToast('正在下载便携版 Node.js，请稍候...', 'info');
  if (btn) { btn.disabled = true; btn.textContent = '⏳ 下载中...'; }
  window.dshManager.removeAllListeners('dsh:env-install-progress');
  window.dshManager.onEnvInstallProgress((data) => {
    if (data && data.message) appendEnvInstallLog(data.message, data.level);
  });
  try {
    const result = await window.dshManager.installNodejsPortable({});
    if (result.success) {
      appendEnvInstallLog(`✅ ${result.message || '便携版 Node 安装成功'}`, 'info');
      showToast(`✅ ${result.message || '便携版 Node 安装成功'}`, 'success');
    } else {
      appendEnvInstallLog(`❌ ${result.error || result.message || '未知错误'}`, 'error');
      showToast(`❌ 便携版 Node 安装失败: ${result.error || result.message || '未知错误'}`, 'error');
    }
    await renderEnvStatus();
    await checkDSHStatus();
  } catch (err) {
    appendEnvInstallLog(`❌ ${err.message}`, 'error');
    showToast('❌ 便携版 Node 安装失败: ' + err.message, 'error');
    if (btn) { btn.disabled = false; btn.textContent = '📦 便携版安装 Node（低配推荐）'; }
  } finally {
    window.dshManager.removeAllListeners('dsh:env-install-progress');
  }
}

async function uninstallPortableNode() {
  if (!(await showConfirm('卸载便携版 Node', '确定卸载便携版 Node 吗？将删除 ~/.dsh/env/node 目录，无系统残留。', { confirmText: '卸载', confirmVariant: 'danger' }))) return;
  try {
    await window.dshManager.uninstallNodejsPortable();
    showToast('✅ 便携版 Node 已卸载', 'success');
    await renderEnvStatus();
    await checkDSHStatus();
  } catch (err) {
    showToast('卸载失败: ' + err.message, 'error');
  }
}

// ====== 安装回显日志（Node/pnpm 安装实时输出） ======
function appendEnvInstallLog(message, level = 'info') {
  const log = document.getElementById('envInstallLog');
  if (!log) return;
  if (log.style.display === 'none') log.style.display = 'block';
  const color = level === 'warn' ? 'var(--warning)' : level === 'error' ? 'var(--error)' : 'var(--text-muted)';
  log.innerHTML += `<div style="color:${color};white-space:pre-wrap;">${message.replace(/</g, '&lt;')}</div>`;
  log.scrollTop = log.scrollHeight;
}

function clearEnvInstallLog() {
  const log = document.getElementById('envInstallLog');
  if (log) { log.innerHTML = ''; log.style.display = 'none'; }
}

// ====== 一键安装 Node.js ======
async function installNodejs() {
  const btn = document.getElementById('installNodeBtn');
  clearEnvInstallLog();
  appendEnvInstallLog('开始安装 Node.js（通过系统包管理器），请稍候...');
  showToast('正在通过系统包管理器安装 Node.js，请稍候（可能需要几分钟）...', 'info');
  if (btn) { btn.disabled = true; btn.textContent = '⏳ 安装中...'; }
  // 订阅主进程推送的安装过程输出（实时回显）
  window.dshManager.removeAllListeners('dsh:env-install-progress');
  window.dshManager.onEnvInstallProgress((data) => {
    if (data && data.message) appendEnvInstallLog(data.message, data.level);
  });
  try {
    const result = await window.dshManager.installNodejs();
    if (result.success) {
      appendEnvInstallLog(`✅ ${result.message || 'Node.js 安装成功'}`, 'info');
      showToast(`✅ ${result.message || 'Node.js 安装成功'}`, 'success');
    } else {
      appendEnvInstallLog(`❌ ${result.message || result.error || '未知错误'}`, 'error');
      showToast(`❌ Node.js 安装失败: ${result.message || result.error || '未知错误'}`, 'error');
    }
    await renderEnvStatus();
    await checkDSHStatus();
  } catch (err) {
    appendEnvInstallLog(`❌ ${err.message}`, 'error');
    showToast('❌ Node.js 安装失败: ' + err.message, 'error');
    if (btn) { btn.disabled = false; btn.textContent = '⬇️ 一键安装 Node.js'; }
  } finally {
    window.dshManager.removeAllListeners('dsh:env-install-progress');
  }
}

// ====== 一键安装 git ======
async function installGit() {
  clearEnvInstallLog();
  appendEnvInstallLog('开始安装 git（通过系统包管理器），请稍候...');
  showToast('正在通过系统包管理器安装 git，请稍候（可能需要几分钟）...', 'info');
  window.dshManager.removeAllListeners('dsh:env-install-progress');
  window.dshManager.onEnvInstallProgress((data) => {
    if (data && data.message) appendEnvInstallLog(data.message, data.level);
  });
  try {
    const result = await window.dshManager.installGit();
    if (result.success) {
      appendEnvInstallLog('✅ ' + (result.message || 'git 安装成功'), 'info');
      showToast('✅ ' + (result.message || 'git 安装成功'), 'success');
    } else {
      appendEnvInstallLog('❌ ' + (result.message || result.error || '未知错误'), 'error');
      showToast('❌ git 安装失败: ' + (result.message || result.error || '未知错误'), 'error');
    }
    await renderEnvStatus();
    await checkDSHStatus();
  } catch (err) {
    appendEnvInstallLog('❌ ' + err.message, 'error');
    showToast('❌ git 安装失败: ' + err.message, 'error');
  } finally {
    window.dshManager.removeAllListeners('dsh:env-install-progress');
  }
}

async function installDSH(tool = 'auto') {
  const btn = document.getElementById('installBtn');
  const progress = document.getElementById('installProgress');
  const fill = document.getElementById('progressFill');
  const text = document.getElementById('progressText');

  if (state.installing) return;
  state.installing = true;
  btn.disabled = true;
  btn.textContent = '⏳ 安装中...';
  progress.style.display = 'block';
  fill.style.width = '0%';
  text.textContent = '正在准备安装...';

  try {
    // 读取版本号与镜像选择（若存在输入框）
    let version = null;
    let registry = null;
    const versionEl = document.getElementById('installVersion');
    const registryEl = document.getElementById('installRegistry');
    if (versionEl && versionEl.value.trim()) version = versionEl.value.trim();
    if (registryEl && registryEl.value) registry = registryEl.value;

    // 真实进度提示（由主进程 dsh:install-progress 事件驱动，不再模拟进度条）
    const toolLabel = tool === 'pnpm' ? 'pnpm' : tool === 'mirror' ? '镜像源' : tool === 'corepack' ? 'corepack' : '自动';
    text.textContent = `正在通过 ${toolLabel} 安装 DSH${version ? ` v${version}` : ''}（可能需要几分钟，请耐心等待）...`;
    fill.style.width = '10%';

    // 步骤日志容器：追加主进程实时推送的安装输出
    const logEl = document.getElementById('installLog');
    if (logEl) {
      logEl.style.display = 'block';
      logEl.innerHTML = '';
    }
    const appendLog = (msg) => {
      if (!logEl || !msg) return;
      const line = document.createElement('div');
      line.textContent = msg;
      logEl.appendChild(line);
      logEl.scrollTop = logEl.scrollHeight;
    };

    // 订阅主进程推送的安装日志，实时更新进度条（阶段推进，不依赖消息条数）
    window.dshManager.removeAllListeners('dsh:install-progress');
    window.dshManager.onInstallProgress((data) => {
      if (!data || !data.message) return;
      const msg = String(data.message);
      appendLog(msg);
      text.textContent = msg;
      const cur = parseInt(fill.style.width, 10) || 0;
      if (data.level === 'error') {
        fill.style.width = '100%';
      } else if (data.level === 'warn') {
        // 警告（如重试/降级）保持进度，不误推进
        fill.style.width = Math.max(cur, 70) + '%';
      } else if (/安装成功|安装完成|已安装/.test(msg)) {
        fill.style.width = '95%';
      } else if (/验证/.test(msg)) {
        fill.style.width = '90%';
      } else if (/下载|安装 DSH|执行|正在/.test(msg)) {
        fill.style.width = Math.min(Math.max(cur, 30), 85) + '%';
      } else {
        // 常规输出（npm 进度行等）：小步推进，封顶 85%
        fill.style.width = Math.min(cur + 3, 85) + '%';
      }
    });

    const result = await window.dshManager.installDSH(version, registry, tool);
    
    fill.style.width = '100%';
    text.textContent = `✅ DSH 安装成功！（通过 ${toolLabel}）`;

    showToast(`DSH ${result.version} 安装成功！`, 'success');
    // 安装后主动检测状态，最多等待 30 秒，每 3 秒重试一次
    text.textContent = '正在检测 DSH 状态，请稍候...（最多等待 30 秒）';
    let waitSeconds = 0;
    const maxWait = 30;
    const waitInterval = setInterval(() => {
      waitSeconds += 3;
      text.textContent = `正在检测 DSH 状态...（${waitSeconds}/${maxWait} 秒）`;
    }, 3000);
    try {
      let statusOk = false;
      for (let i = 0; i < maxWait / 3; i++) {
        const prevVersion = state.dshVersion;
        await checkDSHStatus();
        if (state.dshInstalled && state.dshVersion && state.dshVersion !== prevVersion) {
          statusOk = true;
          break;
        }
        await new Promise(r => setTimeout(r, 3000));
      }
      clearInterval(waitInterval);
      if (statusOk) {
        text.textContent = `✅ DSH ${state.dshVersion} 已就绪`;
      } else {
        text.textContent = '⚠️ DSH 安装完成，但状态检测未获取到最新版本，请手动刷新';
      }
    } catch (e) {
      clearInterval(waitInterval);
      text.textContent = '⚠️ 状态检测中发生错误，请手动刷新页面';
    }
    renderInstallPage();
  } catch (err) {
    fill.style.width = '100%';
    const errMsg = err.message || '未知错误';
    // 检测常见的权限错误
    // 命令未找到（便携版 Node 不在系统 PATH / 依赖未生效）——最常见的"安装后无法调用命令"
    if (/ENOENT|command not found|not recognized|spawn.*ENOENT|'[a-z]+' 不是内部或外部命令|无法找到|未找到命令/i.test(errMsg)) {
      text.innerHTML = `❌ 安装失败：命令不可用<br><span style="font-size:12px;color:var(--text-dim);">未找到相关命令，请检查 PATH 配置；若刚安装便携版 Node 请使用系统 Node 或重启 DSH Manager 使 PATH 生效，也可改用「镜像源」安装。</span>`;
      showToast('安装失败：未找到命令，请检查 PATH 或重启应用后重试', 'error');
    } else if (errMsg.includes('EACCES') || errMsg.includes('EPERM') || errMsg.includes('权限') || errMsg.includes('Access')) {
      text.innerHTML = `❌ 安装失败：权限不足<br><span style="font-size:12px;color:var(--text-dim);">请右键点击 DSH Manager，选择「以管理员身份运行」后重试</span>`;
      showToast('安装失败：权限不足，请以管理员身份运行', 'error');
    } else if (errMsg.includes('timeout') || errMsg.includes('TIMEOUT') || errMsg.includes('网络')) {
      text.innerHTML = `❌ 安装失败：网络超时<br><span style="font-size:12px;color:var(--text-dim);">请检查网络连接后重试，或选择「镜像源」安装</span>`;
      showToast('安装失败：网络超时，可尝试镜像源或 pnpm 安装', 'error');
    } else {
      text.textContent = '❌ 安装失败: ' + errMsg;
      showToast('安装失败: ' + errMsg, 'error');
    }
  } finally {
    state.installing = false;
    btn.disabled = false;
    btn.textContent = '📥 安装 DSH';
  }
}

// ====== 升级 DSH ======
async function upgradeDSH() {
  showToast('正在检查更新...', 'info');
  try {
    const update = await window.dshManager.checkDSHUpdate();
    // DSH 未安装（current 为空）→ 提示下载安装最新版，而非误报"已是最新"
    if (!update.current) {
      const latest = update.latest || '最新版';
      showToast(`DSH 未安装，最新版本为 ${latest}`, 'warning');
      if (await showConfirm('安装 DSH', `检测到 DSH 尚未安装。\n最新版本: ${latest}\n是否立即下载并安装？`, { confirmText: '立即安装' })) {
        await window.dshManager.installDSH(update.latest, null, 'auto');
        showToast('DSH 安装成功！', 'success');
        await checkDSHStatus();
        renderInstallPage();
        renderVersionsPage();
      }
      return;
    }
    if (update.hasUpdate) {
      showToast(`发现新版本: ${update.latest}`, 'info');
      if (await showConfirm('升级 DSH', `发现新版本 DSH ${update.latest}（当前: ${update.current}），是否升级？`, { confirmText: '立即升级' })) {
        await window.dshManager.installDSH(update.latest, null);
        showToast('DSH 升级成功！', 'success');
        await checkDSHStatus();
        renderInstallPage();
      }
    } else {
      showToast(`当前版本 ${update.current} 已是最新`, 'success');
    }
  } catch (err) {
    showToast('检查更新失败: ' + err.message, 'error');
  }
}

// ====== 系统诊断 ======
async function runDoctor() {
  try {
    showToast('正在诊断环境...', 'info');
    const results = await window.dshManager.doctorCheck();

    const statusIcon = (s) => s === 'ok' ? '✅' : s === 'warning' ? '⚠️' : '❌';
    const itemsHtml = results.map(r => `
      <div style="padding:8px 0;border-bottom:1px solid var(--border);">
        <span>${statusIcon(r.status)} <strong>${r.name}</strong></span>
        <p style="font-size:12px;color:var(--text-muted);margin-top:4px;">${r.message}</p>
        ${r.fix ? `<p style="font-size:12px;color:var(--warning);margin-top:2px;">💡 ${r.fix}</p>` : ''}
      </div>
    `).join('');

    const modal = document.createElement('div');
    modal.className = 'modal-overlay active';
    modal.innerHTML = `
      <div class="modal" style="min-width:520px;">
        <h3 class="modal-title">🩺 系统诊断</h3>
        <div class="modal-body">${itemsHtml}</div>
        <div class="modal-footer">
          <button class="btn btn-primary" onclick="this.closest('.modal-overlay').remove()">关闭</button>
        </div>
      </div>`;
    document.body.appendChild(modal);
  } catch (err) {
    showToast('诊断失败: ' + err.message, 'error');
  }
}

// ====== 卸载 DSH ======
async function uninstallDSH() {
  if (!(await showConfirm('卸载 DSH', '确定要卸载 DSH 吗？此操作不会删除配置和数据文件。', { confirmText: '卸载', confirmVariant: 'danger' }))) return;
  try {
    await window.dshManager.uninstallDSH();
    showToast('DSH 已卸载', 'success');
    // 先强制置为未安装并立即渲染安装页（确保"安装 DSH"按钮立刻出现），
    // 再后台刷新状态；避免残留目录被误判为已安装而吞掉安装按钮
    state.dshInstalled = false;
    state.dshVersion = null;
    renderInstallPage();
    try {
      await checkDSHStatus();
      renderInstallPage();
    } catch (e) { console.warn('[dsh-manager] ignored error:', e?.message || e); }
  } catch (err) {
    showToast('卸载失败: ' + err.message, 'error');
  }
}

// ====== 插件管理页面 ======
// 诊断并一键修复插件树中的无效条目（恢复 dsh web 启动）
async function diagnoseAndFixPlugins() {
  showToast('正在诊断插件树...', 'info');
  try {
    const diag = await window.dshManager.diagnoseInvalidPlugins('web');
    if (!diag.invalid || diag.invalid.length === 0) {
      showToast('✅ 插件树健康，未发现无效条目', 'success');
      return;
    }

    const reasons = diag.invalid.map(p => `• ${p.id}: ${p.reason}`).join('\n');
    const ok = await showConfirm('移除无效插件', `检测到 ${diag.invalid.length} 个无效插件条目（可能导致 DSH 启动失败）：\n\n${reasons}\n\n是否一键移除？`, { confirmText: '一键移除', confirmVariant: 'danger' });
    if (!ok) return;

    showToast('正在移除无效条目...', 'info');
    const result = await window.dshManager.fixInvalidPlugins('web');
    const parts = [];
    if (result.fixed?.length) parts.push(`已移除 ${result.fixed.length} 个：${result.fixed.map(f => f.id).join(', ')}`);
    if (result.failed?.length) parts.push(`失败 ${result.failed.length} 个：${result.failed.map(f => f.id).join(', ')}`);
    if (result.remaining?.length) parts.push(`仍有残留 ${result.remaining.length} 个（需手动处理）`);
    showToast('🩺 ' + (parts.join('；') || '处理完成'), result.failed?.length || result.remaining?.length ? 'warning' : 'success');
    renderPluginsPage();
  } catch (err) {
    showToast('诊断失败: ' + err.message, 'error');
  }
}

// 清理本地注册表中的幽灵条目（历史遗留的非法 id，如 --mcp）
async function cleanupGhostPluginsUI() {
  try {
    showToast('正在扫描幽灵条目...', 'info');
    const result = await window.dshManager.cleanupGhostPlugins();
    const removed = result?.removed || [];
    if (removed.length === 0) {
      showToast('✅ 未发现幽灵条目', 'success');
    } else {
      showToast(`🧹 已清理 ${removed.length} 个幽灵条目：${removed.map(r => r.id).join(', ')}`, 'success', 6000);
      renderPluginsPage();
    }
  } catch (err) {
    showToast('清理失败: ' + err.message, 'error');
  }
}

// 折叠/展开某个 bundle 分组
function toggleBundleGroup(groupId) {
  const bodyRows = document.querySelectorAll(`tr[data-bundle-body="${groupId}"]`);
  const chevron = document.querySelector(`[data-chevron="${groupId}"]`);
  let collapsed = false;
  bodyRows.forEach((row, i) => {
    const isHidden = row.style.display === 'none';
    row.style.display = isHidden ? '' : 'none';
    if (i === 0) collapsed = !isHidden; // 首行决定新状态：当前展开→收起
  });
  if (chevron) chevron.textContent = collapsed ? '▶' : '▼';
}

// 全部展开 / 全部收起
function toggleAllBundles(expand) {
  document.querySelectorAll('.plugin-item-row').forEach(row => {
    row.style.display = expand ? '' : 'none';
  });
  document.querySelectorAll('.bundle-chevron').forEach(c => {
    c.textContent = expand ? '▼' : '▶';
  });
}

/**
 * 插件崩溃隔离横幅：展示已自动暂停的插件与隔离日志状态
 * 无隔离记录时返回空串（不渲染）。
 */
async function buildQuarantineBannerHtml() {
  const ov = await window.dshManager.quarantineOverview();
  if (!ov) return '';
  const paused = (ov.local || []).filter((p) => p.quarantine && p.quarantine.active);
  const unresolvedProviders = (ov.groups || [])
    .filter((g) => !(ov.local || []).some((p) => p.quarantine && p.quarantine.provider === g.provider && p.quarantine.active))
    .filter((g) => g.count > 0);
  if (paused.length === 0 && unresolvedProviders.length === 0) return '';

  const fmtTs = (ts) => {
    if (!ts) return '';
    try {
      const d = new Date(ts);
      return `${d.getMonth() + 1}-${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    } catch (e) { return ''; }
  };
  const totalEvents = (ov.recent && ov.recent.length) || ov.events || 0;

  const pausedRows = paused.map((p) => {
    const q = p.quarantine || {};
    const hint = q.message || q.reason || '会话 turn 崩溃';
    return `<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:4px 0;border-bottom:1px dashed var(--border-color, rgba(128,128,128,0.2));">
      <span class="badge badge-gray" style="background:#c62828;color:#fff;">已暂停</span>
      <strong>${escapeHtml(p.name || p.id)}</strong>
      <span style="font-size:12px;color:var(--text-dim);">provider: ${escapeHtml(q.provider || '-')}</span>
      <span style="font-size:12px;color:var(--text-dim);">崩溃 ${q.count || 1} 次 · ${fmtTs(q.lastTs || q.updatedAt)}</span>
      <span style="font-size:12px;color:var(--text-dim);">${escapeHtml(hint)}</span>
      <span style="margin-left:auto;">
        <button class="btn btn-sm btn-primary" onclick="quarantineRecoverPlugin('${escapeAttr(p.id)}')">🔓 恢复并信任</button>
      </span>
    </div>`;
  }).join('');

  const unresolvedRows = unresolvedProviders.map((g) =>
    `<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:4px 0;border-bottom:1px dashed var(--border-color, rgba(128,128,128,0.2));">
      <span class="badge badge-gray" style="background:#6a1b9a;color:#fff;">未定位来源</span>
      <strong>${escapeHtml(g.provider)}</strong>
      <span style="font-size:12px;color:var(--text-dim);">崩溃 ${g.count} 次 · 未能匹配到本地插件（可能属系统适配器，未自动暂停）</span>
    </div>`
  ).join('');

  return `<div class="card" style="margin-bottom:20px;border:1px solid #c62828;background:linear-gradient(135deg, rgba(198,40,40,0.10), rgba(198,40,40,0.03));">
    <div class="card-header">
      <span class="card-title">🛡️ 插件崩溃自动隔离</span>
      <button class="btn btn-sm btn-ghost" style="margin-left:auto;" onclick="quarantineClearHistory()">🗑 清空隔离历史</button>
    </div>
    <div class="card-body" style="padding:10px 16px;">
      <div style="font-size:13px;color:var(--text-secondary);margin-bottom:6px;">
        检测到插件导致 DSH 会话崩溃，已自动暂停对应插件以保护会话；确认插件修复后可点击恢复。
        ${totalEvents ? `<span style="color:var(--text-dim);">（隔离日志共 ${totalEvents} 条）</span>` : ''}
      </div>
      ${pausedRows}
      ${unresolvedRows}
      <div style="font-size:12px;color:var(--text-dim);padding-top:6px;">
        提示：禁用/暂停将在下次 DSH 会话重启后完全生效；恢复插件后若再次崩溃会重新进入隔离。
      </div>
    </div>
  </div>`;
}

async function quarantineRecoverPlugin(id) {
  try {
    const r = await window.dshManager.quarantineRecoverPlugin(id);
    showToast(r && r.message ? r.message : '插件已恢复并信任', 'success', 4000);
  } catch (e) {
    showToast('恢复失败: ' + (e?.message || e), 'error', 5000);
  }
  renderPluginsPage();
}

async function quarantineClearHistory() {
  try {
    await window.dshManager.quarantineClearHistory();
    showToast('已清空隔离历史', 'success', 3000);
  } catch (e) {
    showToast('清空失败: ' + (e?.message || e), 'error', 5000);
  }
  renderPluginsPage();
}

async function renderPluginsPage() {
  // 进入插件页时清空搜索缓存，确保数据最新
  _localPluginsCache = null;
  const el = document.getElementById('pluginsContent');
  if (!el) return;

  // 拉取插件隔离概览（自动暂停状态 / 隔离日志摘要），渲染顶部横幅
  let quarantineBannerHtml = '';
  try {
    if (window.dshManager && typeof window.dshManager.quarantineOverview === 'function') {
      quarantineBannerHtml = await buildQuarantineBannerHtml();
    }
  } catch (e) { console.warn('[dsh-manager] ignored error:', e?.message || e); }

  let localPlugins = [];
  let composedPlugins = [];
  try {
    // 强制刷新：读取 DSH profile 中实际安装的插件（版本/描述/来源）
    localPlugins = await window.dshManager.getLocalPlugins(true);
  } catch (e) { console.warn('[dsh-manager] ignored error:', e?.message || e); }
  try {
    // 完整组合插件树（等同 DSH 设置页展示：含核心框架 + bundle 展开子插件 + 启用状态）
    composedPlugins = await window.dshManager.getComposedPlugins('web', true);
  } catch (e) { console.warn('[dsh-manager] ignored error:', e?.message || e); }

  // 版本信息合并：composed 条目无版本号，从 localPlugins 按 id 补齐
  const localById = new Map(localPlugins.map(p => [p.id, p]));
  const merged = composedPlugins.map(c => {
    const lp = localById.get(c.id);
    return { ...c, version: lp?.version || null, type: lp?.type || (c.core ? 'core' : 'dsh') };
  });

  // 按 bundle 分组：用户 bundle（非核心）在前，核心框架在后
  const byBundle = new Map();
  for (const p of merged) {
    const key = p.bundle || (p.core ? '@deepseek-ai/dsh-base' : 'unknown');
    if (!byBundle.has(key)) byBundle.set(key, []);
    byBundle.get(key).push(p);
  }
  const bundleGroups = [...byBundle.entries()].sort((a, b) => {
    const aCore = a[0].startsWith('@deepseek-ai/');
    const bCore = b[0].startsWith('@deepseek-ai/');
    return (aCore === bCore) ? 0 : (aCore ? 1 : -1);
  });
  const totalPlugins = merged.length;
  const userBundles = bundleGroups.filter(([b]) => !b.startsWith('@deepseek-ai/'));
  const coreBundles = bundleGroups.filter(([b]) => b.startsWith('@deepseek-ai/'));

  // 默认折叠策略：核心框架组收起（数量大），用户 bundle 展开
  const renderBundleRows = (groups, defaultCollapsed = false) => groups.map(([bundle, items]) => {
    const groupId = 'bundle-' + bundle.replace(/[^a-zA-Z0-9]/g, '-');
    return `
    <tr class="plugin-bundle-row" data-bundle-row="${groupId}" onclick="toggleBundleGroup('${groupId}')" style="cursor:pointer;">
      <td colspan="5" style="font-weight:600;font-size:12px;color:var(--text-secondary);background:var(--bg-hover);">
        <span class="bundle-chevron" data-chevron="${groupId}">${defaultCollapsed ? '▶' : '▼'}</span>
        📦 ${escapeHtml(bundle)}
        <span style="font-weight:400;color:var(--text-dim);">（${items.length}）</span>
      </td>
    </tr>
    ${items.map(p => `
      <tr class="plugin-item-row" data-bundle-body="${groupId}" style="${defaultCollapsed ? 'display:none;' : ''}">
        <td><strong>${escapeHtml(p.name || p.id)}</strong>${p.core ? ' <span class="badge badge-gray">核心</span>' : ''}${p.category === 'external' ? ' <span class="badge badge-yellow">外部</span>' : ''}${p.category === 'user' && !p.core ? ' <span class="badge badge-blue">用户</span>' : ''}</td>
        <td><span class="badge badge-blue">${escapeHtml(p.version || '-')}</span></td>
        <td style="color:var(--text-dim);font-size:12px;">${p.type === 'github' ? 'GitHub' : p.type === 'core' ? '框架' : 'npm'}</td>
        <td><span class="badge ${p.enabled !== false ? 'badge-green' : 'badge-gray'}">${p.enabled !== false ? '已启用' : '已禁用'}</span></td>
        <td>
          ${p.core
            ? '<span style="font-size:11px;color:var(--text-dim);">系统插件</span>'
            : `<button class="btn btn-sm btn-ghost" onclick="togglePlugin('${escapeAttr(p.id)}', ${p.enabled !== false})">${p.enabled !== false ? '禁用' : '启用'}</button>
               <button class="btn btn-sm btn-ghost" onclick="uninstallPlugin('${escapeAttr(p.id)}')">卸载</button>`}
        </td>
      </tr>
    `).join('')}
  `;
  }).join('');

  el.innerHTML = `
    ${quarantineBannerHtml}
    <div style="margin-bottom:20px;display:flex;gap:12px;align-items:center;flex-wrap:wrap;">
      <button class="btn btn-primary" onclick="showMarketplace()">
        🛒 浏览插件市场
      </button>
      <button class="btn btn-secondary" onclick="checkPluginUpdates()">
        🔄 检查更新
      </button>
      <button class="btn btn-ghost" onclick="diagnoseAndFixPlugins()" title="扫描插件树中无效条目（如已注册但包缺失/非合法 bundle），一键移除以恢复 DSH 启动">🩺 诊断并修复</button>
      <button class="btn btn-ghost" onclick="cleanupGhostPluginsUI()" title="清理本地注册表中的幽灵条目（历史遗留的非法 id，如 --mcp）">🧹 清理幽灵条目</button>
      <button class="btn btn-ghost" onclick="toggleAllBundles(true)" title="展开所有 bundle 分组">📂 全部展开</button>
      <button class="btn btn-ghost" onclick="toggleAllBundles(false)" title="收起所有 bundle 分组">📁 全部收起</button>
      <span style="font-size:12px;color:var(--text-dim);">共 ${totalPlugins} 个插件（用户 bundle ${userBundles.length} 组 · 核心框架 ${coreBundles.length} 组）</span>
      <div class="search-box" style="margin-left:auto;">
        <svg class="search-icon" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
          <circle cx="11" cy="11" r="8"/><path d="m21 21-4.35-4.35"/>
        </svg>
        <input type="text" placeholder="搜索插件..." oninput="debouncedSearchPlugins(this.value)">
      </div>
    </div>
    <div class="card" style="margin-bottom:20px;">
      <div class="card-header">
        <span class="card-title">📥 安装插件</span>
      </div>
      <div class="card-body">
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:8px;">
          <input class="input" id="pluginSource" placeholder="插件来源：github:owner/repo · npm:包名 · git:URL · file:本地路径" style="flex:1;min-width:220px;">
          <button class="btn btn-sm btn-primary" onclick="installPluginSource()">⬇️ 安装</button>
          <button class="btn btn-sm btn-secondary" onclick="pickLocalPluginDir()">📁 选择本地目录</button>
          <button class="btn btn-sm btn-ghost" onclick="toggleBatchInstall()">📚 批量安装</button>
        </div>
        <div id="batchInstallBox" style="display:none;">
          <textarea class="input" id="batchSources" rows="3" placeholder="每行一个插件来源，如：&#10;github:linhut/gongwen-skill&#10;npm:@linxin666/dsh-web-ui-all"></textarea>
          <div style="margin-top:8px;">
            <button class="btn btn-sm btn-primary" onclick="runBatchInstall()">🚀 开始批量安装</button>
          </div>
        </div>
        <p style="font-size:12px;color:var(--text-dim);margin-top:8px;">支持来源：<code>github:owner/repo</code> · <code>npm:包名</code> · <code>git:仓库URL</code> · <code>file:本地目录</code></p>
      </div>
    </div>
    <div id="pluginList">
      ${totalPlugins === 0
        ? `<div class="empty-state">
             <div class="empty-state-icon">🔌</div>
             <div class="empty-state-title">暂无已安装的插件</div>
             <div class="empty-state-desc">浏览插件市场，发现并安装你需要的插件</div>
             <button class="btn btn-primary" onclick="showMarketplace()">🛒 浏览插件市场</button>
           </div>`
        : `<div class="table-wrap">
             <table class="table">
               <thead>
                 <tr>
                   <th>插件名称</th>
                   <th>版本</th>
                   <th>来源</th>
                   <th>状态</th>
                   <th>操作</th>
                 </tr>
               </thead>
               <tbody>
                 ${renderBundleRows(userBundles, false)}
                 ${renderBundleRows(coreBundles, true)}
               </tbody>
             </table>
           </div>`
      }
    </div>
    <div id="marketplaceSection" style="display:none;margin-top:24px;">
      <div class="card">
        <div class="card-header">
          <span class="card-title">🛒 插件市场</span>
          <button class="btn btn-sm btn-ghost" onclick="closeMarketplace()">✕ 关闭</button>
        </div>
        <div class="card-body">
          <div class="search-box" style="max-width:100%;margin-bottom:12px;">
            <svg class="search-icon" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
              <circle cx="11" cy="11" r="8"/><path d="m21 21-4.35-4.35"/>
            </svg>
            <input type="text" id="marketplaceSearch" placeholder="搜索插件 (如: agent, file, web)..." onkeydown="if(event.key==='Enter')loadMarketplace(this.value)">
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px;align-items:center;">
            <span style="font-size:12px;color:var(--text-dim);">分类:</span>
            <button class="btn btn-sm market-cat ${state.marketCategory === 'all' ? 'btn-primary' : 'btn-secondary'}" data-cat="all" onclick="setMarketCategory('all')">全部</button>
            <button class="btn btn-sm market-cat ${state.marketCategory === 'recommended' ? 'btn-primary' : 'btn-secondary'}" data-cat="recommended" onclick="setMarketCategory('recommended')">⭐ 推荐</button>
            <button class="btn btn-sm market-cat ${state.marketCategory === 'ui' ? 'btn-primary' : 'btn-secondary'}" data-cat="ui" onclick="setMarketCategory('ui')">🖥️ UI 皮肤</button>
            <button class="btn btn-sm market-cat ${state.marketCategory === 'tool' ? 'btn-primary' : 'btn-secondary'}" data-cat="tool" onclick="setMarketCategory('tool')">🔧 工具</button>
            <button class="btn btn-sm market-cat ${state.marketCategory === 'writing' ? 'btn-primary' : 'btn-secondary'}" data-cat="writing" onclick="setMarketCategory('writing')">📝 写作</button>
            <button class="btn btn-sm market-cat ${state.marketCategory === 'skill' ? 'btn-primary' : 'btn-secondary'}" data-cat="skill" onclick="setMarketCategory('skill')">🧠 技能</button>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:12px;align-items:center;">
            <span style="font-size:12px;color:var(--text-dim);">命名空间:</span>
            <button class="btn btn-sm market-scope ${state.marketScope === 'all' ? 'btn-primary' : 'btn-secondary'}" data-scope="all" onclick="setMarketScope('all')">全部</button>
            <button class="btn btn-sm market-scope ${state.marketScope === '@deepseek-ai/' ? 'btn-primary' : 'btn-secondary'}" data-scope="@deepseek-ai/" onclick="setMarketScope('@deepseek-ai/')">🔵 DSH 官方</button>
            <button class="btn btn-sm market-scope ${state.marketScope === '@linxin666/' ? 'btn-primary' : 'btn-secondary'}" data-scope="@linxin666/" onclick="setMarketScope('@linxin666/')">🟣 社区插件</button>
            <button class="btn btn-sm market-scope ${state.marketScope === 'other' ? 'btn-primary' : 'btn-secondary'}" data-scope="other" onclick="setMarketScope('other')">🟢 其他</button>
            <span style="margin-left:auto;display:flex;align-items:center;gap:6px;">
              <span style="font-size:12px;color:var(--text-dim);">排序:</span>
              <select class="input" id="marketSort" style="width:auto;padding:4px 8px;" onchange="setMarketSort(this.value)">
                <option value="top">⭐ 热门优先</option>
                <option value="new">🆕 最新优先</option>
              </select>
            </span>
          </div>
          <div id="marketplaceGrid" class="grid-3">
            <div class="skeleton" style="height:120px;"></div>
            <div class="skeleton" style="height:120px;"></div>
            <div class="skeleton" style="height:120px;"></div>
          </div>
        </div>
      </div>
    </div>
  `;
}

/**
 * 关闭安装进度模态框
 * 安装将在后台继续，完成后会自动刷新页面
 */
function closeInstallProgressModal() {
  const overlay = document.querySelector('.modal-overlay.active');
  if (overlay && overlay.querySelector('#installCloseBtn')) {
    overlay.remove();
  }
}

// ====== 插件市场 ======
async function showMarketplace() {
  const section = document.getElementById('marketplaceSection');
  section.style.display = 'block';
  // 加载本地插件列表，用于市场卡片"已安装"标记（强制刷新，避免缓存不同步）
  try {
    state.localPlugins = await window.dshManager.getLocalPlugins(true);
  } catch {
    state.localPlugins = [];
  }
  await loadMarketplace('');
}

function closeMarketplace() {
  document.getElementById('marketplaceSection').style.display = 'none';
}

// ====== 市场分类/排序/范围筛选 ======
function setMarketCategory(cat) {
  state.marketCategory = cat;
  document.querySelectorAll('.market-cat').forEach(b => {
    b.className = `btn btn-sm market-cat ${b.dataset.cat === cat ? 'btn-primary' : 'btn-secondary'}`;
  });
  renderMarketplaceGrid();
}

function setMarketScope(scope) {
  state.marketScope = scope;
  document.querySelectorAll('.market-scope').forEach(b => {
    b.className = `btn btn-sm market-scope ${b.dataset.scope === scope ? 'btn-primary' : 'btn-secondary'}`;
  });
  renderMarketplaceGrid();
}

function setMarketSort(sort) {
  state.marketSort = sort;
  renderMarketplaceGrid();
}

function renderMarketplaceGrid() {
  const grid = document.getElementById('marketplaceGrid');
  if (!grid) return;
  const results = state.marketResults || [];
  const query = (document.getElementById('marketplaceSearch')?.value || '').trim().toLowerCase();

  // 关键词过滤
  let filtered = query
    ? results.filter(p =>
        (p.fullName || '').toLowerCase().includes(query) ||
        (p.description || '').toLowerCase().includes(query) ||
        (p.topics || []).some(t => t.toLowerCase().includes(query)))
    : [...results];

  // 分类过滤
  if (state.marketCategory !== 'all') {
    filtered = filtered.filter(p => {
      if (state.marketCategory === 'recommended') return p.recommended === true;
      if (state.marketCategory === 'ui') return (p.topics || []).some(t => /web-ui|skin|theme|ui/i.test(t));
      if (state.marketCategory === 'tool') return (p.topics || []).some(t => /tool|util|helper|cli|ssh/i.test(t));
      if (state.marketCategory === 'writing') return (p.topics || []).some(t => /writ|gongwen|doc|article|report/i.test(t));
      if (state.marketCategory === 'skill') return (p.topics || []).some(t => /skill|agent|method|brainstorm|tdd|review/i.test(t));
      return true;
    });
  }

  // 命名空间/scope 过滤
  if (state.marketScope !== 'all') {
    filtered = filtered.filter(p => {
      const fullName = p.fullName || '';
      if (state.marketScope === 'other') {
        // 不属于任何已知命名空间的插件
        return !fullName.startsWith('@deepseek-ai/') && !fullName.startsWith('@linxin666/') && !fullName.startsWith('@dsh-manager/') && !fullName.startsWith('@dsh/');
      }
      return fullName.startsWith(state.marketScope);
    });
  }

  // 排序
  if (state.marketSort === 'new') {
    filtered.sort((a, b) => (b.pushedAt || b.createdAt || '').localeCompare(a.pushedAt || a.createdAt || ''));
  } else {
    filtered.sort((a, b) => (b.stars || 0) - (a.stars || 0));
  }

  if (filtered.length === 0) {
    grid.innerHTML = '<div class="empty-state" style="grid-column:1/-1;"><div class="empty-state-icon">🔍</div><div class="empty-state-title">没有符合条件的插件</div><div class="empty-state-desc">试试切换分类或调整搜索关键词</div></div>';
    return;
  }

  grid.innerHTML = filtered.map(p => renderPluginCard(p)).join('') +
    `<div style="grid-column:1/-1;text-align:center;padding:10px;color:var(--text-dim);font-size:12px;border-top:1px solid var(--border);margin-top:8px;">共 ${filtered.length} 个插件</div>`;
}

async function loadMarketplace(query) {
  const grid = document.getElementById('marketplaceGrid');
  grid.innerHTML = '<div class="skeleton" style="height:120px;"></div><div class="skeleton" style="height:120px;"></div><div class="skeleton" style="height:120px;"></div>';

  // 本地预置的精选插件（当 GitHub API 不可用时作为降级展示）
  // 用户自研插件优先推荐（linhut 组织）
  const FALLBACK_PLUGINS = [
    {
      fullName: 'linhut/gongwen-skill',
      stars: 6,
      forks: 0,
      description: '中文公文全流程处理工具——基于 GB/T 9704《党政机关公文格式》国家标准，支持格式检查与修复、内容优化（Word/WPS 文档），面向公文写作与企事业单位材料编制。',
      language: 'Python',
      topics: ['dsh-plugin', 'gongwen', 'writing', 'docx', 'deepseek-harness', 'recommended'],
      recommended: true,
    },
    {
      fullName: 'linhut/dsh-stock-terminal',
      stars: 7,
      forks: 0,
      description: '股市行情皮肤+功能插件：DSH Web GUI 全局交易终端视觉 + 实时行情面板（A股/港股/美股/加密/外汇），自选跑马灯、首字母模糊搜索、持仓盈亏管理。',
      language: 'JavaScript',
      topics: ['dsh-plugin', 'deepseek-harness', 'skin', 'stock', 'trading-terminal', 'portfolio', 'watchlist', 'web-ui', 'recommended'],
      recommended: true,
    },
    {
      fullName: 'linhut/dsh-market',
      stars: 0,
      forks: 0,
      description: 'The plugin market inside DeepSeek Harness — browse, search, one-click install 插件市场界面。',
      language: 'TypeScript',
      topics: ['dsh-plugin', 'deepseek-harness', 'market', 'recommended'],
      recommended: true,
    },
    {
      fullName: 'deepseek-ai/deepseek-harness',
      stars: 0,
      forks: 0,
      description: 'DeepSeek Harness - AI 应用开发框架，支持插件化扩展。',
      language: 'TypeScript',
      topics: ['dsh', 'deepseek-harness', 'ai'],
      recommended: false,
    },
    {
      fullName: 'codeAnqiang-ma/dsh-superpowers',
      stars: 3,
      forks: 0,
      description: 'Superpowers (obra/superpowers) 作为 DeepSeek Harness 插件：内置 brainstorming、using-superpowers、writing-skills、TDD、调试与代码审查等 14 个方法论技能，并在会话中持续注入 using-superpowers 引导。',
      language: 'JavaScript',
      topics: ['agent-skills', 'dsh-plugin', 'deepseek-harness', 'dsh', 'skills', 'superpowers', 'tdd', 'code-review', 'recommended'],
      recommended: true,
    },
    {
      fullName: 'linhut/dsh-skills',
      stars: 1,
      forks: 0,
      description: '实用技能合集 - 内置 brainstorming、using-superpowers、finishing-a-development-branch、writing-skills、github-actions-docs、how-it-works、web-search、gongwen-skill（公文）、ppt-studio（PPT）九个开箱即用技能，模型可通过 skill 工具按需加载。',
      language: 'JavaScript',
      topics: ['dsh-plugin', 'dsh', 'skills', 'deepseek-harness', 'superpowers', 'brainstorming', 'web-search', 'gongwen', 'ppt', 'recommended'],
      recommended: true,
    },
    {
      fullName: 'z953218350/dsh-history-tree',
      stars: 16,
      forks: 0,
      description: 'Codex-style conversation turn timeline and hover history overview for DSH Web UI — 对话时间线 + 悬停历史概览插件。',
      language: 'JavaScript',
      topics: ['dsh-plugin', 'deepseek-harness', 'dsh', 'cordis-plugin', 'timeline', 'recommended'],
      recommended: true,
    },
    {
      fullName: 'z953218350/dsh-archive-manager',
      stars: 9,
      forks: 1,
      description: 'Codex-style archived session manager for DSH Web UI — 存档会话管理：在设置页查看、搜索、恢复与删除归档会话。',
      language: 'JavaScript',
      topics: ['dsh-plugin', 'deepseek-harness', 'dsh', 'cordis-plugin', 'archive', 'recommended'],
      recommended: true,
    },
    {
      fullName: 'z953218350/dsh-np-ppt',
      stars: 3,
      forks: 0,
      description: '原生 DSH (DeepSeek Harness) 插件：PPT 演示文稿专家，内置 PPTD DSL 引擎、55173 所见即所得可视化编辑器、Python-PPTX 高保真离线编译内核与一键导出 PPTX。',
      language: 'JavaScript',
      topics: ['dsh-plugin', 'deepseek-harness', 'dsh', 'ppt', 'pptx', 'recommended'],
      recommended: true,
    },
  ];

  try {
    let results;
    try {
      results = await window.dshManager.searchPlugins(query, 1);
    } catch (e) {
      console.warn('插件市场 API 请求失败，使用精选插件降级:', e.message);
      results = null;
    }

    // 如果 API 返回为空或失败，使用精选插件
    if (!results || results.length === 0) {
      const fallback = query
        ? FALLBACK_PLUGINS.filter(p => p.fullName.toLowerCase().includes(query.toLowerCase()))
        : FALLBACK_PLUGINS;

      if (fallback.length === 0) {
        grid.innerHTML = '<div class="empty-state" style="grid-column:1/-1;"><div class="empty-state-icon">🔍</div><div class="empty-state-title">未找到匹配的插件</div><div class="empty-state-desc">请更换关键词搜索，或检查网络连接后刷新</div></div>';
        return;
      }
      state.marketResults = fallback;

      renderMarketplaceGrid();
      // 添加提示
      grid.innerHTML += '<div style="grid-column:1/-1;text-align:center;padding:12px;color:var(--text-dim);font-size:12px;border-top:1px solid var(--border);margin-top:8px;">⚠️ 无法连接到 GitHub API，以上为精选插件推荐。请检查网络后 <a href="javascript:void(0)" onclick="showMarketplace()" style="color:var(--primary-light);">刷新重试</a></div>';
      return;
    }

    state.marketResults = results;
    renderMarketplaceGrid();
  } catch (err) {
    grid.innerHTML = `<div class="empty-state" style="grid-column:1/-1;"><div class="empty-state-icon">⚠️</div><div class="empty-state-title">加载失败</div><div class="empty-state-desc">${escapeHtml(err.message || '请检查网络连接后刷新')}</div></div>`;
  }
}

function renderPluginCard(p) {
  const isInstalled = (state.localPlugins || []).some(l => {
    const lName = (l.fullName || l.source || '').toLowerCase();
    const pName = (p.fullName || '').toLowerCase();
    return lName.includes(pName) || pName.includes(lName) || (l.id && pName.includes(l.id.toLowerCase()));
  });
  const updated = p.pushedAt || p.updatedAt || p.createdAt;
  const updatedStr = updated ? new Date(updated).toLocaleDateString() : '';
  const npmVersion = p._source === 'npm' && p.version ? p.version : '';
  return `
    <div class="card" style="cursor:pointer;" onclick="showPluginDetails('${escapeAttr(p.fullName)}')">
      <div class="card-header" style="margin-bottom:8px;flex-wrap:wrap;">
        <span class="card-title" style="font-size:13px;display:flex;align-items:center;gap:6px;">
          ${escapeHtml(p.fullName)}
          ${p._source === 'npm' ? '<span class="badge badge-gray" title="来源：npm registry">📦 npm</span>' : ''}
          ${p.recommended ? '<span class="badge badge-recommended" style="background:linear-gradient(135deg,#F59E0B,#D97706);color:white;font-size:10px;padding:1px 6px;border-radius:3px;">⭐ 推荐</span>' : ''}
          ${isInstalled ? '<span class="badge badge-green">✓ 已安装</span>' : ''}
        </span>
        <span style="font-size:13px;color:var(--warning);font-weight:700;">★ ${p.stars}</span>
      </div>
      <p style="font-size:12px;color:var(--text-muted);margin-bottom:12px;line-height:1.4;">${escapeHtml((p.description || '暂无描述').slice(0, 80))}</p>
      <div style="display:flex;gap:4px;flex-wrap:wrap;margin-bottom:12px;">
        ${p.language ? `<span class="badge badge-gray">${escapeHtml(p.language)}</span>` : ''}
        ${npmVersion ? `<span class="badge badge-blue" title="npm 版本">v${escapeHtml(npmVersion)}</span>` : ''}
        ${(p.topics || []).slice(0, 3).map(t => `<span class="badge badge-blue">${escapeHtml(t)}</span>`).join('')}
      </div>
      <div style="display:flex;justify-content:space-between;align-items:center;">
        <span style="font-size:11px;color:var(--text-dim);">🍴 ${p.forks}  ${renderLogoIcon(12)} ${(p.stars || 0) + (p.forks || 0)} 活跃${updatedStr ? `  · 更新 ${updatedStr}` : ''}</span>
        <span style="display:flex;gap:6px;">
          <button class="btn btn-sm btn-ghost" onclick="event.stopPropagation();showPluginDetails('${escapeAttr(p.fullName)}')">👁 详情</button>
          <button class="btn btn-sm ${isInstalled ? 'btn-secondary' : 'btn-primary'}" onclick="event.stopPropagation();installMarketPlugin('${escapeAttr(p.fullName)}')">
            ${isInstalled ? '✓ 已装' : '📥 安装'}
          </button>
        </span>
      </div>
    </div>
  `;
}

// ====== 插件详情模态框 ======
async function showPluginDetails(fullName) {
  // 先从缓存中找基础信息，立即展示
  const p = (state.marketResults || []).find(x => x.fullName === fullName);
  if (!p) {
    showToast('未找到插件信息', 'error');
    return;
  }
  const ghUrl = p.url || (fullName.includes('/') ? `https://github.com/${fullName}` : '');

  // 展示基础卡片
  const modal = document.createElement('div');
  modal.className = 'modal-overlay active';
  modal.innerHTML = `
    <div class="modal" style="min-width:560px;max-width:720px;">
      <h3 class="modal-title">${renderLogoIcon(18)} ${escapeHtml(p.fullName)} ${p.recommended ? '<span class="badge badge-recommended" style="background:linear-gradient(135deg,#F59E0B,#D97706);color:white;font-size:10px;padding:1px 6px;border-radius:3px;">⭐ 推荐</span>' : ''}</h3>
      <div class="modal-body">
        <div style="display:flex;gap:16px;flex-wrap:wrap;margin-bottom:8px;font-size:13px;color:var(--text-dim);">
          <span>⭐ <strong>${p.stars}</strong></span>
          <span>🍴 <strong>${p.forks}</strong></span>
          ${p.language ? `<span>🔤 ${escapeHtml(p.language)}</span>` : ''}
          ${p.license ? `<span>📄 ${escapeHtml(p.license)}</span>` : ''}
          ${p.issues ? `<span>🐞 ${p.issues}</span>` : ''}
        </div>
        <div style="display:flex;gap:16px;flex-wrap:wrap;margin-bottom:8px;font-size:12px;color:var(--text-dim);">
          ${p.createdAt ? `<span>🗓️ 创建 ${new Date(p.createdAt).toLocaleDateString()}</span>` : ''}
          ${p.pushedAt ? `<span>🔄 更新 ${new Date(p.pushedAt).toLocaleDateString()}</span>` : ''}
          ${p.homepage ? `<span>🏠 <a href="javascript:void(0)" onclick="window.dshManager.openExternal('${escapeAttr(p.homepage)}')" style="color:var(--primary-light);">主页</a></span>` : ''}
        </div>
        <p style="font-size:13px;color:var(--text-muted);line-height:1.6;margin-bottom:12px;">${escapeHtml(p.description || '暂无描述')}</p>
        <div style="display:flex;gap:4px;flex-wrap:wrap;margin-bottom:12px;">
          ${(p.topics || []).map(t => `<span class="badge badge-blue">${escapeHtml(t)}</span>`).join('')}
        </div>
        <div id="pluginDetailExtra">
          <p style="color:var(--text-dim);font-size:13px;">⏳ 正在加载 README 与版本信息...</p>
        </div>
      </div>
      <div class="modal-footer">
        ${ghUrl ? `<button class="btn btn-secondary" onclick="window.dshManager.openExternal('${escapeAttr(ghUrl)}')">🌐 项目地址</button>` : ''}
        <button class="btn btn-primary" onclick="installMarketPlugin('${escapeAttr(p.fullName)}');document.querySelector('.modal-overlay.active')?.remove();">📥 安装</button>
        <button class="btn btn-ghost" onclick="this.closest('.modal-overlay').remove()">关闭</button>
      </div>
    </div>`;
  document.body.appendChild(modal);

  // 异步加载详情（README + releases + package.json 信息）
  try {
    const info = await window.dshManager.getPluginDetails(fullName);
    const extraEl = document.getElementById('pluginDetailExtra');
    if (!extraEl) return;

    let html = '';
    // package.json 信息
    if (info.packageJson && Object.keys(info.packageJson).length > 0) {
      html += `<div style="font-size:12px;color:var(--text-dim);margin-bottom:12px;">📦 ${escapeHtml(info.packageJson.npmPackage || '')}${info.packageJson.version ? ` @ ${escapeHtml(info.packageJson.version)}` : ''}${info.packageJson.dshPlugin ? ' · dsh-plugin' : ''}${info.packageJson.cordisPlugin ? ' · cordis' : ''}</div>`;
    }
    // README 图片预览（AppStore 风格截图展示，最多 3 张）
    if (info.readme) {
      const imgMatches = [...info.readme.matchAll(/!\[[^\]]*\]\(([^)]+)\)/g)].map(m => m[1]).filter(u => /\.(png|jpe?g|gif|webp)(\?|$)/i.test(u)).slice(0, 3);
      if (imgMatches.length > 0) {
        html += `<div style="margin-bottom:12px;">
          <p style="font-size:12px;color:var(--text-dim);margin-bottom:6px;"><strong>🖼️ 预览</strong></p>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            ${imgMatches.map(u => {
              const rawSrc = u.startsWith('http') ? u : `https://raw.githubusercontent.com/${fullName}/${info.defaultBranch || 'main'}/${u.replace(/^\.?\//, '')}`;
              const src = /^(https?:|data:image\/)/.test(rawSrc) ? rawSrc : '';
              return `<img src="${escapeAttr(src)}" style="max-width:100%;max-height:160px;border-radius:var(--radius-sm);border:1px solid var(--border);" loading="lazy" onerror="this.style.display='none'">`;
            }).join('')}
          </div>
        </div>`;
      }
      const plain = info.readme.replace(/```[\s\S]*?```/g, '').replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/[#>*_`~\[\]()!-]/g, '').replace(/\s+/g, ' ').trim();
      html += `<div style="font-size:12px;color:var(--text-muted);line-height:1.7;background:var(--bg-primary);padding:12px;border-radius:var(--radius-sm);max-height:240px;overflow-y:auto;margin-bottom:12px;">${escapeHtml(plain.slice(0, 600))}${plain.length > 600 ? '...' : ''}</div>`;
    }
    // 最近版本
    if (info.releases && info.releases.length > 0) {
      html += `<div style="font-size:12px;color:var(--text-dim);">
        <p style="margin-bottom:4px;"><strong>🏷️ 最近版本</strong></p>
        ${info.releases.slice(0, 5).map(r => `
          <div style="display:flex;justify-content:space-between;padding:4px 0;border-bottom:1px solid var(--border);">
            <span>${escapeHtml(r.tag || r.name)}</span>
            <span>${escapeHtml(r.publishedAt ? new Date(r.publishedAt).toLocaleDateString() : '')}</span>
          </div>`).join('')}
      </div>`;
    }
    extraEl.innerHTML = html || '<p style="color:var(--text-dim);font-size:13px;">未获取到更多信息</p>';
  } catch (err) {
    const extraEl = document.getElementById('pluginDetailExtra');
    if (extraEl) {
      extraEl.innerHTML = `<p style="color:var(--text-dim);font-size:12px;">⚠️ 详情加载失败：${escapeHtml(err.message || '网络错误')}（可在项目地址查看）</p>`;
    }
  }
}

// 插件搜索防抖（避免每次按键都触发 IPC，300ms 内合并连续输入）
let _pluginSearchTimer = null;
// 本地插件列表缓存（同一时刻内复用，避免重复 IPC）
let _localPluginsCache = null;

function debouncedSearchPlugins(query) {
  clearTimeout(_pluginSearchTimer);
  _pluginSearchTimer = setTimeout(() => searchPlugins(query), 300);
}

async function searchPlugins(query) {
  // 过滤本地插件列表
  const listEl = document.getElementById('pluginList');
  if (!listEl) return;

  let localPlugins = _localPluginsCache;
  if (!localPlugins) {
    try {
      localPlugins = await window.dshManager.getLocalPlugins();
      _localPluginsCache = localPlugins;
    } catch {
      localPlugins = [];
    }
  }

  const q = (query || '').trim().toLowerCase();
  const filtered = q
    ? localPlugins.filter(p =>
        (p.name || '').toLowerCase().includes(q) ||
        (p.id || '').toLowerCase().includes(q) ||
        (p.description || '').toLowerCase().includes(q) ||
        (p.source || '').toLowerCase().includes(q)
      )
    : localPlugins;

  if (q && filtered.length === 0) {
    listEl.innerHTML = `
      <div class="empty-state">
        <div class="empty-state-icon">🔍</div>
        <div class="empty-state-title">未找到匹配 "${escapeHtml(query)}" 的插件</div>
        <div class="empty-state-desc">换个关键词试试</div>
      </div>`;
    return;
  }

  if (filtered.length === 0) {
    listEl.innerHTML = `
      <div class="empty-state">
        <div class="empty-state-icon">🔌</div>
        <div class="empty-state-title">暂无已安装的插件</div>
        <div class="empty-state-desc">浏览插件市场，发现并安装你需要的插件</div>
        <button class="btn btn-primary" onclick="showMarketplace()">🛒 浏览插件市场</button>
      </div>`;
    return;
  }

  listEl.innerHTML = `
    <div class="table-wrap">
      <table class="table">
        <thead>
          <tr>
            <th>插件名称</th>
            <th>版本</th>
            <th>来源</th>
            <th>状态</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          ${filtered.map(p => `
            <tr>
              <td><strong>${escapeHtml(p.name || p.id)}</strong></td>
              <td><span class="badge badge-blue">${escapeHtml(p.version)}</span></td>
              <td style="color:var(--text-dim);font-size:12px;">${p.type === 'github' ? 'GitHub' : 'npm'}</td>
              <td><span class="badge ${p.enabled !== false ? 'badge-green' : 'badge-gray'}">${p.enabled !== false ? '已启用' : '已禁用'}</span></td>
              <td>
                <button class="btn btn-sm btn-ghost" onclick="togglePlugin('${escapeAttr(p.id)}', ${p.enabled !== false})">${p.enabled !== false ? '禁用' : '启用'}</button>
                <button class="btn btn-sm btn-ghost" onclick="uninstallPlugin('${escapeAttr(p.id)}')">卸载</button>
              </td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    </div>
    ${q ? `<p style="margin-top:12px;color:var(--text-dim);font-size:13px;">找到 ${filtered.length} 个匹配插件</p>` : ''}
  `;
}

/**
 * 显示安装进度模态框
 * @param {string} label - 安装目标名称
 * @param {string} title - 标题
 * @returns {{ update: (msg, level) => void, done: (msg, type) => void }}
 */
function showInstallProgressModal(label, title = '安装') {
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay active';
  overlay.innerHTML = `
    <div class="modal" style="min-width:420px;max-width:520px;">
      <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:8px;">
        <h3 class="modal-title" style="margin-bottom:0;">📥 ${escapeHtml(title)}</h3>
        <button class="btn btn-sm btn-ghost" id="installCloseX" onclick="closeInstallProgressModal()" title="关闭窗口（安装将在后台继续）" style="min-width:28px;padding:1px 8px;font-size:14px;line-height:1.4;">✕</button>
      </div>
      <div class="modal-body" style="text-align:center;">
        <div style="font-size:48px;margin-bottom:12px;" id="installSpinner">⏳</div>
        <p style="font-size:14px;font-weight:600;margin-bottom:8px;color:var(--text-primary);" id="installLabel">${escapeHtml(label)}</p>
        <div id="installProgressBar" style="width:100%;height:4px;background:var(--bg-primary);border-radius:2px;margin-bottom:12px;overflow:hidden;">
          <div style="width:30%;height:100%;background:var(--primary-light);border-radius:2px;animation:progressIndeterminate 1.5s ease-in-out infinite;"></div>
        </div>
        <div id="installMessage" style="font-size:12px;color:var(--text-dim);min-height:40px;line-height:1.5;">
          正在准备安装...
        </div>
        <p style="font-size:11px;color:var(--text-dim);margin-top:4px;">安装期间可随时关闭此窗口，安装将在后台继续。</p>
      </div>
      <div class="modal-footer" style="justify-content:center;">
        <button class="btn btn-ghost" id="installCloseBtn" onclick="closeInstallProgressModal()">后台继续（关闭窗口）</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);

  return {
    update: (msg, level = 'info') => {
      const msgEl = document.getElementById('installMessage');
      const spinner = document.getElementById('installSpinner');
      if (msgEl) msgEl.textContent = msg;
      if (spinner) spinner.textContent = level === 'error' ? '❌' : level === 'warn' ? '⚠️' : '⏳';
    },
    done: (msg, type = 'success', needsRestart = false) => {
      const spinner = document.getElementById('installSpinner');
      const bar = document.getElementById('installProgressBar');
      const closeBtn = document.getElementById('installCloseBtn');
      const msgEl = document.getElementById('installMessage');
      if (spinner) spinner.textContent = type === 'success' ? '✅' : '❌';
      if (bar) bar.innerHTML = '<div style="width:100%;height:100%;background:' + (type === 'success' ? 'var(--success, #22C55E)' : 'var(--error, #EF4444)') + ';border-radius:2px;"></div>';
      if (msgEl) msgEl.textContent = msg;
      if (closeBtn) {
        closeBtn.style.display = '';
        if (needsRestart) {
          closeBtn.textContent = '稍后重启';
          // 添加重启按钮
          const footer = closeBtn.closest('.modal-footer');
          if (footer && !footer.querySelector('.restart-dsh-btn')) {
            const restartBtn = document.createElement('button');
            restartBtn.className = 'btn btn-primary restart-dsh-btn';
            restartBtn.textContent = '🔄 重启 DSH 以生效';
            restartBtn.onclick = async () => {
              restartBtn.disabled = true;
              restartBtn.textContent = '⏳ 正在重启...';
              try {
                await window.dshManager.restartDSH();
                closeInstallProgressModal();
                showToast('✅ 重启成功，新插件已加载', 'success');
              } catch (err) {
                restartBtn.disabled = false;
                restartBtn.textContent = '🔄 重启失败，点击重试';
                showToast('重启失败: ' + err.message, 'error');
              }
            };
            footer.prepend(restartBtn);
          }
        } else {
          closeBtn.textContent = '关闭';
        }
      }
    }
  };
}

async function installMarketPlugin(fullName) {
  const p = (state.marketResults || []).find(x => x.fullName === fullName);
  const source = (p && p._source === 'npm') ? `npm:${fullName}` : `github:${fullName}`;
  const modal = showInstallProgressModal(source, '插件安装');
  try {
    // 订阅主进程推送的插件安装进度
    window.dshManager.removeAllListeners('dsh:plugin-install-progress');
    window.dshManager.onPluginInstallProgress((data) => {
      if (data && data.message) modal.update(data.message, data.level);
    });
    const result = await window.dshManager.installPlugin(source);
    const restartHint = result.needsRestart ? '，重启后生效' : '';
    modal.done(`✅ 插件 ${result.name} 安装成功${restartHint}！`, 'success', !!result.needsRestart);
    // 刷新本地插件列表，同步市场卡片安装状态（强制刷新）
    try { state.localPlugins = await window.dshManager.getLocalPlugins(true); } catch { state.localPlugins = []; }
    const section = document.getElementById('marketplaceSection');
    if (section && section.style.display !== 'none') renderMarketplaceGrid();
    renderPluginsPage();
  } catch (err) {
    modal.done('❌ 安装失败: ' + err.message, 'error');
  } finally {
    window.dshManager.removeAllListeners('dsh:plugin-install-progress');
  }
}

// ====== 插件来源直装 ======
async function installPluginSource() {
  const input = document.getElementById('pluginSource');
  const source = input?.value.trim();
  if (!source) { showToast('请输入插件来源', 'error'); return; }
  const modal = showInstallProgressModal(source, '插件安装');
  try {
    window.dshManager.removeAllListeners('dsh:plugin-install-progress');
    window.dshManager.onPluginInstallProgress((data) => {
      if (data && data.message) modal.update(data.message, data.level);
    });
    const result = await window.dshManager.installPlugin(source);
    const restartHint = result.needsRestart ? '，重启后生效' : '';
    modal.done(`✅ 插件 ${result.name} 安装成功${restartHint}！`, 'success', !!result.needsRestart);
    if (input) input.value = '';
    try { state.localPlugins = await window.dshManager.getLocalPlugins(true); } catch { state.localPlugins = []; }
    const section2 = document.getElementById('marketplaceSection');
    if (section2 && section2.style.display !== 'none') renderMarketplaceGrid();
    renderPluginsPage();
  } catch (err) {
    modal.done('❌ 安装失败: ' + err.message, 'error');
  } finally {
    window.dshManager.removeAllListeners('dsh:plugin-install-progress');
  }
}

// ====== 选择本地插件目录 ======
async function pickLocalPluginDir() {
  try {
    const dir = await window.dshManager.pickPluginDir();
    if (!dir) return; // 用户取消
    const input = document.getElementById('pluginSource');
    if (input) input.value = `file:${dir}`;
    showToast(`已选择: ${dir}，点击「安装」开始安装`, 'info');
  } catch (err) {
    showToast('选择目录失败: ' + err.message, 'error');
  }
}

// ====== 批量安装 ======
function toggleBatchInstall() {
  const box = document.getElementById('batchInstallBox');
  if (box) box.style.display = box.style.display === 'none' ? 'block' : 'none';
}

async function runBatchInstall() {
  const textarea = document.getElementById('batchSources');
  const raw = textarea?.value || '';
  const sources = raw.split('\n').map(s => s.trim()).filter(Boolean);
  if (sources.length === 0) { showToast('请输入至少一个插件来源', 'error'); return; }

  const modal = showInstallProgressModal(sources.length + ' 个插件', '批量安装');
  try {
    window.dshManager.removeAllListeners('dsh:plugin-install-progress');
    window.dshManager.onPluginInstallProgress((data) => {
      if (data && data.message) modal.update(data.message, data.level);
    });
    const results = await window.dshManager.batchInstallPlugins(sources);
    const ok = results.filter(r => r.success).length;
    const failed = results.filter(r => !r.success);
    const anyNeedsRestart = results.some(r => r.success && r.needsRestart);
    const msg = `批量安装完成：${ok}/${results.length} 成功${failed.length ? `，${failed.length} 失败` : ''}`;
    modal.done(msg, failed.length ? 'warning' : 'success', anyNeedsRestart);
    if (failed.length > 0) {
      const detail = failed.map(r => `${r.source}: ${r.error || '未知错误'}`).join('\n');
      modal.update('失败详情:\n' + detail, 'error');
    }
    try { state.localPlugins = await window.dshManager.getLocalPlugins(true); } catch { state.localPlugins = []; }
    const section3 = document.getElementById('marketplaceSection');
    if (section3 && section3.style.display !== 'none') renderMarketplaceGrid();
    renderPluginsPage();
  } catch (err) {
    modal.done('❌ 批量安装失败: ' + err.message, 'error');
  } finally {
    window.dshManager.removeAllListeners('dsh:plugin-install-progress');
  }
}

async function uninstallPlugin(id) {
  if (!(await showConfirm('卸载插件', `确定要卸载插件 "${id}" 吗？`, { confirmText: '卸载', confirmVariant: 'danger' }))) return;
  try {
    const result = await window.dshManager.uninstallPlugin(id);
    if (result && result.success === false) {
      showToast('卸载失败: ' + (result.error || 'dsh plugin remove 未确认成功'), 'error');
      return;
    }
    showToast('插件已卸载' + (result?.needsRestart ? '，重启后生效' : ''), 'success', 6000, result?.needsRestart ? {
      actionLabel: '🔄 重启 DSH',
      action: () => {
        window.dshManager.restartDSH().then(() => {
          showToast('重启成功，插件已卸载', 'success');
        }).catch(err => {
          showToast('重启失败: ' + err.message, 'error');
        });
      }
    } : {});
    renderPluginsPage();
  } catch (err) {
    showToast('卸载失败: ' + err.message, 'error');
  }
}

async function togglePlugin(id, currentlyEnabled) {
  try {
    if (currentlyEnabled) {
      await window.dshManager.disablePlugin(id);
      showToast(`插件 ${id} 已禁用`, 'success');
    } else {
      await window.dshManager.enablePlugin(id);
      showToast(`插件 ${id} 已启用`, 'success');
    }
    renderPluginsPage();
  } catch (err) {
    showToast('操作失败: ' + err.message, 'error');
  }
}

async function checkPluginUpdates() {
  try {
    showToast('正在检查插件更新...', 'info');
    const updates = await window.dshManager.checkPluginUpdates();
    const hasUpdates = updates.filter(u => u.hasUpdate);
    if (hasUpdates.length === 0) {
      showToast('所有插件已是最新', 'success');
      return;
    }
    // 缓存本次检查结果，供一键更新复用（避免重复网络请求）
    window.__pluginUpdatesCache = hasUpdates;
    // 展示可更新列表 + 一键更新 / 逐条更新
    const modal = document.createElement('div');
    modal.className = 'modal-overlay active';
    const rows = hasUpdates.map(u => `
      <div style="display:flex;align-items:center;gap:8px;padding:8px 0;border-bottom:1px solid var(--border);">
        <div style="flex:1;min-width:0;">
          <div style="font-weight:600;font-size:13px;">${escapeHtml(u.name || u.id)}</div>
          <div style="font-size:11px;color:var(--text-dim);">
            ${escapeHtml(u.currentVersion || '?')} → <span style="color:var(--success);">${escapeHtml(u.latestVersion || 'latest')}</span>
            <span style="margin-left:6px;color:var(--text-dim);">${escapeHtml(u.source || '')}</span>
          </div>
        </div>
        <button class="btn btn-sm btn-primary" data-update-id="${escapeAttr(u.id)}" onclick="updateSinglePlugin('${escapeAttr(u.id)}', this)">⬇ 更新</button>
      </div>`).join('');
    modal.innerHTML = `
      <div class="modal" style="min-width:520px;max-width:640px;">
        <div class="modal-header">
          <h3 class="modal-title">🔄 插件更新（${hasUpdates.length}）</h3>
          <button class="modal-close" onclick="this.closest('.modal-overlay').remove()">×</button>
        </div>
        <div class="modal-body" style="max-height:60vh;overflow-y:auto;">
          ${rows}
        </div>
        <div class="modal-footer" style="justify-content:space-between;">
          <span id="pluginUpdateStatus" style="font-size:12px;color:var(--text-dim);"></span>
          <div style="display:flex;gap:8px;">
            <button class="btn btn-secondary" onclick="this.closest('.modal-overlay').remove()">关闭</button>
            <button class="btn btn-primary" onclick="updateAllPlugins(this)">⬇ 一键更新全部</button>
          </div>
        </div>
      </div>`;
    document.body.appendChild(modal);
  } catch (err) {
    showToast('检查失败: ' + err.message, 'error');
  }
}

async function updateSinglePlugin(pluginId, btn, options = {}) {
  if (!btn) return;
  const force = options.force === true;
  btn.disabled = true;
  const orig = btn.textContent;
  btn.textContent = force ? '强制重装中…' : '更新中…';
  try {
    const result = await window.dshManager.updatePlugin(pluginId, { force });
    const st = document.getElementById('pluginUpdateStatus');
    // 「无法确认」：命令已执行但磁盘读不到 package.json → 不谎报成功，提示人工核对
    if (result && result.unverified) {
      if (st) st.textContent = `⚠️ ${result.id || pluginId}: 更新已执行，未能确认版本`;
      showToast(result.warning || `插件 ${pluginId} 更新已执行，但无法从磁盘确认是否生效，请重启后核对版本`, 'warning', 8000, {
        actionLabel: '强制重装',
        action: () => updateSinglePlugin(pluginId, btn, { force: true }).catch(() => {}),
      });
      btn.disabled = false;
      btn.textContent = orig;
      window.dshManager.getLocalPlugins(true).catch(() => {});
      return result;
    }
    // 「已是最新」：磁盘版本未变化 → 如实告知，不谎报成功、不提示重启
    if (result && result.updated === false) {
      const ver = result.newVersion || result.oldVersion || '?';
      // 强制重装场景：同版本重新落盘，需重启加载（与「无新版」区分开）
      if (result.reinstalled) {
        if (st) st.textContent = `✅ ${result.id || pluginId}: 已按同版本（${ver}）重装完成`;
        showToast(`插件 ${pluginId} 已重装完成（${ver}），重启后生效`, 'success', 6000, {
          actionLabel: '🔄 重启 DSH',
          action: () => {
            window.dshManager.restartDSH().then(() => showToast('重启成功，新版本已加载', 'success'))
              .catch(err => showToast('重启失败: ' + err.message, 'error'));
          }
        });
        btn.textContent = '✅ 已重装';
        window.dshManager.getLocalPlugins(true).catch(() => {});
        return result;
      }
      if (st) st.textContent = `ℹ️ ${result.id || pluginId}: 已是最新（${ver}）`;
      showToast(`插件 ${pluginId} 已是最新（${ver}），无需更新`, 'info', 6000, {
        actionLabel: '强制重装',
        action: () => updateSinglePlugin(pluginId, btn, { force: true }).catch(() => {}),
      });
      btn.disabled = false;
      btn.textContent = orig;
      window.dshManager.getLocalPlugins(true).catch(() => {});
      return result;
    }
    // 真更新成功（磁盘版本已变化）
    if (st) st.textContent = `✅ ${result.id || pluginId}: ${result.oldVersion || '?'} → ${result.newVersion || '?'}`;
    showToast(`插件 ${pluginId} 更新成功（${result.oldVersion || '?'} → ${result.newVersion || '?'}），重启后生效`, 'success', 6000, {
      actionLabel: '🔄 重启 DSH',
      action: () => {
        window.dshManager.restartDSH().then(() => showToast('重启成功，新版本已加载', 'success'))
          .catch(err => showToast('重启失败: ' + err.message, 'error'));
      }
    });
    btn.textContent = '✅ 已更新';
    // 更新后强制刷新本地列表，让版本显示同步
    window.dshManager.getLocalPlugins(true).catch(() => {});
    return result;
  } catch (err) {
    btn.disabled = false;
    btn.textContent = orig;
    const st = document.getElementById('pluginUpdateStatus');
    if (st) st.textContent = `❌ ${pluginId} 更新失败: ${err.message}`;
    showToast(`更新失败: ${err.message}`, 'error');
    throw err;
  }
}

async function updateAllPlugins(btn) {
  if (!btn) return;
  btn.disabled = true;
  const orig = btn.textContent;
  btn.textContent = '更新中…';
  const st = document.getElementById('pluginUpdateStatus');
  // 复用弹窗打开时缓存的可更新列表，避免重复网络请求
  const cached = window.__pluginUpdatesCache || [];
  try {
    const updates = cached.length > 0
      ? cached
      : (await window.dshManager.checkPluginUpdates()).filter(u => u.hasUpdate);
    const hasUpdates = updates.filter(u => u.hasUpdate);
    let ok = 0, fail = 0, skipped = 0, unverified = 0;
    if (st) st.textContent = `正在更新 ${hasUpdates.length} 个插件…`;
    for (const u of hasUpdates) {
      try {
        const r = await updateSinglePlugin(u.id, document.querySelector(`button[data-update-id="${escapeAttr(u.id)}"]`));
        // 顺序：无法确认 > 磁盘版本未变化（如远端版本与本地一致）> 成功
        if (r && r.unverified) unverified++;
        else if (r && r.updated === false) skipped++; else ok++;
      } catch { fail++; }
    }
    const parts = [`成功 ${ok}`];
    if (skipped > 0) parts.push(`已是最新 ${skipped}`);
    if (unverified > 0) parts.push(`无法确认 ${unverified}`);
    parts.push(`失败 ${fail}`);
    if (st) st.textContent = `更新完成：${parts.join('，')}`;
    showToast(`更新完成：${parts.join('，')}`, (fail > 0 || unverified > 0) ? 'warning' : 'success');
  } catch (err) {
    if (st) st.textContent = '更新失败: ' + err.message;
    showToast('更新失败: ' + err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
}

// ====== 技能管理页面 ======
async function renderSkillsPage() {
  const el = document.getElementById('skillsContent');
  if (!el) return;
  try {
    const [skills, stats] = await Promise.all([
      window.dshManager.skillsList({}),
      window.dshManager.skillsStats()
    ]);
    const q = (state.skillsQuery || '').toLowerCase();
    const sourceFilter = state.skillsSourceFilter || 'all';
    const sortBy = state.skillsSortBy || 'name';

    // 搜索过滤
    let filtered = skills.filter(s => !q || s.name.toLowerCase().includes(q) || (s.description || '').toLowerCase().includes(q) || (s.whenToUse || '').toLowerCase().includes(q));

    // 来源过滤
    if (sourceFilter !== 'all') {
      filtered = filtered.filter(s => s.source === sourceFilter);
    }

    // 排序
    filtered.sort((a, b) => {
      if (sortBy === 'name') return a.name.localeCompare(b.name);
      if (sortBy === 'name-desc') return b.name.localeCompare(a.name);
      if (sortBy === 'source') return (a.sourceLabel || a.source || '').localeCompare(b.sourceLabel || b.source || '');
      if (sortBy === 'invocations') return (b.invocationCount || 0) - (a.invocationCount || 0);
      return 0;
    });

    // 搜索高亮函数（全局，供 skillCardHtml 使用）
    window.highlightSkillMatch = function(text) {
      if (!q || !text) return escSkillHtml(text || '');
      const escaped = escSkillHtml(text);
      const regex = new RegExp('(' + q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ')', 'gi');
      return escaped.replace(regex, '<mark style="background:#ffd70033;color:inherit;padding:0 2px;border-radius:2px;">$1</mark>');
    };

    const userSkills = filtered.filter(s => s.source === 'user' || s.source === 'custom');
    const bundledSkills = filtered.filter(s => s.source === 'bundled' || s.source === 'project');
    el.innerHTML = [
      '<div class="page-toolbar">',
      '  <div class="search-box">',
      '    <input id="skillsSearch" type="text" placeholder="搜索技能..." value="' + escSkillHtml(state.skillsQuery || '') + '"',
      '      oninput="state.skillsQuery=this.value; renderSkillsPage()">',
      '  </div>',
      '  <div class="btn-group">',
      '    <button class="btn btn-primary" onclick="openCreateSkill()">＋ 新建技能</button>',
      '    <button class="btn" onclick="openImportSkillDialog()">⬇ GitHub 导入</button>',
      '    <button class="btn" onclick="importSkillFromDir()">📂 目录导入</button>',
      '    <button class="btn" onclick="showPluginSkillSync()" title="从已安装插件（如 gongwen-skill）同步最新技能文本到用户技能目录">🔁 插件同步</button>',
      '    <button class="btn btn-secondary" onclick="showSkillMarketplace()">🛒 技能市场</button>',
      '  </div>',
      '</div>',
      '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:12px;padding:8px 12px;background:var(--bg-card);border-radius:8px;border:1px solid var(--border);">',
      '  <span style="font-size:12px;color:var(--text-dim);">来源:</span>',
      '  <select class="input" style="width:auto;padding:4px 8px;" onchange="state.skillsSourceFilter=this.value; renderSkillsPage()">',
      '    <option value="all"' + (sourceFilter === 'all' ? ' selected' : '') + '>全部</option>',
      '    <option value="user"' + (sourceFilter === 'user' ? ' selected' : '') + '>👤 用户</option>',
      '    <option value="bundled"' + (sourceFilter === 'bundled' ? ' selected' : '') + '>📦 内置</option>',
      '    <option value="project"' + (sourceFilter === 'project' ? ' selected' : '') + '>📁 项目</option>',
      '  </select>',
      '  <span style="font-size:12px;color:var(--text-dim);margin-left:12px;">排序:</span>',
      '  <select class="input" style="width:auto;padding:4px 8px;" onchange="state.skillsSortBy=this.value; renderSkillsPage()">',
      '    <option value="name"' + (sortBy === 'name' ? ' selected' : '') + '>🔤 名称 A→Z</option>',
      '    <option value="name-desc"' + (sortBy === 'name-desc' ? ' selected' : '') + '>🔤 名称 Z→A</option>',
      '    <option value="source"' + (sortBy === 'source' ? ' selected' : '') + '>📂 来源顺序</option>',
      '    <option value="invocations"' + (sortBy === 'invocations' ? ' selected' : '') + '>📊 调用次数</option>',
      '  </select>',
      '  <span style="font-size:12px;color:var(--text-dim);margin-left:auto;">' + filtered.length + ' / ' + skills.length + ' 个</span>',
      '</div>',
      '<div class="card skill-usage-card">',
      '  <div class="card-header"><span class="card-title">💡 技能如何使用</span></div>',
      '  <div class="card-body" style="font-size:12px;line-height:1.8;color:var(--text-muted);">',
      '    <div>1️⃣ <strong>存放</strong>：技能保存在 <code>~/.dsh/skills</code> 或 <code>customSkillDirs</code> 配置的目录（每个技能一个目录 + <code>SKILL.md</code>）。</div>',
      '    <div>2️⃣ <strong>发现</strong>：DSH 会话启动时，本地 provider 扫描技能目录，把 <strong>名称 + 描述</strong> 注入会话目录。</div>',
      '    <div>3️⃣ <strong>调用</strong>：模型遇到与描述匹配的任务时，通过内置 <code>skill({ name })</code> 工具按需加载技能正文执行。</div>',
      '    <div>4️⃣ <strong>控制</strong>：开关「模型可调用 / 用户可调用」控制触发方式；同名技能按 用户 &gt; 自定义 &gt 项目 &gt; 内置 优先级，被覆盖者标记「被覆盖」。</div>',
      '  </div>',
      '</div>',
      '<div class="inline-stats">',
      '  <span class="inline-stat"><b>' + stats.total + '</b> 全部</span>',
      '  <span class="inline-stat"><b>' + stats.active + '</b> 生效</span>',
      '  <span class="inline-stat"><b>' + stats.shadowed + '</b> 被覆盖</span>',
      '  <span class="inline-stat"><b>' + (stats.bySource.user || 0) + '</b> 用户</span>',
      '  <span class="inline-stat"><b>' + (stats.bySource.bundled || 0) + '</b> 内置</span>',
      '</div>',
      // ====== 技能市场 ======
      '<div id="skillMarketSection" style="display:none;margin-top:16px;">',
      '  <div class="card">',
      '    <div class="card-header">',
      '      <span class="card-title">🛒 技能市场</span>',
      '      <button class="btn btn-sm btn-ghost" onclick="closeSkillMarketplace()">✕ 关闭</button>',
      '    </div>',
      '    <div class="card-body">',
      '      <div class="search-box" style="max-width:100%;margin-bottom:12px;">',
      '        <input type="text" id="skillMarketSearch" placeholder="搜索技能 (如: brainstorming, writing, review)..." onkeydown="if(event.key===\'Enter\')loadSkillMarketplace(this.value)">',
      '      </div>',
      '      <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:12px;align-items:center;">',
      '        <span style="font-size:12px;color:var(--text-dim);">来源:</span>',
      '        <button class="btn btn-sm skill-market-cat ' + (state.skillMarketCategory === 'all' ? 'btn-primary' : 'btn-secondary') + '" data-cat="all" onclick="setSkillMarketCategory(\'all\')">全部</button>',
      '        <button class="btn btn-sm skill-market-cat ' + (state.skillMarketCategory === 'skill' ? 'btn-primary' : 'btn-secondary') + '" data-cat="skill" onclick="setSkillMarketCategory(\'skill\')">🧠 技能合集</button>',
      '        <button class="btn btn-sm skill-market-cat ' + (state.skillMarketCategory === 'superpowers' ? 'btn-primary' : 'btn-secondary') + '" data-cat="superpowers" onclick="setSkillMarketCategory(\'superpowers\')">⚡ Superpowers</button>',
      '        <span style="margin-left:auto;display:flex;align-items:center;gap:6px;">',
      '          <span style="font-size:12px;color:var(--text-dim);">排序:</span>',
      '          <select class="input" id="skillMarketSort" style="width:auto;padding:4px 8px;" onchange="setSkillMarketSort(this.value)">',
      '            <option value="stars">⭐ 热门优先</option>',
      '            <option value="updated">🆕 最新优先</option>',
      '          </select>',
      '        </span>',
      '      </div>',
      '      <div id="skillMarketGrid" class="grid-3">',
      '        <div class="skeleton" style="height:120px;"></div>',
      '      </div>',
      '    </div>',
      '  </div>',
      '</div>',
      renderSkillSection('用户 / 自定义技能', userSkills, true),
      renderSkillSection('内置 / 项目技能', bundledSkills, false),
    ].join('\n');
    // 重新渲染后恢复搜索框焦点（避免每次按键丢失焦点，多字符搜索可用）
    const skillsSearchEl = document.getElementById('skillsSearch');
    if (skillsSearchEl && state.skillsQuery) {
      skillsSearchEl.focus();
      skillsSearchEl.setSelectionRange(state.skillsQuery.length, state.skillsQuery.length);
    }
  } catch (err) {
    el.innerHTML = '<div class="empty-state"><p>❌ 技能加载失败: ' + escSkillHtml(err.message) + '</p>'
      + '<button class="btn btn-primary" onclick="renderSkillsPage()">重试</button></div>';
  }
}
function escSkillHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}
function renderSkillSection(title, skills, editable) {
  if (!skills.length) {
    return '<div class="card"><div class="card-header"><span class="card-title">' + escSkillHtml(title) + '</span></div>'
      + '<div class="empty-state"><p>暂无技能</p></div></div>';
  }
  // 通过闭包将 editable 传入 skillCardHtml
  const cardHtml = s => {
    const shadowed = s.shadowed ? ' skill-shadowed' : '';
    const shadowBadge = s.shadowed ? '<span class="badge badge-warning">被覆盖</span>' : '';
    const sourceBadge = '<span class="badge badge-' + escSkillHtml(s.source) + '">' + escSkillHtml(s.sourceLabel || s.source) + '</span>';
    const disabled = s.shadowed ? ' disabled' : '';
    const hl = (typeof window.highlightSkillMatch === 'function') ? window.highlightSkillMatch : escSkillHtml;
    const whenHtml = s.whenToUse ? '<div class="skill-when"><strong>适用：</strong>' + hl(s.whenToUse) + '</div>' : '';
    const delBtn = editable && !s.shadowed ? '<button class="btn btn-sm btn-danger" onclick="deleteSkill(\'' + encodeURIComponent(s.name) + '\')">删除</button>' : '';
    return '<div class="skill-card' + shadowed + '">'
      + '<div class="skill-card-main">'
      + '  <div class="skill-card-head">'
      + '    <span class="skill-name">' + hl(s.name) + '</span>'
      + '    ' + sourceBadge + shadowBadge
      + '  </div>'
      + '  <div class="skill-desc">' + hl(s.description || '暂无描述') + '</div>'
      + '  ' + whenHtml
      + '  <div class="skill-preview">' + hl(s.bodyPreview || '') + '</div>'
      + '</div>'
      + '<div class="skill-card-actions">'
      + '  <label class="switch-label"><input type="checkbox" ' + (s.modelInvocable ? 'checked' : '') + ' ' + disabled + ' onchange="toggleSkillInvocation(\'' + encodeURIComponent(s.name) + '\', \'model\', this.checked)">'
      + '    <span class="switch"></span> 模型可调用</label>'
      + '  <label class="switch-label"><input type="checkbox" ' + (s.userInvocable ? 'checked' : '') + ' ' + disabled + ' onchange="toggleSkillInvocation(\'' + encodeURIComponent(s.name) + '\', \'user\', this.checked)">'
      + '    <span class="switch"></span> 用户可调用</label>'
      + '  <div class="btn-group">'
      + '    <button class="btn btn-sm btn-ghost" ' + disabled + ' onclick="viewSkillDetail(\'' + encodeURIComponent(s.name) + '\')">📖 详情</button>'
      + '    <button class="btn btn-sm btn-ghost" ' + disabled + ' onclick="openEditSkill(\'' + encodeURIComponent(s.name) + '\')">编辑</button>'
      + '    ' + delBtn
      + '  </div>'
      + '</div>'
      + '</div>';
  };
  return '<div class="card">'
    + '<div class="card-header"><span class="card-title">' + escSkillHtml(title) + '</span>'
    + '<span class="badge badge-info">' + skills.length + '</span></div>'
    + skills.map(cardHtml).join('')
    + '</div>';
}
// ====== 技能详情（只读查看完整 SKILL.md，参考 superpowers 技能管理模式） ======
  function viewSkillDetail(encodedName) {
    const name = decodeURIComponent(encodedName);
    window.dshManager.skillsGet(name).then(function(s) {
      const overlay = document.createElement('div');
      overlay.className = 'modal-overlay active';
      overlay.id = 'skillDetailModal';
      const sourceLabel = s.sourceLabel || s.source || '';
      const whenHtml = s.whenToUse ? '<p><strong>适用：</strong>' + escSkillHtml(s.whenToUse) + '</p>' : '';
      const metaHtml = s.meta && Object.keys(s.meta).length
        ? '<div class="skill-detail-meta">' + Object.entries(s.meta).map(function(e) {
            return '<code>' + escSkillHtml(e[0]) + '</code>: ' + escSkillHtml(String(e[1]));
          }).join(' · ') + '</div>'
        : '';
      overlay.innerHTML = '<div class="modal" style="min-width:520px;max-width:720px;max-height:80vh;display:flex;flex-direction:column;">'
        + '<div class="modal-header"><h3>📖 ' + escSkillHtml(s.name) + '</h3>'
        + '<span class="badge badge-info">' + escSkillHtml(sourceLabel) + '</span>'
        + '<button class="modal-close" onclick="this.closest(\'.modal-overlay\').remove()">×</button></div>'
        + '<div class="modal-body" style="overflow-y:auto;font-size:13px;line-height:1.6;">'
        + '<p><strong>路径：</strong><code>' + escSkillHtml(s.path || '') + '</code></p>'
        + whenHtml + metaHtml
        + '<hr style="border:none;border-top:1px solid var(--border);margin:10px 0;">'
        + '<pre style="white-space:pre-wrap;word-break:break-word;font-family:var(--font-mono);font-size:12px;color:var(--text-muted);background:var(--bg-primary);border-radius:var(--radius-sm);padding:12px;margin:0;">' + escSkillHtml(s.body || '') + '</pre>'
        + '</div>'
        + '<div class="modal-footer"><button class="btn btn-ghost" onclick="this.closest(\'.modal-overlay\').remove()">关闭</button>'
        + '<button class="btn btn-primary" onclick="openEditSkill(\'' + escSkillHtml(s.name) + '\'); this.closest(\'.modal-overlay\').remove()">✏️ 编辑</button></div>'
        + '</div>';
      document.body.appendChild(overlay);
    }).catch(function(e) { showToast('读取失败: ' + e.message, 'error'); });
  }
// ====== 技能弹窗 ======
function openCreateSkill() { openSkillModal(null); }
function openEditSkill(encodedName) {
  const name = decodeURIComponent(encodedName);
  window.dshManager.skillsGet(name).then(function(s) { openSkillModal(s); }).catch(function(e) { showToast('读取失败: ' + e.message, 'error'); });
}
function openSkillModal(existing) {
  state.skillEditingName = existing ? existing.name : null;
  const nameValue = existing ? existing.name : '';
  const descValue = existing ? (existing.meta.description || '') : '';
  const whenValue = existing ? (existing.meta.whenToUse || existing.meta['when-to-use'] || '') : '';
  const bodyValue = existing ? (existing.body || '') : '';
  let overlay = document.getElementById('skillModal');
  if (!overlay) {
    const div = document.createElement('div');
    div.id = 'skillModal'; div.className = 'modal-overlay';
    div.innerHTML = '<div class="modal">'
      + '<div class="modal-header"><h3 id="skillModalTitle">新建技能</h3><button class="modal-close" onclick="closeSkillModal()">×</button></div>'
      + '<div class="modal-body">'
      + '  <label class="field-label">技能名（kebab-case）</label>'
      + '  <input id="skillName" placeholder="如 my-skill" class="input-text">'
      + '  <label class="field-label">描述</label>'
      + '  <textarea id="skillDesc" placeholder="一句话描述技能用途" rows="2" class="input-text"></textarea>'
      + '  <label class="field-label">何时使用（可选）</label>'
      + '  <input id="skillWhen" placeholder="whenToUse" class="input-text">'
      + '  <label class="field-label">技能正文（Markdown）</label>'
      + '  <textarea id="skillBody" placeholder="# 技能标题\\n\\n正文内容..." rows="8" class="input-text code-textarea"></textarea>'
      + '</div>'
      + '<div class="modal-footer"><button class="btn btn-ghost" onclick="closeSkillModal()">取消</button><button class="btn btn-primary" onclick="saveSkill()">保存</button></div>'
      + '</div>';
    document.body.appendChild(div);
  } else {
    document.getElementById('skillName').value = nameValue;
    document.getElementById('skillDesc').value = descValue;
    document.getElementById('skillWhen').value = whenValue;
    document.getElementById('skillBody').value = bodyValue;
  }
  document.getElementById('skillName').disabled = !!existing;
  document.getElementById('skillModalTitle').textContent = existing ? '编辑技能: ' + nameValue : '新建技能';
  document.getElementById('skillModal').style.display = 'flex';
}
function closeSkillModal() { const el = document.getElementById('skillModal'); if (el) el.style.display = 'none'; }
async function saveSkill() {
  const name = document.getElementById('skillName').value.trim();
  const description = document.getElementById('skillDesc').value.trim();
  const whenToUse = document.getElementById('skillWhen').value.trim();
  const body = document.getElementById('skillBody').value;
  if (!name || !description) { showToast('技能名和描述必填', 'warning'); return; }
  try {
    if (state.skillEditingName) {
      await window.dshManager.skillsUpdate(name, { description: description, whenToUse: whenToUse, body: body });
      showToast('技能已更新: ' + name, 'success');
    } else {
      await window.dshManager.skillsCreate({ name: name, description: description, whenToUse: whenToUse, body: body });
      showToast('技能已创建: ' + name, 'success');
    }
    closeSkillModal(); renderSkillsPage();
  } catch (e) { showToast('保存失败: ' + e.message, 'error'); }
}
// ====== 可见性切换 / 删除 ======
async function toggleSkillInvocation(encodedName, kind, value) {
  const name = decodeURIComponent(encodedName);
  try { await window.dshManager.skillsToggle(name, kind, value); showToast('已更新调用权限', 'success'); renderSkillsPage(); }
  catch (e) { showToast('更新失败: ' + e.message, 'error'); renderSkillsPage(); }
}
async function deleteSkill(encodedName) {
  const name = decodeURIComponent(encodedName);
  if (!(await showConfirm('删除技能', '确定删除技能 ' + name + '？该操作不可恢复。', { confirmText: '删除', confirmVariant: 'danger' }))) return;
  try { await window.dshManager.skillsDelete(name); showToast('已删除: ' + name, 'success'); renderSkillsPage(); }
  catch (e) { showToast('删除失败: ' + e.message, 'error'); }
}
// ====== 导入技能 ======
function openImportSkillDialog() {
  const modal = document.createElement('div');
  modal.className = 'modal-overlay active';
  modal.innerHTML = '<div class="modal" style="min-width:480px;">' +
    '<h3 class="modal-title">从 GitHub 导入技能</h3>' +
    '<div class="modal-body">' +
    '<div style="margin-bottom:12px;">' +
    '<label style="display:block;font-size:12px;color:var(--text-secondary);margin-bottom:4px;">GitHub 仓库链接</label>' +
    '<input class="input" id="skillImportUrl" placeholder="例如: https://github.com/owner/repo 或 owner/repo" style="width:100%;">' +
    '</div>' +
    '<p style="font-size:11px;color:var(--text-dim);line-height:1.5;">支持格式：仓库根目录、/tree/分支/路径、/blob/分支/SKILL.md</p>' +
    '</div>' +
    '<div class="modal-footer">' +
    '<button class="btn btn-secondary" onclick="this.closest(\'.modal-overlay\').remove()">取消</button>' +
    '<button class="btn btn-primary" onclick="importSkillFromGitHubModal()">导入</button>' +
    '</div></div>';
  document.body.appendChild(modal);
  setTimeout(() => { const inp = document.getElementById('skillImportUrl'); if (inp) inp.focus(); }, 100);
}
async function importSkillFromGitHubModal() {
  const input = document.getElementById('skillImportUrl');
  const url = input ? input.value.trim() : '';
  if (!url) { showToast('请输入 GitHub 仓库链接', 'error'); return; }
  document.querySelector('.modal-overlay')?.remove();
  showToast('正在从 GitHub 下载技能...', 'info');
  try {
    const r = await window.dshManager.skillsImportGitHub(url, { overwrite: false });
    showToast('导入成功: ' + r.name, 'success');
    renderSkillsPage();
  } catch (e) {
    showToast('导入失败: ' + e.message, 'error');
  }
}
async function importSkillFromGitHub(url) {
  showToast('正在从 GitHub 下载技能...', 'info');
  try {
    const r = await window.dshManager.skillsImportGitHub(url, { overwrite: false });
    showToast('导入成功: ' + r.name + '（新会话生效，重启立即可用）', 'success', 6000, {
      actionLabel: '🔄 重启 DSH',
      action: () => {
        window.dshManager.restartDSH().then(() => showToast('重启成功，技能已加载', 'success'))
          .catch(err => showToast('重启失败: ' + err.message, 'error'));
      }
    });
    renderSkillsPage();
  }
  catch (e) { showToast('导入失败: ' + e.message, 'error'); }
}
async function importSkillFromDir() {
  try {
    if (!window.dshManager.selectSkillDirectory) throw new Error('当前环境不支持目录选择');
    const res = await window.dshManager.selectSkillDirectory();
    if (!res || res.canceled || !res.path) return;
    const r = await window.dshManager.skillsImportDir(res.path, { overwrite: false });
    showToast('导入成功: ' + r.name + '（新会话生效，重启立即可用）', 'success', 6000, {
      actionLabel: '🔄 重启 DSH',
      action: () => {
        window.dshManager.restartDSH().then(() => showToast('重启成功，技能已加载', 'success'))
          .catch(err => showToast('重启失败: ' + err.message, 'error'));
      }
    });
    renderSkillsPage();
  } catch (e) { showToast('导入失败: ' + e.message, 'error'); }
}

// ====== 从已安装插件同步技能 ======
async function showPluginSkillSync() {
  try {
    showToast('正在扫描已安装插件中的技能...', 'info');
    const status = await window.dshManager.skillsPluginSyncStatus();
    if (!status || status.length === 0) {
      showToast('未在已安装插件中发现技能定义（SKILL.md）', 'warning');
      return;
    }
    const rows = status.map(s => `
      <div style="display:flex;align-items:center;gap:8px;padding:8px 0;border-bottom:1px solid var(--border);">
        <div style="flex:1;min-width:0;">
          <div style="font-weight:600;font-size:13px;">${escSkillHtml(s.skillName)}</div>
          <div style="font-size:11px;color:var(--text-dim);">
            插件：<code>${escSkillHtml(s.plugin)}</code> · v${escSkillHtml(s.version || '?')}
            ${s.installed ? ` · 用户副本 ${s.localMtime ? '（' + s.localMtime.replace('T', ' ').slice(0, 19) + '）' : ''}` : ' · 未安装到用户技能目录'}
          </div>
          ${s.outdated ? '<div style="font-size:11px;color:var(--warning);">⚠️ 插件内技能较新，建议同步</div>' : '<div style="font-size:11px;color:var(--success);">✓ 已是最新</div>'}
        </div>
        <button class="btn btn-sm btn-primary" onclick="importPluginSkillUI('${escapeAttr(s.plugin)}', '${escapeAttr(s.skillName)}', this)" ${s.outdated ? '' : 'disabled'}>${s.outdated ? '⬇ 同步' : '已最新'}</button>
      </div>`).join('');
    const modal = document.createElement('div');
    modal.className = 'modal-overlay active';
    modal.innerHTML = `
      <div class="modal" style="min-width:560px;max-width:680px;">
        <div class="modal-header">
          <h3 class="modal-title">🔁 从插件同步技能</h3>
          <button class="modal-close" onclick="this.closest('.modal-overlay').remove()">×</button>
        </div>
        <div class="modal-body" style="max-height:60vh;overflow-y:auto;">
          <p style="font-size:12px;color:var(--text-dim);margin-bottom:8px;">将已安装插件内置的最新技能定义（SKILL.md 等）复制到 ~/.dsh/skills/，解决"插件更新但技能还是旧版"的问题。</p>
          ${rows}
        </div>
        <div class="modal-footer">
          <span id="pluginSkillSyncStatus" style="font-size:12px;color:var(--text-dim);"></span>
          <button class="btn btn-secondary" onclick="this.closest('.modal-overlay').remove()">关闭</button>
        </div>
      </div>`;
    document.body.appendChild(modal);
  } catch (e) {
    showToast('扫描失败: ' + e.message, 'error');
  }
}

async function importPluginSkillUI(plugin, skillName, btn) {
  if (!btn) return;
  btn.disabled = true;
  const orig = btn.textContent;
  btn.textContent = '同步中…';
  try {
    const r = await window.dshManager.skillsImportPluginSkill(plugin, { overwrite: true });
    const st = document.getElementById('pluginSkillSyncStatus');
    if (st) st.textContent = `✅ ${skillName} 已同步（${r.path}）`;
    showToast(`✅ 技能 ${skillName} 已从插件同步`, 'success', 6000, {
      actionLabel: '🔄 重启 DSH',
      action: () => {
        window.dshManager.restartDSH().then(() => showToast('重启成功，技能已加载', 'success'))
          .catch(err => showToast('重启失败: ' + err.message, 'error'));
      }
    });
    btn.textContent = '✅ 已同步';
    renderSkillsPage();
  } catch (e) {
    btn.disabled = false;
    btn.textContent = orig;
    const st = document.getElementById('pluginSkillSyncStatus');
    if (st) st.textContent = `❌ 同步失败: ${e.message}`;
    showToast('同步失败: ' + e.message, 'error');
  }
}

// ====== 技能市场 ======
function showSkillMarketplace() {
  const section = document.getElementById('skillMarketSection');
  if (!section) return;
  section.style.display = 'block';
  loadSkillMarketplace('');
}

function closeSkillMarketplace() {
  const section = document.getElementById('skillMarketSection');
  if (section) section.style.display = 'none';
}

function setSkillMarketCategory(cat) {
  state.skillMarketCategory = cat;
  document.querySelectorAll('.skill-market-cat').forEach(b => {
    b.className = 'btn btn-sm skill-market-cat ' + (b.dataset.cat === cat ? 'btn-primary' : 'btn-secondary');
  });
  renderSkillMarketGrid();
}

function setSkillMarketSort(sort) {
  state.skillMarketSort = sort;
  renderSkillMarketGrid();
}

async function loadSkillMarketplace(query) {
  const grid = document.getElementById('skillMarketGrid');
  if (!grid) return;
  grid.innerHTML = '<div class="skeleton" style="height:120px;"></div><div class="skeleton" style="height:120px;"></div><div class="skeleton" style="height:120px;"></div>';

  // 预置精选技能仓库（当 GitHub API 不可用时降级展示）
  // 用户自研技能项目优先推荐（linhut 组织）
  const FALLBACK_SKILLS = [
    {
      fullName: 'linhut/gongwen-skill',
      name: 'gongwen-skill',
      description: '中文公文全流程处理工具——基于 GB/T 9704《党政机关公文格式》国家标准，支持格式检查与修复、内容优化（Word/WPS 文档），面向公文写作与企事业单位材料编制',
      stars: 6, forks: 0, topics: ['dsh-plugin', 'gongwen', 'writing', 'docx', 'deepseek-harness', 'recommended'],
      recommended: true,
    },
    {
      fullName: 'linhut/dsh-skills',
      name: 'dsh-skills',
      description: '实用技能合集 - 内置 brainstorming、using-superpowers、finishing-a-development-branch、writing-skills、github-actions-docs、how-it-works、web-search、gongwen-skill（公文）、ppt-studio（PPT）九个开箱即用技能',
      stars: 0, forks: 0, topics: ['dsh-plugin', 'dsh', 'skills', 'deepseek-harness', 'superpowers', 'brainstorming', 'web-search', 'gongwen', 'ppt', 'recommended'],
      recommended: true,
    },
    {
      fullName: 'codeAnqiang-ma/dsh-superpowers',
      name: 'dsh-superpowers',
      description: 'Superpowers 作为 DeepSeek Harness 插件：内置 14 个方法论技能，在会话中持续注入 using-superpowers 引导',
      stars: 3, forks: 0, topics: ['agent-skills', 'dsh-skill', 'superpowers', 'tdd', 'code-review', 'recommended'],
      recommended: true,
    },
  ];

  try {
    let results;
    try {
      // 使用已有的 searchGitHubSkills IPC 搜索技能仓库
      const resp = await window.dshManager.searchGitHubSkills(query || 'skill', 1);
      results = resp.success ? resp.items : null;
    } catch (e) {
      console.warn('技能市场 API 请求失败，使用精选技能降级:', e.message);
      results = null;
    }

    if (!results || results.length === 0) {
      const fallback = query
        ? FALLBACK_SKILLS.filter(p => (p.fullName || '').toLowerCase().includes(query.toLowerCase()))
        : FALLBACK_SKILLS;

      if (fallback.length === 0) {
        grid.innerHTML = '<div class="empty-state" style="grid-column:1/-1;"><div class="empty-state-icon">🔍</div><div class="empty-state-title">未找到匹配的技能</div><div class="empty-state-desc">请更换关键词搜索，或检查网络连接后刷新</div></div>';
        return;
      }
      state.skillMarketResults = fallback;
      renderSkillMarketGrid();
      grid.innerHTML += '<div style="grid-column:1/-1;text-align:center;padding:12px;color:var(--text-dim);font-size:12px;border-top:1px solid var(--border);margin-top:8px;">⚠️ 无法连接到 GitHub API，以上为精选技能推荐。请检查网络后 <a href="javascript:void(0)" onclick="showSkillMarketplace()" style="color:var(--primary-light);">刷新重试</a></div>';
      return;
    }

    // 注入精选技能到结果顶部（gongwen-skill 等——即使 GitHub API 正常也置顶⭐推荐）
    const featuredExisting = new Set(results.map(r => r.fullName || r.name));
    const featuredInject = FALLBACK_SKILLS.filter(p => p.recommended && !featuredExisting.has(p.fullName));
    if (featuredInject.length > 0) results = [...featuredInject, ...results];

    state.skillMarketResults = results;
    renderSkillMarketGrid();
  } catch (err) {
    grid.innerHTML = '<div class="empty-state" style="grid-column:1/-1;"><div class="empty-state-icon">⚠️</div><div class="empty-state-title">加载失败</div><div class="empty-state-desc">' + escSkillHtml(err.message || '请检查网络连接后刷新') + '</div></div>';
  }
}

function renderSkillMarketGrid() {
  const grid = document.getElementById('skillMarketGrid');
  if (!grid) return;
  const results = state.skillMarketResults || [];
  const query = (document.getElementById('skillMarketSearch')?.value || '').trim().toLowerCase();
  const cat = state.skillMarketCategory || 'all';
  const sort = state.skillMarketSort || 'stars';

  // 关键词过滤
  let filtered = query
    ? results.filter(p =>
        (p.fullName || '').toLowerCase().includes(query) ||
        (p.description || '').toLowerCase().includes(query) ||
        (p.topics || []).some(t => t.toLowerCase().includes(query)))
    : [...results];

  // 分类过滤
  if (cat !== 'all') {
    filtered = filtered.filter(p => {
      const topics = (p.topics || []).join(' ').toLowerCase();
      if (cat === 'skill') return /skill|agent|method|brainstorm|tdd|review/i.test(topics);
      if (cat === 'superpowers') return /superpowers|superpower/i.test(topics) || (p.fullName || '').toLowerCase().includes('superpower');
      return true;
    });
  }

  // 排序
  if (sort === 'updated') {
    filtered.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
  } else {
    filtered.sort((a, b) => (b.stars || 0) - (a.stars || 0));
  }

  if (filtered.length === 0) {
    grid.innerHTML = '<div class="empty-state" style="grid-column:1/-1;"><div class="empty-state-icon">🔍</div><div class="empty-state-title">没有符合条件的技能</div><div class="empty-state-desc">试试切换分类或调整搜索关键词</div></div>';
    return;
  }

  grid.innerHTML = filtered.map(p => renderSkillMarketCard(p)).join('') +
    '<div style="grid-column:1/-1;text-align:center;padding:10px;color:var(--text-dim);font-size:12px;border-top:1px solid var(--border);margin-top:8px;">共 ' + filtered.length + ' 个技能仓库</div>';
}

function renderSkillMarketCard(p) {
  const updated = p.updatedAt || '';
  const updatedStr = updated ? new Date(updated).toLocaleDateString() : '';
  const q = String.fromCharCode(39); // single quote
  return [
    '<div class="card" style="cursor:pointer;" onclick="viewSkillMarketDetail(' + q + escapeAttr(p.fullName) + q + ')">',
    '  <div class="card-header" style="margin-bottom:8px;flex-wrap:wrap;">',
    '    <span class="card-title" style="font-size:13px;display:flex;align-items:center;gap:6px;">',
    '      ' + escSkillHtml(p.fullName),
    '      ' + (p.recommended ? '<span class="badge badge-recommended" style="background:linear-gradient(135deg,#F59E0B,#D97706);color:white;font-size:10px;padding:1px 6px;border-radius:3px;">⭐ 推荐</span>' : ''),
    '    </span>',
    '    <span style="font-size:13px;color:var(--warning);font-weight:700;">★ ' + (p.stars || 0) + '</span>',
    '  </div>',
    '  <p style="font-size:12px;color:var(--text-muted);margin-bottom:12px;line-height:1.4;">' + escSkillHtml((p.description || '暂无描述').slice(0, 80)) + '</p>',
    '  <div style="display:flex;gap:4px;flex-wrap:wrap;margin-bottom:12px;">',
    '    ' + (p.topics || []).slice(0, 3).map(function(t) { return '<span class="badge badge-blue">' + escSkillHtml(t) + '</span>'; }).join(''),
    '  </div>',
    '  <div style="display:flex;justify-content:space-between;align-items:center;">',
    '    <span style="font-size:11px;color:var(--text-dim);">🍴 ' + (p.forks || 0) + (updatedStr ? '  · 更新 ' + updatedStr : '') + '</span>',
    '    <span style="display:flex;gap:6px;">',
    '      <button class="btn btn-sm btn-primary" onclick="event.stopPropagation();importSkillFromGitHub(' + q + escapeAttr(p.fullName) + q + ')">⬇ 导入技能</button>',
    '    </span>',
    '  </div>',
    '</div>',
  ].join('\n');
}

function viewSkillMarketDetail(fullName) {
  var repo = (state.skillMarketResults || []).find(function(p) { return p.fullName === fullName; });
  if (!repo) return;
  var overlay = document.createElement('div');
  overlay.className = 'modal-overlay active';
  var q = String.fromCharCode(39);
  overlay.innerHTML = [
    '<div class="modal" style="min-width:480px;max-width:640px;">',
    '  <div class="modal-header"><h3>📖 ' + escSkillHtml(repo.fullName) + '</h3>',
    '    <button class="modal-close" onclick="this.parentElement.parentElement.remove()">×</button></div>',
    '  <div class="modal-body">',
    '    <p style="font-size:13px;line-height:1.6;color:var(--text-muted);">' + escSkillHtml(repo.description || '暂无描述') + '</p>',
    '    <div style="display:flex;gap:4px;flex-wrap:wrap;margin:12px 0;">',
    '      ' + (repo.topics || []).map(function(t) { return '<span class="badge badge-blue">' + escSkillHtml(t) + '</span>'; }).join(''),
    '    </div>',
    '    <div style="display:flex;gap:16px;font-size:12px;color:var(--text-dim);">',
    '      <span>⭐ ' + (repo.stars || 0) + '</span>',
    '      <span>🍴 ' + (repo.forks || 0) + '</span>',
    '      ' + (repo.language ? '<span>🔤 ' + escSkillHtml(repo.language) + '</span>' : ''),
    '    </div>',
    '    ' + (repo.updatedAt ? '<p style="font-size:11px;color:var(--text-dim);margin-top:8px;">最近更新: ' + new Date(repo.updatedAt).toLocaleDateString() + '</p>' : ''),
    '  </div>',
    '  <div class="modal-footer">',
    '    <button class="btn btn-ghost" onclick="this.parentElement.parentElement.parentElement.remove()">关闭</button>',
    '    <button class="btn btn-primary" onclick="this.parentElement.parentElement.parentElement.remove();importSkillFromGitHub(' + q + escapeAttr(repo.fullName) + q + ')">⬇ 导入技能</button>',
    '  </div>',
    '</div>',
  ].join('\n');
  document.body.appendChild(overlay);
}

// ====== 版本管理页面 ======
/**
 * 渲染 DSH Manager 品牌 Logo（图片）
 * @param {number} size - 图标尺寸 px，默认 16
 * @returns {string} HTML 字符串
 */
function renderLogoIcon(size = 16) {
  return `<img src="assets/images/logo-icon.png" alt="" width="${size}" height="${size}" style="vertical-align:middle;display:inline-block;flex-shrink:0;">`;
}
async function renderVersionsPage() {
  const el = document.getElementById('versionsContent');
  if (!el) return;

  el.innerHTML = `
    <div class="grid-2">
      <div class="card">
        <div class="card-header">
          <span class="card-title">当前版本</span>
        </div>
        <div class="card-body" style="text-align:center;padding:20px;">
          <div style="font-size:48px;margin-bottom:12px;">📦</div>
          <div style="font-size:24px;font-weight:700;color:var(--primary-light);">${escapeHtml(state.dshVersion || '未安装')}</div>
          <p style="color:var(--text-dim);margin-top:8px;">DeepSeek Harness</p>
          <div style="margin-top:16px;">
            <button class="btn btn-primary" onclick="upgradeDSH()">🔄 检查更新</button>
          </div>
        </div>
      </div>
      <div class="card">
        <div class="card-header">
          <span class="card-title">版本信息</span>
          <button class="btn btn-sm btn-ghost" onclick="renderVersionsPage()">🔄 刷新</button>
        </div>
        <div class="card-body" id="versionInfo">
          <p>正在加载...</p>
        </div>
      </div>
    </div>
    <div id="switchProgress"></div>
  `;

  // 加载版本信息
  try {
    const data = await window.dshManager.getDSHVersions();
    const infoEl = document.getElementById('versionInfo');
    if (data) {
      const installedRecord = (data.installed || []).map(v => `
        <span class="badge ${v.isCurrent ? 'badge-green' : 'badge-gray'}">${escapeHtml(v.version)}${v.isCurrent ? '（当前）' : ''}</span>
      `).join(' ') || '<span style="color:var(--text-dim);">无记录</span>';
      infoEl.innerHTML = `
        <p style="margin-bottom:8px;">📋 可用版本: <strong>${data.versions?.length || 0}</strong> 个</p>
        <p style="margin-bottom:8px;">📦 已安装版本记录: ${installedRecord}</p>
        <div style="margin-top:16px;max-height:280px;overflow-y:auto;">
          ${(data.versions || []).map(v => `
            <div style="display:flex;justify-content:space-between;align-items:center;padding:6px 0;border-bottom:1px solid var(--border);font-size:13px;">
              <span>${escapeHtml(v)}</span>
              <span style="display:flex;align-items:center;gap:6px;">
                ${v === state.dshVersion
                  ? '<span class="badge badge-green">当前</span>'
                  : `<button class="btn btn-sm btn-ghost" onclick="switchDSHVersion('${escapeAttr(v)}')">切换</button>`}
              </span>
            </div>
          `).join('')}
        </div>
      `;
    }
  } catch (err) {
    const infoEl = document.getElementById('versionInfo');
    if (infoEl) {
      infoEl.innerHTML = `<p style="color:var(--error);font-size:13px;">⚠️ 版本信息加载失败：${escapeHtml(err.message || '未知错误')}<br><span style="color:var(--text-dim);font-size:12px;">可能是网络问题（查询 npm registry 失败），可点击「刷新」重试</span></p>`;
    }
  }
}

// ====== 切换 DSH 版本 ======
/** 版本切换进度回显容器 */
function ensureSwitchProgressUI() {
  const container = document.getElementById('switchProgress');
  if (!container) return null;
  if (!container.dataset.built) {
    container.dataset.built = '1';
    container.innerHTML = `
      <div class="card" style="margin-top:16px;">
        <div class="card-header">
          <span class="card-title">🔄 版本切换进度</span>
          <button class="btn btn-sm btn-ghost" onclick="this.closest('#switchProgress').innerHTML='';this.closest('#switchProgress').dataset.built='';" title="关闭进度面板">✕ 关闭</button>
        </div>
        <div class="card-body">
          <div class="progress-bar">
            <div class="progress-bar-fill" id="switchProgressFill" style="width:0%"></div>
          </div>
          <div id="switchProgressText" style="margin-top:10px;font-size:13px;color:var(--text-muted);">准备中...</div>
          <div id="switchProgressLog" style="margin-top:8px;max-height:180px;overflow-y:auto;font-size:12px;color:var(--text-dim);line-height:1.7;font-family:var(--font-mono);white-space:pre-wrap;"></div>
        </div>
      </div>
    `;
  }
  return container;
}

/** 更新版本切换进度（由主进程 dsh:switch-version-progress 事件驱动） */
function updateSwitchVersionProgress(data) {
  const container = document.getElementById('switchProgress');
  if (!container || !container.dataset.built) return;
  const fill = document.getElementById('switchProgressFill');
  const text = document.getElementById('switchProgressText');
  const log = document.getElementById('switchProgressLog');
  if (!fill || !text || !log) return;
  const msg = (data && data.message) ? String(data.message) : '';
  if (msg) {
    const line = document.createElement('div');
    line.textContent = '· ' + msg;
    log.appendChild(line);
    log.scrollTop = log.scrollHeight;
  }
  if (data && data.level === 'error') {
    fill.style.width = '100%';
    fill.style.background = 'var(--error)';
    text.innerHTML = '❌ ' + (msg || '切换失败');
    text.style.color = 'var(--error)';
  } else if (data && data.level === 'warn') {
    fill.style.width = Math.min((parseInt(fill.style.width, 10) || 0) + 10, 80) + '%';
    if (msg) text.textContent = msg;
  } else {
    // 正常推进：卸载→安装→完成，渐进式增长
    const cur = parseInt(fill.style.width, 10) || 0;
    fill.style.width = Math.min(cur + 8, 90) + '%';
    if (msg) text.textContent = msg;
  }
}

/** 订阅版本切换进度事件（避免重复订阅） */
function bindSwitchVersionProgress() {
  window.dshManager.removeAllListeners('dsh:switch-version-progress');
  window.dshManager.onSwitchVersionProgress((data) => updateSwitchVersionProgress(data));
}

async function switchDSHVersion(version) {
  if (!(await showConfirm('切换版本', `确定要切换到 DSH ${version} 吗？\n将先卸载当前版本，再安装目标版本。`, { confirmText: '切换', confirmVariant: 'primary' }))) return;
  ensureSwitchProgressUI();
  updateSwitchVersionProgress({ message: '开始切换版本...' });
  bindSwitchVersionProgress();
  showToast(`正在切换到 DSH ${version}...`, 'info');
  try {
    const result = await window.dshManager.switchDSHVersion(version);
    if (result.success) {
      showToast(`已切换到 DSH ${result.newVersion}`, 'success');
      await checkDSHStatus();
      renderVersionsPage();
      renderInstallPage();
    } else {
      showToast('切换失败', 'error');
    }
  } catch (err) {
    showToast('切换失败: ' + err.message, 'error');
  }
}

// ====== 设置页面 ======
async function renderSettingsPage() {
  const el = document.getElementById('settingsContent');
  if (!el) return;

  let config = { settings: {}, credentials: {} };
  let autoStartConsole = true;
  let checkUpdatesOnStartup = true;
  let replyLang = 'default';
  let runtime = {};
  try {
    config = await window.dshManager.getAllConfig();
    autoStartConsole = (await window.dshManager.getConfig('manager.auto-start-dsh')) !== false;
    checkUpdatesOnStartup = (await window.dshManager.getConfig('manager.check-updates')) !== false;
    replyLang = (await window.dshManager.getReplyLanguage()) || 'default';
    runtime = (await window.dshManager.getConfig('manager.runtime')) || {};
    try {
      const a2aPref = await window.dshManager.getConfig('manager.a2a-sync');
      if (a2aPref && typeof a2aPref === 'object') __a2aPrefs = Object.assign({}, __a2aPrefs, a2aPref);
    } catch (e) { /* 用默认值 */ }
  } catch (err) { console.warn('读取配置失败:', err); }

  el.innerHTML = `
    <div class="settings-tab-bar">
      <button class="btn btn-primary" onclick="openSettingsTab('manager')">⚙️ Manager 设置</button>
      <button class="btn btn-secondary" onclick="switchPage('modelconfig')" title="LLM 提供商管理已合并到「模型配置」页面">🤖 LLM 提供商</button>
      <button class="btn btn-secondary" onclick="openSettingsTab('yaml')">📝 YAML 编辑器</button>
      <button class="btn btn-secondary" onclick="openSettingsTab('presets')">🧠 Agent Presets</button>
      <button class="btn btn-secondary" onclick="openSettingsTab('bundled')">📦 内置内容</button>
      <button class="btn btn-secondary" onclick="openSettingsTab('computeruse')">🖥️ 电脑控制</button>
      <button class="btn btn-secondary" onclick="openSettingsTab('system')">🔧 系统管理</button>
    </div>
    <div id="settingsTabs">
      ${renderSettingsManagerTab(autoStartConsole, checkUpdatesOnStartup, replyLang, runtime)}
    </div>
  `;
  el.querySelector('.btn-primary')?.classList.add('settings-tab-active');
}

async function addLLMProvider() {
  showLLMProviderForm();
}

async function removeLLMProvider(name) {
  deleteLLMProvider(name);
}
// ====== Profile 管理 ======
// formatBytes 已移到 modules/utils.js

async function renderProfiles() {
  const el = document.getElementById('profileList');
  if (!el) return;
  let profiles = [];
  let loadError = null;
  try { profiles = await window.dshManager.listProfiles(); } catch (err) { loadError = err; }

  if (loadError) {
    el.innerHTML = `<p style="color:var(--error);font-size:13px;">⚠️ Profile 列表加载失败：${escapeHtml(loadError.message || '未知错误')}</p>`;
    return;
  }

  const rows = profiles.length === 0
    ? '<p style="color:var(--text-dim);">暂无 Profile</p>'
    : profiles.map(p => `
        <div style="display:flex;justify-content:space-between;align-items:center;padding:8px 0;border-bottom:1px solid var(--border);">
          <span><strong>${escapeHtml(p.name)}</strong></span>
          <span style="display:flex;align-items:center;gap:8px;font-size:12px;color:var(--text-muted);">
            <span>${p.mtime ? new Date(p.mtime).toLocaleString() : ''}</span>
            <button class="btn btn-sm btn-ghost" onclick="backupProfile('${escapeAttr(p.name)}')">备份</button>
          </span>
        </div>
      `).join('');

  el.innerHTML = rows + `
    <div style="display:flex;gap:8px;margin-top:12px;">
      <input class="input" id="newProfileName" placeholder="新建 Profile 名称" style="flex:1;min-width:140px;">
      <button class="btn btn-sm btn-primary" onclick="createProfile()">＋ 新建</button>
    </div>
    <p style="font-size:12px;color:var(--text-dim);margin-top:8px;">Profile 目录位于 ~/.dsh/profiles，备份保存到 ~/.dsh/manager/backups</p>
  `;
}

async function createProfile() {
  const input = document.getElementById('newProfileName');
  const name = input?.value.trim();
  if (!name) { showToast('请输入 Profile 名称', 'error'); return; }
  try {
    await window.dshManager.createProfile(name);
    showToast(`Profile ${name} 已创建`, 'success');
    await renderProfiles();
  } catch (err) {
    showToast('创建失败: ' + err.message, 'error');
  }
}

async function backupProfile(name) {
  if (!(await showConfirm('备份 Profile', `确定备份 Profile "${name}" 吗？`, { confirmText: '备份', confirmVariant: 'primary' }))) return;
  try {
    const result = await window.dshManager.backupProfile(name);
    showToast(`已备份到 ${result.backupPath}`, 'success');
  } catch (err) {
    showToast('备份失败: ' + err.message, 'error');
  }
}

// ====== 数据管理 ======
async function renderDataManagement() {
  const el = document.getElementById('dataManagement');
  if (!el) return;
  let info = null;
  try { info = await window.dshManager.getDSHStorageInfo(); } catch (e) { console.warn('[dsh-manager] ignored error:', e?.message || e); }

  if (!info) {
    el.innerHTML = '<p style="color:var(--text-dim);">加载失败</p>';
    return;
  }

  const dirLabels = { profiles: 'Profiles', sessions: '会话', skills: '技能', storages: '存储', manager: '管理器/缓存' };
  const cleanKeys = { sessions: '会话', storages: '存储', cache: '管理器/缓存' };

  const rows = info.dirs.map(d => `
    <div style="display:flex;justify-content:space-between;align-items:center;padding:6px 0;border-bottom:1px solid var(--border);font-size:13px;">
      <span>${dirLabels[d.name] || d.name}</span>
      <span style="display:flex;align-items:center;gap:8px;">
        <span style="color:var(--text-muted);font-size:12px;">${formatBytes(d.size)}</span>
        ${cleanKeys[d.name]
          ? `<button class="btn btn-sm btn-ghost" style="color:var(--error);" onclick="cleanData('${d.name}')">清理</button>`
          : '<span style="color:var(--text-dim);font-size:11px;">不清理</span>'}
      </span>
    </div>
  `).join('');

  el.innerHTML = `
    ${rows}
    <div style="display:flex;justify-content:space-between;align-items:center;padding:8px 0;font-size:13px;">
      <span>合计</span>
      <strong>${formatBytes(info.total)}</strong>
    </div>
    <p style="font-size:12px;color:var(--text-dim);">清理只删除目录内文件，保留目录结构本身。</p>
  `;
}

async function cleanData(key) {
  const labels = { sessions: '会话', storages: '存储', cache: '管理器/缓存' };
  if (!(await showConfirm('清理数据', `确定清空${labels[key] || key}数据吗？此操作不可恢复。`, { confirmText: '清空', confirmVariant: 'danger' }))) return;
  try {
    const result = await window.dshManager.cleanDSHData({ [key]: true });
    showToast(`已清理: ${(result.cleaned || []).join(', ') || '无' }`, 'success');
    await renderDataManagement();
  } catch (err) {
    showToast('清理失败: ' + err.message, 'error');
  }
}

// ====== 配置备份 / 恢复 / 校验 ======
async function renderConfigBackups() {
  const el = document.getElementById('configBackupList');
  if (!el) return;
  let backups = [];
  try { backups = await window.dshManager.listConfigBackups(); } catch (e) { backups = []; }

  if (!backups || backups.length === 0) {
    el.innerHTML = '<p style="color:var(--text-dim);font-size:13px;">暂无备份，点击上方「💾 创建备份」保存当前 settings.yaml。</p>';
    return;
  }
  el.innerHTML = backups.map(b => `
    <div style="display:flex;justify-content:space-between;align-items:center;padding:7px 0;border-bottom:1px solid var(--border);font-size:13px;">
      <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:60%;">
        <span style="font-family:var(--font-mono);font-size:12px;">${escapeHtml(b.name)}</span>
        <span style="color:var(--text-dim);font-size:11px;margin-left:8px;">${formatBytes(b.size || 0)}</span>
      </span>
      <span style="display:flex;align-items:center;gap:8px;flex-shrink:0;">
        <span style="color:var(--text-muted);font-size:11px;">${b.mtime ? new Date(b.mtime).toLocaleString() : ''}</span>
        <button class="btn btn-sm btn-ghost" onclick="restoreConfigBackupNow('${escapeAttr(b.name)}')">↩️ 恢复</button>
      </span>
    </div>
  `).join('') + '<p style="font-size:12px;color:var(--text-dim);margin-top:8px;">恢复会覆盖当前 settings.yaml（自动先备份当前版本）。</p>';
}

async function createConfigBackupNow() {
  try {
    const result = await window.dshManager.createConfigBackup('手动备份');
    showToast('备份已创建: ' + (result?.name || ''), 'success');
    await renderConfigBackups();
  } catch (err) {
    showToast('创建备份失败: ' + err.message, 'error');
  }
}

async function restoreConfigBackupNow(name) {
  if (!(await showConfirm('恢复配置备份', `确定用备份「${name}」覆盖当前配置吗？恢复前会自动备份当前版本。`, { confirmText: '恢复', confirmVariant: 'primary' }))) return;
  try {
    const result = await window.dshManager.restoreConfigBackup(name);
    if (result && result.success === false) {
      showToast('恢复失败: ' + (result.error || '未知错误'), 'error');
      return;
    }
    showToast('配置已从备份恢复', 'success');
    await renderConfigBackups();
  } catch (err) {
    showToast('恢复失败: ' + err.message, 'error');
  }
}

async function validateConfigNow() {
  try {
    const result = await window.dshManager.validateConfig();
    if (result && result.ok) {
      showToast('✅ 配置校验通过', 'success');
    } else {
      const errors = (result && result.errors) || ['未知问题'];
      showToast('⚠️ 配置存在问题: ' + errors.join('; '), 'warning', 8000);
    }
  } catch (err) {
    showToast('校验失败: ' + err.message, 'error');
  }
}

// ====== MCP 服务端管理 ======
async function mcpRenderList() {
  const el = document.getElementById('mcpServerList');
  if (!el) return;

  let servers = [];
  try {
    servers = await window.dshManager.mcpList('web');
  } catch (err) {
    el.innerHTML = `<p style="color:var(--error);">加载失败: ${escapeHtml(err.message)}</p>`;
    return;
  }

  if (servers.length === 0) {
    el.innerHTML = `
      <div class="empty-state" style="padding:24px;">
        <div class="empty-state-icon">🔌</div>
        <div class="empty-state-title">暂无 MCP 服务端</div>
        <div class="empty-state-desc">添加 MCP 服务端，让 DSH Agent 连接外部工具</div>
        <button class="btn btn-primary" onclick="mcpAddDialog()">＋ 添加第一个服务端</button>
        <button class="btn btn-sm" style="margin-top:8px;" onclick="mcpImportJsonDialog()">📄 从 JSON 导入</button>
      </div>`;
    return;
  }

  el.innerHTML = `
    <div class="table-wrap">
      <table class="table">
        <thead>
          <tr>
            <th>服务端名称</th>
            <th>类型</th>
            <th>配置</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          ${servers.map(s => `
            <tr>
              <td><strong>${escapeHtml(s.serverName)}</strong></td>
              <td><span class="badge ${s.transport === 'stdio' ? 'badge-blue' : 'badge-green'}">${s.transport === 'stdio' ? 'stdio' : 'HTTP'}</span></td>
              <td style="color:var(--text-dim);font-size:12px;">${escapeHtml(s.pluginName)}</td>
              <td>
                <button class="btn btn-sm btn-ghost" onclick="mcpEditDialog('${escapeAttr(s.serverName)}')">编辑</button>
                <button class="btn btn-sm btn-ghost" style="color:var(--error);" onclick="mcpRemove('${escapeAttr(s.serverName)}')">删除</button>
              </td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    </div>`;
  // 增强工具栏
  el.innerHTML += `<div class="page-toolbar" style="margin-top:12px;gap:8px;">
    <button class="btn btn-sm" onclick="mcpImportJsonDialog()">📄 从 JSON 导入</button>
    <button class="btn btn-sm" onclick="mcpExportJson()">📤 导出 JSON</button>
    <button class="btn btn-sm" onclick="mcpBackup()">💾 备份</button>
    <button class="btn btn-sm" onclick="mcpListBackups()">📋 备份列表</button>
  </div>`;
}

// ====== MCP 增强：JSON 导入 ======
function mcpImportJsonDialog() {
  const modal = document.createElement('div');
  modal.className = 'modal-overlay active'; modal.id = 'mcpImportModal';
  modal.innerHTML = `<div class="modal" style="min-width:560px;">
    <div class="modal-header"><h3>从 JSON 导入 MCP 服务端</h3><button class="modal-close" onclick="mcpImportModalClose()">×</button></div>
    <div class="modal-body">
      <p style="font-size:13px;color:var(--text-muted);margin-bottom:12px;">粘贴 Claude Code / Cursor 风格的 MCP 配置 JSON</p>
      <textarea id="mcpJsonInput" class="input-text code-textarea" rows="8" placeholder={'{"mcpServers":{"filesystem":{"command":"npx"}}}'}></textarea>
      <div id="mcpJsonPreview" style="margin-top:12px;font-size:12px;color:var(--text-dim);"></div>
    </div>
    <div class="modal-footer">
      <button class="btn btn-ghost" onclick="mcpImportModalClose()">取消</button>
      <button class="btn btn-ghost" onclick="mcpPreviewJsonImport()">预览转换</button>
      <button class="btn btn-primary" onclick="mcpApplyJsonImport()">导入并合并</button>
    </div>
  </div>`;
  document.body.appendChild(modal);
}
function mcpImportModalClose() {
  const el = document.getElementById('mcpImportModal');
  if (el) el.remove();
}
async function mcpPreviewJsonImport() {
  const text = document.getElementById('mcpJsonInput')?.value;
  if (!text || !text.trim()) { showToast('请输入 JSON 配置', 'warning'); return; }
  try {
    const result = await window.dshManager.mcpImportJson(text, 'web');
    const preview = document.getElementById('mcpJsonPreview');
    if (!result.ok) {
      preview.innerHTML = `<span style="color:var(--error);">转换失败: ${escapeHtml(result.error || '未知错误')}</span>`;
      return;
    }
    let html = `<div style="color:var(--success);">✅ 转换成功，检测到 ${escapeHtml(result.servers)} 个服务端</div>`;
    if (result.warnings && result.warnings.length) {
      html += result.warnings.map(w => `<div style="color:var(--warning);font-size:11px;">⚠ ${escapeHtml(w)}</div>`).join('');
    }
    html += `<pre style="margin-top:8px;padding:8px;background:var(--bg);border-radius:4px;font-size:11px;max-height:200px;overflow:auto;">${escapeHtml(result.yaml || '')}</pre>`;
    preview.innerHTML = html;
  } catch (e) {
    showToast('转换失败: ' + e.message, 'error');
  }
}
async function mcpApplyJsonImport() {
  const text = document.getElementById('mcpJsonInput')?.value;
  if (!text || !text.trim()) { showToast('请输入 JSON 配置', 'warning'); return; }
  try {
    const result = await window.dshManager.mcpImportJson(text, 'web');
    if (!result.ok) { showToast('转换失败: ' + (result.error || ''), 'error'); return; }
    if (!result.rows || !result.rows.length) { showToast('未检测到服务端', 'warning'); return; }
    await window.dshManager.mcpApplyImport(result.rows, { __profile: 'web', mode: 'merge' });
    showToast('导入成功，已添加 ' + result.rows.length + ' 个服务端，重启 DSH 后生效', 'success', 6000, {
      actionLabel: '🔄 重启 DSH',
      action: () => {
        window.dshManager.restartDSH().then(() => showToast('重启成功，MCP 配置已加载', 'success'))
          .catch(err => showToast('重启失败: ' + err.message, 'error'));
      }
    });
    mcpImportModalClose();
    mcpRenderList();
  } catch (e) {
    showToast('导入失败: ' + e.message, 'error');
  }
}
// ====== MCP 增强：导出 / 备份 ======
async function mcpExportJson() {
  try {
    const json = await window.dshManager.mcpExportJson('web');
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = 'mcp-config.json'; a.click();
    URL.revokeObjectURL(url);
    showToast('已导出 MCP 配置', 'success');
  } catch (e) { showToast('导出失败: ' + e.message, 'error'); }
}
async function mcpBackup() {
  try {
    const result = await window.dshManager.mcpBackup('web');
    showToast('备份成功: ' + (result.backupPath || '无文件可备份'), 'success');
  } catch (e) { showToast('备份失败: ' + e.message, 'error'); }
}
async function mcpListBackups() {
  try {
    const backups = await window.dshManager.mcpListBackups('web');
    if (!backups || backups.length === 0) {
      showToast('暂无备份', 'info');
      return;
    }
    const info = backups.map(b => b.name + ' (' + new Date(b.mtime).toLocaleString() + ')').join('\n');
    showToast('备份列表:\n' + info, 'info', 5000);
  } catch (e) { showToast('获取备份列表失败: ' + e.message, 'error'); }
}

// ====== MCP 添加/编辑对话框 ======
function mcpAddDialog() {
  mcpDialog(null);
}

async function mcpEditDialog(serverName) {
  try {
    const server = await window.dshManager.mcpGet(serverName, 'web');
    if (server) mcpDialog(server);
  } catch (err) {
    showToast('加载失败: ' + err.message, 'error');
  }
}

function mcpDialog(existing) {
  const transport = existing?.transport || 'stdio';
  const html = `
    <div class="modal-overlay active" id="mcpModal">
      <div class="modal" style="min-width:520px;">
        <div style="display:flex;justify-content:space-between;align-items:center;">
          <h3 class="modal-title">${existing ? '编辑 MCP 服务端' : '添加 MCP 服务端'}</h3>
          ${existing ? '' : '<button class="btn btn-sm" onclick="mcpOpenMarketDialog()" title="从内置市场中选取常用 MCP 配置">🛒 从市场选择</button>'}
        </div>
        <div class="modal-body">
          <div style="display:flex;flex-direction:column;gap:12px;">
            <div>
              <label style="display:block;margin-bottom:4px;font-size:13px;color:var(--text-secondary);">服务端名称 *</label>
              <input class="input" id="mcpName" placeholder="如: filesystem" value="${escapeAttr(existing?.serverName || '')}" ${existing ? 'disabled' : ''}>
            </div>
            <div>
              <label style="display:block;margin-bottom:4px;font-size:13px;color:var(--text-secondary);">传输类型</label>
              <div style="display:flex;gap:8px;">
                <label style="display:flex;align-items:center;gap:6px;cursor:pointer;">
                  <input type="radio" name="mcpTransport" value="stdio" ${transport === 'stdio' ? 'checked' : ''} onchange="mcpToggleTransport()">
                  <span style="font-size:13px;">stdio（本地命令）</span>
                </label>
                <label style="display:flex;align-items:center;gap:6px;cursor:pointer;">
                  <input type="radio" name="mcpTransport" value="streamable-http" ${transport === 'streamable-http' ? 'checked' : ''} onchange="mcpToggleTransport()">
                  <span style="font-size:13px;">streamable-http（远程 URL）</span>
                </label>
              </div>
            </div>
            <div id="mcpStdioFields">
              <div style="margin-bottom:12px;">
                <label style="display:block;margin-bottom:4px;font-size:13px;color:var(--text-secondary);">命令 *</label>
                <input class="input" id="mcpCommand" placeholder="如: npx" value="${escapeAttr(existing?.command || '')}">
              </div>
              <div style="margin-bottom:12px;">
                <label style="display:block;margin-bottom:4px;font-size:13px;color:var(--text-secondary);">参数（逗号分隔）</label>
                <input class="input" id="mcpArgs" placeholder="如: -y, @modelcontextprotocol/server-filesystem, /home/user" value="${escapeAttr((existing?.args || []).join(', '))}">
              </div>
              <div>
                <label style="display:block;margin-bottom:4px;font-size:13px;color:var(--text-secondary);">环境变量（KEY=VALUE，分号分隔）</label>
                <input class="input" id="mcpEnv" placeholder="如: API_KEY=xxx;TOKEN=yyy" value="${escapeAttr(Object.entries(existing?.env || {}).map(([k,v]) => `${k}=${v}`).join('; '))}">
              </div>
            </div>
            <div id="mcpHttpFields" style="display:none;">
              <div style="margin-bottom:12px;">
                <label style="display:block;margin-bottom:4px;font-size:13px;color:var(--text-secondary);">URL *</label>
                <input class="input" id="mcpUrl" placeholder="如: https://example.com/mcp" value="${escapeAttr(existing?.url || '')}">
              </div>
              <div>
                <label style="display:block;margin-bottom:4px;font-size:13px;color:var(--text-secondary);">请求头（KEY=VALUE，分号分隔）</label>
                <input class="input" id="mcpHeaders" placeholder="如: Authorization=Bearer xxx" value="${escapeAttr(Object.entries(existing?.headers || {}).map(([k,v]) => `${k}=${v}`).join('; '))}">
              </div>
            </div>
          </div>
        </div>
        <div class="modal-footer">
          <button class="btn btn-secondary" onclick="mcpDialogClose()">取消</button>
          <button class="btn btn-primary" onclick="mcpSave()">保存</button>
        </div>
      </div>
    </div>
  `;

  const container = document.getElementById('toastContainer');
  const modal = document.createElement('div');
  modal.innerHTML = html;
  document.body.appendChild(modal.firstElementChild);
}

function mcpToggleTransport() {
  const stdio = document.getElementById('mcpStdioFields');
  const http = document.getElementById('mcpHttpFields');
  const val = document.querySelector('input[name="mcpTransport"]:checked').value;
  if (stdio && http) {
    stdio.style.display = val === 'stdio' ? 'block' : 'none';
    http.style.display = val === 'streamable-http' ? 'block' : 'none';
  }
}

function mcpDialogClose() {
  const modal = document.getElementById('mcpModal');
  if (modal) modal.remove();
}
// ====== MCP 市场选择 ======
async function mcpOpenMarketDialog() {
  let data = { results: [], stats: {} };
  try { data = await window.dshManager.mcpSearchMarket('', 'all'); } catch (e) {
    showToast('加载 MCP 市场失败: ' + e.message, 'error');
    return;
  }
  const modal = document.createElement('div');
  modal.className = 'modal-overlay active'; modal.id = 'mcpMarketModal';
  modal.innerHTML = `
    <div class="modal" style="min-width:640px;max-width:720px;">
      <div class="modal-header"><h3>🛒 MCP 市场</h3><button class="modal-close" onclick="mcpMarketClose()">×</button></div>
      <div class="modal-body">
        <p style="font-size:12px;color:var(--text-dim);margin-bottom:10px;">内置市场共 ${data.stats.total || 0} 条（官方 ${data.stats.official || 0} / 社区 ${data.stats.community || 0}）。点击条目自动填入添加表单。</p>
        <input class="input" id="mcpMarketSearch" placeholder="搜索 MCP 服务…" oninput="mcpMarketFilter()" style="margin-bottom:10px;">
        <div style="display:flex;gap:6px;margin-bottom:10px;flex-wrap:wrap;">
          <button class="btn btn-xs btn-primary" onclick="mcpMarketFilter('all')">全部</button>
          <button class="btn btn-xs" onclick="mcpMarketFilter('official')">官方</button>
          <button class="btn btn-xs" onclick="mcpMarketFilter('community')">社区</button>
        </div>
        <div id="mcpMarketList" style="max-height:340px;overflow-y:auto;"></div>
      </div>
      <div class="modal-footer">
        <button class="btn btn-secondary" onclick="mcpMarketClose()">取消</button>
      </div>
    </div>
  `;
  document.body.appendChild(modal);
  window.__mcpMarketAll = data.results || [];
  mcpMarketFilter('all');
}

function mcpMarketClose() {
  const el = document.getElementById('mcpMarketModal');
  if (el) el.remove();
}

function mcpMarketFilter(cat) {
  const all = window.__mcpMarketAll || [];
  const q = (document.getElementById('mcpMarketSearch')?.value || '').trim().toLowerCase();
  const list = document.getElementById('mcpMarketList');
  if (!list) return;
  let items = all;
  if (cat && cat !== 'all') items = items.filter(i => i.category === cat);
  if (q) items = items.filter(i => (i.name || '').toLowerCase().includes(q) || (i.id || '').toLowerCase().includes(q) || (i.description || '').toLowerCase().includes(q));
  if (items.length === 0) { list.innerHTML = '<p style="color:var(--text-dim);font-size:13px;padding:12px;">无匹配条目</p>'; return; }
  list.innerHTML = items.map(i => `
    <div style="display:flex;justify-content:space-between;align-items:center;padding:8px 10px;border:1px solid var(--border);border-radius:8px;margin-bottom:6px;cursor:pointer;" onclick="mcpFillFromMarket('${escapeAttr(i.id)}')" title="点击填入添加表单">
      <div style="min-width:0;">
        <div style="font-weight:600;font-size:13px;">${escapeHtml(i.name)} <span class="badge ${i.category === 'official' ? 'badge-blue' : 'badge-green'}">${i.category === 'official' ? '官方' : '社区'}</span></div>
        <div style="font-size:11px;color:var(--text-dim);margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(i.description || '')}</div>
      </div>
      <span style="font-size:11px;color:var(--accent);flex-shrink:0;margin-left:8px;">${i.transport === 'stdio' ? escapeHtml(i.command + ' ' + (i.args || []).slice(0, 2).join(' ')) : escapeHtml(i.url || '')}</span>
    </div>
  `).join('');
}

function mcpFillFromMarket(id) {
  const item = (window.__mcpMarketAll || []).find(i => i.id === id);
  if (!item) { showToast('未找到该市场条目', 'error'); return; }
  mcpMarketClose();
  const nameEl = document.getElementById('mcpName');
  if (nameEl) nameEl.value = item.id;
  const transport = item.transport || 'stdio';
  const radio = document.querySelector('input[name="mcpTransport"][value="' + transport + '"]');
  if (radio) { radio.checked = true; mcpToggleTransport(); }
  if (transport === 'stdio') {
    const cmd = document.getElementById('mcpCommand'); if (cmd) cmd.value = item.command || 'npx';
    const args = document.getElementById('mcpArgs'); if (args) args.value = (item.args || []).join(', ');
  } else {
    const url = document.getElementById('mcpUrl'); if (url) url.value = item.url || '';
  }
  showToast('已从市场填入: ' + item.name + '，检查后点保存', 'success');
}

async function mcpSave() {
  try {
    const transport = document.querySelector('input[name="mcpTransport"]:checked').value;
    const serverName = document.getElementById('mcpName').value.trim();
    if (!serverName) { showToast('服务端名称不能为空', 'error'); return; }

    const config = { transport, serverName };

    if (transport === 'stdio') {
      const command = document.getElementById('mcpCommand').value.trim();
      if (!command) { showToast('命令不能为空', 'error'); return; }
      config.command = command;
      config.args = (document.getElementById('mcpArgs').value || '').split(',').map(s => s.trim()).filter(Boolean);
      config.env = {};
      (document.getElementById('mcpEnv').value || '').split(';').forEach(pair => {
        const idx = pair.indexOf('=');
        if (idx > 0) config.env[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
      });
    } else {
      const url = document.getElementById('mcpUrl').value.trim();
      if (!url) { showToast('URL 不能为空', 'error'); return; }
      config.url = url;
      config.headers = {};
      (document.getElementById('mcpHeaders').value || '').split(';').forEach(pair => {
        const idx = pair.indexOf('=');
        if (idx > 0) config.headers[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
      });
    }

    const result = await window.dshManager.mcpAdd(config);
    showToast(`MCP 服务端 ${result.serverName} 已保存，重启 DSH 后生效`, 'success', 6000, {
      actionLabel: '🔄 重启 DSH',
      action: () => {
        window.dshManager.restartDSH().then(() => showToast('重启成功，MCP 配置已加载', 'success'))
          .catch(err => showToast('重启失败: ' + err.message, 'error'));
      }
    });
    mcpDialogClose();
    mcpRenderList();
  } catch (err) {
    showToast('保存失败: ' + err.message, 'error');
  }
}

async function mcpRemove(serverName) {
  if (!(await showConfirm('删除 MCP 服务端', `确定要删除 MCP 服务端 "${serverName}" 吗？`, { confirmText: '删除', confirmVariant: 'danger' }))) return;
  try {
    await window.dshManager.mcpRemove(serverName, 'web');
    showToast(`MCP 服务端 ${serverName} 已删除，重启 DSH 后生效`, 'success', 6000, {
      actionLabel: '🔄 重启 DSH',
      action: () => {
        window.dshManager.restartDSH().then(() => showToast('重启成功，MCP 配置已生效', 'success'))
          .catch(err => showToast('重启失败: ' + err.message, 'error'));
      }
    });
    mcpRenderList();
  } catch (err) {
    showToast('删除失败: ' + err.message, 'error');
  }
}

// ====== 关于页面 ======
async function renderAboutPage() {
  const el = document.getElementById('aboutContent');
  if (!el) return;

  let version = '0.1.0';
  try { version = await window.dshManager.getAppVersion(); } catch (e) { console.warn('[dsh-manager] ignored error:', e?.message || e); }

  // 获取系统信息
  let nodeVer = '-', plat = '-', arch = '-';
  try {
    const info = state.dshInfo || {};
    nodeVer = info.nodeVersion || '-';
    plat = info.platform || '-';
    arch = info.arch || '-';
  } catch (e) { console.warn('[dsh-manager] ignored error:', e?.message || e); }

  el.innerHTML = `
    <div style="width:100%;max-width:960px;margin:0 auto;padding:0 8px 24px;">
      <!-- Hero 区 -->
      <div style="text-align:center;padding:40px 16px 28px;">
        <div style="display:flex;flex-direction:column;align-items:center;gap:16px;">
          <img src="assets/images/logo-large.png" alt="DSH Manager" style="width:88px;height:88px;border-radius:20px;box-shadow:0 4px 24px rgba(0,0,0,0.15);">
          <div>
            <h2 style="font-size:28px;font-weight:800;margin:0 0 4px;letter-spacing:-0.5px;">DSH Manager</h2>
            <p style="margin:0;color:var(--text-muted);font-size:14px;line-height:1.5;">DeepSeek Harness 安装、管理与插件一体化工具</p>
          </div>
        </div>
        <div style="margin-top:16px;display:flex;justify-content:center;gap:8px;flex-wrap:wrap;">
          <span class="badge badge-blue">v${version}</span>
          <span class="badge badge-gray">${plat} ${arch}</span>
          <span class="badge badge-gray">Node ${nodeVer}</span>
        </div>
      </div>

      <!-- 功能亮点（自适应网格） -->
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px;margin-bottom:24px;">
        <div class="card" style="margin:0;padding:16px;">
          <div style="display:flex;align-items:flex-start;gap:10px;">
            <span style="font-size:20px;line-height:1.4;">🚀</span>
            <div><div style="font-weight:600;font-size:13px;margin-bottom:2px;">一键安装 DSH</div><div style="font-size:11px;color:var(--text-muted);">npm / pnpm / corepack 自动降级，镜像源加速</div></div>
          </div>
        </div>
        <div class="card" style="margin:0;padding:16px;">
          <div style="display:flex;align-items:flex-start;gap:10px;">
            <span style="font-size:20px;line-height:1.4;">🔌</span>
            <div><div style="font-weight:600;font-size:13px;margin-bottom:2px;">插件市场</div><div style="font-size:11px;color:var(--text-muted);">浏览、搜索与一键安装 DSH 社区插件</div></div>
          </div>
        </div>
        <div class="card" style="margin:0;padding:16px;">
          <div style="display:flex;align-items:flex-start;gap:10px;">
            <span style="font-size:20px;line-height:1.4;">📋</span>
            <div><div style="font-weight:600;font-size:13px;margin-bottom:2px;">版本管理</div><div style="font-size:11px;color:var(--text-muted);">查看历史版本、切换与回滚 DSH</div></div>
          </div>
        </div>
        <div class="card" style="margin:0;padding:16px;">
          <div style="display:flex;align-items:flex-start;gap:10px;">
            <span style="font-size:20px;line-height:1.4;">🌐</span>
            <div><div style="font-weight:600;font-size:13px;margin-bottom:2px;">代理加速</div><div style="font-size:11px;color:var(--text-muted);">内置 gh-proxy.com 加速，自动切换最快源</div></div>
          </div>
        </div>
      </div>

      <!-- 操作按钮 -->
      <div style="display:flex;justify-content:center;gap:8px;flex-wrap:wrap;margin-bottom:24px;">
        <a class="btn btn-secondary" href="javascript:void(0)" onclick="window.dshManager.openExternal('https://github.com/linhut/dsh-manager')" style="font-size:12px;">GitHub</a>
        <a class="btn btn-secondary" href="javascript:void(0)" onclick="window.dshManager.openExternal('https://discord.gg/4qT7TPdft')" style="font-size:12px;">Discord</a>
        <a class="btn btn-secondary" href="javascript:void(0)" onclick="window.dshManager.openExternal('https://github.com/linhut/dsh-manager/issues')" style="font-size:12px;">反馈问题</a>
        <button class="btn btn-sm btn-primary" onclick="checkAppUpdateUI()">🔄 检查更新</button>
        <button class="btn btn-sm btn-ghost" onclick="toggleDebugPanel()">🐛 调试面板</button>
      </div>

      <!-- 底部信息 -->
      <div style="text-align:center;color:var(--text-dim);font-size:12px;line-height:2;padding-bottom:12px;">
        <p style="margin:0;">MIT License</p>
        <p style="margin:0;">由 Jose AI 编写 · <a href="javascript:void(0)" onclick="window.dshManager.openExternal('https://www.linhut.cn')" style="color:var(--primary-light);">www.linhut.cn</a> 出品</p>
        <p style="margin:0;">Made with ❤️ for the DSH community</p>
      </div>
    </div>
  `;
}

// ====== 总提示词管理页面 ======
async function renderPromptsPage() {
  const el = document.getElementById('promptsContent');
  if (!el) return;
  try {
    const [prompts, stats] = await Promise.all([
      window.dshManager.promptList({}),
      window.dshManager.promptStats(),
    ]);
    const isEnabled = (p) => p.enabled !== false;
    const enabledCount = prompts.filter(isEnabled).length;
    const disabledCount = prompts.length - enabledCount;
    
    // 搜索和分类过滤状态
    const searchQuery = (document.getElementById('promptSearch')?.value || '').trim().toLowerCase();
    const activeCategory = state.promptCategory || 'all';
    
    // 过滤
    let filtered = prompts;
    if (searchQuery) {
      filtered = filtered.filter(p => 
        (p.content || '').toLowerCase().includes(searchQuery) ||
        (p.description || '').toLowerCase().includes(searchQuery)
      );
    }
    if (activeCategory !== 'all') {
      filtered = filtered.filter(p => p.category === activeCategory);
    }
    
    // 按分类分组
    const byCategory = {};
    for (const p of filtered) {
      const cat = p.category || 'general';
      if (!byCategory[cat]) byCategory[cat] = [];
      byCategory[cat].push(p);
    }
    const catOrder = ['general', 'behavior', 'reporting', 'workflow', 'custom'];
    const sortedCats = Object.keys(byCategory).sort((a, b) => {
      const ia = catOrder.indexOf(a);
      const ib = catOrder.indexOf(b);
      return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    });
    
    const Q = String.fromCharCode(39);
    
    // 分类按钮
    const categories = stats && stats.categories ? Object.keys(stats.categories) : [];
    const allCats = [...new Set(['all', ...catOrder.filter(c => categories.includes(c) || categories.length === 0), ...categories.filter(c => !catOrder.includes(c))])];
    const categoryButtons = allCats.map(cat => {
      const catLabel = cat === 'all' ? '全部' : ({general: '通用', behavior: '行为规范', reporting: '报告要求', workflow: '工作流程', custom: '自定义'}[cat] || cat);
      return '<button class="btn btn-sm ' + (activeCategory === cat ? 'btn-primary' : 'btn-secondary') + '" onclick="filterPromptCategory(' + Q + cat + Q + ')">' + escapeHtml(catLabel) + '</button>';
    }).join('');
    
    // 分组渲染
    const itemsHtml = filtered.length === 0
      ? '<div class="empty-state" style="padding:40px;"><div class="empty-state-icon">📋</div><div class="empty-state-title">' + (searchQuery ? '未找到匹配的提示词' : '暂无提示词') + '</div><div class="empty-state-desc">' + (searchQuery ? '请更换关键词搜索' : '点击"添加提示词"创建') + '</div></div>'
      : sortedCats.map(cat => {
          const catItems = byCategory[cat];
          const catLabel = {general: '通用', behavior: '行为规范', reporting: '报告要求', workflow: '工作流程', custom: '自定义'}[cat] || cat;
          const catKey = 'promptCat_' + cat;
          const collapsed = state[catKey] === true;
          return '<div style="margin-bottom:12px;">' +
            '<div class="setting-section" style="cursor:pointer;margin:0 0 8px;" onclick="togglePromptCategory(' + Q + cat + Q + ')">' +
            '<span style="font-size:10px;margin-right:4px;">' + (collapsed ? '▶' : '▼') + '</span>' +
            '<span class="setting-section-title">' + escapeHtml(catLabel) + '（' + catItems.length + '）</span>' +
            '</div>' +
            (collapsed ? '' : catItems.map(p => {
              return '<div class="card" style="margin-bottom:6px;border-left:3px solid ' + (isEnabled(p) ? 'var(--success)' : 'var(--border)') + ';">' +
                '<div class="card-body" style="display:flex;align-items:flex-start;gap:12px;padding:10px 12px;">' +
                '<div style="flex:1;min-width:0;">' +
                '<div style="font-size:13px;line-height:1.5;white-space:pre-wrap;word-break:break-word;">' + escapeHtml(p.content) + '</div>' +
                (p.description ? '<div style="font-size:11px;color:var(--text-dim);margin-top:4px;">' + escapeHtml(p.description) + '</div>' : '') +
                '<div style="display:flex;gap:6px;margin-top:4px;flex-wrap:wrap;">' +
                '<span class="badge ' + (isEnabled(p) ? 'badge-green' : 'badge-gray') + '">' + (isEnabled(p) ? '启用' : '禁用') + '</span>' +
                '</div>' +
                '</div>' +
                '<div style="display:flex;gap:4px;flex-shrink:0;align-items:flex-start;">' +
                '<button class="btn btn-xs btn-ghost" onclick="togglePrompt(' + Q + escapeAttr(p.id) + Q + ', ' + !isEnabled(p) + ')" title="' + (isEnabled(p) ? '禁用' : '启用') + '">' + (isEnabled(p) ? '⏸' : '▶️') + '</button>' +
                '<button class="btn btn-xs btn-ghost" onclick="editPrompt(' + Q + escapeAttr(p.id) + Q + ')">✏️</button>' +
                '<button class="btn btn-xs btn-ghost" style="color:var(--error);" onclick="deletePrompt(' + Q + escapeAttr(p.id) + Q + ')">🗑️</button>' +
                '</div>' +
                '</div></div>';
            }).join(''))
            + '</div>';
        }).join('');
    
    el.innerHTML = '<div style="margin-bottom:16px;display:flex;flex-direction:column;gap:10px;">' +
      // 第一行：操作按钮 + 搜索
      '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">' +
      '<button class="btn btn-primary" onclick="showAddPromptDialog()">＋ 添加提示词</button>' +
      '<button class="btn btn-secondary" onclick="renderPromptsPage()">🔄 刷新</button>' +
      '<span style="font-size:12px;color:var(--text-dim);">共 ' + prompts.length + ' 条（启用 ' + enabledCount + '，禁用 ' + disabledCount + '）</span>' +
      '<span style="flex:1;"></span>' +
      '<div class="search-box" style="max-width:260px;">' +
      '<svg class="search-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.35-4.35"/></svg>' +
      '<input type="text" id="promptSearch" placeholder="搜索提示词..." value="' + escapeAttr(searchQuery) + '" oninput="debouncedPromptSearch(this.value)" style="padding-left:30px;font-size:12px;">' +
      '</div>' +
      '</div>' +
      // 第二行：分类过滤 + 批量操作
      '<div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">' +
      '<span style="font-size:11px;color:var(--text-dim);">分类:</span>' +
      categoryButtons +
      '<span style="flex:1;"></span>' +
      '<button class="btn btn-xs btn-ghost" onclick="batchTogglePrompts(true)" title="启用所有提示词">✅ 全部启用</button>' +
      '<button class="btn btn-xs btn-ghost" onclick="batchTogglePrompts(false)" title="禁用所有提示词">⏸ 全部禁用</button>' +
      (disabledCount > 0 ? '<button class="btn btn-xs btn-ghost" style="color:var(--error);" onclick="batchDeleteDisabled()" title="删除所有禁用的提示词">🗑️ 删除已禁用</button>' : '') +
      '</div>' +
      '</div>' +
      // 渲染输出预览
      '<div style="margin-bottom:16px;"><div class="card" style="border-color:var(--primary);"><div class="card-body" style="padding:12px;font-size:12px;color:var(--text-secondary);line-height:1.6;">' +
      '渲染输出（启用中的提示词将注入 Agent 上下文）：<br><code style="display:block;padding:8px;margin-top:4px;background:var(--bg-secondary);border-radius:4px;white-space:pre-wrap;font-size:11px;">' +
      escapeHtml(prompts.filter(isEnabled).map(p => p.content).join('\n')) +
      '</code></div></div></div>' +
      '<div id="promptItems">' + itemsHtml + '</div>';
  } catch (e) {
    el.innerHTML = '<div class="card" style="border-color:var(--error);"><div class="card-body"><p style="color:var(--error);">加载失败: ' + escapeHtml(e.message) + '</p><button class="btn btn-sm btn-ghost" onclick="renderPromptsPage()">重试</button></div></div>';
  }
}

async function showAddPromptDialog() {
  const modal = document.createElement('div');
  modal.className = 'modal-overlay active';
  modal.innerHTML = '<div class="modal" style="min-width:500px;">' +
    '<h3 class="modal-title">添加提示词</h3>' +
    '<div class="modal-body">' +
    '<div style="margin-bottom:12px;">' +
    '<label style="display:block;font-size:12px;color:var(--text-secondary);margin-bottom:4px;">提示词内容 *</label>' +
    '<textarea class="input" id="newPromptContent" rows="4" placeholder="例如：所做的操作要有结果报告" style="width:100%;resize:vertical;"></textarea>' +
    '</div>' +
    '<div style="margin-bottom:12px;">' +
    '<label style="display:block;font-size:12px;color:var(--text-secondary);margin-bottom:4px;">描述（可选）</label>' +
    '<input class="input" id="newPromptDesc" placeholder="简短描述此提示词的作用" style="width:100%;">' +
    '</div>' +
    '<div style="margin-bottom:12px;">' +
    '<label style="display:block;font-size:12px;color:var(--text-secondary);margin-bottom:4px;">分类</label>' +
    '<select class="input" id="newPromptCategory" style="width:100%;">' +
    '<option value="general">通用</option>' +
    '<option value="behavior">行为规范</option>' +
    '<option value="reporting">报告要求</option>' +
    '<option value="workflow">工作流程</option>' +
    '<option value="custom">自定义</option>' +
    '</select>' +
    '</div>' +
    '<div style="margin-bottom:12px;">' +
    '<label><input type="checkbox" id="newPromptEnabled" checked> 创建后即启用</label>' +
    '</div>' +
    '</div>' +
    '<div class="modal-footer">' +
    '<button class="btn btn-secondary" onclick="this.closest(\'.modal-overlay\').remove()">取消</button>' +
    '<button class="btn btn-primary" onclick="createPrompt()">创建</button>' +
    '</div></div>';
  document.body.appendChild(modal);
}
async function createPrompt() {
  const content = document.getElementById('newPromptContent');
  const desc = document.getElementById('newPromptDesc');
  const cat = document.getElementById('newPromptCategory');
  const enabled = document.getElementById('newPromptEnabled');
  if (!content || !content.value.trim()) { showToast('提示词内容不能为空', 'error'); return; }
  try {
    await window.dshManager.promptCreate({
      content: content.value.trim(),
      description: desc ? desc.value.trim() : '',
      category: cat ? cat.value : 'general',
      enabled: enabled ? enabled.checked : true,
    });
    showToast('提示词已创建', 'success');
    document.querySelector('.modal-overlay')?.remove();
    renderPromptsPage();
  } catch (e) { showToast('创建失败: ' + e.message, 'error'); }
}
async function togglePrompt(id, enabled) {
  try {
    await window.dshManager.promptToggle(id, enabled);
    showToast(enabled ? '已启用' : '已禁用', 'success');
    renderPromptsPage();
  } catch (e) { showToast('操作失败: ' + e.message, 'error'); }
}
async function deletePrompt(id) {
  if (!(await showConfirm('删除提示词', '确定删除此提示词？', { confirmText: '删除', confirmVariant: 'danger' }))) return;
  try {
    await window.dshManager.promptDelete(id);
    showToast('已删除', 'success');
    renderPromptsPage();
  } catch (e) { showToast('删除失败: ' + e.message, 'error'); }
}
async function editPrompt(id) {
  try {
    const prompt = await window.dshManager.promptGet(id);
    if (!prompt) { showToast('提示词不存在', 'error'); return; }
    const modal = document.createElement('div');
    modal.className = 'modal-overlay active';
    modal.innerHTML = '<div class="modal" style="min-width:500px;">' +
      '<h3 class="modal-title">编辑提示词</h3>' +
      '<div class="modal-body">' +
      '<div style="margin-bottom:12px;">' +
      '<label style="display:block;font-size:12px;color:var(--text-secondary);margin-bottom:4px;">提示词内容 *</label>' +
      '<textarea class="input" id="editPromptContent" rows="4" style="width:100%;resize:vertical;">' + escapeHtml(prompt.content) + '</textarea>' +
      '</div>' +
      '<div style="margin-bottom:12px;">' +
      '<label style="display:block;font-size:12px;color:var(--text-secondary);margin-bottom:4px;">描述</label>' +
      '<input class="input" id="editPromptDesc" value="' + escapeAttr(prompt.description || '') + '" style="width:100%;">' +
      '</div>' +
      '<div style="margin-bottom:12px;">' +
      '<label style="display:block;font-size:12px;color:var(--text-secondary);margin-bottom:4px;">分类</label>' +
      '<select class="input" id="editPromptCategory" style="width:100%;">' +
      '<option value="general"' + (prompt.category === 'general' ? ' selected' : '') + '>通用</option>' +
      '<option value="behavior"' + (prompt.category === 'behavior' ? ' selected' : '') + '>行为规范</option>' +
      '<option value="reporting"' + (prompt.category === 'reporting' ? ' selected' : '') + '>报告要求</option>' +
      '<option value="workflow"' + (prompt.category === 'workflow' ? ' selected' : '') + '>工作流程</option>' +
      '<option value="custom"' + (prompt.category === 'custom' ? ' selected' : '') + '>自定义</option>' +
      '</select>' +
      '</div>' +
      '</div>' +
      '<div class="modal-footer">' +
      '<button class="btn btn-secondary" onclick="this.closest(\'.modal-overlay\').remove()">取消</button>' +
      '<button class="btn btn-primary" onclick="updatePrompt(\'' + escapeAttr(id) + '\')">保存</button>' +
      '</div></div>';
    document.body.appendChild(modal);
  } catch (e) { showToast('加载失败: ' + e.message, 'error'); }
}
async function updatePrompt(id) {
  const content = document.getElementById('editPromptContent');
  const desc = document.getElementById('editPromptDesc');
  const cat = document.getElementById('editPromptCategory');
  if (!content || !content.value.trim()) { showToast('提示词内容不能为空', 'error'); return; }
  try {
    await window.dshManager.promptUpdate(id, {
      content: content.value.trim(),
      description: desc ? desc.value.trim() : '',
      category: cat ? cat.value : 'general',
    });
    showToast('已保存', 'success');
    document.querySelector('.modal-overlay')?.remove();
    renderPromptsPage();
  } catch (e) { showToast('保存失败: ' + e.message, 'error'); }
}


// ====== 提示词搜索去抖 ======
let _promptSearchTimer = null;
function debouncedPromptSearch(value) {
  if (_promptSearchTimer) clearTimeout(_promptSearchTimer);
  _promptSearchTimer = setTimeout(() => renderPromptsPage(), 300);
}

// ====== 提示词分类过滤 ======
function filterPromptCategory(category) {
  state.promptCategory = category;
  renderPromptsPage();
}

// ====== 切换提示词分类折叠 ======
function togglePromptCategory(cat) {
  const key = 'promptCat_' + cat;
  state[key] = !state[key];
  renderPromptsPage();
}

// ====== 批量操作：全部启用/禁用 ======
async function batchTogglePrompts(enabled) {
  try {
    const prompts = await window.dshManager.promptList({});
    const target = prompts.filter(p => (p.enabled !== false) !== enabled);
    if (target.length === 0) {
      showToast('没有需要' + (enabled ? '启用' : '禁用') + '的提示词', 'info');
      return;
    }
    const label = enabled ? '启用' : '禁用';
    if (!(await showConfirm('批量' + label, '确定' + label + ' ' + target.length + ' 个提示词吗？', { confirmText: label, confirmVariant: 'primary' }))) return;
    showToast('正在' + label + '...', 'info');
    for (const p of target) {
      try {
        await window.dshManager.promptToggle(p.id, enabled);
      } catch (e) {
        console.warn('批量' + label + '失败:', p.id, e.message);
      }
    }
    showToast('已' + label + ' ' + target.length + ' 个提示词', 'success');
    renderPromptsPage();
  } catch (e) {
    showToast('批量操作失败: ' + e.message, 'error');
  }
}

// ====== 批量删除禁用提示词 ======
async function batchDeleteDisabled() {
  try {
    const prompts = await window.dshManager.promptList({ enabled: false });
    if (prompts.length === 0) {
      showToast('没有禁用的提示词', 'info');
      return;
    }
    if (!(await showConfirm('批量删除', '确定删除 ' + prompts.length + ' 个已禁用的提示词吗？此操作不可恢复。', { confirmText: '删除全部', confirmVariant: 'danger' }))) return;
    showToast('正在删除...', 'info');
    let deleted = 0;
    for (const p of prompts) {
      try {
        await window.dshManager.promptDelete(p.id);
        deleted++;
      } catch (e) {
        console.warn('批量删除失败:', p.id, e.message);
      }
    }
    showToast('已删除 ' + deleted + ' 个提示词', 'success');
    renderPromptsPage();
  } catch (e) {
    showToast('批量删除失败: ' + e.message, 'error');
  }
}

// ====== Toast 通知 ======
// showToast 已移到 modules/utils.js

// ====== 设置页面 - 辅助函数 ======

function renderSystemManagementTab() {
  const html = `
    <div class="card" style="margin-bottom:16px;">
      <div class="card-header">
        <span class="card-title">🔌 MCP 服务端</span>
        <button class="btn btn-sm btn-primary" onclick="mcpAddDialog()">＋ 添加服务端</button>
      </div>
      <div class="card-body">
        <div class="restart-hint">
          <span class="restart-hint-icon">💡</span>
          <span>添加 / 修改 / 删除 MCP 服务端后，需<span class="restart-hint-strong">重启 DSH</span> 才会在会话中生效（新会话同样需要）。</span>
        </div>
        <div id="mcpServerList">
          <p style="color:var(--text-dim);">正在加载...</p>
        </div>
      </div>
      <div style="margin-top:12px;padding:0 16px 12px;">
        <p style="font-size:12px;color:var(--text-dim);line-height:1.7;">
          MCP (Model Context Protocol) 让 DSH Agent 可以连接外部工具和数据源。
          配置保存在 <code>~/.dsh/profiles/web/cordis.patch.yml</code>。
        </p>
      </div>
    </div>
    <div class="card" style="margin-bottom:16px;">
      <div class="card-header">
        <span class="card-title">📂 Profile 管理</span>
      </div>
      <div class="card-body" id="profileList">
        <p style="color:var(--text-dim);">正在加载...</p>
      </div>
    </div>
    <div class="card" style="margin-bottom:16px;">
      <div class="card-header">
        <span class="card-title">🗂️ 数据管理</span>
      </div>
      <div class="card-body" id="dataManagement">
        <p style="color:var(--text-dim);">正在加载...</p>
      </div>
    </div>
    <div class="card" style="margin-bottom:16px;">
      <div class="card-header">
        <span class="card-title">📋 配置备份</span>
        <span style="display:flex;gap:8px;">
          <button class="btn btn-sm" onclick="validateConfigNow()">✅ 校验配置</button>
          <button class="btn btn-sm btn-primary" onclick="createConfigBackupNow()">💾 创建备份</button>
        </span>
      </div>
      <div class="card-body" id="configBackupList">
        <p style="color:var(--text-dim);">正在加载...</p>
      </div>
    </div>
  `;
  setTimeout(() => {
    mcpRenderList();
    renderProfiles();
    renderDataManagement();
    renderConfigBackups();
  }, 50);
  return html;
}

function openSettingsTab(tab) {
  const el = document.getElementById('settingsContent');
  if (!el) return;
  el.querySelectorAll('.btn').forEach(b => {
    b.classList.remove('btn-primary', 'settings-tab-active');
    b.classList.add('btn-secondary');
  });
  const tabEl = document.getElementById('settingsTabs');
  if (!tabEl) return;

  switch (tab) {
    case 'manager':
      Promise.all([
        window.dshManager.getConfig('manager.auto-start-dsh'),
        window.dshManager.getConfig('manager.check-updates'),
        window.dshManager.getReplyLanguage(),
        window.dshManager.getConfig('manager.runtime'),
        window.dshManager.getConfig('manager.a2a-sync')
      ]).then(([autoStart, checkUpdates, replyLang, runtime, a2aPref]) => {
        if (a2aPref && typeof a2aPref === 'object') __a2aPrefs = Object.assign({}, __a2aPrefs, a2aPref);
        tabEl.innerHTML = renderSettingsManagerTab(autoStart !== false, checkUpdates !== false, replyLang || 'default', runtime || {});
      }).catch(() => {
        tabEl.innerHTML = renderSettingsManagerTab(true, true, 'default', {});
      });
      break;
    case 'llm':
      tabEl.innerHTML = '<div class="card"><div class="card-header"><span class="card-title">🤖 LLM 提供商</span></div><div class="card-body" style="padding:16px;font-size:13px;">LLM 提供商管理已合并到 <strong>模型配置</strong> 页面（左侧导航「🔀 模型配置」）。<div style="margin-top:12px;"><button class="btn btn-primary" onclick="switchPage(\'modelconfig\')">→ 前往模型配置页</button></div></div></div>';
      break;
    case 'yaml':
      renderYAMLEditorTab().then(html => { tabEl.innerHTML = html; });
      break;
    case 'presets':
      renderPresetsTab().then(html => { tabEl.innerHTML = html; });
      break;
    case 'bundled':
      renderBundledContentTab().then(html => { tabEl.innerHTML = html; });
      break;
    case 'computeruse':
      renderComputerUseTab().then(html => { tabEl.innerHTML = html; });
      break;
    case 'system':
      tabEl.innerHTML = renderSystemManagementTab();
      break;
  }

  el.querySelectorAll('[onclick*="' + tab + '"]').forEach(b => {
    b.classList.remove('btn-secondary');
    b.classList.add('btn-primary', 'settings-tab-active');
  });
}

function renderSettingsManagerTab(autoStart, checkUpdates, replyLang = 'default', runtime = {}) {
  const theme = localStorage.getItem('dshm-theme') || 'system';
  const rtNode = runtime?.node || 'auto';
  const rtLowMem = runtime?.lowMemory !== false;
  const rtMaxOld = Number(runtime?.maxOldSpace) || 512;
  const rtPort = Number(runtime?.port) || 3080;
  return `
    <div class="card">
      <div class="card-header">
        <span class="card-title">⚙️ Manager 设置</span>
      </div>
      <div class="card-body settings-body">
        <div class="setting-section">通用</div>
        <div class="setting-item">
          <div class="setting-icon">🚀</div>
          <div class="setting-info">
            <strong>自动打开 DSH 控制台</strong>
            <p class="setting-desc">启动时自动加载 DSH Web 界面</p>
          </div>
          <label class="toggle">
            <input type="checkbox" ${autoStart ? 'checked' : ''} onchange="setManagerSetting('manager.auto-start-dsh', this.checked)">
            <span class="toggle-slider"></span>
          </label>
        </div>
        <div class="setting-item">
          <div class="setting-icon">🔄</div>
          <div class="setting-info">
            <strong>启动时检查更新</strong>
            <p class="setting-desc">启动时静默检查 DSH 新版本</p>
          </div>
          <label class="toggle">
            <input type="checkbox" ${checkUpdates ? 'checked' : ''} onchange="setManagerSetting('manager.check-updates', this.checked)">
            <span class="toggle-slider"></span>
          </label>
        </div>
        <div class="setting-section">🔗 Agent2API 网关路由</div>
        <div class="setting-item">
          <div class="setting-icon">📡</div>
          <div class="setting-info">
            <strong>打开模型配置页时自动读取本机路由</strong>
            <p class="setting-desc">从本机网关只读拉取已设路由模型、路由策略与账号顺序，供对照与一键同步；不写任何配置文件</p>
          </div>
          <label class="toggle">
            <input type="checkbox" id="setA2aAutoLoad" ${__a2aPrefs.autoLoad !== false ? 'checked' : ''} onchange="a2aSavePrefsFromSettings()">
            <span class="toggle-slider"></span>
          </label>
        </div>
        <div class="setting-item">
          <div class="setting-icon">🎯</div>
          <div class="setting-info">
            <strong>同步范围包含未设路由的模型</strong>
            <p class="setting-desc">默认只同步网关已绑定路由的模型；开启后连目录内未设路由的模型一并写入本地，可能引入不可用模型</p>
          </div>
          <label class="toggle">
            <input type="checkbox" id="setA2aIncludeUnrouted" ${__a2aPrefs.includeUnrouted === true ? 'checked' : ''} onchange="a2aSavePrefsFromSettings()">
            <span class="toggle-slider"></span>
          </label>
        </div>

        <div class="setting-section">界面</div>
        <div class="setting-item">
          <div class="setting-icon">💬</div>
          <div class="setting-info">
            <strong>回复语言</strong>
            <p class="setting-desc">DSH 回复与思考的语言，重启或新开会话后生效</p>
          </div>
          <select class="setting-select" onchange="setReplyLanguage(this.value)">
            <option value="zh-CN" ${replyLang === 'zh-CN' ? 'selected' : ''}>简体中文</option>
            <option value="en" ${replyLang === 'en' ? 'selected' : ''}>English</option>
            <option value="default" ${replyLang === 'default' ? 'selected' : ''}>跟随默认</option>
          </select>
        </div>
        <div class="setting-item">
          <div class="setting-icon">🎨</div>
          <div class="setting-info">
            <strong>主题选择</strong>
            <p class="setting-desc">界面明暗主题</p>
          </div>
          <div class="theme-selector">
            <button class="btn btn-sm theme-option ${theme === 'system' ? 'theme-option-active' : ''}" data-theme-choice="system" onclick="selectThemeOption('system')">🌓 跟随系统</button>
            <button class="btn btn-sm theme-option ${theme === 'light' ? 'theme-option-active' : ''}" data-theme-choice="light" onclick="selectThemeOption('light')">☀️ 浅色</button>
            <button class="btn btn-sm theme-option ${theme === 'dark' ? 'theme-option-active' : ''}" data-theme-choice="dark" onclick="selectThemeOption('dark')">🌙 深色</button>
          </div>
        </div>
      </div>
    </div>
    <div class="card" style="margin-top:16px;">
      <div class="card-header">
        <span class="card-title">🚀 运行配置（低配置优化）</span>
      </div>
      <div class="card-body settings-body">
        <div class="setting-section">运行环境</div>
        <div class="setting-item">
          <div class="setting-icon">🖥️</div>
          <div class="setting-info">
            <strong>Node 运行时选择</strong>
            <p class="setting-desc">自动=优先便携版；低配机推荐「便携版」</p>
          </div>
          <select class="setting-select" onchange="setRuntimeConfig('node', this.value)">
            <option value="auto" ${rtNode === 'auto' ? 'selected' : ''}>自动（推荐）</option>
            <option value="portable" ${rtNode === 'portable' ? 'selected' : ''}>便携版</option>
            <option value="system" ${rtNode === 'system' ? 'selected' : ''}>系统版</option>
          </select>
        </div>
        <div class="setting-item">
          <div class="setting-icon">💾</div>
          <div class="setting-info">
            <strong>低资源模式</strong>
            <p class="setting-desc">注入内存上限，减少低配机内存压力</p>
          </div>
          <label class="toggle">
            <input type="checkbox" ${rtLowMem ? 'checked' : ''} onchange="setRuntimeConfig('lowMemory', this.checked)">
            <span class="toggle-slider"></span>
          </label>
        </div>
        <div class="setting-item">
          <div class="setting-icon">📊</div>
          <div class="setting-info">
            <strong>内存上限 (MB)</strong>
            <p class="setting-desc">低资源模式下 DSH 最大堆内存，默认 512MB</p>
          </div>
          <input class="input setting-num-input" type="number" min="128" max="4096" step="64" value="${rtMaxOld}" onchange="setRuntimeConfig('maxOldSpace', Number(this.value))">
        </div>
        <div class="setting-section">网络与重试</div>
        <div class="setting-item">
          <div class="setting-icon">🌐</div>
          <div class="setting-info">
            <strong>DSH Web 端口</strong>
            <p class="setting-desc">DSH Web 界面端口，默认 3080</p>
          </div>
          <input class="input setting-num-input" type="number" min="1024" max="65535" value="${rtPort}" onchange="setRuntimeConfig('port', Number(this.value))">
        </div>
        <div class="setting-item">
          <div class="setting-icon">🔁</div>
          <div class="setting-info">
            <strong>对话重试次数</strong>
            <p class="setting-desc">Agent 对话失败重试上限，0=不重试，默认 3</p>
          </div>
          <input class="input setting-num-input setting-num-input-sm" type="number" min="0" max="20" step="1" value="${typeof runtime?.retryCount === 'number' ? runtime.retryCount : 3}" onchange="setRuntimeConfig('retryCount', Number(this.value))">
        </div>
      </div>
    </div>
  `;
}

// ====== 电脑控制（Computer Use，DSH 官方 experimental 能力） ======
let computerUseProgressBound = false;

async function renderComputerUseTab() {
  let state = null;
  let loadError = null;
  try { state = await window.dshManager.computerUseGetState('web'); } catch (e) { loadError = e; }
  if (loadError) {
    return '<div class="card"><div class="card-header"><span class="card-title">🖥️ 电脑控制</span></div><div class="card-body" style="padding:16px;font-size:13px;color:var(--error);">⚠️ 状态读取失败：' + escapeHtml(loadError.message || '未知错误') + '</div></div>';
  }
  bindComputerUseProgress();
  const status = state.status || 'not-installed';
  const enabled = !!state.enabled;
  const tag = state.tag || '0.1.6-alpha.1';
  const badgeMap = {
    'enabled': '<span style="color:var(--success);font-weight:600;">✅ 已启用</span>',
    'disabled': '<span style="color:var(--warning);font-weight:600;">⏸️ 已禁用</span>',
    'not-installed': '<span style="color:var(--text-dim);">— 未安装</span>',
    'partial': '<span style="color:var(--error);font-weight:600;">⚠️ 状态不完整</span>',
  };
  const pkgRows = (state.packages || []).map(p =>
    '<tr><td style="padding:4px 8px;font-size:12px;">' + escapeHtml(p.name) + '</td>' +
    '<td style="padding:4px 8px;font-size:12px;">' + (p.installed ? '<code>' + escapeHtml(p.version || '?') + '</code>' : '<span style="color:var(--text-dim);">未落盘</span>') + '</td>' +
    '<td style="padding:4px 8px;font-size:12px;">' + (p.mounted ? '✅ 已挂载' : (p.inBundles ? '<span style="color:var(--warning);">旧登记残留</span>' : '<span style="color:var(--text-dim);">未挂载</span>')) + '</td></tr>'
  ).join('');
  const controls = status === 'not-installed' ? `
    <div class="setting-item">
      <div class="setting-icon">🖥️</div>
      <div class="setting-info">
        <strong>一键安装电脑控制</strong>
        <p class="setting-desc">安装 DSH 官方 computer use 组件（pin ${escapeHtml(tag)}），安装后默认启用</p>
      </div>
      <button class="btn btn-primary" id="computerUseInstallBtn" onclick="computerUseInstall()">⬇️ 一键安装</button>
    </div>` : `
    <div class="setting-item">
      <div class="setting-icon">🔘</div>
      <div class="setting-info">
        <strong>启用电脑控制</strong>
        <p class="setting-desc">切换只改 profile 清单（bundles），不卸载依赖；重启 DSH 后生效</p>
      </div>
      <label class="toggle">
        <input type="checkbox" ${enabled ? 'checked' : ''} onchange="computerUseSetEnabled(this.checked)">
        <span class="toggle-slider"></span>
      </label>
    </div>
    <div class="setting-item">
      <div class="setting-icon">🗑️</div>
      <div class="setting-info">
        <strong>卸载电脑控制</strong>
        <p class="setting-desc">移除官方组件与依赖（node_modules 残留保留，避免误伤）</p>
      </div>
      <button class="btn btn-danger" onclick="computerUseUninstall()">🗑️ 卸载</button>
    </div>`;
  return `
    <div class="card">
      <div class="card-header">
        <span class="card-title">🖥️ 电脑控制（Computer Use）</span>
        <span style="font-size:12px;">${badgeMap[status] || ''}</span>
      </div>
      <div class="card-body settings-body">
        <div class="setting-section">组件状态</div>
        <div class="setting-item">
          <div class="setting-icon">🧩</div>
          <div class="setting-info">
            <strong>桌面驱动提供方</strong>
            <p class="setting-desc">cua-driver native（进程内驱动，平台二进制经 npm 自动分发）</p>
          </div>
          <code style="font-size:12px;">${escapeHtml(state.provider || 'cua-driver-native')}</code>
        </div>
        <div class="setting-item">
          <div class="setting-icon">📌</div>
          <div class="setting-info">
            <strong>固定版本（pin）</strong>
            <p class="setting-desc">experimental 包禁止静默漂移，升级由后续「更新」动作显式执行</p>
          </div>
          <code style="font-size:12px;">${escapeHtml(tag)}</code>
        </div>
        ${state.packages && state.packages.length ? `<table style="width:100%;border-collapse:collapse;margin-top:8px;">
          <tr style="text-align:left;"><th style="padding:4px 8px;font-size:12px;">组件包</th><th style="padding:4px 8px;font-size:12px;">磁盘版本</th><th style="padding:4px 8px;font-size:12px;">挂载状态</th></tr>
          ${pkgRows}
        </table>` : ''}
        ${state.warning ? '<p style="font-size:12px;color:var(--warning);margin-top:8px;">⚠️ ' + escapeHtml(state.warning) + '</p>' : ''}
        <div id="computerUseStatus" style="display:none;font-size:12px;color:var(--text-muted);margin-top:8px;font-weight:600;"></div>
        <div id="computerUseProgress" style="display:none;font-size:12px;color:var(--text-dim);margin-top:6px;max-height:140px;overflow-y:auto;line-height:1.7;font-family:Consolas,Menlo,monospace;white-space:pre-wrap;word-break:break-all;"></div>
        <div class="setting-section">操作</div>
        ${controls}
        <div class="setting-item">
          <div class="setting-icon">🔄</div>
          <div class="setting-info">
            <strong>重启 DSH</strong>
            <p class="setting-desc">安装/卸载/切换启用状态后，需重启 DSH 才会加载新组件层</p>
          </div>
          <button class="btn btn-secondary" onclick="computerUseRestartDSH()">🔄 重启 DSH</button>
        </div>
        <div class="setting-section">风险提示</div>
        <div style="background:var(--warning-bg);border:1px solid rgba(245,158,11,.3);border-radius:8px;padding:12px;font-size:12px;line-height:1.8;color:var(--text-muted);">
          <strong>⚠️ 实验性功能（experimental）</strong><br>
          启用后模型可<b>观察桌面截图并模拟鼠标/键盘操作</b>，仅授予可信模型使用<br>
          需要<b>支持图片输入的模型</b>路由（如 glm-5v-turbo / kimi-k3）才能收到截图<br>
          原生驱动在 DSH host 进程内运行，异常可能影响 DSH 会话（崩溃自愈机制会自动兜底）<br>
          多会话共享桌面时操作相互可见，请勿在敏感窗口启用
        </div>
      </div>
    </div>`;
}

/** 绑定安装/卸载进度事件（只绑一次），逐条追加明细，不覆盖历史 */
function bindComputerUseProgress() {
  if (computerUseProgressBound || !window.dshManager.onComputerUseProgress) return;
  computerUseProgressBound = true;
  window.dshManager.onComputerUseProgress((data) => {
    const el = document.getElementById('computerUseProgress');
    if (!el) return;
    el.style.display = 'block';
    const stageText = { install: '安装', verify: '校验', remove: '卸载', 'patch-mount': '挂载' }[data.stage] || data.stage;
    const line = '[' + new Date().toLocaleTimeString('zh-CN', { hour12: false }) + '] ' +
      (data.pkg ? stageText + ' ' + data.pkg : stageText);
    el.textContent = (el.textContent ? el.textContent + '\n' : '') + line;
    el.scrollTop = el.scrollHeight;
  });
}

/** 在电脑控制明细区追加一行（与进度事件同容器） */
function appendComputerUseLog(text, color) {
  const el = document.getElementById('computerUseProgress');
  if (!el) return;
  el.style.display = 'block';
  const line = '[' + new Date().toLocaleTimeString('zh-CN', { hour12: false }) + '] ' + text;
  const node = document.createElement('div');
  node.textContent = line;
  if (color) node.style.color = color;
  el.appendChild(node);
  el.scrollTop = el.scrollHeight;
}

async function computerUseInstall() {
  const btn = document.getElementById('computerUseInstallBtn');
  if (btn) { btn.disabled = true; btn.textContent = '⏳ 安装中…'; }
  const statusEl = () => document.getElementById('computerUseStatus');
  const setStatus = (text, color) => {
    const el = statusEl();
    if (el) { el.style.display = 'block'; el.textContent = text; if (color) el.style.color = color; }
  };
  try {
    setStatus('正在安装官方组件（pnpm 拉取中，可能需要 1-2 分钟）…');
    appendComputerUseLog('开始安装：dsh plugin add（pin ' + '0.1.6-alpha.1' + '）');
    const result = await window.dshManager.computerUseInstall('web');
    if (result && result.success) {
      setStatus('安装完成，重启 DSH 后生效 ✅', 'var(--success)');
      appendComputerUseLog('安装完成（两包已装，已挂载 Cordis 补丁层），重启 DSH 后生效', 'var(--success)');
      showToast('电脑控制安装完成，重启 DSH 后生效', 'success', 5000);
    } else {
      setStatus('安装失败 ❌', 'var(--danger, #e74c3c)');
      appendComputerUseLog('安装失败：' + ((result && result.error) || '未知错误'), 'var(--danger, #e74c3c)');
      showToast('安装失败：' + ((result && result.error) || '未知错误'), 'error', 7000);
    }
  } catch (e) {
    setStatus('安装失败 ❌', 'var(--danger, #e74c3c)');
    appendComputerUseLog('安装异常：' + e.message, 'var(--danger, #e74c3c)');
    showToast('安装失败：' + e.message, 'error', 7000);
  }
  openSettingsTab('computeruse');
}

async function computerUseSetEnabled(enabled) {
  try {
    appendComputerUseLog((enabled ? '启用' : '禁用') + '：修改 cordis.patch.yml 挂载块');
    const result = await window.dshManager.computerUseSetEnabled('web', enabled);
    if (result && result.success) {
      appendComputerUseLog((enabled ? '已启用' : '已禁用') + '（' + (result.method || 'no-change') + '），重启 DSH 后生效', 'var(--success)');
      showToast((enabled ? '电脑控制已启用' : '电脑控制已禁用') + '，重启 DSH 后生效', 'success', 5000);
    } else {
      appendComputerUseLog('操作失败：' + ((result && result.error) || '未知错误'), 'var(--danger, #e74c3c)');
      showToast('操作失败：' + ((result && result.error) || '未知错误'), 'error', 6000);
    }
  } catch (e) { appendComputerUseLog('操作异常：' + e.message, 'var(--danger, #e74c3c)'); showToast('操作失败：' + e.message, 'error', 6000); }
  openSettingsTab('computeruse');
}

async function computerUseUninstall() {
  const ok = await showConfirm('卸载电脑控制', '将移除 DSH 官方 computer use 组件（含依赖清理）。卸载后需重启 DSH 生效。确定卸载？', { confirmText: '卸载', confirmVariant: 'danger' });
  if (!ok) return;
  try {
    appendComputerUseLog('开始卸载：dsh plugin remove 两包');
    const result = await window.dshManager.computerUseUninstall('web');
    if (result && result.success) {
      appendComputerUseLog('卸载完成，已移除挂载与 bundles 残留，重启 DSH 后生效', 'var(--success)');
      showToast('已卸载电脑控制，重启 DSH 后生效', 'success', 5000);
    } else {
      appendComputerUseLog('卸载失败：' + ((result && result.error) || '未知错误'), 'var(--danger, #e74c3c)');
      showToast('卸载失败：' + ((result && result.error) || '未知错误'), 'error', 7000);
    }
  } catch (e) { appendComputerUseLog('卸载异常：' + e.message, 'var(--danger, #e74c3c)'); showToast('卸载失败：' + e.message, 'error', 7000); }
  openSettingsTab('computeruse');
}

async function computerUseRestartDSH() {
  try {
    appendComputerUseLog('重启 DSH：停止旧进程 → 启动新进程 → 等待服务就绪');
    const result = await window.dshManager.restartDSH();
    if (result && result.success) {
      if (result.reachable) {
        appendComputerUseLog('重启完成：服务已就绪（port ' + result.port + '）' + (result.webUrl ? ' ' + result.webUrl : ''), 'var(--success)');
        showToast('DSH 已重启，服务就绪', 'success', 4000);
      } else {
        appendComputerUseLog('重启完成：进程已启动，等待服务就绪中…（若持续未就绪，请查看日志或检查挂载配置）', 'var(--warning, #f59e0b)');
        showToast((result.message || 'DSH 已重启，等待服务就绪中…'), 'warning', 6000);
      }
    } else {
      appendComputerUseLog('重启失败：' + ((result && result.error) || '未知错误'), 'var(--danger, #e74c3c)');
      showToast('重启失败：' + ((result && result.error) || '未知错误'), 'error', 6000);
    }
  } catch (e) { appendComputerUseLog('重启异常：' + e.message, 'var(--danger, #e74c3c)'); showToast('重启失败：' + e.message, 'error', 6000); }
}

// ====== 运行配置（低配置优化） ======
async function setRuntimeConfig(key, value) {
  try {
    const rt = (await window.dshManager.getConfig('manager.runtime')) || {};
    rt[key] = value;
    await window.dshManager.setConfig('manager.runtime', rt);
    showToast('运行配置已保存', 'success');
  } catch (err) {
    showToast('保存失败: ' + err.message, 'error');
  }
}

async function renderLLMProvidersTab() {
  let providers = [];
  let config = { settings: {}, credentials: {} };
  let mccProfiles = [];
  try { providers = await window.dshManager.getLLMProviders(); } catch (e) { console.warn('getLLMProviders failed:', e); }
  try { config = await window.dshManager.getAllConfig(); } catch (e) { console.warn('getAllConfig failed:', e); }
  // 双向联动：档案存在同名时标记关联；提供商支持一键建档
  try { mccProfiles = await window.dshManager.listModelProfiles(); } catch (e) { mccProfiles = []; }

  // 收集 LLM 提供商，兼容两种配置形态：
  //   旧格式: settings.llm.<name> = { provider, model, apiKey, baseUrl }
  //   DSH 官方格式: settings.llm-<adapter>.providers.<name> = { api, baseURL, models, apiKeyEnv }
  const settings = config.settings || {};
  const providerEntries = [];
  const llm = settings.llm || {};
  for (const [name, conf] of Object.entries(llm)) {
    if (conf && typeof conf === 'object') providerEntries.push([name, conf]);
  }
  for (const [adapter, adapterCfg] of Object.entries(settings)) {
    if (!/^llm-/.test(adapter) || !adapterCfg || typeof adapterCfg !== 'object') continue;
    for (const [name, conf] of Object.entries(adapterCfg.providers || {})) {
      if (conf && typeof conf === 'object') {
        const model = Array.isArray(conf.models) && conf.models[0]
          ? (conf.models[0].id || conf.models[0])
          : '';
        const adapterName = adapter.replace(/^llm-/, '');
        providerEntries.push([name, { provider: adapterName, model, apiKeyEnv: conf.apiKeyEnv || '', baseURL: conf.baseURL || '', _official: true, adapter: adapterName, _firstModel: (Array.isArray(conf.models) && conf.models[0]) || null }]);
      }
    }
  }

  // 凭据文件只以「是否已配置」状态参与渲染；任何情况都不回显密钥明文/密文片段
  const credState = config.credentials || {};
  const isCredConfigured = (ref) => {
    if (!ref) return false;
    const e = (credState.refs || {})[ref] || (credState.records || {})[ref];
    if (e) return e.configured !== false;
    return !!credState[ref]; // 兼容旧扁平结构返回值
  };
  // 模型容量（上下文窗口 / 最大输出 token）摘要
  const capHint = (m) => {
    if (!m || typeof m !== 'object') return '';
    const parts = [];
    if (m.contextWindow) parts.push('上下文 ' + m.contextWindow);
    if (m.maxTokens) parts.push('最大输出 ' + m.maxTokens);
    return parts.length
      ? ' <span style="color:var(--text-dim);font-size:11px;">（' + escapeHtml(parts.join(' / ')) + '）</span>'
      : '';
  };

  if (providerEntries.length === 0) {
    return `
      <div class="card">
        <div class="card-header"><span class="card-title">🤖 LLM 提供商</span><button class="btn btn-sm btn-primary" onclick="showLLMProviderForm()">＋ 添加</button></div>
        <div class="card-body">
          <div class="empty-state">
            <div class="empty-state-icon">🤖</div>
            <div class="empty-state-title">暂无 LLM 提供商</div>
            <div class="empty-state-desc">添加一个 LLM 提供商来开始使用 AI 模型</div>
            <button class="btn btn-primary" onclick="showLLMProviderForm()">＋ 添加提供商</button>
          </div>
        </div>
      </div>
    `;
  }
  return `
    <div class="card" style="margin-bottom:16px;">
      <div class="card-header">
        <span class="card-title">🤖 LLM 提供商（${providerEntries.length}）</span>
        <button class="btn btn-sm btn-primary" onclick="showLLMProviderForm()">＋ 添加</button>
      </div>
      <div class="card-body">
        <div class="table-wrap">
          <table class="table">
            <thead>
              <tr><th>名称</th><th>提供商</th><th>模型</th><th>API Key</th><th>操作</th></tr>
            </thead>
            <tbody>
              ${providerEntries.map(([name, conf]) => {
                const hasProfile = mccProfiles.some((mp) => mp.name === name);
                return `
                <tr>
                  <td><strong>${escapeHtml(name)}</strong>${conf._official ? ' <span class="badge badge-blue">官方格式</span>' : ''}${hasProfile ? ' <span class="badge badge-info" title="模型配置中心已有同名档案">已关联档案</span>' : ''}</td>
                  <td><span class="badge badge-blue">${escapeHtml(conf.provider || 'unknown')}</span></td>
                  <td><code>${escapeHtml(conf.model || (Array.isArray(conf.models) && conf.models.length > 0 ? conf.models[0].id : '-'))}</code>${capHint(conf._firstModel || conf)}${Array.isArray(conf.models) && conf.models.length > 1 ? ' <span class="badge badge-info" title="' + conf.models.map(function(m) { return escapeHtml(m.id); }).join('\n') + '">+' + (conf.models.length - 1) + '</span>' : ''}</td>
                  <td>${(conf.apiKeyConfigured || conf.apiKey)
                      ? '<span style="color:var(--warning);" title="旧格式明文密钥：编辑并保存后会自动迁移到凭据文件，设置中不再保留明文">明文密钥（旧格式，待迁移）</span>'
                      : (conf.apiKeyEnv
                        ? (isCredConfigured(conf.apiKeyEnv)
                          ? '<span style="color:var(--success);" title="密钥已保存在凭据文件，界面不回显">已配置（引用 ' + escapeHtml(conf.apiKeyEnv) + '）</span>'
                          : '<span style="color:var(--text-dim);">env: ' + escapeHtml(conf.apiKeyEnv) + '</span>')
                        : '<span style="color:var(--warning);">未设置</span>')}</td>
                  <td>
                    <button class="btn btn-sm btn-ghost" onclick="showLLMProviderForm('${escapeAttr(name)}'${conf.adapter ? `, '${escapeAttr(conf.adapter)}'` : ''})">✏️ 编辑</button>
                    <button class="btn btn-sm btn-ghost" onclick="mccOpenProfileForm('', { name: '${escapeAttr(name)}', baseUrl: '${escapeAttr(conf.baseURL || conf.baseUrl || '')}', apiKeyEnv: '${escapeAttr(conf.apiKeyEnv || '')}', model: '${escapeAttr(conf.model || (Array.isArray(conf.models) && conf.models.length ? (conf.models[0].id || '') : ''))}', vendor: '${escapeAttr(conf.provider || '')}' })" title="${hasProfile ? '同名档案已存在，仍可新建覆盖' : '预填同连接信息，创建配置档案'}">📄 建档案</button>
                    <button class="btn btn-sm btn-ghost" onclick="deleteLLMProvider('${escapeAttr(name)}')">🗑️ 删除</button>
                  </td>
                </tr>`;
              }).join('')}
            </tbody>
          </table>
        </div>
      </div>
    </div>
    <div class="card" style="margin-bottom:16px;">
      <div class="card-header">
        <span class="card-title">🧭 LLM 能力路由（按任务自动切换模型）</span>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
          <span id="llmRouterPluginStatus" style="font-size:11px;color:var(--text-dim);">能力路由插件：检测中…</span>
          <button id="llmRouterInstallBtn" class="btn btn-sm btn-secondary" style="display:none;" onclick="installCapabilityRouterUI()">⬇️ 安装能力路由插件</button>
          <label style="font-size:12px;display:flex;align-items:center;gap:4px;"><input type="checkbox" id="llmRoutingEnabled" style="margin:0;" onchange="saveLLMRoutingConfig()"> 启用</label>
          <button class="btn btn-sm btn-primary" onclick="saveLLMRoutingConfig(true)">💾 保存配置</button>
          <button class="btn btn-sm btn-secondary" onclick="loadLLMRoutingUI()">🔄 刷新</button>
          <button class="btn btn-sm btn-secondary" onclick="toggleCapabilityRouterLog()">📡 路由日志</button>
        </div>
      </div>
      <div class="card-body" id="llmRoutingBody" style="font-size:13px;">
        <div id="llmRoutingEmpty" style="color:var(--text-dim);padding:8px 0;">加载中…</div>
      </div>
      <div id="llmRouterLogPanel" class="card-body" style="display:none;font-size:12px;border-top:1px solid var(--border,#e2e8f0);padding-top:10px;margin-top:6px;">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
          <strong>📡 能力路由运行时日志</strong>
          <button class="btn btn-sm btn-secondary" onclick="refreshCapabilityRouterLog()">🔄 刷新日志</button>
        </div>
        <div id="llmRouterLogContent" style="background:rgba(0,0,0,.04);border-radius:6px;padding:8px;max-height:260px;overflow:auto;white-space:pre-wrap;font-family:ui-monospace,Consolas,monospace;color:var(--text-dim);">加载中…</div>
        <div style="margin-top:6px;color:var(--text-dim);">💡 插件加载成功会记录 <strong>[loaded]</strong>；每个 agent 挂载记录 <strong>[attached]</strong>；每次实际切换模型记录 <strong>[route]</strong>（从哪个模型切到哪个模型）。发一条含代码/图片的消息后再刷新本面板即可看到切换记录。</div>
      </div>
    </div>
    <div class="card" style="margin-bottom:16px;">
      <div class="card-header">
        <span class="card-title">🔗 Agent2API 网关 · 本机模型路由</span>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
          <span id="a2aRoutingChip" class="a2a-chip a2a-chip-muted">待读取</span>
          <label style="font-size:12px;display:flex;align-items:center;gap:4px;" title="打开模型配置页时自动从本机网关只读拉取路由配置；与「设置 → Manager 设置 → Agent2API 网关路由」是同一开关"><input type="checkbox" id="a2aAutoLoad" style="margin:0;" onchange="a2aSavePrefs()"> 自动读取</label>
          <label style="font-size:12px;display:flex;align-items:center;gap:4px;" title="默认只同步网关里已配置模型路由（已绑定 provider / 已设账号顺序）的模型；勾选后连未设路由的目录模型一起同步"><input type="checkbox" id="a2aSyncAll" style="margin:0;" onchange="a2aSavePrefs()"> 含未设路由</label>
          <button class="btn btn-sm btn-secondary" onclick="a2aRoutingRefresh(true)" title="重新从本机 Agent2API 网关读取路由配置">🔄 刷新路由</button>
          <button class="btn btn-sm btn-secondary" onclick="a2aSyncPreview()">🔍 检测差异</button>
          <button class="btn btn-sm btn-primary" onclick="a2aSyncApply()" title="只新增缺少的模型，不删除、不改动已有条目，写前自动备份">⬇️ 同步到本地</button>
        </div>
      </div>
      <div class="card-body" style="font-size:13px;">
        <div id="a2aSyncStatus" class="a2a-dim" style="margin:2px 0 8px;"></div>
        <div id="a2aRoutingOverview"><div class="a2a-empty">正在读取本机 Agent2API 路由…</div></div>
        <div id="a2aRoutingModels"></div>
        <div id="a2aSyncBody"><div class="a2a-empty">需要对照本地配置时点「检测差异」：从网关拉取模型目录，与 dsh 的 cordis.patch.yml、WorkBuddy 的 models.json 逐条比对，只补缺失条目，写前自动备份。</div></div>
      </div>
    </div>
    <div class="card" style="margin-bottom:16px;">
      <div class="card-header">
        <span class="card-title">🩹 Marvis 网关插件补丁（SSE 尾帧 / 原生上下文签名）</span>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
          <span id="mvPatchStatus" style="font-size:11px;color:var(--text-dim);">尚未检测</span>
          <button class="btn btn-sm btn-secondary" onclick="mvPatchInspect()">🔍 检测状态</button>
          <button class="btn btn-sm btn-primary" onclick="mvPatchApply()" title="写前自动备份，可一键回滚；写盘后需在网关里重载插件才生效">🩹 应用补丁</button>
          <button class="btn btn-sm btn-secondary" onclick="mvPatchRestore()" title="从最近一次备份还原插件源码">↩️ 回滚</button>
        </div>
      </div>
      <div class="card-body" id="mvPatchBody" style="font-size:13px;">
        <div style="color:var(--text-dim);padding:8px 0;">修复 DSH 经 Agent2API 调 Marvis 的两类失败：① 尾帧 <code>data: [DONE]data: [DONE]</code> 粘连，OpenAI SDK 严格解析报 malformed SSE 致 DSH 中断；② 原生签名上下文未与 model / 会话 / 响应 / nonce 绑定，QQ hy3 一类模型直接 4100404。插件升级后点「检测状态」即可发现补丁是否被覆盖。</div>
      </div>
    </div>
    <div class="card">
      <div class="card-header"><span class="card-title">📖 支持的提供商类型</span></div>
      <div class="card-body" style="font-size:12px;color:var(--text-muted);">
        <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:8px;">
          <div><strong>openai</strong> — OpenAI GPT 系列</div>
          <div><strong>deepseek</strong> — DeepSeek 系列</div>
          <div><strong>anthropic</strong> — Claude 系列</div>
          <div><strong>google</strong> — Gemini 系列</div>
          <div><strong>azure</strong> — Azure OpenAI</div>
          <div><strong>ollama</strong> — 本地 Ollama 模型</div>
          <div><strong>openai-compatible</strong> — 兼容 OpenAI 接口</div>
        </div>
      </div>
    </div>
  `;
}

// ====== LLM 能力路由（按任务自动切换模型） ======
const LLM_CAPABILITIES = [
  { key: 'semantic', name: '语义理解', desc: '日常对话 / 文本分析' },
  { key: 'vision', name: '识图', desc: '图像 / 截图理解（多模态）' },
  { key: 'image', name: '生图', desc: '图像生成', notice: '⚠️ DSH 当前版本不支持图片输出（适配器仅文本），此能力暂不可用，保留配置待 DSH 后续版本支持' },
  { key: 'code', name: '代码', desc: '编程 / 代码生成' },
  { key: 'embedding', name: '嵌入', desc: '向量嵌入（RAG 等）' },
];

let __llmRoutingModels = [];

// ====== Agent2API 网关模型路由同步（网关 /v1/models → dsh patch / WorkBuddy） ======
var __a2aPlan = null;

// ====== Agent2API 网关 · 本机路由（自动读取，与设置页同一偏好项） ======
var A2A_PREF_KEY = 'manager.a2a-sync';
var __a2aRouting = null;
var __a2aRoutingAt = 0;
var __a2aRoutingLoading = false;
var __a2aPrefs = { autoLoad: true, includeUnrouted: false };

function a2aAgo(ts) {
  const t = Number(ts) || 0;
  if (!t) return '—';
  const d = Date.now() - t;
  if (d < 0) return '—';
  const mi = Math.floor(d / 60000);
  if (mi < 1) return '刚刚';
  if (mi < 60) return mi + ' 分钟前';
  const h = Math.floor(mi / 60);
  if (h < 24) return h + ' 小时前';
  const dy = Math.floor(h / 24);
  return dy < 30 ? dy + ' 天前' : new Date(t).toLocaleDateString();
}

function a2aSetChip(text, tone) {
  const c = document.getElementById('a2aRoutingChip');
  if (!c) return;
  c.textContent = text;
  c.className = 'a2a-chip a2a-chip-' + (tone || 'muted');
}

// 读取偏好（设置页与本卡片共用 manager.a2a-sync）
async function a2aLoadPrefs() {
  try {
    const p = await window.dshManager.getConfig(A2A_PREF_KEY);
    if (p && typeof p === 'object') __a2aPrefs = Object.assign({}, __a2aPrefs, p);
  } catch (e) { /* 使用默认值 */ }
  const auto = document.getElementById('a2aAutoLoad');
  if (auto) auto.checked = __a2aPrefs.autoLoad !== false;
  const unr = document.getElementById('a2aSyncAll');
  if (unr) unr.checked = __a2aPrefs.includeUnrouted === true;
  return __a2aPrefs;
}

// 卡片上的开关变化 → 写盘，并回填设置页同名字段
async function a2aSavePrefs(silent) {
  const auto = document.getElementById('a2aAutoLoad');
  const unr = document.getElementById('a2aSyncAll');
  __a2aPrefs = {
    autoLoad: auto ? !!auto.checked : __a2aPrefs.autoLoad !== false,
    includeUnrouted: unr ? !!unr.checked : __a2aPrefs.includeUnrouted === true
  };
  try {
    await window.dshManager.setConfig(A2A_PREF_KEY, __a2aPrefs);
    const s1 = document.getElementById('setA2aAutoLoad');
    if (s1) s1.checked = __a2aPrefs.autoLoad;
    const s2 = document.getElementById('setA2aIncludeUnrouted');
    if (s2) s2.checked = __a2aPrefs.includeUnrouted;
    if (silent !== true) showToast('网关路由设置已保存', 'success');
  } catch (e) {
    if (silent !== true) showToast('保存设置失败：' + ((e && e.message) || e), 'error');
  }
  return __a2aPrefs;
}

// 设置页开关 → 写盘，并回填模型配置页卡片
async function a2aSavePrefsFromSettings() {
  const auto = document.getElementById('setA2aAutoLoad');
  const unr = document.getElementById('setA2aIncludeUnrouted');
  __a2aPrefs = {
    autoLoad: auto ? !!auto.checked : __a2aPrefs.autoLoad !== false,
    includeUnrouted: unr ? !!unr.checked : __a2aPrefs.includeUnrouted === true
  };
  const c1 = document.getElementById('a2aAutoLoad');
  if (c1) c1.checked = __a2aPrefs.autoLoad;
  const c2 = document.getElementById('a2aSyncAll');
  if (c2) c2.checked = __a2aPrefs.includeUnrouted;
  await a2aSavePrefs(true);
  showToast('网关路由设置已保存', 'success');
}

// 本地配置状态：仅在跑过「检测差异」后可用
function a2aLocalStateMap() {
  const map = {};
  const p = __a2aPlan;
  if (!p || !p.targets) return map;
  const set = function (id, k, v) { if (!map[id]) map[id] = {}; map[id][k] = v; };
  (p.targets.dsh || []).forEach(function (t) {
    (t.missing || []).forEach(function (m) { set(m.id, 'dsh', false); });
  });
  const wb = p.targets.workbuddy;
  if (wb) (wb.missing || []).forEach(function (m) { set(m.id, 'wb', false); });
  return map;
}

async function a2aRoutingRefresh(manual) {
  if (__a2aRoutingLoading) return;
  __a2aRoutingLoading = true;
  a2aSetChip('读取中…', 'pending');
  const ov0 = document.getElementById('a2aRoutingOverview');
  if (ov0 && !__a2aRouting) ov0.innerHTML = '<div class="a2a-empty">正在读取本机 Agent2API 路由…</div>';
  try {
    const r = await window.dshManager.fetchAgent2APIRouting({ timeoutMs: manual ? 10000 : 8000 });
    if (!r) throw new Error('网关未返回路由数据');
    __a2aRouting = r;
    __a2aRoutingAt = Date.now();
    a2aRenderRouting();
    a2aSetChip('在线 · ' + ((r.elapsedMs || 0) + 'ms'), 'ok');
    if (manual) showToast('已刷新本机网关路由', 'success');
  } catch (e) {
    __a2aRouting = null;
    a2aSetChip('未连接', 'bad');
    const ov = document.getElementById('a2aRoutingOverview');
    if (ov) ov.innerHTML = '<div class="a2a-empty">❌ 读取本机 Agent2API 路由失败：' + escapeHtml((e && e.message) || e)
      + '<div style="margin-top:6px;">请确认 Agent2API 网关已启动（默认 127.0.0.1:3065），再点「刷新路由」重试。</div></div>';
    const md = document.getElementById('a2aRoutingModels');
    if (md) md.innerHTML = '';
    if (manual) showToast('读取网关路由失败：' + ((e && e.message) || e), 'error');
  } finally {
    __a2aRoutingLoading = false;
  }
}

function a2aRenderRouting() {
  const r = __a2aRouting;
  const ov = document.getElementById('a2aRoutingOverview');
  const md = document.getElementById('a2aRoutingModels');
  if (!r || !ov) return;
  const st = r.settings || {};
  const ac = r.accounts || {};
  const me = r.metrics || {};
  const stratMap = { order: '顺序优先', priority: '优先级', random: '随机', roundrobin: '轮询', manual: '手动' };
  const stickyMap = { auto: '粘性自动', on: '粘性开启', off: '粘性关闭', always: '始终粘性', never: '不粘性' };
  const strat = stratMap[st.strategy] || st.strategy || '—';
  const sticky = stickyMap[st.sticky] || st.sticky || '—';
  const breaker = st.breakerEnabled
    ? ('开启（连续 ' + (st.breakerThreshold || '—') + ' 次失败 · ' + (st.breakerTimeoutSeconds || '—') + 's 冷却）')
    : '关闭';
  const okRate = (me.todaySuccessRate == null) ? '—' : (me.todaySuccessRate + '%');
  const rateCls = (me.todaySuccessRate != null && me.todaySuccessRate < 60) ? 'a2a-warn' : 'a2a-ok';
  const gw = (r.gateway && r.gateway.host) ? (r.gateway.host + ':' + r.gateway.port) : ((r.gateway && r.gateway.baseURL) || '—');
  const kv = function (k, v, cls) {
    return '<div class="a2a-kv"><span>' + escapeHtml(k) + '</span><strong' + (cls ? ' class="' + cls + '"' : '') + '>' + v + '</strong></div>';
  };
  const provCount = (r.providers || []).length;
  let html = '<div class="a2a-grid">'
    + kv('网关', escapeHtml(gw))
    + kv('路由策略', escapeHtml(strat) + ' · ' + escapeHtml(sticky))
    + kv('已设路由模型', '<span class="a2a-accent">' + (r.models || []).length + '</span>')
    + kv('provider / 账号', escapeHtml(String(provCount)) + ' / ' + escapeHtml(String(ac.routed == null ? '—' : ac.routed)) + ' <span class="a2a-dim">可用 ' + escapeHtml(String(ac.available == null ? '—' : ac.available)) + '</span>')
    + kv('今日请求', escapeHtml(String(me.todayRequests || 0)) + ' <span class="a2a-dim">进行中 ' + escapeHtml(String(me.running || 0)) + '</span>')
    + kv('今日成功率', escapeHtml(String(okRate)), rateCls)
    + kv('平均耗时', me.averageDurationMs ? (escapeHtml((me.averageDurationMs / 1000).toFixed(2)) + ' s') : '—')
    + kv('下一顺位账号', r.nextAccount ? (escapeHtml((r.nextAccount.providerLabel || r.nextAccount.provider || '') + ' / ' + (r.nextAccount.name || ''))) : '—')
    + '</div>';
  html += '<div class="a2a-hint">熔断 ' + escapeHtml(breaker)
    + ' · 失败回退 ' + (st.failoverBackoff ? '开启' : '关闭')
    + ' · provider 前缀模型名 ' + (st.providerPrefixedModels ? '开启' : '关闭')
    + ' · 快照 ' + escapeHtml(a2aAgo(__a2aRoutingAt)) + '</div>';
  ov.innerHTML = html;

  if (!md) return;
  const local = a2aLocalStateMap();
  const hasPlan = !!(__a2aPlan && __a2aPlan.targets);
  const hasWb = !!(hasPlan && __a2aPlan.targets.workbuddy);
  const tag = function (v) {
    if (v === undefined) return '<span class="a2a-dim">未检测</span>';
    return v ? '<span class="a2a-ok">已配置</span>' : '<span class="a2a-warn">待同步</span>';
  };
  const details = r.routeDetails || (r.models || []).map(function (id) { return { id: id, lastUsedAt: 0 }; });
  const rows = details.map(function (d) {
    const l = local[d.id] || {};
    const dshV = hasPlan ? (l.dsh === false ? false : true) : undefined;
    const wbV = hasWb ? (l.wb === false ? false : true) : undefined;
    return '<tr><td><code>' + escapeHtml(d.id) + '</code></td><td class="a2a-dim">' + escapeHtml(d.lastUsedAt ? a2aAgo(d.lastUsedAt) : '—') + '</td><td>' + tag(dshV) + '</td><td>' + tag(wbV) + '</td></tr>';
  }).join('');
  let out = '<div class="a2a-sub-title">已设路由的模型（' + (details.length) + '）'
    + (hasPlan ? '' : '<span class="a2a-dim"> · 点「检测差异」可显示本地配置状态</span>') + '</div>';
  out += '<table class="a2a-table"><thead><tr><th>模型</th><th>上次使用</th><th>dsh</th><th>WorkBuddy</th></tr></thead><tbody>'
    + (rows || '<tr><td colspan="4" class="a2a-dim">网关未配置模型路由</td></tr>') + '</tbody></table>';

  const provRows = (r.providers || []).map(function (p) {
    const names = (p.accounts || []).map(function (a, idx) {
      const off = (a.enabled === false || a.available === false) ? ' a2a-acc-off' : '';
      const tip = (a.enabled === false ? '已停用 · ' : (a.available === false ? '不可用 · ' : '')) + (a.id || '');
      return '<span class="a2a-acc' + off + '" title="' + escapeAttr(tip) + '"><i class="a2a-ord">' + (idx + 1) + '</i>' + escapeHtml(a.name || a.id || '') + '</span>';
    }).join('');
    return '<tr><td><strong>' + escapeHtml(p.label || p.id) + '</strong><div class="a2a-dim">' + escapeHtml(p.id) + '</div></td><td>' + (p.accountCount || 0) + '</td><td>' + (p.availableCount == null ? (p.accountCount || 0) : p.availableCount) + '</td><td>' + names + '</td></tr>';
  }).join('');
  out += '<details class="a2a-details"><summary>路由账号顺序（' + provCount + ' 个 provider · ' + escapeHtml(String(ac.routed == null ? '—' : ac.routed)) + ' 个账号，按网关顺序优先级）</summary>'
    + '<table class="a2a-table"><thead><tr><th>Provider</th><th>账号数</th><th>可用</th><th>账号</th></tr></thead><tbody>' + provRows + '</tbody></table></details>';
  md.innerHTML = out;
}

// 模型配置页渲染完成后调用：按偏好自动读取一次
async function a2aAutoInit() {
  await a2aLoadPrefs();
  if (__a2aPrefs.autoLoad === false) { a2aSetChip('自动读取已关闭', 'muted'); return; }
  if (__a2aRouting) { a2aRenderRouting(); a2aSetChip('在线 · 快照 ' + a2aAgo(__a2aRoutingAt), 'ok'); return; }
  a2aRoutingRefresh(false);
}


function a2aSyncBodyHtml(html, color) {
  const body = document.getElementById('a2aSyncBody');
  if (body) body.innerHTML = '<div style="padding:8px 0;color:' + (color || 'var(--text-dim)') + ';line-height:1.7;">' + html + '</div>';
}

function a2aSyncCollectIds(plan, includeAlias) {
  const ids = [];
  const add = function (t) {
    if (!t) return;
    (t.missing || []).forEach(function (m) { ids.push(m.id); });
    if (includeAlias) (t.aliasMissing || []).forEach(function (m) { ids.push(m.id); });
  };
  (plan.targets && plan.targets.dsh ? plan.targets.dsh : []).forEach(add);
  add(plan.targets && plan.targets.workbuddy);
  return ids;
}

async function a2aSyncPreview() {
  const st = document.getElementById('a2aSyncStatus');
  a2aSyncBodyHtml('正在从 Agent2API 网关拉取模型目录…');
  try {
    const unroutedChk = document.getElementById('a2aSyncAll');
    const includeUnrouted = !!(unroutedChk && unroutedChk.checked);
    __a2aPlan = await window.dshManager.planAgent2APISync({ routedOnly: !includeUnrouted });
    const p = __a2aPlan;
    if (!p || !p.gateway) throw new Error('返回数据异常');
    const ids = a2aSyncCollectIds(p, includeUnrouted);
    const al = document.getElementById('a2aSyncAll');
    if (al) {
      al.title = '当前同步范围：' + (includeUnrouted ? '网关目录内全部可同步模型' : '仅网关已设模型路由（已设账号顺序）的模型')
        + '；未设路由 ' + ((p.unrouted && p.unrouted.length) || 0) + ' 个不参与同步';
    }

    if (st) {
      st.textContent = (p.gateway.routed == null ? '未收窄' : ('已设路由 ' + p.gateway.routed + ' 个')) + '｜可同步 ' + p.gateway.syncable + ' / ' + p.gateway.totalModels + '｜本次待写入 ' + ids.length + ' 条';
      st.style.color = ids.length ? 'var(--warning)' : 'var(--success)';
    }

    const rows = [];
    (p.targets.dsh || []).forEach(function (t) {
      rows.push('<tr><td>dsh ' + escapeHtml(t.profile) + '</td><td style="font-size:11px;color:var(--text-dim);word-break:break-all;">' + escapeHtml(t.file) + '</td><td>' + t.localCount + '</td><td><strong>' + t.missing.length + '</strong></td><td>' + ((t.aliasMissing || []).length) + '</td><td>' + t.stale.length + '</td><td>' + t.drift.length + '</td></tr>');
    });
    const wb = p.targets.workbuddy;
    if (wb) {
      rows.push('<tr><td>WorkBuddy</td><td style="font-size:11px;color:var(--text-dim);word-break:break-all;">' + escapeHtml(wb.file) + (wb.exists ? '' : '（不存在）') + '</td><td>' + wb.localCount + '</td><td><strong>' + wb.missing.length + '</strong></td><td>' + ((wb.aliasMissing || []).length) + '</td><td>' + wb.stale.length + '</td><td>' + wb.drift.length + '</td></tr>');
    }

    let html = '<div>网关 ' + escapeHtml(p.gateway.baseURL) + '｜模型 ' + p.gateway.totalModels + ' 个，可同步 ' + p.gateway.syncable + ' 个'
      + (p.gateway.routed == null ? '（未按路由收窄）' : '（仅已设路由，网关共 ' + p.gateway.routed + ' 个已设路由模型）')
      + '，跳过 ' + p.filtered.length + ' 个（纯图像模型、未声明容量上限的自定义端点）</div>';
    if (p.unrouted && p.unrouted.length) {
      html += '<div style="font-size:12px;color:var(--text-dim);">另有 ' + p.unrouted.length + ' 个网关目录模型未配置模型路由，本次不写入；需要时勾选「含未设路由」。</div>';
    }
    html += '<table style="width:100%;border-collapse:collapse;margin:8px 0;font-size:12px;"><thead><tr style="text-align:left;color:var(--text-dim);"><th>目标</th><th>配置文件</th><th>本地</th><th>待新增</th><th>别名跳过</th><th>网关无对应</th><th>参数差异</th></tr></thead><tbody>' + rows.join('') + '</tbody></table>';

    const newDsh = [];
    (p.targets.dsh || []).forEach(function (t) { (t.missing || []).forEach(function (m) { newDsh.push(m); }); });
    const newWb = (wb && wb.missing) || [];
    const uniq = [];
    const seen = {};
    newDsh.concat(newWb).forEach(function (m) { if (!seen[m.id]) { seen[m.id] = 1; uniq.push(m); } });
    if (uniq.length) {
      html += '<details style="margin-top:4px;"><summary style="cursor:pointer;color:var(--text-dim);">待新增模型清单（' + uniq.length + ' 个，点击展开）</summary><div style="margin-top:6px;display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:4px;font-size:12px;">';
      uniq.slice(0, 120).forEach(function (m) {
        html += '<div style="padding:2px 6px;border-radius:4px;background:rgba(0,0,0,.04);"><strong>' + escapeHtml(m.id) + '</strong><span style="color:var(--text-dim);"> ctx ' + (m.contextWindow || '-') + ' / out ' + (m.maxTokens || '-') + '</span></div>';
      });
      html += '</div></details>';
    } else {
      html += '<div style="color:var(--success);">本地配置已包含网关全部可同步模型，无需写入。</div>';
    }

    const staleList = [];
    (p.targets.dsh || []).forEach(function (t) { (t.stale || []).forEach(function (s) { staleList.push(s.id + '：' + s.reason); }); });
    if (staleList.length) {
      html += '<details style="margin-top:6px;"><summary style="cursor:pointer;color:var(--text-dim);">本地存在但网关无对应（' + staleList.length + '，保留不删）</summary><div style="margin-top:4px;font-size:12px;color:var(--text-dim);">' + staleList.map(escapeHtml).join('<br>') + '</div></details>';
    }
    if (p.warnings && p.warnings.length) {
      html += '<div style="margin-top:6px;color:var(--warning);font-size:12px;">' + p.warnings.map(escapeHtml).join('<br>') + '</div>';
    }
    if (typeof a2aRenderRouting === 'function') a2aRenderRouting();
    a2aSyncBodyHtml(html);
  } catch (e) {
    if (st) { st.textContent = '检测失败'; st.style.color = 'var(--danger)'; }
    a2aSyncBodyHtml('❌ 检测失败：' + escapeHtml((e && e.message) || e), 'var(--danger)');
  }
}

async function a2aSyncApply() {
  if (!__a2aPlan) await a2aSyncPreview();
  const p = __a2aPlan;
  if (!p || !p.targets) return;
  const allChk = document.getElementById('a2aSyncAll');
  const includeAlias = !!(allChk && allChk.checked);
  const ids = a2aSyncCollectIds(p, includeAlias);
  if (!ids.length) { showToast('本地配置已是最新，无需写入', 'success'); return; }
  const targets = [];
  (p.targets.dsh || []).forEach(function (t) { targets.push('dsh ' + t.profile); });
  if (p.targets.workbuddy && p.targets.workbuddy.exists) targets.push('WorkBuddy');
  const msg = '将向 ' + targets.join('、') + ' 写入 ' + ids.length + ' 个模型条目。\n\n规则：只新增缺少的模型，不删除、不改动已有条目；写入前自动备份原文件。\n\n继续？';
  if (!window.confirm(msg)) return;
  const st = document.getElementById('a2aSyncStatus');
  if (st) { st.textContent = '正在写入…'; st.style.color = 'var(--text-dim)'; }
  try {
    const opts = includeAlias ? { modelIds: ids } : {};
    const r = await window.dshManager.applyAgent2APISync(p, opts);
    const lines = [];
    (r.dsh || []).forEach(function (x) {
      if (x.error) lines.push('dsh ' + x.profile + '：❌ ' + x.error);
      else if (x.skipped) lines.push('dsh ' + x.profile + '：' + x.skipped);
      else lines.push('dsh ' + x.profile + '：新增 ' + x.added + ' 条（第 ' + x.insertLine + ' 行后插入）');
    });
    if (r.workbuddy) {
      if (r.workbuddy.skipped) lines.push('WorkBuddy：' + r.workbuddy.skipped);
      else lines.push('WorkBuddy：新增 ' + r.workbuddy.added + ' 条');
    }
    const bak = (r.backups && r.backups.length) ? '<div style="margin-top:6px;color:var(--text-dim);font-size:12px;">备份：' + r.backups.map(escapeHtml).join('<br>') + '</div>' : '';
    a2aSyncBodyHtml('<div style="color:var(--success);">✅ 同步完成，共写入 ' + r.written + ' 条</div><div style="margin-top:6px;">' + lines.map(escapeHtml).join('<br>') + '</div>' + bak + '<div style="margin-top:8px;font-size:12px;color:var(--text-dim);">dsh 走配置热加载；若 DSH 模型下拉未出现新模型，请重启 DSH。WorkBuddy 需重启后生效。</div>');
    showToast('✅ 已同步 ' + r.written + ' 条模型路由', 'success');
    __a2aPlan = null;
    setTimeout(function () { a2aSyncPreview().catch(function () {}); }, 1200);
  } catch (e) {
    a2aSyncBodyHtml('❌ 写入失败：' + escapeHtml((e && e.message) || e), 'var(--danger)');
    showToast('❌ 写入失败：' + ((e && e.message) || e), 'error');
  }
}

// ===== Marvis 网关插件补丁（SSE 尾帧补齐 / 原生上下文签名） =====
function mvPatchBodyHtml(html, color) {
  const body = document.getElementById('mvPatchBody');
  if (!body) return;
  body.innerHTML = '<div style="' + (color ? 'color:' + color + ';' : '') + 'white-space:pre-wrap;">' + html + '</div>';
}

function mvPatchStatusChip(st) {
  const el = document.getElementById('mvPatchStatus');
  if (!el) return;
  const map = {
    patched: ['✅ 补丁已应用', 'var(--success)'],
    partial: ['⚠️ 补丁不完整', 'var(--warning)'],
    unpatched: ['⬜ 未应用补丁', 'var(--text-dim)'],
  };
  const hit = map[st.status] || ['❓ 状态未知', 'var(--text-dim)'];
  let text = hit[0];
  if (st.diverged) text += '（插件已更新，请复检）';
  el.textContent = text;
  el.style.color = hit[1];
}

function mvPatchRender(st) {
  if (!st || st.ok === false) {
    mvPatchBodyHtml('❌ ' + escapeHtml((st && (st.message || st.reason)) || '未知错误'), 'var(--danger)');
    return;
  }
  mvPatchStatusChip(st);
  let html = '<div style="margin-bottom:6px;color:var(--text-dim);">插件目录：<code>' + escapeHtml(st.pluginDir) + '</code></div>';
  html += '<div style="margin-bottom:6px;color:var(--text-dim);">插件修改时间：' + escapeHtml(st.pluginMtime || '未知') + '　基线记录：' + escapeHtml(st.baselineAt || '无') + '</div>';
  if (st.diverged) {
    html += '<div style="margin:6px 0;color:var(--warning);">⚠️ 文件哈希与基线不一致：插件可能被升级/重装，补丁大概率已被覆盖，建议重新点「应用补丁」。</div>';
  }
  html += '<table style="width:100%;border-collapse:collapse;font-size:12px;">';
  html += '<tr style="color:var(--text-dim);text-align:left;"><th style="padding:4px;">补丁</th><th style="padding:4px;">文件</th><th style="padding:4px;">状态</th></tr>';
  for (const p of st.patches || []) {
    const badge = p.missingFile
      ? '<span style="color:var(--danger);">文件缺失</span>'
      : p.applied
        ? '<span style="color:var(--success);">已应用</span>'
        : '<span style="color:var(--warning);">未应用</span>';
    html += '<tr><td style="padding:4px;border-top:1px solid rgba(0,0,0,.06);">' + escapeHtml(p.title) + '</td><td style="padding:4px;border-top:1px solid rgba(0,0,0,.06);"><code>' + escapeHtml(p.file) + '</code></td><td style="padding:4px;border-top:1px solid rgba(0,0,0,.06);">' + badge + '</td></tr>';
  }
  html += '</table>';
  html += '<div style="margin-top:8px;color:var(--text-dim);">💡 补丁写盘后不会立即生效：需在 Agent2API 网关里把该插件关闭再打开（或重启网关进程），新 Bun 进程加载后才生效。插件更新会整包覆盖源码，更新后请回来复检。</div>';
  mvPatchBodyHtml(html);
}

async function mvPatchInspect() {
  mvPatchBodyHtml('正在读取 Marvis 插件源码…');
  try {
    const st = await window.dshManager.inspectMarvisPluginPatch({});
    mvPatchRender(st);
  } catch (e) {
    mvPatchBodyHtml('❌ 检测失败：' + escapeHtml((e && e.message) || e), 'var(--danger)');
    showToast('❌ 检测失败：' + ((e && e.message) || e), 'error');
  }
}

async function mvPatchApply() {
  if (!window.confirm('将对 Marvis 网关插件源码写入补丁：\n· SSE 尾帧补齐（消除 data: [DONE]data: [DONE]）\n· 原生上下文签名（model/会话/响应/nonce 与 uskey 同源）\n\n写前会自动备份到 ~/.dsh/manager/marvis-plugin-patch-backup，可一键回滚。是否继续？')) return;
  mvPatchBodyHtml('正在应用补丁…');
  try {
    const r = await window.dshManager.applyMarvisPluginPatch({});
    if (!r || r.ok === false) {
      mvPatchBodyHtml('❌ ' + escapeHtml((r && (r.message || r.reason)) || '应用失败'), 'var(--danger)');
      showToast('❌ 补丁应用失败', 'error');
      return;
    }
    let html = '<div style="color:var(--success);">✅ 补丁状态：' + escapeHtml(r.status) + '（变更 ' + (r.changed || []).length + ' 个文件）</div>';
    if ((r.changed || []).length) html += '<div style="margin-top:4px;">写入：' + r.changed.map((f) => '<code>' + escapeHtml(f) + '</code>').join('、') + '</div>';
    if (r.backupDir) html += '<div style="margin-top:4px;color:var(--text-dim);">备份：<code>' + escapeHtml(r.backupDir) + '</code></div>';
    for (const it of r.results || []) {
      if (it.status === 'manual') html += '<div style="margin-top:4px;color:var(--warning);">⚠️ ' + escapeHtml(it.title) + '：' + escapeHtml(it.message || '') + '</div>';
    }
    if (r.note) html += '<div style="margin-top:6px;color:var(--warning);">' + escapeHtml(r.note) + '</div>';
    mvPatchBodyHtml(html);
    showToast('🩹 补丁已写入，需重载插件生效', 'success');
    await mvPatchInspect();
  } catch (e) {
    mvPatchBodyHtml('❌ 应用失败：' + escapeHtml((e && e.message) || e), 'var(--danger)');
    showToast('❌ 应用失败：' + ((e && e.message) || e), 'error');
  }
}

async function mvPatchRestore() {
  const okRestore = await showConfirm('回滚 Marvis 插件补丁', '将把 Marvis 插件源码还原为最近一次备份（补丁生效期间的修复会被撤销）。确定回滚？', { confirmText: '回滚', confirmVariant: 'danger' });
  if (!okRestore) return;
  mvPatchBodyHtml('正在回滚…');
  try {
    const r = await window.dshManager.restoreMarvisPluginPatch({});
    if (!r || r.ok === false) {
      mvPatchBodyHtml('❌ ' + escapeHtml((r && (r.message || r.reason)) || '回滚失败'), 'var(--danger)');
      showToast('❌ 回滚失败', 'error');
      return;
    }
    mvPatchBodyHtml('<div style="color:var(--success);">✅ 已回滚 ' + (r.restored || []).length + ' 个文件</div><div style="margin-top:4px;color:var(--text-dim);">来源备份：<code>' + escapeHtml(r.backupDir) + '</code></div><div style="margin-top:4px;color:var(--warning);">需重载插件后生效。</div>');
    showToast('↩️ 已回滚，需重载插件生效', 'success');
    await mvPatchInspect();
  } catch (e) {
    mvPatchBodyHtml('❌ 回滚失败：' + escapeHtml((e && e.message) || e), 'var(--danger)');
    showToast('❌ 回滚失败：' + ((e && e.message) || e), 'error');
  }
}

async function loadLLMRoutingUI() {
  const body = document.getElementById('llmRoutingBody');
  if (!body) return;
  body.innerHTML = '<div style="color:var(--text-dim);padding:8px 0;">加载中…</div>';
  // 拉取内置能力路由插件安装状态（该插件让能力路由在 DSH 中真实生效）
  try {
    const st = await window.dshManager.getCapabilityRouterStatus('web');
    const el = document.getElementById('llmRouterPluginStatus');
    const btn = document.getElementById('llmRouterInstallBtn');
    if (el) {
      if (st && st.installed) {
        el.textContent = '✅ 能力路由插件已安装（随 DSH 启动自动生效）';
        el.style.color = 'var(--success)';
      } else {
        el.textContent = '⚠️ 能力路由插件未安装（配置保存后 DSH 不会自动切换模型）';
        el.style.color = 'var(--warning)';
      }
      // DSH 解析 profile 插件需要 Node >= 22（内部模块加载器门槛）
      if (st && st.node && st.node.major && st.node.major < 22) {
        el.textContent = '⚠️ ' + el.textContent + '（当前 Node ' + (st.node.version || '?') + ' 低于 22，DSH 无法加载 profile 插件，请在「环境检测」页安装便携版 Node）';
        el.style.color = 'var(--danger)';
      }
      if (st && st.node && st.node.source === 'portable') {
        el.title = '能力路由运行时: 便携版 Node ' + st.node.version;
      } else if (st && st.node && st.node.version) {
        el.title = '能力路由运行时: 系统 Node ' + st.node.version;
      }
    }
    if (btn) btn.style.display = st && st.installed ? 'none' : 'inline-block';
  } catch (e2) {
    const el = document.getElementById('llmRouterPluginStatus');
    if (el) el.textContent = '能力路由插件：状态检测失败';
  }
  try {
    const routing = await window.dshManager.getLLMRouting();
    __llmRoutingModels = await window.dshManager.listCapabilityModels();
    const en = document.getElementById('llmRoutingEnabled');
    if (en) en.checked = routing.enabled;
    renderLLMRoutingTable(routing, __llmRoutingModels);
  } catch (e) {
    body.innerHTML = '<div style="color:var(--danger);padding:8px 0;">加载失败：' + escapeHtml(e && e.message || e) + '</div>';
  }
}

async function installCapabilityRouterUI() {
  const btn = document.getElementById('llmRouterInstallBtn');
  if (btn) { btn.disabled = true; btn.textContent = '⏳ 安装中…'; }
  try {
    const r = await window.dshManager.installCapabilityRouter('web');
    if (r && r.success) {
      showToast('✅ 能力路由插件已安装，重启 DSH 后生效', 'success');
      await loadLLMRoutingUI();
    } else {
      showToast('❌ 安装失败：' + ((r && r.error) || '未知错误'), 'error');
    }
  } catch (e) {
    showToast('❌ 安装失败：' + (e && e.message || e), 'error');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '⬇️ 安装能力路由插件'; }
  }
}

function renderLLMRoutingTable(routing, models) {
  const body = document.getElementById('llmRoutingBody');
  if (!body) return;
  const caps = (routing.capabilities && typeof routing.capabilities === 'object') ? routing.capabilities : {};
  const providerKeys = [];
  for (const m of models) if (!providerKeys.includes(m.providerKey)) providerKeys.push(m.providerKey);
  const rows = LLM_CAPABILITIES.map(function (cap) {
    const cur = caps[cap.key] || {};
    const selProvider = cur.provider || '';
    const selModel = cur.model || '';
    const providerOpts = ['<option value="">未配置</option>'].concat(providerKeys.map(function (pk) {
      const mm = models.find(function (x) { return x.providerKey === pk; });
      const label = pk + (mm && mm.provider ? ' (' + mm.provider + ')' : '');
      return '<option value="' + escapeAttr(pk) + '"' + (pk === selProvider ? ' selected' : '') + '>' + escapeHtml(label) + '</option>';
    })).join('');
    const modelOpts = ['<option value="">选择模型</option>'].concat(models.filter(function (x) { return x.providerKey === selProvider; }).map(function (x) {
      return '<option value="' + escapeAttr(x.model) + '"' + (x.model === selModel ? ' selected' : '') + '>' + escapeHtml(x.model) + '</option>';
    })).join('');
    const isDefault = routing.defaultCapability === cap.key;
    const notice = cap.notice ? '<div style="font-size:11px;color:var(--warning);margin-top:3px;">' + cap.notice + '</div>' : '';
    return '<tr data-caprow="' + cap.key + '"' + (cap.notice ? ' style="opacity:.92"' : '') + '>' +
      '<td><strong>' + cap.name + '</strong><div style="font-size:11px;color:var(--text-dim);">' + cap.desc + '</div>' + notice + '</td>' +
      '<td><select data-role="provider" onchange="updateCapabilityModelSelect(this)">' + providerOpts + '</select></td>' +
      '<td><select data-role="model">' + modelOpts + '</select></td>' +
      '<td>' +
        '<button class="btn btn-sm btn-ghost" onclick="applyCapabilityDefault(\'' + cap.key + '\')">⭐ 设为默认</button>' +
        (isDefault ? ' <span class="badge badge-green">当前默认</span>' : '') +
      '</td>' +
      '<td><button class="btn btn-sm btn-ghost" onclick="testCapabilityRoute(\'' + cap.key + '\')">🔍 解析</button></td>' +
    '</tr>';
  }).join('');
  const noProvider = models.length === 0 ? '<div style="color:var(--warning);padding:6px 0;">⚠️ 暂无已配置的 LLM 提供商/模型，请先在「LLM 提供商」中添加。</div>' : '';
  body.innerHTML =
    '<table class="table"><thead><tr><th>能力</th><th>Provider（路由）</th><th>模型</th><th>默认</th><th>解析</th></tr></thead>' +
    '<tbody>' + rows + '</tbody></table>' +
    '<div style="margin-top:8px;font-size:12px;color:var(--text-dim);">' +
      '💡 说明：能力路由通过内置插件 @dsh-manager/dsh-capability-router 在 DSH 中真实生效——' +
      '开启后，每次请求会按消息内容自动切换模型：含图片 → 识图模型，含代码 → 代码模型，其余 → 语义/默认模型；' +
      '未配置的能力自动沿用会话当前模型，绝不影响未配置项。' +
      '「⭐ 设为默认」额外把该能力模型写入 DSH 的 agent-default-model（仅对 DSH 新建会话生效；已有会话请在 DSH 新建会话后验证）；' +
      '「🔍 解析」显示该能力当前解析到的 provider/model 及密钥环境变量；' +
      '「📡 路由日志」显示插件运行时真实记录——[loaded] 插件已加载、[attached] 会话已挂载路由、[route] 本次请求从哪个模型切到哪个模型（发一条含代码/图片的消息后刷新即可看到）。' +
      '保存后需要重启 DSH（或等待 DSH 热加载）才能应用新映射。' +
    '</div>' + noProvider;
}

function updateCapabilityModelSelect(sel) {
  const tr = sel.closest('tr');
  if (!tr) return;
  const provider = sel.value;
  const modelSel = tr.querySelector('select[data-role="model"]');
  if (!modelSel) return;
  const opts = ['<option value="">选择模型</option>'].concat(__llmRoutingModels.filter(function (x) { return x.providerKey === provider; }).map(function (x) {
    return '<option value="' + escapeAttr(x.model) + '">' + escapeHtml(x.model) + '</option>';
  })).join('');
  modelSel.innerHTML = opts;
}

function collectLLMRoutingTable() {
  const capabilities = {};
  document.querySelectorAll('#llmRoutingBody tr[data-caprow]').forEach(function (tr) {
    const cap = tr.getAttribute('data-caprow');
    const p = tr.querySelector('select[data-role="provider"]');
    const m = tr.querySelector('select[data-role="model"]');
    if (p && m && p.value && m.value) capabilities[cap] = { provider: p.value, model: m.value };
  });
  return capabilities;
}

async function saveLLMRoutingConfig(notify) {
  const en = document.getElementById('llmRoutingEnabled');
  const capabilities = collectLLMRoutingTable();
  try {
    const cur = await window.dshManager.getLLMRouting();
    const saved = await window.dshManager.saveLLMRouting({
      enabled: en ? en.checked : true,
      defaultCapability: cur.defaultCapability || 'semantic',
      capabilities: capabilities,
    });
    if (notify) showToast('✅ 能力路由配置已保存（' + Object.keys(saved.capabilities).length + ' 项能力）');
    renderLLMRoutingTable(saved, __llmRoutingModels);
    return saved;
  } catch (e) {
    if (notify) showToast('❌ 保存失败：' + (e && e.message || e));
    console.error('saveLLMRoutingConfig failed:', e);
    throw e;
  }
}

async function applyCapabilityDefault(cap) {
  // 生图能力：DSH 当前版本不支持图片输出，禁止设为默认，避免所有请求走向不可用路径
  const capDef = LLM_CAPABILITIES.find(function (x) { return x.key === cap; });
  if (capDef && capDef.notice) {
    showToast('⚠️ 「' + capDef.name + '」' + capDef.notice, 'warning');
    return;
  }
  try {
    await saveLLMRoutingConfig();
    const result = await window.dshManager.applyDefaultModel(cap);
    showToast('✅ 已将「' + cap + '」应用为 DSH 默认模型：' + result.provider + ' / ' + result.model + '（仅对新建立的会话生效；已有会话请在 DSH 新建会话后验证）', 'success', 9000);
    await loadLLMRoutingUI();
  } catch (e) {
    showToast('❌ ' + (e && e.message || e));
  }
}

async function testCapabilityRoute(cap) {
  try {
    const r = await window.dshManager.resolveCapability(cap);
    showToast('🧭 「' + cap + '」→ provider=' + r.provider + ' model=' + r.model + '\nAPI Key: ' + r.apiKeyEnv + '\nBase URL: ' + r.baseURL);
  } catch (e) {
    showToast('❌ ' + (e && e.message || e));
  }
}

// 打开/关闭「📡 路由日志」面板；首次打开即刷新
function toggleCapabilityRouterLog() {
  const panel = document.getElementById('llmRouterLogPanel');
  if (!panel) return;
  const show = panel.style.display === 'none';
  panel.style.display = show ? 'block' : 'none';
  if (show) refreshCapabilityRouterLog();
}

// 读取能力路由插件的运行时事件日志（~/.dsh/manager/capability-router.log）
async function refreshCapabilityRouterLog() {
  const contentEl = document.getElementById('llmRouterLogContent');
  if (!contentEl) return;
  contentEl.textContent = '加载中…';
  try {
    const res = await window.dshManager.readCapabilityRouterLog();
    if (!res || !res.exists) {
      contentEl.textContent = '📭 ' + (res && res.message || '尚无路由日志（插件未加载或尚未触发过路由）');
      return;
    }
    if (!res.lines || res.lines.length === 0) {
      contentEl.textContent = '📭 日志文件存在但暂无记录（DSH 重启后插件加载时应写入 [loaded] 行）';
      return;
    }
    contentEl.textContent = res.lines.join(String.fromCharCode(10));
  } catch (err) {
    contentEl.textContent = '❌ 读取路由日志失败: ' + ((err && err.message) || String(err));
  }
}

// ====== 能力路由结束 ======

// ====== AI 生图（直接调 OpenAI 兼容 /images/generations，保存到本地） ======
let __imagegenModels = [];
let __imagegenLastResult = null;

async function renderImageGenPage() {
  const root = document.getElementById('imagegenContent');
  if (!root) return;
  root.innerHTML = '<div style="color:var(--text-dim);padding:12px 0;">加载中…</div>';
  try {
    const res = await window.dshManager.listCapabilityModels();
    __imagegenModels = Array.isArray(res) ? res : [];
  } catch (e) {
    __imagegenModels = [];
    console.warn('listCapabilityModels failed:', e);
  }
  let dirInfo = '';
  try {
    const d = await window.dshManager.imagegenGetDir();
    if (d && d.dir) dirInfo = d.dir;
  } catch (e) { /* ignore */ }

  const providerKeys = [...new Set(__imagegenModels.map(function (m) { return m.providerKey; }))].sort();
  const providerOpts = ['<option value="">选择 Provider</option>'].concat(providerKeys.map(function (pk) {
    const mm = __imagegenModels.find(function (x) { return x.providerKey === pk; });
    const label = (mm && mm.baseURL ? pk + ' (' + mm.baseURL + ')' : pk);
    return '<option value="' + escapeAttr(pk) + '">' + escapeHtml(label) + '</option>';
  })).join('');

  root.innerHTML = `
    <div class="card" style="margin-bottom:16px;">
      <div class="card-header">
        <span class="card-title">🎨 AI 生图</span>
        <span class="badge badge-blue">本地保存</span>
      </div>
      <div class="card-body">
        <div style="color:var(--text-dim);font-size:12px;margin-bottom:12px;">
          直接调用选中的生图模型（OpenAI 兼容 /images/generations）生成图片并保存到本地。
          请选择真正支持生图的模型（如 dall-e-3 / gpt-image / glm-image / flux 等）。
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-bottom:12px;">
          <div>
            <label class="form-label">Provider</label>
            <select id="igProvider" class="input" onchange="igOnProviderChange()">${providerOpts}</select>
          </div>
          <div>
            <label class="form-label">生图模型</label>
            <select id="igModel" class="input"><option value="">先选 Provider</option></select>
          </div>
        </div>
        <div style="margin-bottom:12px;">
          <label class="form-label">提示词</label>
          <textarea id="igPrompt" class="input" rows="4" placeholder="描述你想生成的图片，例如：一只戴着宇航员头盔的橘猫，赛博朋克风格"></textarea>
        </div>
        <div style="display:flex;gap:12px;align-items:center;flex-wrap:wrap;">
          <label class="form-label" style="margin:0;">尺寸</label>
          <select id="igSize" class="input" style="width:auto;">
            <option value="1024x1024">1024×1024</option>
            <option value="1792x1024">1792×1024</option>
            <option value="1024x1792">1024×1792</option>
          </select>
          <button class="btn btn-primary" onclick="igGenerate()">✨ 生成图片</button>
          <button class="btn btn-secondary" onclick="igOpenFolder()">📂 打开图片文件夹</button>
        </div>
        <div style="margin-top:8px;font-size:12px;color:var(--text-dim);">
          保存目录：${escapeHtml(dirInfo) || '（获取中…）'}
        </div>
      </div>
    </div>
    <div id="igResult">
      <div class="card"><div class="card-body"><div class="empty-state"><div class="empty-state-icon">🖼️</div><div class="empty-state-title">尚未生成图片</div><div class="empty-state-desc">选择 Provider 与生图模型，输入提示词后点击「✨ 生成图片」</div></div></div></div>
    </div>
  `;
}

function igOnProviderChange() {
  const pk = document.getElementById('igProvider').value;
  const modelSel = document.getElementById('igModel');
  if (!modelSel) return;
  const list = __imagegenModels.filter(function (m) { return m.providerKey === pk; });
  const seen = {};
  const uniq = [];
  for (const m of list) { if (!seen[m.model]) { seen[m.model] = 1; uniq.push(m.model); } }
  modelSel.innerHTML = ['<option value="">选择模型</option>'].concat(uniq.map(function (mdl) {
    return '<option value="' + escapeAttr(mdl) + '">' + escapeHtml(mdl) + '</option>';
  })).join('');
}

async function igGenerate() {
  const providerKey = document.getElementById('igProvider').value;
  const model = document.getElementById('igModel').value;
  const prompt = document.getElementById('igPrompt').value.trim();
  const size = document.getElementById('igSize').value;
  if (!providerKey) { showToast('⚠️ 请先选择 Provider'); return; }
  if (!model) { showToast('⚠️ 请先选择生图模型'); return; }
  if (!prompt) { showToast('⚠️ 请输入提示词'); return; }
  const btn = document.querySelector('#igGenerateBtn') || null;
  const resultBox = document.getElementById('igResult');
  if (resultBox) {
    resultBox.innerHTML = '<div class="card"><div class="card-body"><div style="color:var(--text-dim);padding:12px;">⏳ 正在生成（生图模型较慢，可能需要 1~4 分钟）…</div></div></div>';
  }
  try {
    const res = await window.dshManager.imagegenGenerate({ providerKey, model, prompt, size });
    if (!res || !res.success) {
      const errMsg = (res && res.error) || '生成失败';
      if (resultBox) {
        resultBox.innerHTML = '<div class="card"><div class="card-body"><div style="color:var(--danger,var(--error,#d33));padding:12px;">❌ ' + escapeHtml(errMsg) + '</div></div></div>';
      }
      showToast('❌ ' + errMsg);
      return;
    }
    // 读图片转 data URL 预览（CSP 不允许 file:）
    let dataUrl = '';
    try {
      const img = await window.dshManager.imagegenReadImage(res.path);
      if (img && img.success) dataUrl = img.dataUrl;
    } catch (e) { /* ignore */ }
    __imagegenLastResult = res;
    if (resultBox) {
      resultBox.innerHTML = `
        <div class="card">
          <div class="card-body">
            <div style="color:var(--success,#0a0);margin-bottom:8px;">✅ 生成成功</div>
            <div style="margin-bottom:12px;">
              ${dataUrl ? '<img src="' + dataUrl + '" alt="生成图片" style="max-width:100%;max-height:480px;border:1px solid var(--border,#ddd);border-radius:6px;"/>' : '（无法预览，请打开文件夹查看）'}
            </div>
            <div style="font-size:12px;color:var(--text-dim);">
              模型：${escapeHtml(res.model)}<br/>
              保存位置：${escapeHtml(res.path)}<br/>
              （尺寸 ${res.size || '1024x1024'}）
            </div>
            <div style="margin-top:10px;">
              <button class="btn btn-sm btn-secondary" onclick="igOpenFolder()">📂 打开文件夹</button>
            </div>
          </div>
        </div>
      `;
    }
    showToast('✅ 图片已保存到 ' + res.path);
  } catch (e) {
    const msg = (e && e.message) || String(e);
    if (resultBox) {
      resultBox.innerHTML = '<div class="card"><div class="card-body"><div style="color:var(--danger,var(--error,#d33));padding:12px;">❌ ' + escapeHtml(msg) + '</div></div></div>';
    }
    showToast('❌ ' + msg);
  }
}

async function igOpenFolder() {
  try {
    const res = await window.dshManager.imagegenOpenFolder();
    if (!res || !res.success) showToast('⚠️ 无法打开图片文件夹');
  } catch (e) {
    showToast('⚠️ 无法打开图片文件夹: ' + (e && e.message || e));
  }
}

// ====== AI 生图结束 ======

async function renderYAMLEditorTab() {
  let config = { settings: {}, credentials: {} };
  try { config = await window.dshManager.getAllConfig(); } catch (e) { console.warn('[dsh-manager] ignored error:', e?.message || e); }
  const settings = config.settings || {};
  const yamlStr = objToYAMLStr(settings);
  return `
    <div class="card">
      <div class="card-header">
        <span class="card-title">📝 settings.yaml 编辑器</span>
        <div style="display:flex;gap:8px;">
          <button class="btn btn-sm btn-primary" onclick="saveYAMLConfig()">💾 保存</button>
          <button class="btn btn-sm btn-secondary" onclick="refreshYAMLEditor()">🔄 刷新</button>
        </div>
      </div>
      <div class="card-body">
        <p style="font-size:12px;color:var(--text-dim);margin-bottom:8px;">📁 ~/.dsh/settings.yaml — 编辑 YAML 配置后点击保存</p>
        <p style="font-size:12px;color:var(--warning);margin-bottom:8px;">🔒 安全提示：历史遗留的明文密钥（llm.&lt;名称&gt;.apiKey）不会在此显示，也不会被保存动作清除；如需迁移明文密钥，请在「LLM 提供商」页编辑该条目并保存。</p>
        <textarea id="yamlEditor" class="yaml-editor" spellcheck="false">${yamlStr.replace(/</g, '&lt;').replace(/>/g, '&gt;')}</textarea>
        <div id="yamlEditorStatus" style="margin-top:8px;font-size:12px;"></div>
      </div>
    </div>
  `;
}

async function renderPresetsTab() {
  const config = await window.dshManager.getAllConfig();
  const agentPresets = config.settings?.['agent-presets'] || {};
  // 兼容 DSH 官方格式：agent-presets.default = 'preset-id'（字符串）
  const defaultRef = typeof agentPresets === 'object' && !Array.isArray(agentPresets)
    ? (typeof agentPresets.default === 'string' ? agentPresets.default : '')
    : '';
  const entries = Object.entries(agentPresets).filter(([k]) => k !== 'default');

  // 扫描磁盘真实预设目录（用户级 + 内置），获取完整预设列表与元数据
  let dirPresets = [];
  try {
    dirPresets = await window.dshManager.listAgentPresetDirs();
  } catch (e) { console.warn('[dsh-manager] ignored error:', e?.message || e); }

  const currentDefault = defaultRef
    || (dirPresets.find(p => p.isDefault)?.id || '');

  const presetsHtml = dirPresets.map(p => `
    <tr>
      <td><code>${escapeHtml(p.id)}</code></td>
      <td>
        <strong>${escapeHtml(p.name)}</strong>
        ${p.kind === 'bundled' ? ' <span class="badge badge-gray">内置</span>' : ' <span class="badge badge-blue">用户</span>'}
        ${p.id === currentDefault ? ' <span class="badge badge-green">⭐ 当前默认</span>' : ''}
      </td>
      <td style="font-size:11px;color:var(--text-dim);max-width:220px;word-break:break-all;">${escapeHtml(p.path)}</td>
      <td>
        <button class="btn btn-sm btn-ghost" onclick="viewAgentPreset('${escapeAttr(p.id)}')" title="查看 agent.cordis.yml 内容">👁 查看</button>
        ${p.id !== currentDefault
          ? `<button class="btn btn-sm btn-primary" onclick="setDefaultAgentPreset('${escapeAttr(p.id)}', this)">⭐ 设为默认</button>`
          : '<span style="font-size:11px;color:var(--text-dim);">已为默认</span>'}
      </td>
    </tr>`).join('');

  return `
    <div class="card">
      <div class="card-header">
        <span class="card-title">🧠 Agent Presets（${dirPresets.length}）</span>
        <span style="font-size:12px;color:var(--text-dim);">当前默认：<code>${escapeHtml(currentDefault || '（未设置）')}</code></span>
      </div>
      <div class="card-body">
        ${dirPresets.length === 0
          ? '<p style="color:var(--text-dim);">未发现 Agent Preset 目录（~/.dsh/.agent-presets/ 下应包含 <code>agent.cordis.yml</code>）。</p>'
          : `
            <div class="table-wrap"><table class="table">
              <thead><tr><th>ID</th><th>名称</th><th>路径</th><th>操作</th></tr></thead>
              <tbody>${presetsHtml}</tbody>
            </table></div>
            <p style="font-size:11px;color:var(--text-dim);margin-top:8px;">💡 设置默认预设后，新建会话将使用该预设的组合（persona / 工具 / 技能编排）。修改生效需新建会话。</p>
          `}
        ${entries.length > 0 ? `
          <div style="margin-top:12px;border-top:1px solid var(--border);padding-top:8px;">
            <div style="font-size:12px;color:var(--text-dim);margin-bottom:4px;">settings.yaml 中 agent-presets 段的配置条目：</div>
            <div class="table-wrap"><table class="table"><thead><tr><th>ID</th><th>名称</th><th>路径</th></tr></thead><tbody>
              ${entries.map(([id, conf]) => {
                const name = typeof conf === 'string' ? conf : (conf?.name || id);
                const path = typeof conf === 'string' ? '' : (conf?.path || '-');
                return `<tr><td><code>${escapeHtml(id)}</code></td><td><strong>${escapeHtml(name)}</strong>${typeof conf === 'string' ? ' <span class="badge badge-blue">默认引用</span>' : ''}</td><td style="font-size:12px;color:var(--text-dim);">${escapeHtml(path)}</td></tr>`;
              }).join('')}
            </tbody></table></div>
          </div>` : ''}
      </div>
    </div>
  `;
}

async function viewAgentPreset(id) {
  try {
    const detail = await window.dshManager.getAgentPresetDetail(id);
    const modal = document.createElement('div');
    modal.className = 'modal-overlay active';
    modal.innerHTML = `
      <div class="modal" style="min-width:640px;max-width:760px;">
        <div class="modal-header">
          <h3 class="modal-title">📄 Agent Preset: <code>${escapeHtml(id)}</code></h3>
          <button class="modal-close" onclick="this.closest('.modal-overlay').remove()">×</button>
        </div>
        <div class="modal-body" style="max-height:65vh;overflow:auto;">
          <p style="font-size:11px;color:var(--text-dim);margin-bottom:6px;">${escapeHtml(detail.path)}</p>
          <pre class="code-textarea" style="margin:0;white-space:pre-wrap;word-break:break-all;font-size:12px;">${escapeHtml(detail.content)}</pre>
        </div>
        <div class="modal-footer">
          <button class="btn btn-secondary" onclick="this.closest('.modal-overlay').remove()">关闭</button>
        </div>
      </div>`;
    document.body.appendChild(modal);
  } catch (err) {
    showToast('读取预设失败: ' + err.message, 'error');
  }
}

async function setDefaultAgentPreset(id, btn) {
  if (!btn) return;
  btn.disabled = true;
  const orig = btn.textContent;
  btn.textContent = '设置中…';
  try {
    await window.dshManager.setDefaultAgentPreset(id);
    showToast(`✅ 已将「${id}」设为默认 Agent Preset（新会话生效）`, 'success', 6000);
    openSettingsTab('presets');
  } catch (err) {
    btn.disabled = false;
    btn.textContent = orig;
    showToast('设置失败: ' + err.message, 'error');
  }
}

// ====== 内置内容管理（随包技能/插件自动安装） ======
async function renderBundledContentTab() {
  let status = null;
  try {
    status = await window.dshManager.getBundledContentStatus();
  } catch (e) { console.warn('[dsh-manager] ignored error:', e?.message || e); }

  const skills = status?.skills || {};
  const skillRows = Object.keys(skills).sort().map(name => {
    const s = skills[name];
    const t = s?.syncedAt ? new Date(s.syncedAt).toLocaleString() : '-';
    return `<tr><td><code>${escapeHtml(name)}</code></td><td style="font-size:12px;color:var(--text-dim);">${escapeHtml(t)}</td></tr>`;
  }).join('');

  return `
    <div class="card" style="margin-bottom:16px;">
      <div class="card-header">
        <span class="card-title">📦 内置内容自动安装</span>
        <span style="font-size:12px;color:var(--text-dim);">${status?.lastSyncAt ? '上次同步：' + new Date(status.lastSyncAt).toLocaleString() : '尚未同步'}</span>
      </div>
      <div class="card-body">
        <p style="font-size:13px;color:var(--text-secondary);line-height:1.7;margin-bottom:12px;">
          dsh-manager 随包携带内置技能（dsh-skills：公文 / PPT / 联网搜索 / 方法论等 9 个技能）与内置插件（能力路由 / dsh-skills）。
          启动时会自动同步到 <code>~/.dsh/skills</code> 并安装内置插件，开箱即用；内置技能有更新时自动覆盖旧版，你手动修改过的本地副本在内置未变化时不会被覆盖。
        </p>
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px;">
          <button class="btn btn-sm btn-primary" onclick="syncBundledSkillsUI(this)">🔁 立即同步技能</button>
          <button class="btn btn-sm btn-secondary" onclick="installBundledPluginsUI(this)">🔌 安装内置插件</button>
        </div>
        <div id="bundledContentStatus" style="font-size:12px;color:var(--text-dim);margin-bottom:8px;"></div>
        ${skillRows ? `
          <div class="table-wrap"><table class="table">
            <thead><tr><th>技能</th><th>上次同步</th></tr></thead>
            <tbody>${skillRows}</tbody>
          </table></div>` : '<p style="color:var(--text-dim);">尚无技能同步记录（启动 dsh-manager 后自动同步，或点上方按钮手动同步）。</p>'}
      </div>
    </div>
  `;
}

async function syncBundledSkillsUI(btn) {
  if (!btn) return;
  btn.disabled = true;
  const orig = btn.textContent;
  btn.textContent = '同步中…';
  const st = document.getElementById('bundledContentStatus');
  try {
    const r = await window.dshManager.syncBundledSkills();
    const changed = (r.results || []).filter(x => x.action === 'installed' || x.action === 'updated');
    if (st) st.textContent = r.error
      ? `⚠️ ${r.error}`
      : `✅ 同步完成：新装/更新 ${r.synced} 个（${changed.map(x => x.name).join(', ') || '无'}），跳过 ${r.skipped} 个`;
    showToast(r.error ? ('同步失败: ' + r.error) : `✅ 内置技能同步完成（${r.synced} 个更新，${r.skipped} 个跳过）`, r.error ? 'error' : 'success');
    openSettingsTab('bundled');
  } catch (err) {
    if (st) st.textContent = '❌ 同步失败: ' + err.message;
    showToast('同步失败: ' + err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
}

async function installBundledPluginsUI(btn) {
  if (!btn) return;
  btn.disabled = true;
  const orig = btn.textContent;
  btn.textContent = '安装中…';
  const st = document.getElementById('bundledContentStatus');
  try {
    const r = await window.dshManager.installBundledPlugins('web');
    const parts = [];
    if (r.capabilityRouter) parts.push('能力路由: ' + (r.capabilityRouter.already ? '已安装' : (r.capabilityRouter.success ? '✅' : '❌ ' + (r.capabilityRouter.error || ''))));
    if (r.dshSkills) parts.push('dsh-skills: ' + (r.dshSkills.already ? '已安装' : (r.dshSkills.success ? '✅' : '❌ ' + (r.dshSkills.error || ''))));
    if (st) st.textContent = '🔌 ' + parts.join('；');
    showToast('🔌 内置插件安装完成', 'success', 6000, {
      actionLabel: '🔄 重启 DSH',
      action: () => {
        window.dshManager.restartDSH().then(() => showToast('重启成功，插件已加载', 'success'))
          .catch(err => showToast('重启失败: ' + err.message, 'error'));
      }
    });
  } catch (err) {
    if (st) st.textContent = '❌ 安装失败: ' + err.message;
    showToast('安装失败: ' + err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
}

async function setManagerSetting(key, value) {
  try { await window.dshManager.setConfig(key, value); showToast('设置已保存', 'success'); }
  catch (err) { showToast('保存失败: ' + err.message, 'error'); }
}

async function setReplyLanguage(lang) {
  try {
    await window.dshManager.setReplyLanguage(lang);
    showToast('已保存，新会话生效', 'success');
  } catch (err) {
    showToast('保存失败: ' + err.message, 'error');
  }
}

async function showLLMProviderForm(editName, editAdapter) {
  let name = '', provider = 'openai', model = '', baseUrl = '', confModels = null, apiKeyEnv = '', adapter = editAdapter || '';
  // 安全约束：密钥明文绝不在表单中回显/预填。apiKey 恒为空，
  // 仅通过「是否已配置」状态提示用户；用户输入新 Key 才提交覆盖。
  let hasLegacyPlainKey = false;
  let hasStoredKey = false;
  if (editName) {
    try {
      const config = await window.dshManager.getAllConfig();
      let conf = config.settings?.llm?.[editName];
      if (conf) {
        // 历史格式（settings.llm.<name>）：只读取非敏感字段，apiKey 明文不回填
        name = editName; provider = conf.provider || 'openai'; model = conf.model || '';
        baseUrl = conf.baseUrl || ''; confModels = Array.isArray(conf.models) ? conf.models : null; adapter = '';
        hasLegacyPlainKey = conf.apiKeyConfigured === true || (typeof conf.apiKey === 'string' && conf.apiKey.trim().length > 0);
        apiKeyEnv = conf.apiKeyEnv || '';
      } else if (editAdapter) {
        // 官方格式 settings.llm-<adapter>.providers.<name>
        conf = config.settings?.['llm-' + editAdapter]?.providers?.[editName];
        if (conf) {
          name = editName; provider = editAdapter; baseUrl = conf.baseURL || ''; apiKeyEnv = conf.apiKeyEnv || ''; adapter = editAdapter;
          confModels = Array.isArray(conf.models) ? conf.models : [];
          const firstModel = confModels[0];
          model = firstModel ? (typeof firstModel === 'string' ? firstModel : firstModel.id || '') : '';
        }
      }
      // 凭据文件只下发「是否已配置」状态（config:get-all 不再返回明文）
      if (apiKeyEnv && config.credentials) {
        const refs = config.credentials.refs || {};
        const records = config.credentials.records || {};
        const entry = refs[apiKeyEnv] || records[apiKeyEnv];
        hasStoredKey = entry ? entry.configured !== false : !!config.credentials[apiKeyEnv];
      }
    } catch (e) { console.warn('[dsh-manager] ignored error:', e?.message || e); }
  }
  // 供「获取模型」复用已保存密钥：密钥不回显，主进程凭此引用名从凭据文件解析
  window.__llmFormEditName = editName || '';
  window.__llmFormCredRef = apiKeyEnv || '';
  const modal = document.createElement('div');
  modal.className = 'modal-overlay active';
  modal.innerHTML = `
    <div class="modal" style="min-width:480px;max-width:560px;">
      <h3 class="modal-title">${editName ? '✏️ 编辑 LLM 提供商' : '➕ 添加 LLM 提供商'}</h3>
      <div class="modal-body">
        <input type="hidden" id="llm-edit-adapter" value="${adapter}">
        <input type="hidden" id="llm-apikeyenv" value="${apiKeyEnv}">
        <div class="form-group"><label class="form-label">名称 *</label><input class="input" id="llm-name" value="${name}" placeholder="例如: default, my-gpt4" ${editName ? 'readonly' : ''}></div>
        <div class="form-group">
          <label class="form-label">提供商类型 *</label>
          <select class="input" id="llm-provider" onchange="updateLLMProviderModelHints(this.value)">
            <option value="pi-ai" ${provider === 'pi-ai' ? 'selected' : ''}>OpenAI 兼容 / 自定义网关（pi-ai，DSH 通用适配器）</option>
            <option value="openai" ${provider === 'openai' ? 'selected' : ''}>OpenAI</option>
            <option value="deepseek" ${provider === 'deepseek' ? 'selected' : ''}>DeepSeek</option>
            <option value="anthropic" ${provider === 'anthropic' ? 'selected' : ''}>Anthropic Claude</option>
            <option value="google" ${provider === 'google' ? 'selected' : ''}>Google Gemini</option>
            <option value="azure" ${provider === 'azure' ? 'selected' : ''}>Azure OpenAI</option>
            <option value="ollama" ${provider === 'ollama' ? 'selected' : ''}>Ollama (本地)</option>
            <option value="openai-compatible" ${provider === 'openai-compatible' ? 'selected' : ''}>OpenAI 兼容接口（旧）</option>
          </select>
          <p class="form-hint" style="color:var(--text-dim);margin-top:4px;">提示：DSH 0.1.2 只注册 pi-ai 通用适配器，所有类型保存时都会归一化为 pi-ai 命名空间，确保 DSH 能读取。</p>
        </div>
        <div class="form-group"><label class="form-label">模型名称 *</label>
          <div style="display:flex;gap:8px;">
            <input class="input" id="llm-model" value="${model}" placeholder="例如: gpt-4o, deepseek-chat" style="flex:1;">
            <button class="btn btn-sm btn-ghost" id="fetchLLMModelBtn" onclick="fetchLLMModels()" title="调用提供商 API 获取可用模型列表">🔍 获取模型</button>
          </div>
          <div id="llm-model-results" style="display:none;margin-top:8px;">
            <div style="display:flex;align-items:center;gap:10px;margin-bottom:6px;flex-wrap:wrap;">
              <label style="display:flex;align-items:center;gap:4px;font-size:12px;color:var(--text-secondary);cursor:pointer;">
                <input type="checkbox" id="llm-model-selectall" onchange="toggleAllModels(this.checked)"> 全选
              </label>
              <button class="btn btn-sm btn-ghost" onclick="toggleAllModels(false)">全取消</button>
              <span id="llm-model-count" style="font-size:12px;color:var(--text-dim);"></span>
              <button class="btn btn-sm btn-secondary" onclick="fillCheckedModelsToInput()" title="将已勾选模型填入上方模型名称（默认取第一个）">⬇ 应用到输入框</button>
            </div>
            <div id="llm-model-list" style="max-height:220px;overflow-y:auto;border:1px solid var(--border);border-radius:6px;padding:4px;background:var(--bg-input);"></div>
          </div>
          <p class="form-hint" id="modelHint">不同提供商支持的模型名称不同，点击"获取模型"可自动拉取可用列表，勾选多个模型保存；已勾选模型可在右侧填写「上下文窗口 / 最大输出 token」（正整数，或 128K / 1M 写法，留空使用提供商默认）</p></div>
        <div class="form-group">
          <label class="form-label">API Key</label>
          <div style="display:flex;gap:8px;"><input class="input" id="llm-apikey" type="password" value="" placeholder="${hasLegacyPlainKey || hasStoredKey ? '已保存密钥，留空保持不变' : 'sk-...'}" autocomplete="new-password" style="flex:1;"><button class="btn btn-sm btn-ghost" onclick="toggleApiKeyVisibility()" title="显示/隐藏">👁</button></div>
          ${hasLegacyPlainKey
            ? '<p class="form-hint" style="color:var(--warning);">检测到该提供商在设置中以明文保存过密钥。出于安全考虑不再回显；直接保存会把明文迁移进凭据文件并从设置中清除，留空则沿用原密钥。</p>'
            : (hasStoredKey
              ? '<p class="form-hint" style="color:var(--success);">密钥已配置（引用名 <code>' + escapeHtml(apiKeyEnv) + '</code>），明文不回显；留空保持不变，填入新 Key 保存后立即生效。</p>'
              : (apiKeyEnv ? '<p class="form-hint" style="color:var(--text-secondary);">当前使用环境变量 <code>env:' + escapeHtml(apiKeyEnv) + '</code>，留空保持引用；填入新 Key 将写入凭据文件并更新引用</p>' : ''))}
        </div>
        <div class="form-group"><label class="form-label">API Base URL *</label><p class="form-hint" style="color:var(--warning);margin-top:4px;">必填：DSH pi-ai 适配器要求 baseURL 非空，否则会拒绝整段模型配置</p><input class="input" id="llm-baseurl" value="${baseUrl}" placeholder="例如: https://api.openai.com/v1"></div>
        <div class="form-group" style="border-top:1px solid var(--border);padding-top:10px;">
          <label class="form-label" style="display:flex;align-items:center;gap:6px;cursor:pointer;">
            <input type="checkbox" id="llm-sync-mcc" onchange="toggleMccSyncTools(this.checked)" style="width:14px;height:14px;"> 保存后同步为「模型配置中心」档案，一键应用到：
          </label>
          <div id="llm-sync-tools" style="display:flex;flex-wrap:wrap;gap:10px;margin-top:6px;opacity:.55;pointer-events:none;">
            <label style="font-size:12px;color:var(--text-secondary);cursor:pointer;"><input type="checkbox" class="mcc-sync-tool" value="atomcode" disabled> AtomCode</label>
            <label style="font-size:12px;color:var(--text-secondary);cursor:pointer;"><input type="checkbox" class="mcc-sync-tool" value="claude-code" disabled> Claude Code</label>
            <label style="font-size:12px;color:var(--text-secondary);cursor:pointer;"><input type="checkbox" class="mcc-sync-tool" value="codex" disabled> Codex CLI</label>
            <label style="font-size:12px;color:var(--text-secondary);cursor:pointer;"><input type="checkbox" class="mcc-sync-tool" value="workbuddy" disabled> WorkBuddy</label>
          </div>
          <p class="form-hint" style="margin-top:4px;">勾选后保存会同时把模型配置写入所选软件（不勾选任何工具则仅存为档案，可稍后在「模型配置中心」页应用）</p>
        </div>
      </div>
      <div class="modal-footer">
        <button class="btn btn-secondary" onclick="this.closest('.modal-overlay').remove()">取消</button>
        <button class="btn btn-primary" onclick="saveLLMProvider()">💾 保存</button>
      </div>
    </div>
  `;
  document.body.appendChild(modal);
  // 编辑态：已有模型列表 → 渲染复选框并预勾选（与官方 models 数组一致）
  // 同时回填每个模型的上下文窗口 / 最大输出 token（数值字段，非敏感信息，可安全回显）
  if (confModels && confModels.length > 0) {
    renderModelCheckList(confModels.map(m => ({
      id: (typeof m === 'string' ? m : m.id) || '',
      ownedBy: (typeof m === 'string' ? '' : m.ownedBy) || '',
      contextWindow: typeof m === 'string' ? '' : (m.contextWindow != null ? m.contextWindow : ''),
      maxTokens: typeof m === 'string' ? '' : (m.maxTokens != null ? m.maxTokens : ''),
    })), true);
  }
}

async function saveLLMProvider() {
  const name = document.getElementById('llm-name')?.value?.trim();
  const provider = document.getElementById('llm-provider')?.value;
  const model = document.getElementById('llm-model')?.value?.trim();
  const apiKey = document.getElementById('llm-apikey')?.value?.trim();
  const baseUrl = document.getElementById('llm-baseurl')?.value?.trim();
  const adapter = document.getElementById('llm-edit-adapter')?.value?.trim() || '';
  const apiKeyEnv = document.getElementById('llm-apikeyenv')?.value?.trim() || '';
  if (!name) { showToast('请输入提供商名称', 'error'); return; }
  if (!model) { showToast('请输入模型名称', 'error'); return; }
  const providerConfig = { provider, model };
  if (apiKey) providerConfig.apiKey = apiKey;
  else if (apiKeyEnv) providerConfig.apiKeyEnv = apiKeyEnv;
  if (baseUrl) providerConfig.baseUrl = baseUrl;
  // 容量字段（上下文窗口 / 最大输出 token）：仅收集非空值，非法输入直接拦下提示
  const caps = readModelCapacities();
  const applyCapacity = (target, cap) => {
    if (!cap) return;
    const cw = parseCapacityInput(cap.contextWindow);
    const mt = parseCapacityInput(cap.maxTokens);
    if (cw !== undefined) target.contextWindow = cw;
    if (mt !== undefined) target.maxTokens = mt;
  };
  // 保存勾选的完整模型列表（对齐 DSH 官方 models 数组格式）
  const checkedModels = updateModelCheckCount();
  try {
    if (checkedModels && checkedModels.length > 0) {
      const visionSet = new Set();
      document.querySelectorAll('.llm-model-vision-cb:checked').forEach(function (cb) { visionSet.add(cb.value); });
      providerConfig.models = checkedModels.map(cb => {
        const out = { id: cb.value, ownedBy: cb.dataset.ownedby || '' };
        // DSH 发送前按模型 input 检查图片支持：视觉模型声明 input:[text,image]
        // 否则图片会被 MODEL_DOES_NOT_SUPPORT_IMAGES 拒绝（"当前模型不支持图片"）
        if (visionSet.has(cb.value) || isVisionModelName(cb.value)) out.input = ['text', 'image'];
        applyCapacity(out, caps.get(cb.value));
        return out;
      });
    } else {
      // 单选模式（未勾选模型列表）：容量字段写在提供商层级，由后端落到该模型上
      applyCapacity(providerConfig, caps.get(model));
    }
  } catch (capErr) {
    showToast('容量字段有误: ' + capErr.message, 'error');
    return;
  }
  try {
    await window.dshManager.updateLLMProvider(name, providerConfig, adapter || undefined);
    // —— 类似 cc-switch：同步为「模型配置中心」档案并一键应用到所选软件 ——
    const syncEl = document.getElementById('llm-sync-mcc');
    if (syncEl && syncEl.checked) {
      try {
        const tools = Array.from(document.querySelectorAll('.mcc-sync-tool:checked')).map(x => x.value);
        const firstModel = (providerConfig.models && providerConfig.models[0]) || providerConfig;
        const prof = await window.dshManager.saveModelProfile({
          name,
          baseUrl: providerConfig.baseUrl || '',
          model,
          apiKey: providerConfig.apiKey || '',
          apiKeyEnv: providerConfig.apiKeyEnv || '',
          contextWindow: firstModel.contextWindow || undefined,
          maxTokens: firstModel.maxTokens || undefined,
          supportsVision: (providerConfig.models || []).some(m => m.input && m.input.includes('image')) || isVisionModelName(model),
          supportsToolCall: true,
          vendor: provider,
        });
        if (prof && prof.id && tools.length > 0) {
          await window.dshManager.applyModelProfile(prof.id, tools);
        }
      } catch (syncErr) {
        showToast('LLM 提供商已保存，但同步到模型配置中心失败: ' + syncErr.message, 'error');
      }
    }
    // 统计已写入的容量字段，便于用户确认「上下文窗口 / 最大输出 token」是否已随之保存
    const capCount = (providerConfig.models || []).filter(m => m.contextWindow || m.maxTokens).length
      + ((providerConfig.contextWindow || providerConfig.maxTokens) ? 1 : 0);
    const capMsg = capCount > 0 ? '，已写入容量配置 ' + capCount + ' 项' : '';
    showToast('✅ LLM 提供商 "' + name + '" 已保存（' + (providerConfig.models ? providerConfig.models.length + ' 个模型' : '1 个模型') + capMsg + '）', 'success', 8000, {
      actionLabel: '🔄 重启 DSH 生效',
      action: () => {
        window.dshManager.restartDSH().then(() => showToast('重启成功，密钥与容量配置已生效', 'success'))
          .catch(err => showToast('重启失败: ' + err.message, 'error'));
      }
    });
    document.querySelector('.modal-overlay.active')?.remove();
    // LLM 提供商已合并到模型配置页：保存后刷新该页的提供商区块
    if (typeof mccRefresh === 'function') mccRefresh(); else openSettingsTab('llm');
  } catch (err) { showToast('保存失败: ' + err.message, 'error'); }
}

async function deleteLLMProvider(name) {
  if (!(await showConfirm('删除 LLM 提供商', `确定删除 LLM 提供商 "${name}"？`, { confirmText: '删除', confirmVariant: 'danger' }))) return;
  try { await window.dshManager.deleteLLMProvider(name); showToast(`🗑️ 已删除 "${name}"`, 'success'); if (typeof mccRefresh === 'function') mccRefresh(); else openSettingsTab('llm'); }
  catch (err) { showToast('删除失败: ' + err.message, 'error'); }
}

function toggleApiKeyVisibility() {
  const input = document.getElementById('llm-apikey');
  if (input) input.type = input.type === 'password' ? 'text' : 'password';
}

/** 「同步到模型配置中心」勾选时启用/禁用工具多选 */
function toggleMccSyncTools(checked) {
  const box = document.getElementById('llm-sync-tools');
  if (!box) return;
  box.style.opacity = checked ? '' : '.55';
  box.style.pointerEvents = checked ? '' : 'none';
  box.querySelectorAll('input.mcc-sync-tool').forEach(i => { i.disabled = !checked; });
}

// ====== LLM 模型获取 ======
async function fetchLLMModels() {
  const provider = document.getElementById('llm-provider')?.value;
  const baseUrl = document.getElementById('llm-baseurl')?.value?.trim();
  const apiKey = document.getElementById('llm-apikey')?.value?.trim();
  // 已配置的提供商不回显密钥：输入框为空时，用「引用名」让主进程从凭据文件解析后拉取模型
  const editingName = window.__llmFormEditName || '';
  const credRef = editingName ? (window.__llmFormCredRef || '') : '';
  if (provider !== 'ollama' && !apiKey && !credRef) { showToast('请先填写 API Key 再获取模型', 'warning'); return; }
  showToast('正在获取模型列表...', 'info');
  try {
    const result = await window.dshManager.fetchLLMModels(provider, baseUrl, apiKey, credRef);
    const results = document.getElementById('llm-model-results');
    if (!result.success) { showToast('获取失败: ' + (result.error || '未知错误'), 'error'); if (results) results.style.display = 'none'; return; }
    if (!result.models || !result.models.length) { showToast('未获取到任何模型', 'warning'); if (results) results.style.display = 'none'; return; }
    // 渲染复选框列表（默认全选：获取即全选，用户可取消不需要的模型后再保存）
    renderModelCheckList(result.models, true);
    showToast('获取到 ' + result.count + ' 个模型（已全部勾选，可取消不需要的模型后保存）', 'success');
  } catch (e) { showToast('获取失败: ' + e.message, 'error'); }
}

/** 能力类型 → 中文标签（renderModelCheckList 能力徽章共用） */
const CAP_LABELS = { semantic: '💬语义', vision: '🖼️识图', multimodal: '🌐多模态', code: '👨‍💻代码', image: '🎨生图', embedding: '🔗嵌入' };
function capLabel(c) { return CAP_LABELS[c] || c; }

/**
 * 判断模型名是否为视觉模型（支持图片输入）。
 * 启发式：名称含 vision/visual/-vl/4v/5v/omni/-4o/gemini/llava/minicpm/internvl 等。
 * 注意避免误判：deepseek-v4-flash 里的 "v4" 是版本号不是视觉（不匹配 -vl/4v/5v 模式）。
 */
function isVisionModelName(id) {
  const n = String(id || '').toLowerCase();
  if (!n) return false;
  if (n.includes('vision') || n.includes('visual')) return true;
  if (n.includes('-vl') || n.includes('.vl') || n.startsWith('vl')) return true;
  if (/(^|[-\d])[45]v($|[-_])/.test(n)) return true; // glm-5v / glm-4v / qwen2.5-vl 等
  if (n.includes('omni')) return true;
  if (n.includes('-4o') || n === 'gpt-4o') return true;
  if (n.includes('gemini')) return true;
  if (n.includes('llava') || n.includes('minicpm') || n.includes('internvl')) return true;
  if (n.includes('qwen2-vl') || n.includes('qwen-vl') || n.includes('glm-4v') || n.includes('glm-5v')) return true;
  return false;
}

/**
 * 解析容量输入（上下文窗口 / 最大输出 token）
 * 支持纯数字（128000）与容量字符串（'128K' / '1M'，K=1024, M=1024*1024）
 * @returns {number|undefined} 合法正整数；空输入返回 undefined（交给 DSH 用默认值）
 * @throws {Error} 格式非法或不为正数时抛错（交由调用方提示用户，避免写入非法值被 DSH 拒绝）
 */
function parseCapacityInput(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return undefined;
  const m = s.match(/^(\d+(?:\.\d+)?)\s*([kKmM]?)$/);
  if (!m) throw new Error('容量格式非法："' + s + '"，请填正整数或 128K / 1M 形式');
  let n = parseFloat(m[1]);
  const unit = (m[2] || '').toLowerCase();
  if (unit === 'k') n *= 1024;
  else if (unit === 'm') n *= 1024 * 1024;
  n = Math.round(n);
  if (!Number.isFinite(n) || n <= 0) throw new Error('容量必须为正整数："' + s + '"');
  return n;
}

/** 读取模型列表里每行的容量输入：Map<modelId, {contextWindow, maxTokens}> */
function readModelCapacities() {
  const out = new Map();
  document.querySelectorAll('#llm-model-list .llm-model-row').forEach(function (row) {
    const id = row.dataset.model;
    if (!id) return;
    const cw = row.querySelector('.llm-model-cw');
    const mt = row.querySelector('.llm-model-mt');
    out.set(id, { contextWindow: cw ? cw.value : '', maxTokens: mt ? mt.value : '' });
  });
  return out;
}

/**
 * 渲染模型复选框列表（多选 + 全选/全取消 + 每模型上下文窗口/最大输出 token）
 * @param {Array<{id: string, ownedBy?: string, contextWindow?: number|string, maxTokens?: number|string}>} models
 * @param {boolean} precheckAll - 是否默认全部勾选（编辑态恢复时传 true）
 */
function renderModelCheckList(models, precheckAll) {
  const listEl = document.getElementById('llm-model-list');
  const results = document.getElementById('llm-model-results');
  const countEl = document.getElementById('llm-model-count');
  if (!listEl || !results) return;
  if (!Array.isArray(models) || models.length === 0) return;

  // 合并已有勾选（避免重新获取时丢失用户已勾选项）
  const prevChecked = new Set();
  listEl.querySelectorAll('input.llm-model-cb:checked').forEach(function(cb) { prevChecked.add(cb.value); });
  // 合并已有容量输入（重新获取模型列表时不丢失用户已填值）
  const prevCaps = readModelCapacities();

  listEl.innerHTML = models.map(m => {
    const id = (m.id || '').trim();
    if (!id) return '';
    const owned = m.ownedBy || '';
    const checked = precheckAll || prevChecked.has(id) ? 'checked' : '';
    const label = owned ? escapeHtml(id) + ' <span style="color:var(--text-dim);font-size:11px;">(' + escapeHtml(owned) + ')</span>' : escapeHtml(id);
    const capsArr = Array.isArray(m.capabilities) ? m.capabilities : [];
    const visionChecked = (capsArr.includes('vision') || isVisionModelName(id)) ? 'checked' : '';
    const capSource = m.specSource === 'api' ? '识别自模型列表 API 元数据' : (m.specSource === 'builtin' ? '内置知名模型规格（近似值，以官方为准）' : '');
    const cwDefault = m.contextWindow != null ? String(m.contextWindow) : '';
    const mtDefault = m.maxTokens != null ? String(m.maxTokens) : '';
    const prev = prevCaps.get(id);
    const cwRaw = prev ? prev.contextWindow : cwDefault;
    const mtRaw = prev ? prev.maxTokens : mtDefault;
    return '<div class="llm-model-row" data-model="' + escapeAttr(id) + '" style="display:flex;align-items:center;gap:8px;padding:5px 8px;border-radius:4px;font-size:13px;transition:background 0.12s;" onmouseover="this.style.background=\'var(--bg-hover)\'" onmouseout="this.style.background=\'transparent\'">' +
      '<label style="display:flex;align-items:center;gap:8px;flex:1;min-width:0;cursor:pointer;">' +
        '<input type="checkbox" class="llm-model-cb" value="' + escapeAttr(id) + '" data-ownedby="' + escapeAttr(owned) + '" ' + checked + ' onchange="updateModelCheckCount()" style="flex-shrink:0;">' +
        '<span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + label + '</span>' +
        '<span title="能力类型：' + (capsArr.length ? capsArr.map(capLabel).join('、') : '未知') + '" style="display:block;font-size:11px;color:var(--text-dim);margin-top:1px;">能力：' + (capsArr.length ? capsArr.map(capLabel).join(' · ') : '待识别') + '</span>' +
        '<span title="支持图片输入（识图）。DSH 发送前按模型 input 检查图片支持，视觉模型需声明 input 含 image" style="display:flex;align-items:center;gap:3px;font-size:11px;color:var(--text-secondary);cursor:pointer;"><input type="checkbox" class="llm-model-vision-cb" value="' + escapeAttr(id) + '" ' + visionChecked + '>🖼️识图</span>' +
      '</label>' +
      '<span title="上下文窗口（tokens）：' + (capSource ? capSource + '；' : '') + '正整数或 128K / 1M 写法，留空使用提供商默认" style="display:flex;align-items:center;gap:3px;flex-shrink:0;font-size:11px;color:var(--text-dim);">上下文' +
        '<input type="text" inputmode="numeric" class="input llm-model-cw" value="' + escapeAttr(String(cwRaw)) + '" placeholder="128K" style="width:66px;padding:2px 6px;font-size:12px;">' +
      '</span>' +
      '<span title="最大输出 token：' + (capSource ? capSource + '；' : '') + '正整数，DSH 要求为正整数，非法值会导致该模型配置被拒绝" style="display:flex;align-items:center;gap:3px;flex-shrink:0;font-size:11px;color:var(--text-dim);">最大输出' +
        '<input type="text" inputmode="numeric" class="input llm-model-mt" value="' + escapeAttr(String(mtRaw)) + '" placeholder="8192" style="width:66px;padding:2px 6px;font-size:12px;">' +
      '</span>' +
      '</div>';
    }).join('');
  results.style.display = 'block';
  updateModelCheckCount();
}

/** 更新已勾选数量与全选框状态 */
function updateModelCheckCount() {
  const listEl = document.getElementById('llm-model-list');
  const countEl = document.getElementById('llm-model-count');
  const selectAll = document.getElementById('llm-model-selectall');
  if (!listEl) return;
  const cbs = listEl.querySelectorAll('input.llm-model-cb');
  const checked = Array.from(cbs).filter(function(cb) { return cb.checked; });
  if (countEl) countEl.textContent = '已选 ' + checked.length + ' / ' + cbs.length;
  if (selectAll) selectAll.checked = cbs.length > 0 && checked.length === cbs.length;
  return checked;
}

/** 全选 / 全取消 */
function toggleAllModels(checked) {
  const listEl = document.getElementById('llm-model-list');
  if (!listEl) return;
  listEl.querySelectorAll('input.llm-model-cb').forEach(function(cb) { cb.checked = !!checked; });
  updateModelCheckCount();
}

/** 将已勾选模型填入上方模型名称输入框（取第一个勾选的模型） */
function fillCheckedModelsToInput() {
  const input = document.getElementById('llm-model');
  const checked = updateModelCheckCount();
  if (!input || !checked || checked.length === 0) {
    showToast('请先勾选至少一个模型', 'warning');
    return;
  }
  input.value = checked[0].value;
  showToast('已填入模型: ' + checked[0].value + '（可继续勾选多个一起保存）', 'info');
}

let _pendingSaveTimer = null;

async function saveYAMLConfig() {
  const editor = document.getElementById('yamlEditor');
  const status = document.getElementById('yamlEditorStatus');
  if (!editor) return;

  // 二次确认：第一次点击显示确认按钮，第二次才真正保存
  const saveBtn = document.querySelector('#settingsTabs .btn-primary');
  if (saveBtn && saveBtn.dataset.confirming === 'true') {
    // 第二次点击，执行保存
    saveBtn.dataset.confirming = 'false';
    saveBtn.textContent = '💾 保存中...';
    saveBtn.disabled = true;
    const yamlText = editor.value;
    status.textContent = '正在解析和保存...'; status.style.color = 'var(--text-muted)';
    try {
      const parsed = parseSimpleYAML(yamlText);
      await window.dshManager.writeConfig(parsed);
      status.textContent = '✅ 配置已保存成功！'; status.style.color = 'var(--success)';
      showToast('✅ 配置已保存', 'success');
      saveBtn.textContent = '💾 保存';
      saveBtn.disabled = false;
    } catch (err) {
      status.textContent = '❌ ' + (err.message || '保存失败，请检查 YAML 格式'); status.style.color = 'var(--error)';
      showToast('❌ 保存失败: ' + (err.message || 'YAML 格式错误'), 'error');
      saveBtn.textContent = '💾 保存';
      saveBtn.disabled = false;
    }
  } else {
    // 第一次点击，显示确认
    if (saveBtn) {
      saveBtn.dataset.confirming = 'true';
      saveBtn.textContent = '⚠️ 确认保存？';
      saveBtn.style.background = 'var(--warning)';
      saveBtn.style.borderColor = 'var(--warning)';
      status.textContent = '⚠️ 再次点击"确认保存"以保存配置'; status.style.color = 'var(--warning)';
      // 5秒后自动取消确认状态
      if (_pendingSaveTimer) clearTimeout(_pendingSaveTimer);
      _pendingSaveTimer = setTimeout(() => {
        if (saveBtn.dataset.confirming === 'true') {
          saveBtn.dataset.confirming = 'false';
          saveBtn.textContent = '💾 保存';
          saveBtn.style.background = '';
          saveBtn.style.borderColor = '';
          status.textContent = ''; status.style.color = '';
        }
      }, 5000);
    }
  }
}

async function refreshYAMLEditor() {
  try {
    const config = await window.dshManager.getAllConfig();
    const yamlStr = objToYAMLStr(config.settings || {});
    const editor = document.getElementById('yamlEditor');
    if (editor) editor.value = yamlStr;
    const status = document.getElementById('yamlEditorStatus');
    if (status) { status.textContent = '🔄 已刷新'; status.style.color = 'var(--text-muted)'; }
  } catch (err) { showToast('刷新失败: ' + err.message, 'error'); }
}

function objToYAMLStr(obj, indent) {
  if (indent === undefined) indent = 0;
  const prefix = '  '.repeat(indent);
  let result = '';
  for (const [key, value] of Object.entries(obj)) {
    if (key.startsWith('_')) continue;
    if (value === null || value === undefined) { result += prefix + key + ': null\n'; }
    else if (typeof value === 'object' && !Array.isArray(value)) {
      if (Object.keys(value).length === 0) { result += prefix + key + ': {}\n'; }
      else { result += prefix + key + ':\n' + objToYAMLStr(value, indent + 1); }
    } else if (Array.isArray(value)) {
      result += prefix + key + ':\n';
      for (const item of value) {
        if (typeof item === 'object') { result += prefix + '  - ' + objToYAMLStr(item, indent + 2).trimStart(); }
        else { result += prefix + '  - ' + formatYAMLVal(item) + '\n'; }
      }
    } else { result += prefix + key + ': ' + formatYAMLVal(value) + '\n'; }
  }
  return result;
}

function formatYAMLVal(value) {
  if (typeof value === 'string') {
    if (value.includes(':') || value.includes('#') || value.includes("'") || value.includes('\n')) return JSON.stringify(value);
    return value;
  }
  return String(value);
}

function parseSimpleYAML(yaml) {
  const result = {};
  const lines = yaml.split('\n');
  const stack = [{ indent: -1, obj: result }];
  for (const line of lines) {
    const trimmed = line.trimEnd();
    if (!trimmed.trim() || trimmed.trim().startsWith('#')) continue;
    const indent = line.search(/\S/);
    const content = trimmed.trim();
    while (stack.length > 1 && stack[stack.length - 1].indent >= indent) stack.pop();
    const parent = stack[stack.length - 1].obj;
    if (content.endsWith(':')) { const key = content.slice(0, -1).trim(); parent[key] = {}; stack.push({ indent, obj: parent[key] }); }
    else if (content.includes(':')) { const colonIdx = content.indexOf(':'); const key = content.slice(0, colonIdx).trim(); let value = content.slice(colonIdx + 1).trim(); parent[key] = value === '' ? null : parseSimpleYAMLValue(value); }
    else if (content.startsWith('- ')) { const item = content.slice(2).trim(); if (!Array.isArray(parent._items)) parent._items = []; parent._items.push(parseSimpleYAMLValue(item)); }
  }
  function convertItems(obj) { for (const [key, value] of Object.entries(obj)) { if (value && typeof value === 'object') { if (value._items) obj[key] = value._items; convertItems(value); } } }
  convertItems(result);
  return result;
}

function parseSimpleYAMLValue(value) {
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (value === 'null' || value === '~') return null;
  const num = Number(value);
  if (!isNaN(num) && value !== '') return num;
  if ((value.startsWith("'") && value.endsWith("'")) || (value.startsWith('"') && value.endsWith('"'))) return value.slice(1, -1);
  return value;
}

function updateLLMProviderModelHints(provider) {
  const hint = document.getElementById('modelHint'); if (!hint) return;
  const hints = {
    openai: '💡 常用: gpt-4o, gpt-4-turbo, gpt-3.5-turbo, o1-preview, o1-mini',
    deepseek: '💡 常用: deepseek-chat, deepseek-reasoner, deepseek-coder',
    anthropic: '💡 常用: claude-3-opus, claude-3-sonnet, claude-3-haiku, claude-2.1',
    google: '💡 常用: gemini-1.5-pro, gemini-1.5-flash, gemini-1.0-pro',
    azure: '💡 需要填写部署名称作为模型名称，以及 Azure endpoint 作为 Base URL',
    ollama: '💡 模型名称对应本地拉取的模型名，如 llama3, mistral, qwen2，Base URL 默认为 http://localhost:11434/v1',
    'openai-compatible': '💡 任意兼容 OpenAI API 格式的服务，填写其 Base URL 和 API Key',
  };
  hint.textContent = hints[provider] || '💡 输入你使用的模型名称';
}

// ====== 版本管理 - 辅助函数 ======
async function refreshVersions() {
  const listEl = document.getElementById('versionsList');
  const availEl = document.getElementById('availableVersionsList');
  if (!listEl || !availEl) return;
  try {
    const data = await window.dshManager.getDSHVersions();
    const { versions = [], installed = [] } = data;
    if (installed.length === 0) {
      listEl.innerHTML = '<div class="empty-state" style="padding:20px;"><div class="empty-state-icon">📦</div><div class="empty-state-title">暂无已安装版本</div><div class="empty-state-desc">当前 DSH 版本由 npm 全局管理</div></div>';
    } else {
      listEl.innerHTML = `
        <div class="table-wrap">
          <table class="table">
            <thead>
              <tr><th>版本</th><th>安装时间</th><th>操作</th></tr>
            </thead>
            <tbody>
              ${installed.map(v => `
                <tr>
                  <td><strong>${escapeHtml(v.version)}</strong> ${v.isCurrent ? '<span class="badge badge-green">当前</span>' : ''}</td>
                  <td style="color:var(--text-dim);font-size:12px;">${v.installedAt ? new Date(v.installedAt).toLocaleString() : '-'}</td>
                  <td>
                    ${!v.isCurrent ? `<button class="btn btn-sm btn-primary" onclick="switchVersion('${escapeAttr(v.version)}')">切换</button>` : ''}
                    ${!v.isCurrent ? `<button class="btn btn-sm btn-ghost" onclick="removeVersion('${escapeAttr(v.version)}')">删除</button>` : ''}
                  </td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      `;
    }
    if (versions.length === 0) {
      availEl.innerHTML = '<p style="color:var(--text-dim);">无法获取可用版本列表，请检查网络连接</p>';
    } else {
      availEl.innerHTML = `
        <div class="table-wrap">
          <table class="table">
            <thead>
              <tr><th>版本</th><th>发布日期</th><th>操作</th></tr>
            </thead>
            <tbody>
              ${versions.slice(0, 20).map(v => `
                <tr>
                  <td><strong>${v}</strong></td>
                  <td style="color:var(--text-dim);font-size:12px;">-</td>
                  <td>
                    <button class="btn btn-sm btn-primary" onclick="installVersion('${escapeAttr(v)}')">安装</button>
                  </td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
        ${versions.length > 20 ? `<p style="margin-top:8px;color:var(--text-dim);font-size:12px;">显示前 20 个版本，共 ${versions.length} 个</p>` : ''}
      `;
    }
  } catch (err) {
    listEl.innerHTML = `<p style="color:var(--error);">${escapeHtml(err.message || '加载失败')}</p>`;
    availEl.innerHTML = `<p style="color:var(--error);">${escapeHtml(err.message || '加载失败')}</p>`;
  }
}

async function switchVersion(version) {
  if (!(await showConfirm('切换版本', `是否确定要切换到 DSH ${version}？\n将先卸载当前版本，再安装目标版本。`, { confirmText: '切换', confirmVariant: 'primary' }))) return;
  ensureSwitchProgressUI();
  updateSwitchVersionProgress({ message: '开始切换版本...' });
  bindSwitchVersionProgress();
  showToast(`正在切换到 DSH ${version}...`, 'info');
  try {
    const result = await window.dshManager.switchDSHVersion(version);
    if (result.success) {
      showToast(`已切换到 DSH ${result.newVersion}`, 'success');
      await checkDSHStatus();
      renderVersionsPage();
      renderInstallPage();
    } else { showToast('切换失败', 'error'); }
  } catch (err) { showToast('切换失败: ' + err.message, 'error'); }
}

async function installVersion(version) {
  showToast(`正在安装 DSH ${version}...`, 'info');
  try {
    await window.dshManager.installDSH(version, null, 'auto');
    showToast(`✅ DSH ${version} 安装成功`, 'success');
    await refreshVersions();
  } catch (err) { showToast('安装失败: ' + err.message, 'error'); }
}

async function removeVersion(version) {
  if (!(await showConfirm('删除版本', `确定删除 DSH ${version} 版本？`, { confirmText: '删除', confirmVariant: 'danger' }))) return;
  showToast('版本删除功能需要手动操作 npm', 'warning');
}

// ====== 检查更新（DSH Manager） ======
async function checkAppUpdateUI() {
  const existing = document.getElementById('updateResultCard');
  if (existing) existing.remove();
  showToast('正在检查更新...', 'info');
  try {
    const update = await window.dshManager.checkAppUpdate();
    console.log('更新检查结果:', update);
    if (!update.hasUpdate) {
      showToast('✔ 当前已是最新版本 (' + update.currentVersion + ')', 'success');
      return;
    }
    const card = document.createElement('div');
    card.id = 'updateResultCard';
    card.style.cssText = 'margin-bottom:16px;';
    // 下载渠道：官方 GitHub 直链 + 后端返回的加速链接（gh-proxy / akams），标签与 URL 一一对应
    const channels = [
      { label: '🚀 官方 GitHub', url: update.downloadUrl },
      ...(update.proxyUrls || []).map((url, i) => ({
        label: ['⚡ 加速站 gh-proxy', '🌐 GitHub Proxy 网站'][i] || ('下载 ' + (i + 2)),
        url,
      })),
    ];
    const proxyLinks = channels.map((ch) => {
      const safeUrl = escapeAttr(ch.url);
      return '<a class="btn btn-sm btn-secondary" href="javascript:void(0)" onclick="window.dshManager.openExternal(\'' + safeUrl + '\')" style="margin:2px;">' + ch.label + '</a>';
    }).join('');
    card.innerHTML = '<div class="card" style="border-color:var(--primary);">' +
      '<div class="card-header"><span class="card-title">🆕 新版本可用</span><span class="badge badge-green">v' + escapeHtml(update.latestVersion) + '</span></div>' +
      '<div class="card-body">' +
      '<p style="margin-bottom:12px;color:var(--text-secondary);">当前版本: v' + escapeHtml(update.currentVersion) + ' → 最新版本: v' + escapeHtml(update.latestVersion) + '</p>' +
      (update.releaseNotes ? '<div style="margin-bottom:12px;font-size:13px;color:var(--text-muted);line-height:1.6;">' + escapeHtml(update.releaseNotes) + '</div>' : '') +
      '<div style="display:flex;gap:6px;flex-wrap:wrap;">' + proxyLinks + '</div>' +
      '<div style="margin-top:8px;font-size:11px;color:var(--text-dim);">' +
      '<a href="javascript:void(0)" onclick="window.dshManager.openExternal(\'' + escapeAttr(update.releaseUrl) + '\')">查看 GitHub Release 页面</a> | ' +
      '<a href="javascript:void(0)" onclick="window.dshManager.openExternal(\'https://github.akams.cn/?url=' + encodeURIComponent(update.downloadUrl) + '\')">GitHub Proxy 加速站</a>' +
      '</div>' +
      '</div></div>';
    const toolbar = document.getElementById('dashToolbar');
    if (toolbar) toolbar.parentNode.insertBefore(card, toolbar.nextSibling);
    showToast('🆕 发现新版本 v' + update.latestVersion, 'info');
  } catch (err) {
    console.error('检查更新失败:', err);
    showToast('检查更新失败: ' + (err.message || '网络错误'), 'error');
  }
}

// ====== 键盘快捷键（已移至 modules/shortcuts.js） ======

// ====== 调试面板（切换显示/隐藏调试日志） ======
function toggleDebugPanel() {
  const existing = document.getElementById('debugPanel');
  if (existing) {
    existing.remove();
    return;
  }
  const panel = document.createElement('div');
  panel.id = 'debugPanel';
  panel.style.cssText = 'position:fixed;right:16px;bottom:60px;width:480px;max-height:400px;background:var(--bg-card);border:1px solid var(--border);border-radius:var(--radius-md);box-shadow:var(--shadow-lg);z-index:9999;display:flex;flex-direction:column;font-size:12px;font-family:var(--font-mono);overflow:hidden;';
  panel.innerHTML = '<div style="display:flex;align-items:center;justify-content:space-between;padding:8px 12px;border-bottom:1px solid var(--border);background:var(--bg-secondary);">' +
    '<span style="font-weight:600;font-family:var(--font-sans);">🐛 调试日志</span>' +
    '<div style="display:flex;gap:6px;">' +
    '<button class="btn btn-xs btn-ghost" onclick="refreshDebugLogUI()">🔄 刷新</button>' +
    '<button class="btn btn-xs btn-ghost" onclick="exportDebugLog()">📥 导出</button>' +
    '<button class="btn btn-xs btn-ghost" onclick="copyDebugLog()">📋 复制</button>' +
    '<button class="btn btn-xs btn-ghost" onclick="clearDebugLog()">🗑️ 清空</button>' +
    '<button class="btn btn-xs btn-ghost" onclick="this.closest(\'#debugPanel\').remove()">✕</button>' +
    '</div></div>' +
    '<div id="debugLogContent" style="flex:1;overflow-y:auto;padding:8px 12px;white-space:pre-wrap;word-break:break-all;color:var(--text-muted);">加载中...</div>';
  document.body.appendChild(panel);
  refreshDebugLogUI();
}

async function refreshDebugLogUI() {
  const el = document.getElementById('debugLogContent');
  if (!el) return;
  el.textContent = '加载中...';
  try {
    const log = await window.dshManager.getDebugLog();
    el.textContent = log || '（日志为空）';
    el.scrollTop = el.scrollHeight;
  } catch (e) {
    el.textContent = '加载日志失败: ' + e.message;
  }
}

async function exportDebugLog() {
  try {
    const log = await window.dshManager.getDebugLog();
    const blob = new Blob([log], { type: 'text/plain' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'dsh-manager-debug-' + new Date().toISOString().slice(0, 19).replace(/:/g, '-') + '.log';
    a.click();
    URL.revokeObjectURL(a.href);
    showToast('调试日志已导出', 'success');
  } catch (e) {
    showToast('导出失败: ' + e.message, 'error');
  }
}

async function copyDebugLog() {
  try {
    const log = await window.dshManager.getDebugLog();
    if (!log) { showToast('日志为空，无可复制内容', 'warning'); return; }
    // 方法一：使用 textarea + execCommand (最可靠，兼容所有 Electron 环境)
    try {
      const textarea = document.createElement('textarea');
      textarea.value = log;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      textarea.style.left = '-9999px';
      document.body.appendChild(textarea);
      textarea.select();
      textarea.setSelectionRange(0, log.length); // 兼容移动端
      const success = document.execCommand('copy');
      textarea.remove();
      if (success) {
        showToast('调试日志已复制到剪贴板（' + log.length + ' 字符）', 'success');
        return;
      }
    } catch (e) { /* 降级到 IPC 方法 */ }
    // 方法二：通过 IPC 调用主进程剪贴板
    if (window.dshManager.copyToClipboard) {
      const result = await window.dshManager.copyToClipboard(log);
      if (result.success) {
        showToast('调试日志已复制到剪贴板（' + log.length + ' 字符）', 'success');
        return;
      }
      throw new Error(result.error || '复制失败');
    }
    // 方法三：Clipboard API 兜底（可能因 file:// 协议受限）
    await navigator.clipboard.writeText(log);
    showToast('调试日志已复制到剪贴板', 'success');
  } catch (e) {
    showToast('复制失败: ' + e.message, 'error');
  }
}

async function clearDebugLog() {
  try {
    await window.dshManager.clearDebugLog();
    const el = document.getElementById('debugLogContent');
    if (el) el.textContent = '（日志已清空）';
    showToast('调试日志已清空', 'success');
  } catch (e) {
    showToast('清空失败: ' + e.message, 'error');
  }
}
