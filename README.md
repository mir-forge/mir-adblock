# mir-adblock

**广告与追踪拦截**（MIR 插件）。

通过 MIR 浏览器会话新增的**请求过滤钩子**（`ctx.browser.addRequestFilter`）+ `@ghostery/adblocker` 的 `FiltersEngine` 在请求层拦截广告 / 追踪请求；规则列表在线下载并缓存到本地，带 ETag / If-Modified-Since 条件刷新；侧栏面板提供总开关、规则源勾选、按站点白名单、今日 / 累计拦截计数与引擎状态。

> **需要 MIR ≥ 0.3.177**（浏览器请求过滤钩子）。在旧版 MIR 上插件仍可正常加载，面板会显示「需要 MIR ≥ 0.3.177，当前版本不支持请求拦截」，不注册任何钩子、不拦截任何请求、不抛错。

---

## 功能

| 能力 | 说明 |
|---|---|
| 拦截引擎 | `@ghostery/adblocker` 核心包（**不是** `-electron` 版：后者会自己独占 `session.webRequest.onBeforeRequest`，与 MIR 抢管道）。只编译网络规则（cosmetic 关闭），单次匹配约 **3 µs**（实测条件见下方「实测数据」） |
| 请求钩子 | `ctx.browser.addRequestFilter({ id: 'adblock', urls: ['*://*/*'], handler })`，`handler` **同步**返回 `'block'` / `undefined`；卸载时调用返回的 dispose 函数 |
| 降级 | `ctx.browser?.addRequestFilter` 不存在 → 不注册钩子、`supported = false`，面板显示版本提示 |
| 规则源 | EasyList / EasyPrivacy / Peter Lowe's（默认开启）+ EasyList China / uBlock Origin filters / uBlock Origin privacy（可选），面板里逐个勾选 |
| 规则下载 | 走 **Electron 会话网络栈**：`session.fromPartition('persist:browser').fetch(url)`（跟随 MIR 代理设置；Node 全局 `fetch` 不读 `HTTP_PROXY`，代理环境会失败） |
| 规则缓存 | 编译后的引擎序列化到 `<pluginDataDir>/engine.bin`，每个源的原文缓存在 `sources/<id>.txt`，元数据（ETag / Last-Modified / 更新时间 / 规则条数）在 `engine-meta.json` |
| 刷新 | 启动后 6s 内按需刷新（缓存缺失或超过 24h 才拉）；之后 `ctx.timers.setInterval` 每 24h 做一次**条件刷新**（304 不重新编译）；面板「立即更新」强制拉取。**钩子不可用时（旧版 MIR）不调度任何自动刷新**，但面板「立即更新」按钮仍可用（可提前预热缓存） |
| 内置快照 | 内置一份**最小离线快照**（**212 条**规则；规则文本 4,024 字符，文件 5,992 字节：常见广告 / 统计 / 追踪域名 + 少量路径规则），冷启动离线也能立刻拦截；首次联网更新成功后替换为完整规则列表 |
| 开关 | 总开关（关闭后所有请求直接放行，引擎保留在内存中） |
| 白名单 | 按站点放行，存 `ctx.store`；支持**永久**与**仅本次运行**（`temporary`，MIR 重启即清空）；匹配规则为「域名相等或是其子域」 |
| 计数 | 今日 / 累计拦截数（按本地日期滚动），热路径只改内存计数，每 15s 落盘一次 |
| 面板 | 侧栏「🛡 广告拦截」：计数、开关、规则源勾选、白名单管理、引擎状态；纯文字轻量风格，跟随 MIR 主题变量（亮 / 深色都可读）；zh-CN / en 文案跟随 MIR 界面语言 |

---

## 安装

- **插件市场**：在 MIR 插件市场搜索 `Adblock`（`mir-adblock`）。
- **本地目录**：插件管理 → 从本地目录安装，选择本仓库目录（会自动 `npm install` + `npm run build`）。
- **Git**：`https://github.com/mir-forge/mir-adblock.git`。

安装后左栏出现「🛡 广告拦截」入口。

---

## 权限与外部访问

| 项 | 用途 |
|---|---|
| `ctx.browser.addRequestFilter` | 注册请求过滤钩子（唯一会被调用的 MIR 浏览器 API） |
| `ctx.browser.getRequestFilterStats` / `getProxyConfig` | **只读**，用于面板展示 MIR 侧统计与代理模式；缺失时静默跳过 |
| `ctx.store` | 存配置（开关 / 规则源勾选 / 白名单）与拦截计数 |
| `ctx.paths.userData` → `<userData>/plugin-data/mir-adblock/` | 存引擎缓存、源文本缓存与元数据 |
| `ctx.timers` / `ctx.onDispose` | 定时刷新、计数落盘；卸载时释放钩子与定时器 |
| 网络访问 | 仅下载规则列表：`easylist.to`、`pgl.yoyo.org`、`easylist-downloads.adblockplus.org`、`ublockorigin.github.io`（只访问已勾选源；请求只带 URL，不带任何用户数据 / 标识） |

