# 产品化计划：核心引擎抽象 + CLI / GUI / DSH 插件三端

> 状态：**已定稿，决策已拍板** · 2026-11-27
> 目标仓库：`dsh-presidio-preset`
> 取代：`docs/PLAN-gui-hr.md`（其场景与交互设计仍有效，技术方案由本文取代）
> 关联：[NODE-ENGINE.md](NODE-ENGINE.md)（引擎权威文档）、[ROADMAP.md](ROADMAP.md)、[SECURITY-NOTES.md](SECURITY-NOTES.md)

## 决策记录（2026-11-27 用户拍板）

| # | 决策点 | 结论 |
|---|---|---|
| **D0** | 平台范围 | **本期只做 Windows，不做 Linux 兼容。** CLI 代码保持跨平台可移植（`node:path`、UTF-8、不依赖 shell 特性），但不做 Linux 测试与分发，避免拖慢主线。 |
| **D1** | `.doc` 策略 | **A：只读检测。** 可识别、可报告、可转出脱敏文本，不支持回写 `.doc`。与 Python 时代口径一致。 |
| **D2** | GUI 技术栈 | **Electron。** |
| **D3** | SheetJS 来源 | **官方 CDN 安装**（npm 版 `0.18.5` 有两个未修复 high 漏洞，见 §3.4）。 |

---

## 0. 为什么不是 Python（决策依据）

结论：**核心引擎保持 Node/JS。** 以下是实测依据，不是印象。

### 0.1 三个决定性事实（均已实测）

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

docx/xlsx/pptx 本质是 zip + XML。实测用 `fflate`（0.8.3，MIT，约 30KB）解包、改 `word/document.xml`、压回，全程可行——保留原文件所有格式，只替换文本节点：

```
zip 条目: [Content_Types].xml,word/document.xml
原文命中: true
回写成功: true  核心依赖仅 fflate
```

这比 Python 的 `python-docx` 更强：`python-docx` 回写会丢格式（历史文档自己写着「重写首个 run，其余 run 清空」），而 zip+XML 原位替换能保留 run 级格式。

**事实三：Python 依赖只为后端服务，与前端选型无关**

`python-docx` / `python-pptx` / `openpyxl` **仅被文档层使用**；引擎核心（`engine.mjs` 286 行、`recognizers.mjs` 823 行）100% 是 Node 标准库。回 Python 意味着重写这 2178 行已验收的引擎，或维护双端一致性——而双端一致性正是 `9df5a8d` 刚花大力气消除的负担。

### 0.2 唯一真正的 Python 优势，以及它为何不成立

**优势**：`python-docx` 等库成熟度高，`.doc` 有 `antiword` / LibreOffice 生态。

**为何不成立**：
- `.doc` 已由 **D1 定为只读检测**，Python 的回写生态我们本来就不打算用。
- Python 更适合 Linux 分发，但 **D0 已定本期只做 Windows**，这条优势在本期内为零。
- 引擎逻辑要维护两份，或在 Python 里重写一遍——已有的 57 组 golden 等价性测试全部作废。
- DSH 插件是 Node 运行时，Python 版意味着插件必须 spawn 子进程，回退到 `9df5a8d` 之前的状态。

### 0.3 结论

**核心引擎保持 Node/JS。** JS 在 .xls 与 docx 回写上都不弱于甚至强于 Python，
而引擎代码、DSH 插件、Windows 分发三件事都指向 JS。`.doc` 短板由只读检测覆盖，
不需要为此换语言。

---

## 1. 目标

把当前埋在 DSH 插件里的引擎，抽象成**独立核心包**，供三个前端共用：

```
                    ┌─────────────────────────┐
                    │   @dsh-pii/core         │  ← 纯 JS 引擎，零 npm 依赖
                    │   engine / recognizers  │     引擎 + 词表 + 规则
                    │   normalize / db        │     + 文档层（按需引入依赖）
                    └───────────┬─────────────┘
                                │
              ┌─────────────────┼─────────────────┐
              │                 │                 │
      ┌───────▼──────┐  ┌───────▼──────┐  ┌──────▼───────┐
      │  CLI         │  │  GUI         │  │  DSH 插件    │
      │  (Win)       │  │  Electron    │  │  (现有形态)  │
      └──────────────┘  └──────────────┘  └──────────────┘
```

三端能力矩阵：

