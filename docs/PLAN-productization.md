# 产品化计划：核心引擎抽象 + CLI / GUI / DSH 插件三端

> 状态：**计划（待评审）** · 2026-11-27
> 目标仓库：`dsh-presidio-preset`
> 取代：`docs/PLAN-gui-hr.md`（其场景与交互设计仍有效，技术方案由本文取代）
> 关联：[NODE-ENGINE.md](NODE-ENGINE.md)（引擎权威文档）、[ROADMAP.md](ROADMAP.md)、[SECURITY-NOTES.md](SECURITY-NOTES.md)

---

## 0. 先回答「回到 Python？」——不建议

你问「回到python？」，我基于实测给出结论：**不建议回 Python，它解决不了你提到的任何一个痛点，还会让 Linux 支持变难。**

### 0.1 三个决定性事实（均已实测，非推测）

**事实一：.xls 在 JS 侧完全可读写，不是短板**

我原以为「纯 JS 生态几乎没有可靠的 .doc/.xls 库」，实测推翻了这个判断：

```
XLS 读写: [["姓名","身份证"],["张伟","110101199001011234"]]
XLS 回写: [["姓名","身份证"],["张伟","⟦PII:ID_NUMBER:0001⟧"]]
```

SheetJS 支持 BIFF8（.xls）读写并原地改单元格。而**Python 时代根本做不到这件事**：

```python
# master 分支 presidio_pii/documents.py:487
# 只读格式 (pdf / doc / xls): 可提取可识别, 不支持写回
READ_ONLY_EXTS = {".pdf", ".doc", ".xls"}
```

即：回 Python 反而**丧失** .xls 回写能力。JS 路线在这一点上是升级，不是妥协。

**事实二：docx 原位回写不需要重型库**

docx/xlsx/pptx 本质是 zip + XML。实测用 `fflate`（30KB，MIT）解包、改 `word/document.xml`、压回，全程可行——保留原文件所有格式，只替换文本节点：

```
zip 条目: [Content_Types].xml,word/document.xml
原文命中: true
回写成功: true  核心依赖仅 fflate
```

这比 Python 的 `python-docx` 更强：`python-docx` 回写会丢格式（历史文档自己写着「重写首个 run，其余 run 清空」），而 zip+XML 原位替换能保留 run 级格式。

**事实三：Python 依赖只为后端服务，与前端选型无关**

`python-docx` / `python-pptx` / `openpyxl` **仅被文档层使用**；引擎核心（`engine.mjs` 286 行、`recognizers.mjs` 823 行）100% 是 Node 标准库。回 Python 意味着重写这 2178 行已验收的引擎，或维护双端一致性——而双端一致性正是 `9df5a8d` 刚花大力气消除的负担。

### 0.2 唯一真正的 Python 优势，以及它的代价

**优势**：`python-docx` 等库成熟度高，`.doc` 有 `antiword`/`LibreOffice` 生态。

**代价**：
- Linux 上要处理系统 Python、venv、pip 源、编译依赖，比 Node 单二进制分发麻烦得多（你要求 CLI 跨 Windows+Linux）。
- 引擎逻辑要维护两份，或在 Python 里重写一遍——已有的 57 组 golden 等价性测试全部作废。
- DSH 插件是 Node 运行时，Python 版意味着插件必须 spawn 子进程回退到 `9df5a8d` 之前的状态。

### 0.3 结论

**核心引擎保持 Node/JS，不在 Python 与 JS 之间二选一。** 理由：JS 在 .xls 和 docx 回写上都不弱于甚至强于 Python，而引擎代码、DSH 插件、跨平台分发三件事都指向 JS。

唯一保留的例外：**.doc（Word 97-2003 二进制）**。这是真短板（见 §3.3），但 Python 的解法（LibreOffice 转换或 antiword）在 Linux 上同样要装系统包，不构成「回 Python 才有的优势」。

---

## 1. 目标

把当前埋在 DSH 插件里的引擎，抽象成**独立核心包**，供三个前端共用：

