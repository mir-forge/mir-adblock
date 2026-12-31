/**
 * Tiny zh-CN / en message table for the panel.
 *
 * MIR's plugin API has no per-plugin i18n registry (plugins ship their own strings), so
 * we follow MIR's UI language (`ctx.app.stores.settings.settings.language`, re-read on
 * every `t()` call) and fall back to `navigator.language`.
 */

const MESSAGES = {
  'zh-CN': {
    title: '广告拦截',
    subtitle: '请求拦截',
    on: '已开启',
    off: '已关闭',
    refresh: '立即更新',
    refreshing: '更新中…',
    unsupported: '需要 MIR ≥ 0.3.177，当前版本不支持请求拦截',
    unsupportedHint: '插件已加载，但 MIR 未暴露浏览器请求过滤钩子，因此不会拦截任何请求。升级 MIR 后重启即可生效。',
    today: '今日拦截',
    total: '累计',
    rules: '规则',
    updatedAt: '更新于',
    never: '尚未更新',
    builtin: '内置快照',
    builtinHint: '当前使用内置最小快照，首次联网更新后替换为完整规则列表',
    enabledSection: '开关',
    enableLabel: '启用广告拦截',
    enableDesc: '关闭后所有请求直接放行（引擎保留在内存中）',
    sourcesSection: '规则源',
    sourceAddPlaceholder: '输入规则列表 URL（http / https），回车添加',
    sourceAdd: '添加规则源',
    sourceAdded: '已添加规则源：{name}',
    sourceRemoved: '已删除规则源',
    sourceAddedFailed: '已添加但下载失败：{error}',
    invalidUrl: 'URL 无效：仅支持公开的 http / https 地址',
    duplicateUrl: '该规则列表 URL 已添加',
    tooManySources: '自定义规则源最多 {max} 个',
    customRulesSection: '自定义规则',
    customRulesPlaceholder: '||ads.example.com^\n||example.com/ads/*\n@@||example.com^\n||example.com^$third-party',
    customRulesEnable: '启用自定义规则',
    customRulesSave: '保存',
    customRulesSaving: '保存中…',
    customRulesSaved: '自定义规则已保存',
    customRulesHint:
      '支持 * 通配、||域名^、@@ 例外、/正则/ 与 $third-party / $script / $image / $domain= / $important 等选项；元素隐藏（## / #@# 等）与部分扩展语法不生效',
    customRulesStats: '已生效 {effective} 条，跳过 {skipped} 条（元素隐藏/不支持语法）',
    customRulesDisabled: '未启用',
    rulesTooLarge: '自定义规则过大（最多 512 KB）',
    rulesTooManyLines: '自定义规则行数过多（最多 10000 行）',
    whitelistSection: '白名单（按站点放行）',
    whitelistPlaceholder: '输入域名（如 example.com），回车添加',
    temporary: '仅本次运行',
    add: '添加',
    remove: '删除',
    clearTemp: '清除临时放行',
    emptyWhitelist: '还没有白名单站点',
    engineSection: '引擎状态',
    engineReady: '已就绪',
    engineNotReady: '未就绪',
    status: '状态',
    lastErrorLine: '上次错误：{error}',
    ruleCountLine: '{total}（网络规则 {network}）',
    sourceErrorText: '失败：{error}',
    engineBuiltin: '内置快照',
    engineFull: '完整规则',
    lastAttempt: '上次尝试',
    lastError: '上次错误',
    fetched: '已下载',
    notFetched: '未下载',
    disabledSource: '未启用',
    sourceError: '失败',
    proxyLine: '规则下载走浏览器会话（跟随 MIR 代理：{mode}）',
    proxyDirect: '直连',
    proxySystem: '系统',
    proxyCustom: '自定义',
    hookLine: 'MIR 已评估 {evaluated} 次请求，本插件拦截 {blocked} 次',
    invalidHost: '域名格式不正确',
    loading: '加载中…',
    whitelistAdded: '已加入白名单：{host}',
    whitelistExists: '已在白名单中：{host}'
  },
  en: {
    title: 'Adblock',
    subtitle: 'Request filtering',
    on: 'On',
    off: 'Off',
    refresh: 'Update now',
    refreshing: 'Updating…',
    unsupported: 'Requires MIR ≥ 0.3.177 — request filtering is not available on this version',
    unsupportedHint: 'The plugin loaded, but MIR does not expose the browser request-filter hook, so nothing is blocked. Upgrade MIR and restart.',
    today: 'Today',
    total: 'Total',
    rules: 'Rules',
    updatedAt: 'Updated',
    never: 'Never updated',
    builtin: 'Bundled snapshot',
    builtinHint: 'Running on the minimal bundled snapshot; the first online update replaces it with full lists',
    enabledSection: 'Switch',
    enableLabel: 'Enable ad blocking',
    enableDesc: 'When off, every request passes through (the engine stays in memory)',
    sourcesSection: 'Filter lists',
    sourceAddPlaceholder: 'Enter a filter-list URL (http / https) and press Enter',
    sourceAdd: 'Add list',
    sourceAdded: 'Filter list added: {name}',
    sourceRemoved: 'Filter list removed',
    sourceAddedFailed: 'Added, but download failed: {error}',
    invalidUrl: 'Invalid URL: only public http / https addresses are supported',
    duplicateUrl: 'That filter-list URL is already added',
    tooManySources: 'At most {max} custom filter lists',
    customRulesSection: 'Custom rules',
    customRulesPlaceholder: '||ads.example.com^\n||example.com/ads/*\n@@||example.com^\n||example.com^$third-party',
    customRulesEnable: 'Enable custom rules',
    customRulesSave: 'Save',
    customRulesSaving: 'Saving…',
    customRulesSaved: 'Custom rules saved',
    customRulesHint:
      'Supports * wildcards, ||domain^, @@ exceptions, /regex/ and options like $third-party / $script / $image / $domain= / $important; element hiding (## / #@#) and some extended syntax do not apply',
    customRulesStats: '{effective} active, {skipped} skipped (element hiding / unsupported syntax)',
    customRulesDisabled: 'Disabled',
    rulesTooLarge: 'Custom rules too large (max 512 KB)',
    rulesTooManyLines: 'Too many lines in custom rules (max 10000)',
    whitelistSection: 'Allowlist (per site)',
    whitelistPlaceholder: 'Enter a domain (e.g. example.com) and press Enter',
    temporary: 'This run only',
    add: 'Add',
    remove: 'Remove',
    clearTemp: 'Clear temporary',
    emptyWhitelist: 'No allowlisted sites yet',
    engineSection: 'Engine status',
    engineReady: 'Ready',
    engineNotReady: 'Not ready',
    status: 'Status',
    lastErrorLine: 'Last error: {error}',
    ruleCountLine: '{total} (network: {network})',
    sourceErrorText: 'failed: {error}',
    engineBuiltin: 'Bundled snapshot',
    engineFull: 'Full lists',
    lastAttempt: 'Last attempt',
    lastError: 'Last error',
    fetched: 'Downloaded',
    notFetched: 'Not downloaded',
    disabledSource: 'Disabled',
    sourceError: 'failed',
    proxyLine: 'Lists are fetched through the browser session (follows MIR proxy: {mode})',
    proxyDirect: 'direct',
    proxySystem: 'system',
    proxyCustom: 'custom',
    hookLine: 'MIR evaluated {evaluated} requests, this plugin blocked {blocked}',
    invalidHost: 'Invalid domain',
    loading: 'Loading…',
    whitelistAdded: 'Allowlisted: {host}',
    whitelistExists: 'Already allowlisted: {host}'
  }
};