| 能力 | CLI | GUI | DSH 插件 | 实现状态 |
|---|---|---|---|---|
| 纯文本 redact/restore | ✅ | ✅ | ✅ | 已实现，往返逐字相等 |
| .docx 读写 | ✅ | ✅ | ❌（保持纯文本拦截） | 已实现，fflate 原位替换，样式保留 |
| .xlsx 读写 | ✅ | ✅ | ❌ | 已实现（sharedStrings + inlineStr 双通道） |
| .pptx 读写 | ✅ | ✅ | ❌ | 已实现 |
| .xls 读写 | ✅ | ✅ | ❌ | **已实现**（SheetJS 0.20.3 经 vendor 固化；见 §3.4） |
| .pdf 只读检测 | ✅ | ✅ | ❌ | 已实现（pdfjs 文本层） |
| .doc 只读检测（D1） | ✅ | ✅ | ❌ | 已实现（word-extractor） |
| .rtf | ✅ | ✅ | ❌ | 已实现，但**回写转为纯文本**（见 §3.2） |
| Windows | ✅ | ✅ | ✅ | CLI 已测；GUI 窗口未验证 |
| Linux | ⏸ 本期不做（代码保持可移植） | ❌ | ⏸ | 未验证 |
| 映射落盘 | CSV（与产物同目录） | CSV（与 CLI 同格式） | SQLite | CLI/GUI 已统一到 `core/io.mjs` |

> DSH 插件不做 Office 解析是**有意的**：它的职责是拦截工具结果，实时性优先；
> 大文件解析应交给用户显式走 CLI/GUI，避免把插件变成同步阻塞点。

> **D0 的影响**：CLI 与 GUI 都只保证 Windows 可用。代码层面仍用 `node:path`、
> UTF-8、不依赖 PowerShell 专有特性，使将来补 Linux 只需加测试与分发配置，
> 而不用重写逻辑。但**本期不为 Linux 做任何验证**，文档也不宣称支持。

---

## 2. 包结构

单仓库多包。**M0 已完成**：`packages/core` 已建立并跑通全部 8 套测试。

```
dsh-presidio-preset/
├── packages/
│   ├── core/                  # @dsh-pii/core —— 引擎与文档层
│   │   ├── src/
│   │   │   ├── index.mjs          # ← 公共出口（M0 已建）
│   │   │   ├── engine.mjs         # 核心流水线
│   │   │   ├── recognizers.mjs    # 中文识别器 + 词表加载
│   │   │   ├── normalize.mjs
│   │   │   ├── custom_rules.mjs
│   │   │   ├── db.mjs
│   │   │   ├── journal.mjs
│   │   │   ├── hooks.mjs
│   │   │   ├── server.mjs
│   │   │   └── documents/         # ← M1/M2 新增：文档层
│   │   │       ├── index.mjs          # 格式分发 + TextUnit 契约
│   │   │       ├── text.mjs           # txt/md/csv/json/xml/html/eml/rtf
│   │   │       ├── ooxml.mjs          # docx/xlsx/pptx（fflate + 原位替换）
│   │   │       ├── biff.mjs           # xls（SheetJS）
│   │   │       └── pdf.mjs            # pdf 只读
│   │   ├── assets/            # 词表（M0 已迁入）
│   │   ├── rule_libraries/    # 内置规则库（M0 已迁入）
│   │   └── package.json
│   ├── cli/                   # @dsh-pii/cli —— 命令行
│   │   ├── src/index.mjs
│   │   └── package.json
│   └── gui/                   # @dsh-pii/gui —— Electron 桌面
│       └── package.json
├── node_pii/                  # 兼容薄壳：export * 转发到 packages/core/src/
├── plugins/dsh-presidio-pii/  # DSH 插件（自包含，内嵌 node_pii/ 副本）
├── tests/
└── docs/
```

**迁移策略（M0 已执行）**：`node_pii/` 保留为 re-export 壳，避免测试与插件路径一次性全改：

```js
// node_pii/engine.mjs  →  export * from '../packages/core/src/engine.mjs'
// node_pii/server.mjs  →  import '../packages/core/src/server.mjs'   （入口脚本，靠 import 副作用）
```

**两个刻意的例外**：

1. **`plugins/dsh-presidio-pii/node_pii/` 不做薄壳。** 插件装进 `<DSH_HOME>` 后无法访问
   仓库的 `packages/core/`，必须自包含。它的副本与 core 实现保持一致（仅路径判定逻辑
   不同），同步方式见 M0 验收。