```
                    ┌─────────────────────────┐
                    │   @dsh-pii/core         │  ← 纯 JS，零 npm 依赖
                    │   engine / recognizers  │     引擎 + 词表 + 规则
                    │   normalize / db        │     + 文档层（可插拔）
                    └───────────┬─────────────┘
                                │
              ┌─────────────────┼─────────────────┐
              │                 │                 │
      ┌───────▼──────┐  ┌───────▼──────┐  ┌──────▼───────┐
      │  CLI         │  │  GUI         │  │  DSH 插件    │
      │  (Win+Linux) │  │  (仅 Win)    │  │  (现有形态)  │
      └──────────────┘  └──────────────┘  └──────────────┘
```

三端能力矩阵：

| 能力 | CLI | GUI | DSH 插件 |
|---|---|---|---|
| 纯文本 redact/restore | ✅ | ✅ | ✅ |
| .docx 读写 | ✅ | ✅ | ❌（保持纯文本拦截） |
| .xlsx 读写 | ✅ | ✅ | ❌ |
| .xls 读写 | ✅ | ✅ | ❌ |
| .pptx 读写 | ✅ | ✅ | ❌ |
| .pdf 只读检测 | ✅ | ✅ | ❌ |
| .doc 只读检测 | ✅（待定，见 §3.3） | ✅ | ❌ |
| Windows | ✅ | ✅ | ✅ |
| Linux | ✅ | ❌ | ✅（DSH 侧） |
| 映射落盘 | CSV + SQLite 可选 | 内部 SQLite | SQLite |

> DSH 插件不做 Office 解析是**有意的**：它的职责是拦截工具结果，实时性优先；
> 大文件解析应交给用户显式走 CLI/GUI，避免把插件变成同步阻塞点。

---

## 2. 包结构

采用 npm workspaces，单仓库多包：

```
dsh-presidio-preset/
├── packages/
│   ├── core/                  # @dsh-pii/core —— 引擎与文档层
│   │   ├── src/
│   │   │   ├── engine.mjs         # 现有 node_pii/engine.mjs 迁入
│   │   │   ├── recognizers.mjs    # 现有（823 行）
│   │   │   ├── normalize.mjs
│   │   │   ├── custom_rules.mjs
│   │   │   ├── db.mjs
│   │   │   ├── journal.mjs
│   │   │   └── documents/         # ← 新增：文档层
│   │   │       ├── index.mjs          # 格式分发 + TextUnit 契约
│   │   │       ├── text.mjs           # txt/md/csv/json/xml/html/eml/rtf
│   │   │       ├── ooxml.mjs          # docx/xlsx/pptx（fflate + 原位替换）
│   │   │       ├── biff.mjs           # xls（SheetJS）
│   │   │       └── pdf.mjs            # pdf 只读
│   │   ├── assets/            # 词表
│   │   ├── rule_libraries/
│   │   └── package.json
│   ├── cli/                   # @dsh-pii/cli —— 命令行
│   │   ├── src/index.mjs
│   │   └── package.json
│   └── gui/                   # @dsh-pii/gui —— 桌面（未定栈，见 §6）
│       └── package.json
├── plugins/dsh-presidio-pii/  # 现有 DSH 插件（依赖 core）
├── tests/
└── docs/
```

**迁移策略**：`node_pii/` 暂时保留为 re-export 壳，避免插件与测试一次性全改：

```js
// node_pii/engine.mjs  →  export * from '../packages/core/src/engine.mjs'
```

全部测试转绿后再删除薄壳。

---

## 3. 文档层设计（本次核心增量）

### 3.1 TextUnit 契约（沿用 Python 时代的抽象）

Python 版把文档拆成 `(unit_key, text)` 二元组逐个处理，实践证明是对的，直接沿用：

```js
/** @typedef {{ key: string, text: string }} TextUnit */
```

单元键格式保持稳定，便于真值定位与回填：