import { getPluginContext } from './api.js';

// Explicit override (tests / manual switch). `null` = resolve dynamically on every call.
let localeOverride = null;

function readCtxLocale(ctx) {
  try {
    const lang = ctx?.app?.stores?.settings?.settings?.language;
    if (lang === 'en' || lang === 'zh-CN') return lang;
  } catch {
    // ignore
  }
  return null;
}

/**
 * Resolve the UI language. Read on every `t()` call so switching MIR's language updates
 * the panel on the next render (the settings store is reactive, so the template re-renders).
 */
export function detectLocale(ctx = getPluginContext()) {
  const fromCtx = readCtxLocale(ctx);
  if (fromCtx) return fromCtx;
  const nav = typeof navigator !== 'undefined' ? String(navigator.language || '') : '';
  return nav.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en';
}

export function setLocale(next) {
  localeOverride = next === 'en' ? 'en' : next === 'zh-CN' ? 'zh-CN' : null;
}

export function currentLocale() {
  return localeOverride || detectLocale();
}

export function t(key, params) {
  const table = MESSAGES[currentLocale()] || MESSAGES['zh-CN'];
  let text = table[key];
  if (text == null) text = MESSAGES['zh-CN'][key] ?? key;
  if (params && typeof params === 'object') {
    text = text.replace(/\{(\w+)\}/g, (_, name) => (params[name] == null ? '' : String(params[name])));
  }
  return text;
}

export function useI18n() {
  return { t, currentLocale };
}
