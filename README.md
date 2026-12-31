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
| 规则源 | 内置 9 个公开列表（EasyList / EasyPrivacy / Peter Lowe's 默认开启；EasyList China、uBlock Origin filters / privacy / badware、AdGuard Chinese / Base 的 uBO 兼容版可选）——面板里逐个勾选 |
| 自定义规则源 | 面板里粘贴一个公开规则列表 URL（http / https）即可接入：主进程生成安全 id（`c_<hash>`，只含 `[a-z0-9_-]`）、立即下载并启用；每个自定义源带自己的启用开关与删除链接；最多 20 个自定义源 |
| 自定义规则 | 面板里直接写 ABP 语法规则（`||域名^`、`*` 通配、`@@` 例外、`/正则/`、`$third-party` / `$script` / `$image` / `$domain=` / `$important` 等），保存后立即重编译；上限 512 KB / 10000 行；逐行容错，坏行 / 元素隐藏行不影响其他行，面板显示「已生效 N 条，跳过 M 条」 |
| 规则下载 | 走 **Electron 会话网络栈**：`session.fromPartition('persist:browser').fetch(url)`（跟随 MIR 代理设置；Node 全局 `fetch` 不读 `HTTP_PROXY`，代理环境会失败） |
| 规则缓存 | 编译后的引擎序列化到 `<pluginDataDir>/engine.bin`，每个源的原文缓存在 `sources/<id>.txt`，元数据（ETag / Last-Modified / 更新时间 / 规则条数）在 `engine-meta.json` |
| 刷新 | 启动后 6s 内按需刷新（缓存缺失或超过 24h 才拉）；之后 `ctx.timers.setInterval` 每 24h 做一次**条件刷新**（304 不重新编译）；面板「立即更新」强制拉取。**钩子不可用时（旧版 MIR）不调度任何自动刷新**，但面板「立即更新」按钮仍可用（可提前预热缓存） |
| 内置快照 | 内置一份**最小离线快照**（**212 条**规则；规则文本 4,024 字符，文件 5,992 字节：常见广告 / 统计 / 追踪域名 + 少量路径规则），冷启动离线也能立刻拦截；首次联网更新成功后替换为完整规则列表 |
| 开关 | 总开关（关闭后所有请求直接放行，引擎保留在内存中） |
| 白名单 | 按站点放行，存 `ctx.store`；支持**永久**与**仅本次运行**（`temporary`，MIR 重启即清空）；匹配规则为「域名相等或是其子域」 |
| 计数 | 今日 / 累计拦截数（按本地日期滚动），热路径只改内存计数，每 15s 落盘一次 |
| 面板 | 侧栏「🛡 广告拦截」：计数、开关、规则源勾选（含自定义源添加 / 删除）、自定义规则编辑、白名单管理、引擎状态；纯文字轻量风格，跟随 MIR 主题变量（亮 / 深色都可读）；zh-CN / en 文案跟随 MIR 界面语言 |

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
| `ctx.store` | 存配置（开关 / 规则源勾选 / 自定义源 / 自定义规则 / 白名单）与拦截计数 |
| `ctx.paths.userData` → `<userData>/plugin-data/mir-adblock/` | 存引擎缓存、源文本缓存与元数据 |
| `ctx.timers` / `ctx.onDispose` | 定时刷新、计数落盘；卸载时释放钩子与定时器 |
| 网络访问 | 以下载规则列表：`easylist.to`、`pgl.yoyo.org`、`easylist-downloads.adblockplus.org`、`ublockorigin.github.io`、`filters.adtidy.org`（只访问已勾选源；请求只带 URL，不带任何用户数据 / 标识）；以及用户自己添加的规则列表 URL（仅 http / https、拒绝本机与内网地址） |

- 不读取浏览记录，不读取 Cookie，不上传任何数据。
- 内置规则列表的 URL 只在主进程使用，渲染层只拿到名称 / 说明 / 状态；自定义源只回显用户自己填写的 URL。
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
    ├── peter-lowe.txt
    └── c_<hash>.txt                   自定义源（id 由主进程按 URL 生成，只含 [a-z0-9_-]）