2. **顶层薄壳暂不删除。** 文档层还没写，现在就改全部调用方收益低；等 M3 CLI 建立时
   一并切换，届时 CLI/GUI 直接引 `@dsh-pii/core`，薄壳只留测试兼容用。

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

### 3.3 .doc（Word 97-2003）—— 已定 D1：只读检测

**决策：A 方案。** 能识别、能报告、能转出脱敏文本；不支持回写 `.doc` 原格式。

| 能力 | 实现 |
|---|---|
| 读 | `word-extractor`（MIT）抽正文 |
| 报告 | `pii scan` 输出命中统计，不落盘 |
| 转出 | 把脱敏后的文本写成 `.txt` 或重建为 `.docx`（用 fflate 自建，无需 LibreOffice） |
| 回写 `.doc` | ❌ 不支持。GUI 拖入 `.doc` 时明确提示「仅检测，输出为 .txt/.docx」 |

保留的备选（本期不做）：若后续用户强烈要求原地回写，可加 LibreOffice 转换作为
**可选**扩展（需用户自装 `soffice`），但不进主线。

### 3.4 SheetJS 来源 —— D3 的实际落地：vendor 固化

`npm` 上的 `xlsx@0.18.5` **有两个 high 漏洞且无修复**：

```
xlsx  *
Severity: high
Prototype Pollution in sheetJS - GHSA-4r6h-8v6p-xvw6
SheetJS ReDoS - GHSA-5pgg-2g8v-p4x9
No fix available
```

原因：SheetJS 已停止在 npm 发布新版本，改走自有 CDN。

**实施过程中的三次反复**（如实记录）：

1. **首次尝试（网络受限）**：直连 CDN 只有约 4KB/s，2.4MB 多次下载被截断，
   当时按预案把 `.xls` 降级为只读。
2. **网络恢复后**：直连仍只有 6KB/s（是 CDN 侧限速，不是本地问题）；
   **走代理 22 秒下完**（105KB/s）。教训是这类大文件必须试代理通道。
3. **最终落地**：tarball 下载后固化到 `vendor/`，`package.json` 用本地路径引用：

```json
// package.json（仓库根）
"dependencies": {
  "fflate": "^0.8.3",
  "xlsx": "file:vendor/xlsx-0.20.3.tgz"
}
```

**为什么用 vendor 而不是 CDN URL**：
- 构建可重复——不依赖构建时的网络状况，也不会因 CDN 改版而失效。
- 离线/内网可直接用——把仓库拷过去就能装。
- `package-lock.json` 仍记录完整性哈希，供应链可核验。

**校验**：`npm audit` → `found 0 vulnerabilities`（0.20.3 已修复那两个 advisory）。

### 3.5 `.xls` 回写的两个已知限制

必须在 UI 与文档中如实说明，不能让用户以为它是无损通道：

| 限制 | 原因 | 影响 |
|---|---|---|
| **公式会丢失** | SheetJS community 版不写公式（Pro 版功能）；读入带 `f` 的单元格写回后只剩值 | 工资表若有公式列，脱敏后公式消失，需人工恢复 |
| **样式可能变化** | BIFF8 是二进制记录流，只能整簿重写，无法像 OOXML 那样只改一段 XML | 字体/边框等格式可能与原文件有差异 |

> 对比：`.xlsx`（OOXML）走原位替换，公式与样式都不受影响。**能存为 .xlsx 就不要用 .xls**。
>
> 另外 SheetJS 会**丢弃 `!ref` 范围外的单元格**，因此我们读取时用原始二进制
> （而非重新构造），确保 ref 原样保留；非法输入（非 OLE2 签名）会显式报错，
> 因为 SheetJS 会把任意文本当作 CSV「成功」解析，不拦截就会误报"已处理"。

---

## 4. CLI 设计

### 4.1 命令面

```bash
pii redact <file|dir>...  [-o DIR] [--session] [--whitelist F] [--rules F] [--report J]
pii restore <file|dir>... [-o DIR]
pii scan <file|dir>...                    # 只检测不落盘，输出命中统计（.pdf/.doc 友好）
pii models ...                            # 接 NER（见 ROADMAP，暂缓）
```

### 4.2 平台：本期只做 Windows（D0）