- 不读取浏览记录，不读取 Cookie，不上传任何数据。
- 规则列表 URL 只在主进程使用，渲染层只拿到名称 / 说明 / 状态。
- 白名单只存在本机 `ctx.store`（MIR 的 `mir-state.json` 里 `plugin:mir-adblock:*` 键）。

---

## 存储布局

```
<pluginDataDir>/                       默认 <MIR userData>/plugin-data/mir-adblock（可用 MIR_ADBLOCK_DATA_DIR 覆盖）
├── engine.bin                         序列化后的 FiltersEngine（3 个默认源约 3.5 MB）
├── engine-meta.json                   { builtin, ruleCount, updatedAt, lastAttemptAt, lastError, sources: { id: { etag, lastModified, fetchedAt, bytes, error } } }
└── sources/
    ├── easylist.txt                   各源最后一次成功下载的原文
    ├── easyprivacy.txt
    └── peter-lowe.txt
```

- `engine.bin` / 源文本均为「临时文件 + 原子 rename」写入。
- 引擎缓存不可用（损坏 / 引擎版本不匹配）时自动回退到内置快照并重新下载，不会崩溃。

---

## 规则源

| id | 名称 | 默认 | 地址 |
|---|---|---|---|
| `easylist` | EasyList | ✅ | `https://easylist.to/easylist/easylist.txt` |
| `easyprivacy` | EasyPrivacy | ✅ | `https://easylist.to/easylist/easyprivacy.txt` |
| `peter-lowe` | Peter Lowe's Ad servers | ✅ | `https://pgl.yoyo.org/adservers/serverlist.php?hostformat=adblockplus&showintro=0&mimetype=plaintext` |
| `easylist-china` | EasyList China | — | `https://easylist-downloads.adblockplus.org/easylistchina.txt` |
| `ublock-filters` | uBlock Origin filters | — | `https://ublockorigin.github.io/uAssets/filters/filters.txt` |
| `ublock-privacy` | uBlock Origin privacy | — | `https://ublockorigin.github.io/uAssets/filters/privacy.txt` |

勾选 / 取消某个源会立刻用本地缓存重新编译（新勾选且本地没有缓存时先下载该源）。

---

## 实测数据

**测试条件**：2026-12-31，macOS arm64，Node v22.21.0，`@ghostery/adblocker` 2.20.4，`ENGINE_OPTIONS`（仅网络规则）；规则列表为当天拉取的 easylist / easyprivacy / peter-lowe（**列表内容随时间变化，下面的条数会浮动**）。

| 指标 | 数值 |
|---|---|
| 源文本合计 | 3.9 MB（easylist 2.28 MB + easyprivacy 1.54 MB + peter-lowe 71 KB） |
| 单源编译后网络规则数 | easylist **59,589** / easyprivacy **57,257** / peter-lowe **3,572** |
| 三源合并后网络规则数 | **120,418** |
| 编译耗时（`FiltersEngine.parse`） | 单源 11–193 ms；三源合并 **249–380 ms**（多次运行区间，**同步**，发生在主进程；仅在规则变化时执行） |
| 序列化 `engine.bin` | 3.5 MB（序列化 5 ms / 反序列化 **4 ms**） |
| 单次匹配（20,000 个**唯一 URL**，含 `frameUrl`，交替命中/未命中） | **3.1 µs/请求**（总计 61.6 ms）；同 URL 重复命中缓存时 1.8 µs。独立验收用另一套脚本测到 ~7.5 µs——量级为 **3–8 µs/请求**，取决于 CPU 与规则集 |
| 内存增量 | 编译新增 ~123 MB RSS；从 `engine.bin` 反序列化新增 ~29 MB RSS |

---

## 第三方许可

本插件以 **esbuild 静态打包** 方式将以下库合入构建产物 `main-main.js`（仓库内不包含它们的源码，仅在安装/构建时由 npm 拉取）：

| 组件 | 版本 | 许可 |
|---|---|---|
| `@ghostery/adblocker` | 2.20.4 | **MPL-2.0** |
| `@ghostery/adblocker-content`、`@ghostery/adblocker-extended-selectors`、`@ghostery/url-parser` | 2.20.5 / 1.3.1 | MPL-2.0 |
| `@remusao/small`、`@remusao/smaz*`、`@remusao/trie`、`@remusao/guess-url-type` | 2.1.0 / 2.2.0 | MPL-2.0 |
| `tldts-experimental`、`tldts-core` | 7.6.10 | MIT |