```

- `engine.bin` / 源文本均为「临时文件 + 原子 rename」写入。
- 引擎缓存不可用（损坏 / 引擎版本不匹配）时自动回退到内置快照并重新下载，不会崩溃。
- 自定义规则与自定义源清单不进数据目录，全部存在 `ctx.store` 的 `config` 键里：

```jsonc
{
  "enabled": true,
  "sources": { "easylist": true, "easyprivacy": true, "peter-lowe": true, "easylist-china": false, ... },
  "customSources": [ { "id": "c_1a2b3c4", "name": "example.com", "url": "https://example.com/list.txt", "enabled": true } ],
  "customRulesEnabled": false,
  "customRules": "||ads.example.com^\n||example.com/ads/*",
  "whitelist": ["example.com"],
  "sessionWhitelist": []
}
```

- 旧版本 store（没有 `customSources` / `customRules` / `customRulesEnabled`）加载时自动补默认值，原有规则源勾选与白名单不丢。
- `sources` 只放内置源的开关（未知 key 仍被丢弃）；自定义源的开关存在它自己的 `enabled` 字段里。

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
| `ublock-badware` | uBlock Origin badware | — | `https://ublockorigin.github.io/uAssets/filters/badware.txt` |
| `adguard-chinese` | AdGuard Chinese (uBO) | — | `https://filters.adtidy.org/extension/ublock/filters/224.txt` |
| `adguard-base` | AdGuard Base (uBO) | — | `https://filters.adtidy.org/extension/ublock/filters/2.txt` |

各内置源的实测规模（本次实测，网络规则 = 本插件真正能编译的条数；列表内容随时间浮动）：

| id | 源文本 | 总行数 | 编译后网络规则 | 风格 |
|---|---|---|---|---|
| `easylist` | 2.28 MB | 87,727 | **59,672** | 通用广告，网络规则为主 |
| `easyprivacy` | 1.54 MB | 58,100 | **57,260** | 追踪类，几乎全部可用 |
| `peter-lowe` | 71 KB | 3,593 | **3,572** | 纯域名，几乎全部可用 |
| `easylist-china` | 494 KB | 17,721 | **11,263** | 中文补充，网络规则约 1.1 万 |
| `ublock-filters` | 454 KB | 10,491 | **1,685** | 主体是元素隐藏（cosmetic），网络规则很少 |
| `ublock-privacy` | 187 KB | 3,464 | **1,206** | 同上，主体是元素隐藏 |
| `ublock-badware` | 271 KB | 6,979 | **4,535** | 恶意/欺诈域名，网络规则为主 |
| `adguard-chinese` | 717 KB | 21,504 | **12,198** | AdGuard 中文（uBO 兼容版），多数行为元素隐藏 |
| `adguard-base` | 6.83 MB | 161,863 | **85,443** | 体积大（6.8 MB）、编译约 0.3–0.6 s、内存约 +100 MB，默认关 |

勾选 / 取消某个源会立刻用本地缓存重新编译（新勾选且本地没有缓存时先下载该源）。

### 自定义规则源（自助添加 URL）

面板「规则源」区块底部可以直接粘贴一个公开规则列表（ABP / uBO / AdGuard 语法文本）的 URL：

- 只接受 **公开的 http / https 地址**（拒绝 `file:` / `data:` 等 scheme、带凭据的 URL、本机与内网地址、单一主机名）；单条 URL 长度 ≤ 2048。
- 源 id 由主进程按 URL 生成（`c_<hash>`，仅 `[a-z0-9_-]`），**不会**用渲染层传入的字符串拼文件名；重复 URL 直接拒绝（`duplicate-url`），最多 **20** 个自定义源（`too-many-sources`）。
- 添加后立即用现有的 `fetchSource` 拉一次（同样适用 32 MB 单源上限、45s 超时、ETag / Last-Modified / 304、`sources/<id>.txt` 缓存）；删除时一并删 config 条目 + `sources/<id>.txt` + `engine-meta.json` 里该行，然后重建引擎。
- 错误码：`invalid-url` / `duplicate-url` / `too-many-sources`（面板会映射成可读文案）。添加成功但首次下载失败时仍保留该源并返回 `error`（面板提示「已添加但下载失败：…」，该行状态显示失败原因，可稍后点「立即更新」重试）。
- 提示：uBO / AdGuard 系列表**主体往往是元素隐藏规则**，本插件只做网络拦截，所以勾选后实际生效的网络规则条数远小于文件行数（见上表）；单开 AdGuard Base 实测约 0.3–0.6 s 编译、内存约 +100 MB；若再叠加 18 万条级别的超大列表（如 AdGuard Tracking），合计可到 ~1.3 s 编译、`engine.bin` 13 MB、RSS 峰值约 590 MB（见「实测数据」）。