| 事项 | 做法 |
|---|---|
| 分发 | 单文件可执行（Node SEA），或 `npm i -g`；两者并存 |
| 路径 | 全程 `node:path`，不手写分隔符；测试覆盖中文路径/空格/深层目录 |
| 编码 | 强制 UTF-8；CSV 输出带 BOM（Excel 友好） |
| SQLite | `node:sqlite` 需 Node ≥22.5；CLI 默认用 `:memory:`（已验证可用），`--session` 才落盘 |
| 文件权限 | 复用现有 `db.mjs` 的 ACL 逻辑（icacls） |
| 测试 | CI：windows-latest |

**为将来留门，但本期不验证**：所有路径用 `node:path`、不调用 PowerShell 专有命令、
不依赖 Windows 注册表。这样补 Linux 时只需加 CI 矩阵与分发配置，
不用改逻辑。但**文档不宣称 Linux 可用**，也不做任何 Linux 验证。

**默认不落盘映射**：CLI 默认内存映射 + 可选 `--mapping-csv` 显式导出，避免重蹈「明文 CSV 随手散播」的覆辙（详见 SECURITY-NOTES 第 1 节）。

### 4.3 退出码

沿用既有约定：`0` 全成功 / `1` 有失败项 / `2` 用法错误 / `3` 不支持格式或依赖缺失。

---

## 5. GUI 设计

### 5.1 技术栈：Electron（D2 已定）

| 项 | 结论 |
|---|---|
| 栈 | Electron（当前 45.5.0） |
| 安装包 | 约 150MB，可接受 |
| 平台 | 仅 Windows（与 D0 一致） |
| 打包 | electron-builder，产出免安装绿色版 + NSIS 安装包 |
| 与 core 关系 | 主进程直接 `import '@dsh-pii/core'`，同一份引擎代码 |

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

| 阶段 | 内容 | 验收 | 状态 |
|---|---|---|---|
| **M0** 抽包 | `packages/core` 建立，词表与规则库迁入，`node_pii/` 改薄壳 | 8 套测试全绿，golden 57/57 不变 | ✅ 完成 |
| **M1** 文档层-核心 | TextUnit 契约 + 纯文本族 + docx/xlsx/pptx（fflate 原位替换） | 纯文本族与 OOXML 往返无损 | ✅ 完成 |
| **M2** 文档层-旧格式 | pdf / doc / xls 只读（xls 因 CDN 不可达按 D3 降级） | 只读格式能识别并报告，回写被拒绝 | ✅ 完成 |
| **M3** CLI | `pii redact/restore/scan` + 映射 CSV | 单文件与批量往返无损、退出码语义 | ✅ 完成 |
| **M4** GUI | Electron 脱敏+还原+检测三页 | worker 逻辑 67 项测试全绿 | ✅ 窗口已跑通；打包已配好并通过产物校验，待干净机器验收 |
| **M5** 收口 | 文档、README、发布说明 | 门禁全绿 | ✅ 完成 |
| **M6** 输出模式与映射库 | 覆盖写回 / 单独输出 / 项目级映射库 | 大模型处理后可还原 | ✅ 完成 |

### 实施中发现的真实缺陷（已修）