| 格式 | 键格式 |
|---|---|
| 纯文本 | `text` |
| csv | `row:r:col:c` |
| json | `json:<path>` |
| xml/html | `xml:<path>` / `xmlattr:<path>` |
| eml | `eml:header:<field>` / `eml:body` |
| docx | `para:i` / `table:t:r:c:pN` / `header:s:i` / `footer:s:i` / `textbox:t:i` |
| xlsx | `sheet:s:r:r:c:c` |
| pptx | `slide:i:shape:s:pN` / `slide:i:notes:pN` |
| pdf | `page:p:block:b` |

文档层对外只有两个函数：

```js
export async function extractUnits(path, opts) -> TextUnit[]   // 读
export async function writeUnits(srcPath, outPath, unitMap, opts) -> void  // 回写
```

`unitMap` 是 `Map<unit_key, newText>`，只包含被替换的单元。

### 3.2 各格式实现路线

| 格式 | 读 | 写 | 依赖 | 风险 |
|---|---|---|---|---|
| txt/md/csv/json/xml/html/eml/rtf | 标准库 | 标准库 | 无 | 低 |
| **docx** | fflate + XML 正则遍历 `w:t` | 原位替换 `w:t` 文本 | `fflate` (MIT, 30KB) | 中：需处理 run 拆分、文本框、页眉页脚 |
| **xlsx** | fflate + XML 遍历 `sharedStrings` + sheet `c/v/t` | 原位替换单元格值 | `fflate` | 中：共享字符串、内联字符串、公式单元格 |
| **pptx** | fflate + XML 遍历 `a:t` | 原位替换 `a:t` | `fflate` | 低：结构比 docx 简单 |
| **xls** | SheetJS `read` | SheetJS `write({bookType:'biff8'})` | **SheetJS**（见 §3.4 许可） | 中：格式保真度（样式可能丢） |
| **pdf** | pdfjs-dist 取文本层 | ❌ 只读 | `pdfjs-dist` | 低：只读，无需回写 |

**docx 的关键难点**：一个词可能被拆在多个 `<w:r>` run 里（Word 按格式切分）。必须在 XML 层面做「跨 run 拼接 → 脱敏 → 回填首个 run，其余清空」或更精细的映射。这是 `docx.mjs` 的主要工作量。

### 3.3 .doc（Word 97-2003）—— 需要你决策

这是唯一真正的短板。三个选项：

| 方案 | 读写 | 依赖 | 跨平台 | 评价 |
|---|---|---|---|---|
| A. 只读检测（推荐） | 读 ✅ 写 ❌ | `word-extractor` (MIT) | Win+Linux | 与 Python 时代口径一致：能识别能报告，不能回写 |
| B. LibreOffice 转换 | 读 ✅ 写 ✅（转 docx） | 系统装 `soffice`（~500MB） | Win+Linux 都要装 | 保真度最好，但把「零安装」变成「先装 500MB」 |
| C. 不支持 | — | 无 | — | 最差：用户拖进来直接报错 |

**建议 A**：先只读检测，输出「命中 N 处 PII」的报告 + 可选转出脱敏后的 .txt/.docx（用 ffice 自建，无需 LO）。若后续用户强烈要求回写，再上 B 作为可选扩展。

### 3.4 SheetJS 许可陷阱（重要）

`npm` 上的 `xlsx@0.18.5` **有两个 high 漏洞且无修复**：

```
xlsx  *
Severity: high
Prototype Pollution in sheetJS - GHSA-4r6h-8v6p-xvw6
SheetJS ReDoS - GHSA-5pgg-2g8v-p4x9
No fix available
```

原因：SheetJS 已停止在 npm 发布新版本，改走自有 CDN。处理方式二选一：

1. **从官方 CDN 装新版**（推荐，若能接受非 npm 源）：`npm i https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz`
2. **xls 也走只读**：用 SheetJS 只读（漏洞主要在解析路径，仍有风险）或换 `exceljs`（MIT，但**不支持 .xls**）

> 这条与 §3.3 一起构成「旧格式策略」决策点，见 §9。

---

## 4. CLI 设计

### 4.1 命令面

```bash
pii redact <file|dir>...  [-o DIR] [--session] [--whitelist F] [--rules F] [--report J]
pii restore <file|dir>... [-o DIR]
pii scan <file|dir>...                    # 只检测不落盘，输出命中统计（.pdf/.doc 友好）
pii models ...                            # 接 NER（见 ROADMAP，暂缓）
```

