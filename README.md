# Presidio PII Redactor for DeepSeek Harness

**简体中文** | [English](README.en.md)

面向 DeepSeek Harness (DSH) 的本地化、轻量、可逆 PII（个人可识别信息）脱敏与还原中间件。借鉴 Microsoft Presidio 的模块化架构，全程离线运行于 CPU，不依赖任何重型 ML 组件（无需 spaCy/PyTorch，也不依赖 Python），依靠优化的正则表达式、校验位算法与词典查表完成识别。

运行时全部是零依赖 ESM：`packages/core/`（`@dsh-pii/core`）下 8 个引擎模块、词表与规则库，加上 `plugins/dsh-presidio-pii/` 统一插件包。核心与 CLI 只需 Node ≥22.5（用到内置 `node:sqlite`）；DSH 0.3.0 插件要求 Node `^24.22.3 || >=26.13.1`（与 DSH 运行时一致）。

## 特性

- **多实体识别**：中文人名、身份证号（18 位含校验位、15 位旧版）、手机与座机号、邮箱、统一社会信用代码、银行卡（Luhn 校验；校验失败降级保留而非丢弃）、护照、车牌号、IP/MAC 地址、省/市/县级行政区（`LOCATION`）、组织机构（`ORGANIZATION`）以及职位（`JOB_TITLE`）。另设名单型识别通道：显式名单链里的罕见姓、复姓、含「之/同/也」的三字名、带「（26）」学号后缀均覆盖，且不放松通用人名过滤。
- **工具结果整体重渲染**：对带 `presentationMeta` 的工具（如新版 `read` 卡片），DSH 的 post-execute 守卫会替换 canonical `value`，由 `render()` 与 `presentationMeta()` 从脱敏后的值重新生成——模型上下文、session log 的 `meta`、GUI 卡片拿到的是同一份占位符，不再出现「正文已脱敏、卡片仍留原文」。DSH 0.3.0 下还会按 `exec.definition.output.presentationMeta` 识别带元数据的工具。
- **DSH 0.3.0 运行时对齐**：manifest 使用顶层 `engines.dsh: ^0.3.0-rc.5`；安全文件工具通过 `workingDirectory.ensure(agent, signal)` 解析会话工作目录；写入侧 shadow 按 `ctx.tools.get(name, agent)` 作用域解析；设置页 API 显式 `auth: 'required'` 并校验 owner peer；助手流按 0.3.0 协议在 `block-end` 还原文本块并正确处理跨块边界。
- **四件套安全文件面**：900 多行的 shell/直读面收窄为 4 个工具——`read_redacted`（唯一读入口，返回占位符）、`write_raw`（只写明文，拒绝写入含占位符的文本）、`restore`（只读展示还原）、`ls`（只列文件名）。
- **自定义规则**：用 JSON 正则模板扩展识别——环境变量 `PII_DSH_CUSTOM_RULES`，或 DSH preset 的 `config.custom_rules_path`。详见[自定义规则](#自定义规则)。
- **设置页里自己加屏蔽词**：`plugins/dsh-presidio-pii` 在 DSH 设置页提供「PII 防护」**一个菜单**，屏蔽词与防护配置在同一页内分区管理。屏蔽词分区直接输入词或短语即可，保存后 **1 秒内**生效（无需重启）。词条写入数据目录的 `user_terms_rules.json`（`entity_type` 为 `USER_TERM`、按字面匹配），由 `config.custom_rules_path` 接线到引擎；写接口只接受本机同源请求（loopback + `Sec-Fetch-Site`/Origin 校验），0.3.0 下还要求 WebServer 认证后的 owner peer，上限 500 条、单条 200 字符。
- **PII 防护配置**：同一个「PII 防护」菜单内还提供 4 项 P0/P1 配置——显示还原模式（`full`/`mask`/`off`）、服务异常时的 fail-open 策略（仅排障）、Shell 守卫总开关、Shell 命令白名单（正则，保存前校验）。配置写入 `guard-settings.json`（被 gitignore、不含 PII），**下一次工具调用即生效**（无需重启）；字段缺失时回退到进程启动时的环境变量。保存接口要求本机同源请求、合法会话 cookie 与 owner peer，非法正则或显示模式会被拒绝。
- **写法容错**：全角数字字母、数字内插值（`138 0013 8000`）、换行截断的证件号、带空格的姓名，识别前统一归一化，非标准写法同样能命中，且还原仍映射回原文。
- **词边界过滤**：每个命中都必须落在词边界上，词内片段一律丢弃（`内容要求` 里的 `容要求`、`所有部门` 里的 `所有部`、`图书馆` 里的 `书馆`）。
- **可逆脱敏**：用抗碰撞的 Unicode 占位符替换敏感数据（如 `⟦PII:ID_NUMBER:0001⟧`）。
- **SQLite 会话映射库**：按会话记录映射关系，存于本地轻量 SQLite 数据库（`node:sqlite`），保证 LLM 返回后文本可 100% 无损还原。
- **白名单**：指定关键词不替换——环境变量 `PII_DSH_WHITELIST` 指向白名单文件，或由数据目录 `preset.json` 的 `config.whitelist_path` 指定。与白名单区域重叠的实体一律保留。

> **已退役的能力**：Python 引擎（`presidio_pii/`）、CLI（`presidio_pii.cli`）、jieba 分词已随 Node 引擎迁移全部移除。`read_redacted` 只按 UTF-8 读纯文本；对 Office 二进制请先自行转成文本再读。历史实现见 `master` 分支与 `docs/archive/`。
>
> **Office 格式能力规划中**：`.docx`/`.xlsx`/`.xls`/`.pptx` 的读写将由独立的 `@dsh-pii/core` 文档层提供，
> 供 CLI 与 GUI 使用（DSH 插件侧仍保持纯文本拦截）。方案与里程碑见
> [docs/PLAN-productization.md](docs/PLAN-productization.md)。

## 安装与部署

> **安全默认值（fail-closed）**：脱敏引擎异常时，守卫插件**默认阻断相关工具调用**，不放行明文——宁可暂时不可用，也不泄漏 PII。设置页的「失败时透传（fail-open）」仅用于排障，开启后异常会放行原文，**显著降低防护**，排查完请立即关闭。

**运行时要求**：核心与 CLI 需要 **Node ≥22.5**（`node:sqlite` 内置）；安装到 DSH 0.3.0 的插件需要 **Node `^24.22.3 || >=26.13.1`**（与 DSH 运行时一致）。安装前先确认：

```powershell
node --version   # DSH 0.3.0 需 ^24.22.3 或 >=26.13.1
```

### 一键安装（推荐）

```powershell
# -Repo 为仓库根（默认脚本所在目录），-DshHome 默认取 $env:DSH_HOME
pwsh -NoProfile -File tools/install.ps1 -Repo . -DshHome $env:DSH_HOME

# 只想预览将做什么、不落盘
pwsh -NoProfile -File tools/install.ps1 -Repo . -DshHome $env:DSH_HOME -DryRun
```

脚本校验 Node 版本与统一插件包完整性（`node_pii/`、`assets/`、`rule_libraries/`、`defaults/`、`skills/`），检测并提示清理 `<DSH_HOME>` 中遗留的散装目录，然后引导用 DSH 官方 bundle 机制安装 `plugins/dsh-presidio-pii/`。安装后在 **DSH 会话内**（不是普通 PowerShell）用 `plugin_manager list_bundles` 确认插件已启用，然后**完全重启 DSH**。

> `bundle patch` 通过 `link` 注入，**不会写进 profile 的 patch 文件**——用文本搜索 profile 配置找不到插件条目是正常的，不要用 grep 判断是否生效，要用 `plugin_manager list_bundles`。

### 安装后自检

```powershell
pwsh -NoProfile -File tools/verify_install.ps1 -Repo . -DshHome $env:DSH_HOME
```

逐项检查 Node 引擎语法、统一插件集成测试、bundle 启用状态、冲突与残留、preset 插件可解析性。`bundle enabled` 一项若在无 `plugin_manager` 命令的普通 shell 中运行会显示 SKIP 并给出 DSH 会话内的验证指引——这不是失败。

### 网络 / git / SSL 排障

若 `git clone` 因网络或证书失败：

1. 确认代理与证书链：`git config --global http.sslVerify`、企业内网需配置 `http.proxy` / `https.proxy` 或受信任的 CA 证书。
2. 直接下载 **zip 包**：从仓库 Release 页或内网镜像下载后解压，再走上面的「一键安装」——安装脚本不依赖 git。
3. 无外网也可用：运行时零 npm 依赖，不需要 `npm install`。

### 手动安装（不用脚本）

1. 将 `.agent-presets/presidio-pii/bundle/cordis.patch.yml` 中的 `__REPO__`/`__DSH_HOME__` 占位符手动替换为实际路径。
2. 在 DSH 会话内用 `plugin_manager` 的 `install_bundle`，`target` 指向 `plugins/dsh-presidio-pii/` 目录绝对路径，重启 DSH。

## 命令行（CLI）

处理文档时用 CLI 或 GUI。CLI 支持批量与目录递归：

```bash
# 安装（在仓库根）
npm install
npm link packages/cli     # 之后可直接用 pii 命令

# 默认：产物落到源文件旁 <名>-redacted/<原文件名>
pii redact 工资表.xlsx 简历.docx

# 批量：目录递归处理，输入可以是目录，也可以是多个文件
pii redact ./待发文件
pii redact a.docx b.xlsx c.txt

# 单独输出：全部写入指定目录（保留相对结构，文件名加 -redacted 后缀）
pii redact ./待发文件 -o ./输出

# 覆盖写回：直接改写原文件，不产生副本（需 --force 确认，不可撤销）
pii redact 工资表.xlsx --overwrite --force

# 还原：默认在产物旁找 .mapping.csv
pii restore ./输出/工资表-redacted.xlsx

# 还原：映射在别处时显式指定（文件或目录都行）
pii restore 模型整理后的文件.txt --mapping ./输出/.pii-mappings
pii restore 模型整理后的文件.txt --mapping ./某次脱敏.csv

# 只检测不落盘（对 pdf/doc 等只读格式尤其适用）
pii scan 合同.pdf
```

**三种输出模式**：

| 模式 | 命令 | 产物位置 |
|---|---|---|
| 默认（副本） | `pii redact a.txt` | `a-redacted/a.txt` |
| 单独输出 | `pii redact a.txt -o ./out` | `./out/a-redacted.txt` |
| 覆盖写回 | `pii redact a.txt --overwrite --force` | 直接改写 `a.txt` |

覆盖写回是**先写临时文件再原子 rename**，中途失败不会留下半截损坏的原文件；
但**不可撤销**，执行前请自行备份。它与 `-o` 互斥。

### 映射库：应对「脱敏 → 大模型处理 → 还原」

真实用法往往是脱敏后把文件交给大模型，模型输出的**文件名和路径都变了**，
占位符可能散落在完全不同的文件里。此时按「产物旁找映射」必然失败。

因此每次 `redact` 会在输出目录生成一个批次映射库：

```
输出目录/
└── .pii-mappings/
    ├── 2026-11-29T21-45-00.csv         # 本次全部映射（含明文原文）
    └── 2026-11-29T21-45-00.index.json  # 索引：批次时间、源文件↔产物
```

还原时支持三级来源，按优先级：

| 来源 | 命令 | 适用 |
|---|---|---|
| 显式指定 | `--mapping <文件或目录>` | 模型输出路径已完全改变 |
| 产物旁 | 自动，`<产物>.mapping.csv` | 常规单文件 |
| 祖先目录 | 自动，向上 5 层找 `.pii-mappings/` | 产物就放在输出目录附近 |

**多个批次的映射会被合并读取**（但占位符编号在不同批次间是独立的，见下方警告）。

> ⚠️ **不要指向整个 `.pii-mappings/` 目录去还原多批文件。** 每批的占位符都从
> `0001` 开始编号，跨批次合并时同一个占位符可能对应不同原文。此时工具会
> **跳过冲突项、保留占位符、打印冲突详情**——这是刻意的：宁可留占位符让你手动核对，
> 也绝不猜（猜错就是把 A 的姓名填进 B 的文件，比没还原严重得多）。
> 正确做法是用 `--mapping` 指向**这一次**脱敏产生的那个 `.csv`，批次文件名可用
> `.index.json` 里的产物名对应。
>
> ⚠️ 映射文件默认存**明文原文**，等同还原钥匙。只发脱敏产物，不要连
> `.mapping.csv` 或 `.pii-mappings/` 一起发出去。

#### 映射库加密

映射库可以用口令加密，加密后整份目录可以安全归档或外发：

```bash
# 脱敏时加密（口令从环境变量取，避免留在 shell 历史/ps 里）
export PII_MAPPING_PASSPHRASE='你的口令'      # 或 --passphrase-file <文件>
pii redact 文件.docx --encrypt

# 还原时提供同一口令
pii restore 文件-redacted/文件.docx
```

- 算法：scrypt（N=16384, r=8, p=1）派生密钥 + AES-256-GCM，只用 Node 内置 `crypto`，无新增依赖
- 范围：映射 CSV **和** `.index.json` 一并加密（索引里记着文件名，文件名本身可能就是 PII）
- 定位规则不变：文件名、路径、三级回退全部照旧，读侧按首行标识自动识别，不需要额外参数
- 口令错误或文件被改动会报错（GCM 校验），**不会**静默还原出半截内容
- **口令丢失 = 永久无法还原**，因此默认不加密；口令不接受命令行参数（`ps` 可见）

GUI 的脱敏页与还原页各有一个口令输入框，留空即为明文（旧行为），
口令只随本次任务传给后台，不写 localStorage、不记日志。

`--overwrite` 覆盖写回同样会生成批次映射库（写到原文件所在目录的 `.pii-mappings/`），
因为覆盖后的文件交给大模型时路径照样会变。


支持的格式：

| 类型 | 格式 | 能力 |
|---|---|---|
| 纯文本 | txt / md / csv / json / xml / html / eml | 脱敏 + 还原 |
| Office（可回写） | docx / xlsx / pptx | 脱敏 + 还原，**保留原格式与样式** |
| Office 旧版 | xls | 脱敏 + 还原（**公式会丢失**，见下） |
| 只读格式 | pdf / doc | 仅检测并报告，不回写 |
| RTF | rtf | 脱敏后输出为纯文本（原地改会损坏格式） |

> **`.xls` 的两个限制**：SheetJS community 版不写公式，脱敏后公式单元格只剩计算结果；
> 且整簿重写可能改变样式。**能存为 `.xlsx` 就不要用 `.xls`**——`.xlsx` 走原位替换，
> 公式与样式都不受影响。

## 图形界面（GUI）

Electron 桌面工具，给不写命令行的用户：拖入文件 → 点一下 → 生成脱敏副本。

```bash
npx electron packages/gui
```

> ⚠️ **打包已就位，尚未在干净机器验收**：业务逻辑（`packages/gui/src/main/worker.cjs`）
> 已隔离并通过 67 项测试；`npm --workspace @dsh-pii/gui run dist` 能产出 NSIS
> 安装包，并自动解 asar 核对内容、用产物里的引擎跑一次脱敏与 xlsx 解析。
> **但窗口交互仍未在干净 Windows 上验过**（本机无交互式桌面，见
> [`packages/gui/LAUNCH-NOTES.md`](packages/gui/LAUNCH-NOTES.md)），
> 验收清单见 [`docs/MANUAL-TEST-CHECKLIST.md`](docs/MANUAL-TEST-CHECKLIST.md) C 组。

## 快速开始

在 DSH 会话中，PII 防护插件装好后无需任何命令——工具结果自动脱敏。回归测试：

```bash
npm test    # 32 套：引擎等价 / 归一化 / 文档层 / CLI / GUI / 插件 / 副本一致性
```

单跑某套：

```bash
node tests/node/engine-equivalence.mjs   # golden 57/57
node tests/doc/roundtrip.mjs             # 纯文本 8 格式往返 + 映射 CSV 编解码
node tests/doc/ooxml.mjs                 # docx/xlsx/pptx 含 run 拆分
node tests/cli/integration.mjs           # CLI 端到端
node tests/cli/mapping-workflow.mjs      # 大模型处理后还原、跨批次重号
node tests/gui/worker.mjs                # GUI worker 逻辑
node tests/js/plugin_unified.mjs         # 插件集成

> ℹ️ **还原保证的是内容等价，不是字节一致。** 对 docx/xlsx 等 OOXML 文件，
> 原文件可能把文本存成 XML 数字实体（如 `钟` 写成 `&#38047;`），还原后
> 会写成直接字符——文本内容逐字相同（已由测试验证 111 个节点全等），
> 但文件哈希会变。依赖文件哈希做比对的流程请注意这一边界。
```

## 自定义规则

内置实体覆盖不到的业务标识符 (工号、会员号、订单号等) 无需改引擎源码即可扩展。
用 **JSON 正则模板**：`pattern`、`entity_type`, 可选 `score`、`priority`、
`context_hint`、`negative_hint`、`validator`。

```json
{
  "name": "order_no",
  "pattern": "ORD-\\d{10}",
  "entity_type": "ORDER_NO",
  "priority": 3
}
```

规则来源按优先级取 `PII_DSH_CUSTOM_RULES` 环境变量，其次数据目录 `preset.json` 的
`config.custom_rules_path`。内置规则库 `rule_libraries/*.json` 始终与用户规则一起加载。

> **仅支持 JSON 规则**：Python 代码规则（`.py` 的 `analyze()`）在 Node 引擎下无法等价执行，
> 加载时会跳过并打印 `[custom_rules]` 告警——若规则文件里只有 `.py`，等于没有自定义规则。

自定义规则在原文上匹配, 与内置识别器一样享受白名单豁免、重叠仲裁与占位符还原。

`priority` (0-99, 默认 99) 只决定等长重叠的归属——想让自定义类型在同一个 span 上
胜过某个内置类型, 给它一个更小的数字。规则文件支持热更新: 引擎按文件签名
(mtime + size) 检查, 默认每秒最多一次, 文件变化后自动替换识别器; 热更新失败
(文件被删、JSON 损坏、规则全部非法) 时保留上一份可用规则。设 `PII_DSH_RULES_RELOAD=0`
可关闭自动检查。

完整字段说明与 agent 生成规则的工作流见
[`.agent-presets/presidio-pii/README.md`](.agent-presets/presidio-pii/README.md#自定义识别规则)。

## 架构

- **`packages/core/`（`@dsh-pii/core`）**：引擎核心，三端共用。
  - `src/engine.mjs`：核心脱敏与还原流水线 + 优先级重叠消解。
  - `src/recognizers.mjs`：中文 PII 识别器 + 词表加载（`assets/`）。
  - `src/db.mjs`：SQLite 会话映射存储（`node:sqlite`，复用既有 schema）。
  - `src/hooks.mjs`：会话映射、HMAC 日志指纹与配置加载。
  - `src/custom_rules.mjs`：JSON 正则规则加载与热更新。
  - `src/normalize.mjs`：NFKC 归一化与数字内插值折叠。
  - `src/journal.mjs`：JSONL 审计日志（只存元数据，不含原文）。
  - `src/server.mjs`：stdio JSON 行协议常驻服务（`redact` / `restore`）。
  - `src/io.mjs`：映射 CSV 与输出路径计算（CLI/GUI 共用同一口径）。
  - `src/documents/`：文档层。`text.mjs` 处理纯文本族，`ooxml.mjs` 处理
    docx/xlsx/pptx（fflate 解包后原位替换 XML 文本节点，保留原格式），
    `readonly.mjs` 处理 pdf/doc/xls（只检测不回写）。
  - `assets/`：词表（`surnames.txt`、`admin_areas.txt`、`titles.txt`）。
  - `rule_libraries/`：内置 JSON 规则库，与用户规则一并加载。
- **`packages/cli/`（`@dsh-pii/cli`）**：命令行，`pii redact|restore|scan`。
  支持目录批量；redact 在产物旁生成 `.mapping.csv` 作为还原钥匙。
- **`packages/gui/`（`@dsh-pii/gui`）**：Electron 桌面工具，双 Tab（脱敏/还原）。
  识别与解析全部复用 core，渲染层只做 UI 且预览一律掩码。
- **`node_pii/`**：兼容薄壳，`export *` 转发到 `packages/core/src/`。保留是为了让既有
  测试与插件路径继续可用；新代码应直接引 `@dsh-pii/core`。
- **`docs/PLAN-productization.md`**：产品化总计划（CLI / GUI / DSH 三端 + 文档层）。
- **`docs/NODE-ENGINE.md`**：Node 引擎权威文档（接口契约、决策与验收）。
- **`docs/NER_ENGINE_PLAN.md`**：识别引擎升级调研（ONNX + 中文 BERT/CLUENER），未实施。
- **`docs/RESEARCH-pii-protection.md`**：研究总纲（未实施）——识别层规则库化 × 通道层极简工具面。
- **`docs/SECURITY-NOTES.md`**：安全边界与已知风险。部署前必读。
- **`docs/ISSUES.md`**：已知问题清单（可复现的缺陷与能力缺口，含复现命令、根因、修法建议）。
- **`.agent-presets/presidio-pii/`**：DeepSeek Harness (DSH) agent preset 的 legacy 历史目录：
  - `plugins/dsh-presidio-pii/cordis.patch.yml`（权威源）：DSH 0.3.0 实际加载的预设补丁，
    插件清单、工具开关、persona 前缀都在这里。改预设行为**只改这个文件**。
  - 本目录下的 `bundle/cordis.patch.yml`、`agent.cordis.yml`、`preset.yml` 与
    `skills/presidio-pii/SKILL.md` 仅供历史追溯与旧版 harness 参考。DSH 0.3.0 不读取
    `agent.cordis.yml`。**不要把它们当作配置来源**——改了不会生效，这是一个已知的维护陷阱。
  - `preset.json`：数据目录里的活配置源。`entity_types`、`config.whitelist_path`、
    `config.custom_rules_path` 由 `packages/core/src/hooks.mjs` 读取，设置页会写它。
- **`plugins/dsh-presidio-pii/`**：统一插件包（Host + Client）。含 guard（`tools/post-execute`
  拦截）、四件套安全文件工具（`lib/fs.mjs`）、屏蔽词与防护配置的设置页 UI/API、内嵌
  `node_pii/` 引擎副本与 `assets/` 词表。**插件必须自包含**（装到 `<DSH_HOME>` 后
  无法访问仓库的 `packages/core/`），因此内嵌副本不能改成薄壳。仓库内副本与 DSH
  安装位必须逐字节一致，改完需完全重启 DSH。

## 发布与门禁

```powershell
# 全量回归（Node 引擎 + 插件层 + 协议）
pwsh -NoProfile -File tools/verify_install.ps1 -Repo . -DshHome $env:DSH_HOME

# 阶段门禁①②③
node tools/check_phase1_gates.mjs

# 路径漂移检查（禁止硬编码作者机器路径）
pwsh -NoProfile -File tools/check_paths.ps1 -Repo .
```

判据、证据与未决项见 [docs/RELEASE-GATE.md](docs/RELEASE-GATE.md)，发布/回退操作见
[docs/RELEASE-RUNBOOK.md](docs/RELEASE-RUNBOOK.md)，**手工测试步骤见
[docs/MANUAL-TEST-CHECKLIST.md](docs/MANUAL-TEST-CHECKLIST.md)**（GUI 交互、真实 Word、
打包三组，自动化测不到）。