| # | 缺陷 | 影响 | 处置 |
|---|---|---|---|
| 1 | 归一化吞掉「证件号␣手机号」间的空格，拼成 29 位串 | **两个实体双双漏检**，且对银行卡/信用代码同样失效 | 吞之前判断两侧是否各自构成完整实体长度；新增 18 项测试锁住 |
| 2 | GUI 传了 `outDir` 但 worker 未透传 | 用户选的输出目录被静默忽略 | 修正调用，测试断言落到指定目录 |
| 3 | CLI 与 worker 的 `-redacted` 剥离规则不一致 | restore 产物落进 `x-redacted/x-restored/` 套层 | 下沉到 core `io.mjs` 统一 |
| 4 | docx 回填丢段落/run 属性 | 回写会损坏样式 | 改为只替换 `w:t` 文本节点，保留全部属性；15 项保真测试验证 |
| 5 | xlsx 只处理 sharedStrings，忽略 inlineStr | **真实 xlsx 全部「无文本单元」**（testdata_v2 的 13 个 xlsx 都是 inlineStr），等于 xlsx 支持完全失效 | 增加 inlineStr 通道；同时修 XML 数字实体解码（`&#22995;` 形式的英文），修复后这些文件从 0 单元变为 72-101 单元 |
| 6 | 文件名本身带 `-redacted` 时 restore 输出残留后缀 | 产出 `z-restored/z-redacted.txt` | 分别记录 dirStem 与 stem，各用于目录名与文件名 |
| 7 | redact 用逐条 slice 拼接替换 | O(替换数 × 文本长度)，256KB 要 10.9s | 改为单次遍历重建，降到 0.98s |
| 8 | `_resolveOverlaps` 用 `some()` 全量回扫 | 1MB / 7.7 万条要 49s | 已接受区间按起点有序 + 二分定位，降到 9s |
| 9 | 姓名「丁一凡」识别不出 | 「一」在 NON_NAME_CHARS 里，占漏报 38% | 只放行「一」；加「任何一方」负向护栏；整体放宽会破坏 golden #18 |
| 10 | preload 路径写成 `.mjs` 但文件已改名 `.cjs` | **所有按钮无响应且静默无报错** | 修正路径 + 加 `preload-error` 监听 |
| 11 | `-o` 模式 baseDir 固定取 cwd | 输入在别的盘符时产生 `mkdir ...\out\C:\...` 非法路径 | 改取所有输入的公共祖先 |
| 12 | 映射 CSV 按行切分解析 | 原文含换行（多行地址/公文段落）时被截断，**还原出残缺内容却报成功** | 改为按字符流解析（`parseCsvRecords`），引号内换行不再断行 |
| 13 | 多批次映射库合并时占位符重号静默取首个 | **把 A 的原文填进 B 的文件**——还原出错误的人名/电话，且不报任何错 | 冲突项一律剔除并保留占位符，退出码 0 但打印冲突详情与处置建议 |
| 14 | 批次名精确到秒，同秒两次脱敏互相覆盖 | 前一批映射**永久丢失**，那批产物再无法还原（脚本/CI 场景必然触发） | `uniqueBatchName()` 重名追加 `-2`/`-3` 后缀，绝不覆盖 |
| 15 | GUI worker 不展开目录输入 | 用户点「选择文件夹」拖入目录 → `path.extname(dir)` 为空，整个目录报「不支持的格式」 | worker 内 `expandInputs()` 展开；只对目录内文件过滤，用户显式点名的文件仍如实报错 |
| 16 | GUI 逐文件消息下发累计还原数 | 第 2 个文件显示 2 处、第 3 个显示 3 处，UI 数字全错 | 改为逐文件计数，`summary` 另行累加 |
| 17 | GUI 还原用 `findMappingFor` 只取单个 CSV | 多批次时只读到第一份，其余占位符静默不还原 | 改用 `resolveMapping`，与 CLI 口径统一 |
| 18 | 输入展开把 `.pii-mappings/` 当正文 | 明文原文被再「脱敏」一遍，产出 `x.mapping.csv.mapping.csv` 套娃 | 展开时跳过映射库目录与 `*.mapping.csv` |
| 19 | 覆盖写回不进批次映射库 | 覆盖后文件交给大模型，路径变了就没有任何映射可用 | 覆盖模式同样登记批次记录 |

> 缺陷 12–19 是**审查 + 定向复现**发现的：12/13/14 都属于"脚本跑起来、退出码 0、
> 输出看起来正常，但结果是错的或数据已丢"。这类缺陷单元测试很难自然覆盖，
> 因此每一项都补了针对性的回归用例（映射工作流 39 项、GUI worker 54 项、
> 文档往返 81 项），把行为固定下来。

> 缺陷 5 是**真实语料测试**发现的——手工构造的最小 OOXML 永远用 sharedStrings，
> 所以 33 项 ooxml 测试全绿也掩盖了它。这印证了 `tests/doc/real-corpus.mjs` 的必要性：
> 用 `testdata_v2/` 的 42 份真实文档跑，才暴露"看起来支持实际不支持"的问题。

---

## 7.1 下一步工作建议

按「影响面 × 性价比」排序。★ 标记为建议优先。

### A. 必须补的验证（阻塞发布）

> **具体步骤见 [MANUAL-TEST-CHECKLIST.md](MANUAL-TEST-CHECKLIST.md)**——那里把
> 三组手工测试拆成了可勾选条目，含准备命令与期望结果。