### 自定义规则（手动写 ABP 语法）

面板「自定义规则」区块是一份纯文本规则（不随包分发、只存本机 `ctx.store`）：

- 启用后拼在所有规则源文本之后编译（`combinedFiltersText()`），保存即重建引擎并立即生效；关闭开关只是不拼入合并文本，文本仍保留。
- 实测可用语法（均有用例覆盖）：`||ads.example.com^`、`||example.com/ads/*`（`*` 通配）、`example.com`（裸子串）、`@@||example.com^`（例外）、`/banner\d+/`（正则）、`$third-party`、`$script`、`$image`、`$domain=foo.com`、`$important`。
- 逐行容错：坏行不会抛错、也不影响其他行（由 `@ghostery/adblocker` 的 `parseFilters` 逐行处理）；但 **元素隐藏 / 脚本注入类规则不会生效**（`##`、`#@#`、`#?#`、`#$#`、`#%#`、`##+js(...)`），AdGuard 扩展语法（`$$` 等）也不支持。
- 统计：`getStatus().customRules = { enabled, lines, effective, skipped, cosmetic, unsupported, text }`，其中 `effective` 是用 adblocker 自己的 `parseFilters`（与引擎同一个解析器）数出的**真实可编译网络规则数**，`skipped = lines - effective`（注释 / 空行不算行；续行符 `\` 会让该口径略偏保守）；面板显示「已生效 N 条，跳过 M 条（元素隐藏/不支持语法）」。
- 上限：**512 KB / 10000 行**（`too-large` / `too-many-lines` 直接拒绝保存；从 store 加载超限时截断）。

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

**自定义规则 / 新增大源（本次实测）**：

| 指标 | 数值 |
|---|---|
| 仅 3 个默认源 | 3.89 MB 文本 → 120,535 网络规则，`FiltersEngine.parse` **390 ms**，`engine.bin` 3.53 MB，RSS 64 → 220 MB |
| 3 默认源 + EasyList China + AdGuard Base + AdGuard Tracking（极端组合） | 17.1 MB 文本 → **400,348** 网络规则，parse **1,332 ms**（同步阻塞主进程），`engine.bin` **13.18 MB**，RSS 峰值 ~590 MB |
| 自定义规则统计 | `analyzeFilterText()` 用 adblocker 的 `parseFilters` 逐行分类，≤512 KB 文本毫秒级；结果按文本内容缓存，不随 5s 面板轮询重复解析 |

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
- 规则列表（EasyList / EasyPrivacy / Peter Lowe's / EasyList China / uBlock Origin filters / badware / AdGuard 系）**不随包分发**，运行时由用户勾选的源自行下载，各自适用其上游许可（EasyList 为 CC BY-SA 3.0 + GPLv3 双许可，uBO filters 为 GPLv3）；用户自己添加的列表 / 自定义规则同样不随包分发，由用户本地输入

## 工作流程

1. `activate(ctx)`：读 `ctx.store` → 注册请求钩子（可用时）→ 加载 `engine.bin`（或编译内置快照）→ 注册 IPC → 注册定时器。
2. 请求到达：`handler(details)` 同步执行 → 总开关 / 协议 / 白名单（请求域名与**页面域名**都查；页面 URL 按 `details.frameUrl || details.sourceUrl || details.referrer || details.initiator` 顺序取）→ `engine.match(Request.fromRawDetails({ url, sourceUrl: 页面 URL, type }))` → 命中则计数 +1 并返回 `'block'`。页面 URL 同时作为 `$third-party` / `$domain=` 的判定上下文。
3. 定时 / 手动刷新：逐源条件请求（`If-None-Match` / `If-Modified-Since`）→ 有变化则用所有已勾选源的缓存文本重新编译 → 原子写 `engine.bin` + `engine-meta.json` → 切换引擎引用。
4. 卸载：`ctx.onDispose` 里调用钩子 dispose、清定时器、落盘计数。

IPC 通道：`adblock:state`、`adblock:enabled`、`adblock:refresh`、`adblock:source:set`、`adblock:source:add`（`{url, name?}` → `{id, added, error, state}`，首次下载失败时 `error` 非空）、`adblock:source:remove`（`{id}` → `{id, removed, state}`）、`adblock:rules:set`（`{text, enabled}` → `{enabled, lines, effective, skipped, cosmetic, unsupported, text, state}`）、`adblock:whitelist:add`、`adblock:whitelist:remove`、`adblock:whitelist:clear-temp`、`adblock:stats:flush`；状态变化后向渲染层推 `adblock:changed`。

---

## 已知限制

- **只做网络请求拦截**，不做元素隐藏 / 脚本注入（cosmetic filtering 已关闭），所以页面留白由广告位自身尺寸决定。
- 只支持 `'block'` / 放行：不处理 `$redirect` / `$csp` / `$removeparam`。
- 引擎重新编译是同步的（三源实测 249–380 ms，6 源极端组合 1.33 s），发生在规则真正变化的那次刷新 / 保存自定义规则 / 勾选源；其余时间（304 / 反序列化 4 ms）都是毫秒级。
- 不识别 cosmetic / 元素隐藏规则，也不会注入脚本（引擎配置已关闭这些分支）；自定义规则里的 `##` / `#@#` / `#?#` / `#$#` / `#%#` / `##+js(...)` 等行会被跳过并在面板统计里计为「已跳过」。
- 自定义规则源的统计口径：`effective` 是 adblocker 真实可编译的网络规则数（不是用户输入行数），`skipped` 只是近似值（续行符 `\` 会把两行合成一条规则）；`cosmetic` / `unsupported` 分别对应元素隐藏类与 AdGuard 扩展语法类。
- 自定义规则源仅支持公开的 http / https 地址（从不访问本机 / 内网），且最多 20 个；新增源会在保存后立刻同步下载并重建引擎，大源会带来可观测的编译延迟。
- 页面 URL 取自钩子 `details.frameUrl || details.sourceUrl || details.referrer || details.initiator`；若 MIR 未提供任何页面 URL，`$third-party` / `$domain=` 规则与页面域名白名单无法生效（请求域名白名单仍有效）。
- `main_frame` 请求只会被带 `$document` 的规则命中（ABP 语义），因此不会误伤正常导航。
- 不提供 MCP 工具：拦截是本机行为，由面板管理。

---

## 开发

```bash
npm install
npm run check    # node --check 语法检查
npm test         # node:test 单元测试（45 项）
npm run build    # Vite（渲染侧 → main.js + mir.css）+ esbuild（主进程 → main-main.js，内置打包 @ghostery/adblocker）
```

产物：`main.js`、`mir.css`、`main-main.js`（约 510 KB，含 `@ghostery/adblocker`），均在 `.gitignore` 中忽略（由 MIR 安装时 `npm run build` 生成）。

### 源码结构

```
src/
├── shared/
│   ├── paths.js          数据目录解析
│   ├── rules.js          规则源目录（内置 9 源）+ 自定义源 URL / id / 自定义规则文本的校验与归一化 + allSources()
│   ├── builtin-rules.js  内置最小离线快照（212 条；规则文本 4,024 字符 / 文件 5,992 字节）
│   ├── store.js          配置（开关 / 源勾选 / 自定义源 / 自定义规则 / 白名单）/ 计数（ctx.store 适配，可单测）
│   └── engine.js         @ghostery/adblocker 封装（编译 / 序列化 / 同步匹配 / analyzeFilterText 规则统计）
├── main/
│   ├── controller.js     规则下载、缓存、引擎生命周期、请求匹配（不 import electron）
│   └── index.js          MIR 主进程入口：钩子注册与降级、IPC、定时器、卸载
└── renderer/             侧栏面板（Vue 3 SFC + 纯文字样式 + zh-CN/en 文案）
```