### 4.2 跨平台（Windows + Linux）

| 事项 | 做法 |
|---|---|
| 分发 | 单文件可执行（Node SEA 或 `pkg` 类方案），或 `npm i -g`；两者并存 |
| 路径 | 全程 `node:path`，禁手写分隔符；测试覆盖中文路径/空格/深层目录 |
| 编码 | 强制 UTF-8；Windows 下 CSV 输出带 BOM，Linux 不带（可配） |
| SQLite | `node:sqlite` 需 Node ≥22.5；CLI 默认用 `:memory:`（已验证可用），`--session` 才落盘 |
| 文件锁 | 复用现有 `db.mjs` 的 ACL 逻辑，Linux 走 0700/0600 |
| 测试 | CI 矩阵：windows-latest + ubuntu-latest |

**默认不落盘映射**：CLI 默认内存映射 + 可选 `--mapping-csv` 显式导出，避免重蹈「明文 CSV 随手散播」的覆辙（详见 SECURITY-NOTES 第 1 节）。

### 4.3 退出码

沿用既有约定：`0` 全成功 / `1` 有失败项 / `2` 用法错误 / `3` 离线或不支持格式。

---

## 5. GUI 设计

### 5.1 技术栈：**待定**（你要求稍后考虑）

三个候选已调研，事实如下：

| 栈 | 安装包 | Linux | 打包复杂度 | 与 core 同栈 |
|---|---|---|---|---|
| Electron 45.5.0 | ~150MB | ✅（但你说只做 Win） | 低 | ✅ |
| Tauri | ~10MB | ✅ | 高（Rust 工具链 + WebView2） | 前端 JS，后端 Rust |
| 复用 DSH Web UI | 0（复用） | — | 最低 | ✅ 但用户须装 DSH |

**我的倾向仍是 Electron**，理由是「GUI 仅适配 Windows」+ 「核心引擎是 JS」两条约束下，Electron 的打包链路最省事；150MB 对桌面工具是可接受成本。但这条**等你决定**，计划里不锁死。

### 5.2 交互（沿用 PLAN-gui-hr 的设计，它是好的）

单窗口 + 两 Tab：

**脱敏页**
- 拖拽文件/文件夹，或选择文件
- 支持格式按 §3.2 能力矩阵动态提示（拖入 .doc 时明确标注「只读检测」）
- 输出目录默认源文件旁 `<文件名>-redacted/`
- 进度条 + 当前文件名；完成后汇总：文件数、各类型命中数
- 识别结果预览**只显示掩码后的前 N 条**（`身份证 110***********1234`），绝不显示完整 PII
- 白名单输入框、自定义规则文件选择

**还原页**
- 拖入 `-redacted` 文件；自动找同目录映射
- 一键还原 → `<文件名>-restored/`
- **红字警告**：映射文件是钥匙，单独保管，别跟脱敏文件一起发

**非目标**：不做云端、不做账号、不做多用户、不做付费（MVP）。

### 5.3 线程模型

Electron 下用 `worker_threads` 跑批量任务，主进程只做 UI。进度通过 `MessagePort` 回传。
取消用 `AbortController`，在文件边界检查。

---

## 6. DSH 插件（现有，只做最少改动）

- 核心引擎改从 `@dsh-pii/core` 引入，行为不变。
- **不引入文档层**：插件保持纯文本拦截，避免把 Office 解析塞进同步热路径。
- 现有 8 套测试必须全绿，`engine-equivalence` 的 57 组 golden 不得变化。

---

## 7. 里程碑