| # | 事项 | 为什么现在做不了 | 建议做法 |
|---|---|---|---|
| A1 ★ | ~~**GUI 打包**~~ | ✅ **已完成（待干净机器验收）**：electron-builder 已接入，产出 NSIS + 绿色目录；`verify-dist` 核对 asar 内容、`smoke-dist` 用产物里的引擎真跑脱敏与 xlsx 解析 | 剩余：在干净 Windows 上双击启动并跑 A2→A7 |
| A2 ★ | GUI 窗口级 E2E | 需要交互式桌面 | 按清单 A1–A10 逐项点；重点看 localStorage 之外的状态：拖拽、确认框、失败提示 |
| A3 | 真实 Word 手工编辑文档 | 现有 42 份语料全是代码生成的 | 按清单 B 组做一份含修订/批注/文本框/页眉的 docx |

### B. 功能增强（有明确用户价值）

| # | 事项 | 价值 | 成本 |
|---|---|---|---|
| B1 ★ | **映射库加密** | `.pii-mappings/*.csv` 是明文等同钥匙，用户随手发出去就前功尽弃 | ✅ **已完成**：`--encrypt` + 口令（scrypt+AES-256-GCM），CSV 与索引一并加密，GUI 有口令输入框。默认关闭——口令丢失等于永久无法还原，是否开启由用户决定 |
| B2 ★ | **占位符预检（写侧）** | 模型把占位符改坏后还原「静默无效」，用户看到「还原 0 处」不知原因 | ✅ **已完成**：`findNearPlaceholders` 识别全角冒号/空格/方括号，给出规范建议并标可否还原；**只报候选不自动替换** |
| B3 ★ | **映射库按批次隔离** | 跨批次重号只能靠「冲突就跳过」兜底，且映射库只增不减 | ✅ **已完成**：`pii mappings list` 列批次（时间/条目/源文件/加密），`pii mappings prune --older-than` 清理；**默认干跑**，必须加 `--yes` 才真删 |
| B4 | GUI 内嵌映射选择 | ✅ **已完成**：还原页「映射来源」选择框接到 `resolveMapping(file, explicit)` | — |
| B5 | 占位符方案隔离 | 不同批次用同一个 `0001` 编号是设计使然（会话内短、可读），但跨批次就成了冲突源 | 低：脱敏时给占位符加批次短前缀（`⟦PII:PERSON:3f2a-0001⟧`），彻底消除重号。需评估对模型复述的影响 |

### C. 识别精度（长期）

| # | 事项 | 现状 | 建议 |
|---|---|---|---|
| C1 | 真 NER 模型 | 现成 98MB 模型在公文上几乎全废（contract 类输出 0），已排除分词因素 | 若要做，需用 CLUENER2020 微调模型（需 Python 转换 ONNX），且先建人工真值集验证收益 |
| C2 | 机构名漏报 | 召回 90.2%，主要漏「XX市信息中心编制单位：」这类紧跟下个标签的 | 可考虑放宽右边界但要平衡误报，需真值集验证 |
| C3 | 5MB+ 超大文件 | **已定位到具体根因（2026-12-03 实测）**：不只是「识别器各自全扫」，`_resolveOverlaps` 里 `merged.splice(at, 0, r)` 每插入一次搬移整个数组，整体 O(n²)。增长比 64→128→256→512→1024KB 为 1.91/2.76/2.41/3.18×，单行 1MB→2MB 达 4.21×（线性应 2×）；1MB≈8s，2MB≈30s，10MB 外推超 20 分钟 | 把 merged 换成「按 start 有序 + 二分插入的跳表/树」或接受后统一排序（O(n log n)）。`tests/perf.mjs` 已把 2MB 边界写成断言，10MB 走 `PII_PERF_HUGE=1` 手动档 |

### D. 工程化

| # | 事项 | 说明 |
|---|---|---|
| D1 ★ | CI 流水线 | ✅ **已完成**：`.github/workflows/test.yml` 在 windows-latest 跑全量 32 套 + 打包验证 job + 「新增测试必须接入 npm test」检查 |
| D2 | 仓库改名 | 名字 `dsh-presidio-preset` 已不能涵盖三端（CLI/GUI/插件）。**已决定暂不改**，待功能稳定后再评估 |
| D3 | 拆包发布 | `packages/*` 结构已就绪，但 core 仍在快速演进，拆开会让版本同步成本剧增。**暂不拆** |

### 我的建议顺序