MPL-2.0 说明：

- 上述 MPL-2.0 组件的源代码可从 npm 获取（`node_modules/<包名>/`，安装后包含各自的 `LICENSE` 文件），上游仓库：<https://github.com/ghostery/adblocker>。
- 本插件对它们**未做修改**，只是原样打包进 `main-main.js`（未压缩混淆），并在 README 中声明；MPL-2.0 允许与其它许可的代码合并分发。
- 本插件自身代码以 MIT 许可（见 `LICENSE`）。
- 规则列表（EasyList / EasyPrivacy / Peter Lowe's / EasyList China / uBlock Origin filters）**不随包分发**，运行时由用户勾选的源自行下载，各自适用其上游许可（EasyList 为 CC BY-SA 3.0 + GPLv3 双许可，uBO filters 为 GPLv3）。

## 工作流程

1. `activate(ctx)`：读 `ctx.store` → 注册请求钩子（可用时）→ 加载 `engine.bin`（或编译内置快照）→ 注册 IPC → 注册定时器。
2. 请求到达：`handler(details)` 同步执行 → 总开关 / 协议 / 白名单（请求域名与**页面域名**都查；页面 URL 按 `details.frameUrl || details.sourceUrl || details.referrer || details.initiator` 顺序取）→ `engine.match(Request.fromRawDetails({ url, sourceUrl: 页面 URL, type }))` → 命中则计数 +1 并返回 `'block'`。页面 URL 同时作为 `$third-party` / `$domain=` 的判定上下文。
3. 定时 / 手动刷新：逐源条件请求（`If-None-Match` / `If-Modified-Since`）→ 有变化则用所有已勾选源的缓存文本重新编译 → 原子写 `engine.bin` + `engine-meta.json` → 切换引擎引用。
4. 卸载：`ctx.onDispose` 里调用钩子 dispose、清定时器、落盘计数。

IPC 通道：`adblock:state`、`adblock:enabled`、`adblock:refresh`、`adblock:source:set`、`adblock:whitelist:add`、`adblock:whitelist:remove`、`adblock:whitelist:clear-temp`、`adblock:stats:flush`；状态变化后向渲染层推 `adblock:changed`。

---

## 已知限制

- **只做网络请求拦截**，不做元素隐藏 / 脚本注入（cosmetic filtering 已关闭），所以页面留白由广告位自身尺寸决定。
- 只支持 `'block'` / 放行：不处理 `$redirect` / `$csp` / `$removeparam`。
- 引擎重新编译是同步的（三源实测 249–380 ms），发生在规则真正变化的那次刷新；其余时间（304 / 反序列化 4 ms）都是毫秒级。
- 不识别 cosmetic / 元素隐藏规则，也不会注入脚本（引擎配置已关闭这些分支）。
- 页面 URL 取自钩子 `details.frameUrl || details.sourceUrl || details.referrer || details.initiator`；若 MIR 未提供任何页面 URL，`$third-party` / `$domain=` 规则与页面域名白名单无法生效（请求域名白名单仍有效）。
- `main_frame` 请求只会被带 `$document` 的规则命中（ABP 语义），因此不会误伤正常导航。
- 不提供 MCP 工具：拦截是本机行为，由面板管理。

---

## 开发

```bash
npm install
npm run check    # node --check 语法检查
npm test         # node:test 单元测试（19 项）
npm run build    # Vite（渲染侧 → main.js + mir.css）+ esbuild（主进程 → main-main.js，内置打包 @ghostery/adblocker）
```

产物：`main.js`、`mir.css`、`main-main.js`（约 510 KB，含 `@ghostery/adblocker`），均在 `.gitignore` 中忽略（由 MIR 安装时 `npm run build` 生成）。

### 源码结构

```
src/
├── shared/
│   ├── paths.js          数据目录解析
│   ├── rules.js          规则源目录 + 勾选状态归一化
│   ├── builtin-rules.js  内置最小离线快照（212 条；规则文本 4,024 字符 / 文件 5,992 字节）
│   ├── store.js          配置 / 白名单 / 计数（ctx.store 适配，可单测）
│   └── engine.js         @ghostery/adblocker 封装（编译 / 序列化 / 同步匹配）
├── main/
│   ├── controller.js     规则下载、缓存、引擎生命周期、请求匹配（不 import electron）
│   └── index.js          MIR 主进程入口：钩子注册与降级、IPC、定时器、卸载
└── renderer/             侧栏面板（Vue 3 SFC + 纯文字样式 + zh-CN/en 文案）
```