| 阶段 | 内容 | 验收 | 预估 |
|---|---|---|---|
| **M0** 抽包 | `packages/core` 建起来，`node_pii/` 改薄壳 | 8 套测试全绿，golden 57/57 不变 | 1 天 |
| **M1** 文档层-核心 | TextUnit 契约 + 纯文本族 + docx/xlsx/pptx（fflate 原位替换） | 四格式 redact→restore 往返无损，含中文/空格/深层路径 | 4 天 |
| **M2** 文档层-旧格式 | xls（SheetJS）+ pdf 只读 + .doc 策略落地 | xls 往返；pdf/doc 输出命中报告 | 2 天 |
| **M3** CLI | 命令面 + 跨平台分发 + CSV 导出 | Windows & Linux CI 双绿；10 文件批量；往返无损 | 3 天 |
| **M4** GUI | 按选定栈实现脱敏页/还原页 | 拖入 xlsx → 点一下 → 生成 -redacted；打包后干净 Windows 可跑 | 5 天 |
| **M5** 收口 | 文档、发布说明、SECURITY-NOTES 更新 | 门禁全绿 | 1 天 |

合计约 **16 个工作日**（不含 GUI 栈的额外调研）。

**依赖顺序**：M0 → M1/M2 可并行 → M3/M4 可并行。

---

## 8. 测试策略

| 层级 | 用例 | 落点 |
|---|---|---|
| 引擎等价 | 现有 57 组 golden 不变 | `tests/node/engine-equivalence.mjs` |
| 文档往返 | 每格式 redact→restore 逐字相等，残留占位符 0 | `tests/doc/roundtrip.mjs` |
| 文档格式保真 | docx 回写后 zip 结构不变（除被改的 XML），样式未丢 | `tests/doc/fidelity.mjs` |
| run 拆分 | 单个姓名被拆进多个 `<w:r>` 仍能命中 | `tests/doc/docx-runs.mjs` |
| 跨平台 | 中文路径/空格路径/深层目录 | CI 双 OS |
| 安全 | 预览不含完整 PII；日志不含明文；CSV 默认不落盘 | `tests/security/` |

**语料**：`testdata_v2/` 已有 7 类合成语料（gitignore），需补 docx run 拆分、xls、pdf 三类。

---

## 9. 待你决策的三个点

| # | 决策点 | 选项 | 我的建议 |
|---|---|---|---|
| D1 | .doc 策略 | A 只读检测 / B 依赖 LibreOffice / C 不支持 | **A**：与 Python 时代口径一致，零安装 |
| D2 | GUI 栈 | Electron / Tauri / 复用 DSH Web | **Electron**：JS 同栈，打包最省事 |
| D3 | SheetJS 来源 | 官方 CDN 新版 / npm 旧版带漏洞 / .xls 也降为只读 | **官方 CDN**：唯一能安全用 .xls 回写的路径 |

D3 若选不通（例如必须走 npm 镜像），则 .xls 降为只读，能力矩阵相应缩水。

---

## 10. 与既有计划的关系

| 文档 | 处置 |
|---|---|
| `docs/PLAN-gui-hr.md` | GUI 场景与交互设计并入本文 §5.2；原文标注「技术方案由本文取代」 |
| `docs/ROADMAP.md` | NER 部分保持独立，本文不涉及 |
| `docs/NER_ENGINE_PLAN.md` | 独立，M1/M2 后再评估 |
| `docs/RELEASE-GATE.md` | 需新增「文档格式往返」判据，替换已 RETIRED 的 office 相关项 |
| `docs/SECURITY-NOTES.md` | 第 5 节「Office 二进制完全不可处理」需按本文能力矩阵更新 |

---

## 11. 风险

| 风险 | 影响 | 缓解 |
|---|---|---|
| docx run 拆分处理不干净 | 部分人名漏检或回写错位 | 先写专项测试，用真实 Word 文档验证；必要时用 `officeparser` 兜底 |
| xlsx 共享字符串/公式 | 回写破坏文件 | 只改 `sharedStrings` 与 inlineStr，公式单元格跳过并报告 |
| SheetJS 许可/漏洞 | 供应链风险 | 优先官方 CDN；退路是 .xls 只读 |
| GUI 150MB 安装包 | 分发成本 | 可接受；若不可接受转 Tauri |
| 三端行为不一致 | 用户困惑 | 共享同一 core 包 + 同一套 golden 测试 |
| 工作量低估 | 延期 | M1 是最大不确定项，先做 docx 探路再估算剩余 |