> **2026-12-03 全部完成**：下面 1–5 项与 D1 均已落地，见各条目状态。
> 剩余未做的是「必须人工验证」的部分（干净 Windows 上的窗口交互与真实
> Word 文档），以及 C 组识别精度长期项。

1. **D1 CI**（半天）—— 现在 32 套测试全靠手动跑，加 CI 能兜住后续所有改动
2. **B1 映射库加密**（1-2 天）—— 最大的实际泄露风险，用户很难时刻记住"别发 .pii-mappings"
3. **A1 GUI 打包**（1 天）—— 功能已能用，缺打包就不是可交付产品
4. **B3 映射库按批次隔离 + 列表**（1 天）—— 现在冲突只能"跳过"，用户还得手工翻文件名挑批次
5. **B2 写侧占位符预检**（半天）—— 避免"模型改坏了占位符，还原完才发现"
6. 其余按需

> 顺序理由：前三项都是"不做就会有用户实际损失"的事（测试兜不住、钥匙会流出去、
> 产品交不出去）。B3 排在 B2 前面，是因为审查中已经实测出跨批次重号会
> **静默还原成错误的人** —— 虽然现在已经改成"跳过并报警"，但用户仍需手工挑批次，
> 属于能用但难用。B2 是体验优化，风险已由 B3 的手段覆盖一部分。

---

## 8. 测试策略

| 层级 | 用例 | 落点 | 状态 |
|---|---|---|---|
| 引擎等价 | 现有 57 组 golden 不变 | `tests/node/engine-equivalence.mjs` | ✅ 57/57 |
| 归一化边界 | 单实体插值要吞、两实体相邻不吞 | `tests/normalize-sep.mjs` | ✅ 18 项 |
| 纯文本往返 | 8 种格式逐字相等 + 映射 CSV 编解码边界 | `tests/doc/roundtrip.mjs` | ✅ 81 项 |
| OOXML 往返 | docx/xlsx/pptx + run 拆分 | `tests/doc/ooxml.mjs` | ✅ 33 项 |
| 格式保真 | 段落/run 属性、表格、数量不变 | `tests/doc/fidelity.mjs` | ✅ 15 项 |
| .xls 往返 | BIFF8 读写、单元格保留、公式限制 | `tests/doc/xls.mjs` | ✅ 25 项 |
| 只读格式 | pdf/doc 识别 + 拒绝回写 | `tests/doc/readonly.mjs` | ✅ 10 项 |
| 路径鲁棒性 | 中文/空格/深层/特殊字符/长文件名 | `tests/doc/paths.mjs` | ✅ 45 项 |
| 真实语料 | testdata_v2 的 42 份真实 Office 文档 | `tests/doc/real-corpus.mjs` | ✅（缺素材时 SKIP 并说明） |
| CLI 集成 | 往返、批量、退出码、缺映射 | `tests/cli/integration.mjs` | ✅ 56 项 |
| 映射加密 | 盘上无原文、口令错/缺口令、篡改检测、索引加密、定位不受影响、损坏容器受控报错 | `tests/cli/mapping-crypto.mjs` | ✅ 26 项 |
| 占位符预检 | 改坏的占位符只报候选、合规零误报、不自动替换 | `tests/cli/placeholder-precheck.mjs` | ✅ 17 项 |
| 批次管理 | list 列批次、prune 默认干跑、加密批次需口令、无索引退回 mtime | `tests/cli/mapping-batches.mjs` | ✅ 22 项 |
| 文档属性 | docProps 脱敏 + 时间戳不被破坏 | `tests/doc/docprops.mjs` | ✅ 7 项 |
| 富文本单元格 | xlsx 多 run 的 `<si>`/`<is>` 提取与回写 | `tests/doc/rich-si.mjs` | ✅ 6 项 |
| 通用词跳过 | skip 可观测、非通用词照常替换 | `tests/node/generic-skip.mjs` | ✅ 7 项 |
| GUI worker | 脱敏/还原/掩码预览/只读/输出模式/目录输入/加密/预检 | `tests/gui/worker.mjs` | ✅ 67 项 |
| 映射工作流 | 脱敏→大模型改名换目录→还原；三种来源、跨批次重号、覆盖写回 | `tests/cli/mapping-workflow.mjs` | ✅ 39 项 |
| 性能 | O(n²) 回归、超长单行、2MB 边界（10MB 手动档） | `tests/perf.mjs` | ✅ 7 项 |
| 插件层 | 统一包、屏蔽词、显示还原、后台任务 | `tests/js/*.mjs` | ✅ 全绿 |
| 副本一致性 | core 与插件内嵌副本不漂移 | `tools/check-engine-sync.mjs` | ✅ |

