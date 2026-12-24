/**
 * DSH Manager
 * (c) 2026 Jose AI (https://www.linhut.cn)
 * https://github.com/linhut/dsh-manager
 * Licensed under the MIT License. See the LICENSE file for details.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export { GITHUB_PROXIES, githubProxyUrls } from './github-mirror.js';
export { DOH_ENDPOINTS, resolveViaDoh, fetchViaDoh, tryFetchViaDoh, clearDohCache } from './doh-resolver.js';
export { DSHInstaller } from './installer.js';
export { DSHConfig } from './config.js';
export { DSHUtils, getDSHInfo, getDSHDetectionDetail, DSH_PATHS, resolveDSHCommand, compareDSHVersions, buildCommandEnv, refreshSystemPath, detectRealArch, getSystemDiagnostics, getDSHPath, isDSHInstalled, getDSHVersion, listDSHVersions, isDSHInPath } from './dsh-utils.js';
export { DSHVersionManager } from './version-manager.js';
export { MCPServerManager } from './mcp-manager.js';
export { DSH_WEB_URL_LINE_RE, isDSHWebAuthUrl, extractDSHWebAuthUrl, preflightDSHProfile } from './dsh-web-contract.js';
export { checkPnpm, requirePnpm, getPnpmInstallGuide } from './pnpm-check.js';
export { checkNode, checkNpm, checkGit, checkEnvironment, getNodeInstallGuide, getGitInstallGuide, requireNodeAndNpm, checkPortableNode, getPortableNodeBin } from './env-check.js';
export { MIN_NODE_MAJOR, MIN_NODE_MINOR, MIN_NODE_VERSION, parseNodeVersion, meetsMinNodeVersion, getNodeUpgradeHint } from './node-requirement.js';
export { installPortableNode, uninstallPortableNode, getPortableNodeInfo, getLatestLTSVersion, buildRuntimeEnv, getRuntimeConfig } from './portable-node.js';
export { DSHError, DSHErrorCodes } from './errors.js';
export { getDSHStorageInfo, cleanDSHData } from './data-manager.js';
export { getDSHProcessInfo, stopProcessByPort, DSH_WEB_PORT, findAvailablePort, isPortFree, testDSHHealth, diagnoseDSHProcess } from './process-manager.js';
export { DSHProfileManager } from './profile-manager.js';
export { SkillManager } from './skill-manager.js';
export { isSystemComponent, isExternalPlugin, classifyPackage, checkProfileIntegrity, repairProfileFromGlobal, repairAllProfiles, syncProfileBundlesFromGlobal, getDependencyHealth, getGlobalDSHNodeModules, getProfileNodeModules, checkGlobalDSHIntegrity, repairGlobalDSHInstall, copyModuleToProfile, repairProfileDependencies, repairLinkPluginHostDeps } from './dependency-integrity.js';
export { MasterPromptManager } from './master-prompt-manager.js';
export { installCapabilityRouter, uninstallCapabilityRouter, isCapabilityRouterInstalled, resolveBundledPluginDir, detectNodeRuntime, CAPABILITY_ROUTER_PACKAGE, CAPABILITY_ROUTER_MIN_NODE_MAJOR } from './capability-router.js';
export { resolveBundledSkillsRoot, syncBundledSkills, installBundledPlugins, installDshSkillsPlugin, ensureBundledContent, getBundledContentState } from './bundled-content.js';
export { getComputerUseState, installComputerUse, setComputerUseEnabled, uninstallComputerUse, COMPUTER_USE_SERVICE, COMPUTER_USE_PROVIDER, COMPUTER_USE_PROVIDER_ID, COMPUTER_USE_TAG, COMPUTER_USE_PACKAGES } from './computer-use.js';
export { setReplyLanguage, getReplyLanguage, clearReplyLanguage } from './reply-language.js';
export { generateImage, findProviderConfig, resolveApiKey, getImageSaveDir } from './imagegen.js';
export {
  ModelConfigCenter,
  SUPPORTED_TOOLS,
  SUPPORTED_TOOL_IDS,
  maskKey,
  parseTomlSections,
  renderTomlUpserts,
  ensureChatCompletionsUrl,
} from './model-config-center.js';
export {
  QUARANTINE_FILE,
  QUARANTINE_COOLDOWN_MS,
  readQuarantineEvents,
  latestQuarantineEvents,
  groupQuarantineByProvider,
  resolvePluginForProvider,
  isSystemProvider,
  attachQuarantineState,
  clearQuarantineEvents,
  appendQuarantineEvent,
} from './plugin-quarantine.js';
export { DSH_STATE, createDSHStateMachine } from './dsh-state-machine.js';
export {
  DEFAULT_GATEWAY_BASE_URL,
  DEFAULT_PROVIDER_NAME,
  DEFAULT_API_KEY_ENV,
  DEFAULT_WORKBUDDY_VENDOR,
  SYNC_TARGETS,
  readCredentialKey,
  listPatchTargets,
  parseDshPatch,
  readWorkBuddyModels,
  fetchGatewayModelCatalog,
  normalizeGatewayModel,
  filterSyncableModels,
  buildDshModelEntry,
  buildWorkBuddyEntry,
  renderDshModelBlock,
  insertDshModelBlock,
  planAgent2APISync,
  applyAgent2APISync,
  syncAgent2APIRoutes,
  fetchGatewayRoutedModels,
  fetchGatewayRouting,
  gatewayAdminBase,
} from './agent2api-sync.js';
export {
  listMarvisPlugins,
  inspectMarvisPluginPatch,
  applyMarvisPluginPatch,
  restoreMarvisPluginPatch,
} from './marvis-plugin-patch.js';

/**
 * 获取 DSH Manager 版本信息（从 package.json 读取，避免硬编码漂移）
 */
export function getVersion() {
  let version = '0.0.0';
  try {
    const pkgPath = fileURLToPath(new URL('../package.json', import.meta.url));
    version = JSON.parse(readFileSync(pkgPath, 'utf-8')).version || version;
  } catch (e) { console.warn("[dsh-manager] 操作失败:", e?.message); }
  return {
    name: 'dsh-manager',
    version,
    description: 'DeepSeek Harness 安装与管理工具'
  };
}