**尚未覆盖**（需补）：
- 10MB+ 大文件：**已知 O(n²) 边界已实测并写进 `tests/perf.mjs`**（2MB≈30s，
  10MB 外推超 20 分钟；根因见 §7.1-C3）。常规回归只跑到 2MB，
  10MB 需 `PII_PERF_HUGE=1` 手动跑
- **GUI 窗口级交互**（拖拽、确认框、按钮状态、失败提示的**展示**）——业务逻辑
  已有 67 项测试，但界面这一层完全没验证过。逐项清单见
  [MANUAL-TEST-CHECKLIST.md](MANUAL-TEST-CHECKLIST.md) A 组
- 真实 Word/WPS **手工编辑**过的文档（现有语料是代码生成器产出）
- GUI 打包产物在**干净 Windows** 上的启动与交互（打包与产物校验已就位，见 §7.1-A1）

**语料**：`testdata_v2/` 的 42 份真实 Office 文档已被 `real-corpus.mjs` 覆盖
（29 docx / 13 xlsx / 1 pptx）。该目录在 `.gitignore` 内，缺素材时测试会 SKIP 并说明，
不会静默通过。

> ⚠️ **测试时请用副本，不要直接拿 `testdata_v2/` 的原件跑覆盖写回**——那是召回率
> 评估的基线，被覆盖后 `recall.mjs` 的数据就不准了。实测踩过一次，用还原产物恢复了。

---

## 9. 决策状态（已全部拍板）

| # | 决策点 | 结论 |
|---|---|---|
| D0 | 平台范围 | **Windows only**，本期不做 Linux |
| D1 | .doc 策略 | **A：只读检测** |
| D2 | GUI 栈 | **Electron** |
| D3 | SheetJS 来源 | **官方 CDN 下载 + vendor 固化**（`xlsx-0.20.3.tgz` 存入 `vendor/`，`package.json` 用 `file:` 引用） |

见文首「决策记录」。D3 的实施经历了三次反复：网络受限时曾降级为 .xls 只读；
网络恢复后直连 CDN 仍被限速到 6KB/s，**改用代理 22 秒下完**，最终把 tarball 固化进
`vendor/` 以摆脱构建期网络依赖。`.xls` 现在可读写，但受 SheetJS community 版限制
**不保留公式**（见 §3.5）。

---

## 10. 与既有计划的关系

| 文档 | 处置 |
|---|---|
| `docs/PLAN-gui-hr.md` | GUI 场景与交互设计并入本文 §5.2；原文标注「技术方案由本文取代」 |
| `docs/ROADMAP.md` | NER 部分保持独立，本文不涉及 |
| `docs/NER_ENGINE_PLAN.md` | 独立，M1/M2 后再评估 |
| `docs/RELEASE-GATE.md` | 需新增「文档格式往返」判据，替换已 RETIRED 的 office 相关项 |
| `docs/SECURITY-NOTES.md` | 第 5 节 Office 盲区条目已按本文能力矩阵更新 |

---

## 11. 风险

| 风险 | 影响 | 缓解 |
|---|---|---|
| docx run 拆分处理不干净 | 部分人名漏检或回写错位 | 先写专项测试，用真实 Word 文档验证；必要时用 `officeparser` 兜底 |
| xlsx 共享字符串/公式 | 回写破坏文件 | 只改 `sharedStrings` 与 inlineStr，公式单元格跳过并报告 |
| SheetJS CDN 不可达 | 无法安装依赖 | 内网镜像预缓存 tgz；退路是 .xls 只读（**不回退 npm 旧版**） |
| Electron 150MB 安装包 | 分发成本 | D2 已接受该成本 |
| 三端行为不一致 | 用户困惑 | 共享同一 core 包 + 同一套 golden 测试 |
| 工作量低估 | 延期 | M1 是最大不确定项，先做 docx 探路再估算剩余 |
| 单平台验证不足 | 将来补 Linux 时有隐藏问题 | 代码保持可移植（`node:path`/UTF-8/无 shell 依赖），但不为此在本期增加验证成本 |
