# 已知问题清单

> 记录**已实测复现、可以着手修**的缺陷与能力缺口。与 `SECURITY-NOTES.md` 的分工：
> 那份写「天生代价」和已评估的风险面，这份写「该修的具体问题」。
>
> 每条必定包含：现象、复现命令、根因（代码位置）、影响面、修法建议、验证方式。
> 状态取值：`开放` / `修复中` / `已修复` / `不修（附理由）`。
>
> 最近更新：2026-12-03（#1–#9 全部处理）· 复核环境：`refactor/node-pii-engine`，Node v26.13.1

## 索引

| # | 问题 | 严重度 | 状态 |
|---|---|---|---|
| 1 | 两字名第二字是数字，人名识别一律漏检 | **高** | 已修复（方案 B+：名单/角色词通道放宽 + 右边界闸，golden 57/57 保持） |
| 2 | docx/xlsx 的文档属性（作者、公司）完全不脱敏 | **高** | 已修复（docProps 标签白名单处理器，时间戳等不动） |
| 3 | 通用部门名被黑名单排除，同列内脱敏不一致且不提示 | 中 | 已修复（skip 可观测 + ORG_SUFFIX 补 室/处，默认行为不变） |
| 4 | 往返还原不是字节级原样（XML 数字实体被解码） | 低 | 已修复（按条目倾向方案：README 边界说明 + --report notes 字段，不做字节级回写） |
| 5 | GUI 无 scan 入口、白名单写死为空、无打包配置 | 中 | 已修复（scan + 白名单 + 口令 + electron-builder 打包与产物校验） |
| 6 | GUI README 记录的文件后缀与实际不符（`.mjs` vs `.cjs`） | 低 | 已修复（README 三处改正 + CJS 原因说明，测试数同步） |
| 7 | 映射库明文落盘，等同还原钥匙，误发即前功尽弃 | **高** | 已修复（`--encrypt` + scrypt/AES-256-GCM，CSV 与索引一并加密） |
| 8 | 模型改坏占位符后还原「静默无效」，用户不知为何 | 中 | 已修复（`findNearPlaceholders` 报候选，绝不自动替换） |
| 9 | 机构名首字被当虚词剥掉，脱敏后残留一个字 | **高** | 已修复（首字例外集 + 叠词判据，golden 57/57 与召回保持） |
| 10 | 3 字人名末字被非名字符集拦掉，脱敏后残留 | **高** | 已修复（末字不参与该闸）；复姓与生僻字仍为已知限制 |

---

## 1. 两字名第二字是数字，人名识别一律漏检

**状态：已修复 · 严重度：高 · 修复日期：2026-12-02**

### 修复记录（方案 B，实际比原建议再进一步）

采用建议中的方案 B（只放宽名单型通道），并在实现中补了两道负向护栏，使
**独立出现的两字数字名也能命中**（方案 B 原本覆盖不到的场景）：

`packages/core/src/recognizers.mjs` 四处改动：

1. `NON_NAME_CHARS` 闸放宽：数字字第二字（张三/李四/王五…）不再在此一刀切拒，
   仅保留「一」原有放行逻辑（`c !== "一"` 改为 `!NUMBER_CHARS.has(c) && c !== "一"`）。
2. 通用通道**右边界闸**：两字数字名独立出现时，右侧贴 CJK 一律拒绝
   （`if (length === 2 && NUMBER_CHARS.has(probe[1]) && end < n && isCjk(text[end])) continue;`）
   ——保住 golden #18「由张三负责」的既有行为（不吞谓语、不当机构名中段）。
3. 角色/引导词通道（weakRole）：两字数字名在「员工/联系人 + 量词闸」引导下命中，
   右侧为句尾/标点/空格时放行。
4. `ChineseRosterPersonRecognizer`（顿号名单链）：全两字名名单的最少项数从 3 降为 2。

### 验证（全部通过）

- golden 等价性基线：`node tests/node/engine-equivalence.mjs` → **57/57 passed**（`ALL_GOLDEN_MATCH`）
- 独立两字名：`张三`、`李四`、`王五`、`赵六`、`陈七`、`冯一` 全部命中（原 ❌ 清单全转 ✅）
- 名单/引导词场景：`名单：张三、李四`、`员工张三、…`、`参会人员:张三`、
  `联系人 张三`、`员工 张三 提交` 全部命中
- 全量回归：29 个 mjs 测试脚本，`npm test` 退出码 0
- 过时测试期望同步：`tests/gui/worker.mjs` [逐文件还原计数] 段——夹具
  `孙八 13400134000` 的人名（第二字是数字字）现被正确识别，每文件还原数
  1→2、汇总 2→4（旧期望是漏检时代的值，非行为回归）

### 现象

名字第二个字落在数字字集合（一二三四五六七八九十百千万亿零两）里的两字姓名，
在任何上下文都不会被识别成 `PERSON`，也不会给任何警告。

```
钟丽娜 → ⟦PII:PERSON:0001⟧     ✅
周涛   → ⟦PII:PERSON:0001⟧     ✅
张三   → 张三                  ❌
李四   → 李四                  ❌
王五   → 王五                  ❌
赵六   → 赵六                  ❌
陈七   → 陈七                  ❌
冯一   → 冯一                  ❌
```

### 复现

```bash
T=$(mktemp -d)
printf '张三\n' > "$T/t.txt"
node packages/cli/src/index.mjs redact "$T/t.txt"
cat "$T/t-redacted/t.txt"     # 输出仍是「张三」，未被替换
```

带引导词也救不回来：

| 输入 | 结果 |
|---|---|
| `姓名：张三` | ❌ 仍漏 |
| `员工 张三 提交` | ❌ 仍漏 |
| `名单：丁一凡、钟丽娜、周涛`（显式顿号链） | ✅ 全中 |
| `联系人 丁一凡`（角色词 + 三字名） | ✅ 命中 |

在 xlsx 里同样复现。造一张 6 人工资表（姓名/身份证/手机/银行卡，证件带合法校验位、
卡号过 Luhn），4 个两字数字名的姓名格原样留着，同行的号码列全部正确脱敏：

```bash
# 6 行数据：张三、李四、王五、赵六、钟丽娜、周涛
node packages/cli/src/index.mjs redact names.xlsx
# → 「替换 21 处」= 18 个号码 + 1 个部门 + 2 个人名
# → 4 个姓名格未替换，零提示
```

### 根因

`packages/core/src/recognizers.mjs:201-202`：

```js
const NUMBER_CHARS = new Set("一二三四五六七八九十百千万亿零两");
const NON_NAME_CHARS_NR = new Set([...NON_NAME_CHARS].filter((c) => !NUMBER_CHARS.has(c)));
```

人名候选的第二字若命中 `NON_NAME_CHARS` 即被拒，数字字全在其中。

代码注释（:472-474）写明了这样做的原因：

> 注意：只放宽了「一」（丁一凡这类真实人名需要），其余数字字（三、五、万等）
> 仍按 NON_NAME_CHARS 拦截——放宽会破坏 golden #18「由张三负责」的既有行为，
> 那是等价性基准的一部分。

### 影响面

这是**静默错**：结果看起来正常、进度条走完、命令行报「成功」。
在 HR/工资表场景下，姓名列漏脱等于真名外泄，而使用者会以为已经脱敏。

判断这条有多常见需要真实名册统计（未做）——按常见姓氏估算，
「张三/李四/王五/赵六/陈七」这类在两字名里占相当比例。

### 修法建议（需评估，不急于动）

三条路，**都要重跑 golden 57 组**：

| 方案 | 做法 | 代价 |
|---|---|---|
| A | 放行数字字，同时补负向护栏（如「三」后接动词时拒） | 会动 golden #18，需重新校准基线 |
| B | 只在「名单型通道」放宽（显式顿号链、角色词+两字名） | 不影响通用人名识别，覆盖面有限但安全 |
| C | 不改识别器，在文档层对「姓名」列做列名感知的强识别 | 侵入文档层，且 CLI/GUI 要对齐 |

**倾向 B**：`ChineseRosterPersonRecognizer` 已有独立通道，在那儿放宽不碰通用路径，
golden 基线不受影响。需确认 golden #18 的样本是否走名单通道。

### 验证方式

```bash
# 修完应全部命中
for n in 张三 李四 王五 赵六 陈七 冯一; do
  printf '%s\n' "$n" > /tmp/t.txt
  node packages/cli/src/index.mjs redact /tmp/t.txt >/dev/null
  grep -q 'PII:PERSON' /tmp/t-redacted/t.txt && echo "$n OK" || echo "$n FAIL"
done
# 且不得回退
node tests/node/engine-equivalence.mjs   # golden 57/57
```

---

## 2. docx/xlsx 的文档属性完全不脱敏

**状态：已修复 · 严重度：高 · 修复日期：2026-12-02**

### 修复记录（docProps 标签白名单处理器）

按修法建议实现，且三格式（docx/xlsx/pptx）一并覆盖——`docProps/` 是 OOXML 共通结构：

`packages/core/src/documents/ooxml.mjs`：

1. 新增 `DOCPROP_TEXT_FIELDS` 标签白名单：`dc:creator`、`cp:lastModifiedBy`、
   `dc:title`、`dc:subject`、`dc:description`、`cp:keywords`（core.xml）+
   `Company`、`Manager`、`HyperlinkBase`（app.xml）。
2. 新增 `collectDocProps` / `extractDocProps` / `applyDocProps`：以
   `docprops:<part>:<tag>` 键名接入映射库，与其他实体共用同一套占位/还原链路。
3. `extractDocx` 拆为「正文部件 + docProps 部件」两段处理；xlsx/pptx 同挂。
4. **时间戳/统计字段不动**：`dcterms:created/modified`、`cp:revision` 等不在
   白名单内，文档元数据语义保持完整。

### 验证（全部通过）

- 固化回归：`tests/doc/docprops.mjs` 7/7 PASS（含「时间戳字段不被破坏」断言）
- P0 富文本回归：`tests/doc/rich-si.mjs` 6/6 PASS
- 全量 doc 套件 PASS；`npm test` 全绿（29 个 mjs 脚本，退出码 0）

### 现象

正文里的姓名被替换成占位符了，但文件的**文档属性**（作者、最后修改者、公司、标题）
原样留着。这些字段里常常就是员工真名，且人眼看不到——要右键「属性」或改后缀解压才看得到。

```
正文：13 处全部脱敏 ✅
docProps/core.xml：<dc:creator>张伟</dc:creator>  ← 原样留着 ❌
```

### 复现

```bash
# 造一份作者名含真名的 docx（真实公司文档基本都是这样）
python - <<'PY'
import zipfile, re, os
src='testdata_v2/resume/resume-01.docx'; dst='/tmp/withAuthor.docx'
z=zipfile.ZipFile(src); out=zipfile.ZipFile(dst,'w',zipfile.ZIP_DEFLATED)
for n in z.namelist():
    d=z.read(n)
    if n=='docProps/core.xml':
        d=re.sub(rb'<dc:creator>[^<]*</dc:creator>', '<dc:creator>张伟</dc:creator>'.encode(), d)
    out.writestr(n,d)
out.close()
PY
node packages/cli/src/index.mjs redact /tmp/withAuthor.docx
unzip -p /tmp/withAuthor-redacted/withAuthor.docx docProps/core.xml | grep creator
# → <dc:creator>张伟</dc:creator>   未被替换
```

### 根因

`packages/core/src/documents/ooxml.mjs:45-52`，`DOCX_TEXT_PARTS` 只列了正文类部件：

```js
const DOCX_TEXT_PARTS = [
  /^word\/document\.xml$/,
  /^word\/header\d+\.xml$/,
  /^word\/footer\d+\.xml$/,
  /^word\/footnotes\.xml$/,
  /^word\/endnotes\.xml$/,
  /^word\/comments\.xml$/,
];
```

`docProps/core.xml`、`docProps/app.xml`、`docProps/custom.xml` 都不在清单里。
xlsx 与 pptx 同理（`docProps/` 是 OOXML 共通结构）。

**注释本身写的是「正文、页眉、页脚、脚注、批注都可能有 PII，全部纳入」，
但漏了属性这一块**——不是有意的取舍，是没有覆盖到。

### 影响面

- 这是**最隐蔽的一类泄漏**：正文看着全脱干净了，文件里还写着「作者：张伟」
- HR 发工资表/简历给外部时，文件属性里往往就是制作人的真名或公司全称
- 现场排查过一次：`resume-01.docx` 的 `dc:creator` 是 `python-docx`，
  说明这个字段就是会被办公软件自动写入的，真实文档里不会是空的

### 修法建议

把 `docProps/` 纳入处理范围，但要注意**不能整段替换**：

- `core.xml` 里 `dc:creator` / `cp:lastModifiedBy` / `dc:title` / `dc:subject`
  应以文本节点方式处理（同 `word/document.xml` 的做法）
- `app.xml` 里 `Company` / `Manager` 同理
- **但 `dcterms:created` / `cp:revision` 这类不能动**，动了会破坏文档元数据的语义

建议单独建一个 `docProps` 处理器，按标签白名单处理上述几个字段，其余原样保留。

### 验证方式

```bash
# 修完后不应再搜到原作者名
unzip -p out.docx docProps/core.xml | grep -c '张伟'   # 期望 0
# 且时间戳等字段不能被破坏
unzip -p out.docx docProps/core.xml | grep dcterms:created
```

---

## 3. 通用部门名被黑名单排除，同列内脱敏不一致且不提示

**状态：已修复 · 严重度：中 · 修复日期：2026-12-02**

### 修复记录（2026-12-02）

方案：**默认行为不变，只补可观测**。通用部门词黑名单是合理取舍（职能词不是个人信息，脱掉反而不可读），但必须让用户看得见「为什么没脱」：

1. packages/core/src/recognizers.mjs：①ORG_SUFFIX 增加 室、处 两个后缀（监察室/审计处 此前根本不进 ORG 识别器——ISSUES#3 现象的真正根因）；②通用名命中 ORG_GENERIC_NAMES 时不再被右边界 CJK 闸拒绝，而是带 skippedGeneric 标记产出（skip 项零替换风险，闸是防「误把正文当机构」的，对 skip 项没必要）。

2. packages/core/src/engine.mjs：
`rrx()` 重建路径透传 skippedGeneric（probeHits 走 plain-object 重建会丢标记）；
redact() 收集 skipped_generic 计数、剔除 skip 项不参与替换，返回值新增 skipped_generic。

3. packages/cli/src/index.mjs：scan/readonly/redact 三分支聚合 skip 计数；汇总区输出 ℹ 有 N 个通用部门/职能词被识别但按设计未脱敏（共 M 处） 清单与原因说明。

### 验证

- 新增 `tests/node/generic-skip.mjs` 7 项全过（skip 词不替换且入清单、非通用词照常替换、空对象 API 稳定）。

- golden 57/57 保持；`npm test` 全绿（29 个 mjs 脚本，退出码 0）。

- CLI 端到端：scan / redact 均输出 skip 清单。

### 现象

同一张表的部门列，有的格子被替换、有的没有：

```
财务部                                          → ⟦PII:ORGANIZATION:0001⟧
采购部 / 综合处 / 信息中心 / 政务服务科 / 监督室  → 原样留着
```

### 复现

```bash
for w in 财务部 采购部 综合处 信息中心 人事处 技术部; do
  printf '%s\n' "$w" > /tmp/w.txt
  node packages/cli/src/index.mjs redact /tmp/w.txt >/dev/null
  printf '%-8s -> %s\n' "$w" "$(cat /tmp/w-redacted/w.txt)"
done
```

实测输出：只有「财务部」被替换，其余全部原样。

### 根因

`packages/core/src/recognizers.mjs:677-682`，`ORG_GENERIC_NAMES` 白名单式排除：

```js
const ORG_GENERIC_NAMES = new Set([
  "办公室", "综合处", "财务处", "人事处", "技术部", "研发部", "数据资源科", "信息中心",
  "运维部", "市场部", "法务部", "采购部", "审计处", "监察室", "项目办", "规划处",
  "政策法规处", "政务服务科", "网络科", "安全科", "应用推广科", "标准规范科", ...
]);
```

命中即跳过（`recognizers.mjs:767`：`if (ORG_GENERIC_NAMES.has(text.slice(start, end))) continue;`）。
**设计意图合理**——「采购部」是业务职能词，不是个人信息，脱掉它反而降低可读性。

### 影响面

问题不在「不脱」，在**同列内表现不一致且无提示**：

- 使用者拿自己的工资表一试，看到「财务部脱了、采购部没脱」，会以为工具出了 bug
- 名单是硬编码的，不同公司的部门命名千差万别，命中与否无法预测
- 「财务部」不在名单里却被脱了，说明这份名单本身也不完整（它列了「财务处」但没列「财务部」）

### 修法建议

不改默认行为（排除通用部门名是对的），改为**可观测**：

1. `scan` / `redact` 报告里加一节「因通用词被跳过的实体」，列出跳过的词与位置
2. 或把 `ORG_GENERIC_NAMES` 提到配置文件里，允许用户增删
3. 文档里明确写：**部门名默认不脱敏**，要脱请用自定义规则

### 验证方式

修完后跑 `pii scan` 一张含部门列的表，报告里应能看到被跳过的部门名清单。

---

## 4. 往返还原不是字节级原样（XML 数字实体被解码）
**状态：已修复 · 严重度：低 · 修复日期：2026-12-03**

### 现象

`redact` → `restore` 之后，内容一致但文件字节不同：

```
原 payroll-01.xlsx          6797 字节
还原 payroll-01-restored    6942 字节
zip 条目数 9 / 9，条目名全部一致
内容不同的条目：只有 xl/worksheets/sheet1.xml
文本节点数 111 / 111，单元格数 195 / 195，单元格标签差异 0
```

### 复现

```bash
T=$(mktemp -d); cp testdata_v2/payroll/payroll-01.xlsx "$T/"
node packages/cli/src/index.mjs redact "$T"
node packages/cli/src/index.mjs restore "$T/payroll-01-redacted/payroll-01.xlsx"
# 用任意 zip diff 工具比对两个 xlsx 的 xl/worksheets/sheet1.xml
```

### 根因

原文件把中文存成 XML 数字实体（`&#38047;&#20029;&#23068;`），还原后写成直接字符（`钟丽娜`）。
`packages/core/src/documents/ooxml.mjs` 的 `unescapeXml()` 解码后，`escapeXml()` 只回写
五个命名实体（`& < > " '`），数字实体不再还原成数字形式。

验证：把原文件的文本节点也做一次相同的数字实体解码后，111 个节点**逐字相同**。

### 影响面

- 内容无损，打开看、发出去都没问题
- 拿文件哈希做比对会判「文件被改」
- 若下游有工具依赖原始 XML 形式（极少），可能受影响

### 修复记录（2026-12-03）

采纳条目倾向的第一种方案：

1. 根 README.md 映射库段新增边界说明（还原保证内容等价非字节一致，OOXML 数字实体场景文件哈希会变）。
2. packages/cli/src/index.mjs 的 `--report` JSON 新增 `notes` 字段（restore 命令时携带同款说明），机器可读。
3. 实测：restore --report 输出 notes，还原产物生成正常（71 处还原）。

### 修法建议

两条，都不影响正确性，按需选：

- **不修**，但在 README 与 `--report` 输出里写明「还原后字节可能不同，内容等价」
- 或在 `escapeXml()` 里保持「原文是什么形式就写回什么形式」——需要记录原节点用了哪种编码，
  改动面大、收益低

**倾向第一种**：写清边界即可，不值得为字节一致增加复杂度。

---

## 5. GUI 无 `scan` 入口、白名单写死为空、无打包配置

**状态：已修复（GUI 部分） · 严重度：中 · 修复日期：2026-12-02**

### 修复记录（2026-12-02）

- **scan 入口**：packages/gui/src/main/worker.cjs 新增 mode==='scan' 分支（与 readonly 同口径：只统计不落盘，附 skippedGeneric）；
`packages/gui/src/renderer/index.html` 新增「检测」tab 与面板；
`packages/gui/src/renderer/app.mjs` 新增 scan 状态/按钮/拖拽/汇总展示（检测到 N 处）。

- **白名单 UI**：脱敏页与检测页各加白名单 textarea（每行一条，parseWhitelist() 解析，上限 500 条），startTask payload 按模式传入；worker 的 makeEngine() 原已支持 cfg.whitelist，主进程零改动。

- style.css 补 .whitelist-box 样式。

### 验证

- `tests/gui/worker.mjs` 新增 [scan 模式 + 白名单] 段 4 项断言（不落盘、白名单命中跳过、skippedGeneric 上报、汇总计数），54/54 全过。

- worker scan 端到端手测：张三 13800138000 采购部 + 白名单 张三 → hits=1、skippedGeneric={采购部:1}、原文件未改。

- **仍未完成（原条目后半）**：GUI 打包配置（electron-builder 等）不在本次范围。

### 现象与证据

| 项 | 实测 |
|---|---|
| `scan`（只检测不落盘） | `renderer/index.html` 与 `renderer/app.mjs` 中 `scan` 出现 **0 次** |
| 白名单 UI | `renderer/app.mjs:248` 写死 `whitelist: []`，界面上无输入框 |
| 自定义规则 UI | 同上，worker 只接 `{mode, files, outDir, whitelist, overwrite}`，无 rules 参数 |
| 打包 | 仓库内无 `electron-builder` 配置，`packages/gui/package.json` 只有 `start` 脚本 |

```bash
grep -c "scan" packages/gui/src/renderer/index.html packages/gui/src/renderer/app.mjs
# 均为 0
grep -n "whitelist" packages/gui/src/renderer/app.mjs
# 248:      whitelist: [],
```

### 影响面

CLI 有而 GUI 没有的能力：`scan`（对 pdf/doc 这类只读格式尤其有用）、
`--whitelist`、`--rules`、`--report`、`--mapping`。

GUI 的定位是给不写命令行的用户用，恰恰是这批人最需要白名单（公司名不想被脱）
和只检测（先看看有多少命中再决定）。**能力缺口落在最需要它的用户身上。**

`PLAN-gui-hr.md` §3.1 把白名单和自定义规则列为 MVP 范围，但实现里没有。

### 修法建议

按 `PLAN-gui-hr.md` §3.1 补三样，优先级从高到低：

1. **白名单输入框**（成本最低，需求最明确，plan 里已写进 MVP）
2. **`scan` 模式**：加一个 Tab 或开关，只出统计不落盘
3. **自定义规则文件选择**（复用 CLI 的 `--rules`）

### 验证方式

`tests/gui/worker.mjs` 现有 54 项测试全绿；补完后应新增白名单与 scan 的用例。

---

## 6. GUI README 记录的文件后缀与实际不符
**状态：已修复 · 严重度：低 · 修复日期：2026-12-03**

### 现象

`packages/gui/README.md:10-16` 的结构说明写的是 `.mjs`，实际文件是 `.cjs`：

| README 写的 | 实际文件 |
|---|---|
| `src/main/index.mjs` | `src/main/index.cjs` |
| `src/main/preload.mjs` | `src/main/preload.cjs` |
| `src/main/worker.mjs` | `src/main/worker.cjs` |
| `src/renderer/app.mjs` | `src/renderer/app.mjs` ✅ |

README 第 55 行「业务逻辑全部隔离在 `worker.mjs`」同样写错。

### 根因

`LAUNCH-NOTES.md` 说明了为什么必须是 CJS（Electron 22 主进程不支持 ESM），
文件后来改名了，README 没跟着改。

### 影响面

纯文档问题，但**踩过一次坑**：`PLAN-productization.md` 缺陷 #10 记录的是
「preload 路径写成 `.mjs` 但文件已改名 `.cjs` → 所有按钮无响应且静默无报错」。
文档里继续写 `.mjs`，等于把这个坑留给下一个人。

### 修法

README 三处 `.mjs` → `.cjs`，并在结构说明里加一句「主进程与 worker 必须是 CJS，
原因见 LAUNCH-NOTES.md」。

---

## 7. 映射库明文落盘，等同还原钥匙

**状态：已修复 · 严重度：高 · 修复日期：2026-12-03**

### 现象

每次脱敏都在 `.pii-mappings/` 下写一份 `占位符 → 原文` 的 CSV 与一份记录源文件名的 JSON，
两者都是明文。用户把产物目录整体发给别人时，脱敏就完全失效——对方拿到对照表一查即可还原。

### 影响面

这是**最容易犯且后果最严重**的一条：脱敏的目的就是不让人看到原文，
而钥匙就放在同一个目录里。`.index.json` 更隐蔽——它记着 `张三-2026工资.xlsx` 这样的
源文件名，即使正文全脱干净，姓名照样泄露。

### 修复（`--encrypt` + 口令）

1. 新增 `packages/core/src/mapping-crypto.mjs`：scrypt（N=16384, r=8, p=1）派生 256 位密钥，
   AES-256-GCM 加密认证。只用 Node 内置 `crypto`，不打破零 npm 依赖。
2. 加密范围：映射 CSV **和** `.index.json`（索引里是文件名，同属 PII）。
3. 定位规则完全不变——文件名、路径、三级回退照旧，读侧按首行 `PII-MAPPING-ENCRYPTED v1`
   自动识别，不带 `--encrypt` 时行为与改动前逐字节一致。
4. 口令只从环境变量 `PII_MAPPING_PASSPHRASE` 或 `--passphrase-file` 取，
   **不接受命令行参数**（argv 在 `ps` 里可见、会留在 shell 历史）。
5. 口令错、密文被篡改都明确报错（GCM 校验），**不静默返回半截内容**；
   遇到加密映射但没给口令时提示「需要口令」，而不是误导性的「未找到映射」。
6. GUI 脱敏页与还原页各加口令输入框，口令只随本次任务传给 worker，不写 localStorage、不记日志。

### 验证

```bash
# 加密后盘上不得有原文
T=$(mktemp -d); printf '联系人 张三，电话 13800138000。\n' > "$T/t.txt"
PII_MAPPING_PASSPHRASE='pw' node packages/cli/src/index.mjs redact "$T/t.txt" --encrypt
grep -c '张三' "$T/t-redacted/t.txt.mapping.csv"     # 期望 0
head -1 "$T/t-redacted/t.txt.mapping.csv"            # PII-MAPPING-ENCRYPTED v1

# 正确口令还原 / 错误口令必须失败
PII_MAPPING_PASSPHRASE='pw'    node packages/cli/src/index.mjs restore "$T/t-redacted/t.txt"
PII_MAPPING_PASSPHRASE='wrong' node packages/cli/src/index.mjs restore "$T/t-redacted/t.txt"
```

- `tests/cli/mapping-crypto.mjs` 19 项全过（盘上无原文、口令错/缺口令、篡改检测、索引加密、定位不受影响）
- `tests/gui/worker.mjs` 加密段 8 项全过（含错误口令必须失败）

### 已知边界

- **默认不加密是刻意的**：口令丢失等于永久无法还原，不该替用户默认选择
- 加密只保护映射库，不改变「脱敏产物只发给必要的人」这条前提

---

## 8. 模型改坏占位符后，还原静默无效

**状态：已修复 · 严重度：中 · 修复日期：2026-12-03**

### 现象

大模型常把占位符写歪：全角冒号 `⟦PII：PERSON:0001⟧`、冒号后加空格
`⟦PII: PERSON:0001⟧`、方括号 `[[PII:PERSON:0001]]`。这类写法：

- 不匹配还原正则 `PH_RE`，所以不会被替换
- 也不进 `missing` 统计（那个统计只认合规占位符）

结果就是用户看到「还原 0 处」，文件里留着一堆看着像占位符的东西，**没有任何提示说明原因**。

### 修复（只报候选，绝不自动替换）

`packages/core/src/mapping.mjs` 新增 `findNearPlaceholders(text, map)`：

1. 用宽松正则扫出「疑似占位符」形状（各种括号、全角/半角冒号、任意空白、大小写混合）
2. 用严格正则排除**合规**占位符——这条最关键，误报会让用户去改本来正确的文件
3. 给出规范形态建议（类型转大写、编号补零到 4 位），并标明该建议在映射里能否还原
4. 同一写法只报一次；纯函数、无隐式全局正则状态

**不做自动替换**：模糊匹配必然有误判，猜错就是把 A 的资料填进 B 的位置，
比不还原严重得多。CLI 与 GUI 都只把候选列给用户，由用户确认后手动替换再跑一次。

### 验证

`tests/cli/placeholder-precheck.mjs` 17 项：
全角冒号/多余空格/方括号/小写类型/编号未补零全部识别、
合规占位符零误报、连续调用结果一致、重复写法去重、不修改输入文本。

`tests/gui/worker.mjs` 预检段 5 项：合规的照常还原、改坏的被上报、
产物里**保留**改坏的占位符（证明没有自动替换）。

---

## 9. 机构名首字被当虚词剥掉，脱敏后残留一个字

**状态：已修复 · 严重度：高 · 修复日期：2026-12-03**

### 现象

没有地名前缀的机构名，脱敏后**留下第一个字**：

```
上海某某科技有限公司 → 上⟦PII:ORGANIZATION:0001⟧    ← 残留「上」
太阳花科技有限公司   → 太⟦PII:ORGANIZATION:0001⟧    ← 残留「太」
某某科技有限公司     → 某⟦PII:ORGANIZATION:0001⟧    ← 残留「某」
广州某某贸易有限公司 → ⟦PII:ORGANIZATION:0001⟧      ✅（带地名前缀时正常）
```

### 复现

```bash
node -e "
const {Engine}=await import('./packages/core/src/index.mjs');
const e=new Engine({dbPath:':memory:'});
for(const s of ['上海某某科技有限公司','太阳花科技有限公司','某某科技有限公司']){
  const r=e.redact(s,e.registry.createSession(),'t');
  console.log(s,'->',r.text);
}" --input-type=module
```

### 根因（两处独立）

1. **`FUNCTION_CHARS` 混进了机构名首字**：`stripLeading(bodyRaw, FUNCTION_CHARS)`
   把开头的「上」「太」当虚词剥掉，而实体起点按剥掉的字数前移
   （`start = m.index + (bodyRaw.length - body0.length)`），于是首字留在外面。

2. **`trimOrgStart` 的代词分支把「某某」当代词**：`ORG_LEADING_PRONOUNS` 含 `某`，
   `body.indexOf('某') === 0` 成立就剥掉一个字。

### 影响面

- 这是**静默泄漏**：结果看起来是脱敏成功的，但原文首字还在文件里
- 「某某」在 HR/政务场景常是用户**刻意用来匿名**的写法，
  留一半等于把「这里有个人/单位被我隐去了」这个意图也暴露出来
- 地名表能命中「上海」时不会触发，所以「上海XX公司」看起来正常，
  「上海某某科技…」这类不带地名的才是踩雷区

### 修复

1. 新增 `ORG_FIRST_CHAR_KEEP = new Set('上太某')`：这几个字虽是虚词，
   但同时是机构名高频首字，判定与起点计算都不得剥。
   `stripLeading(chars, charSet, keep)` 增加可选的例外集参数。
2. `trimOrgStart` 的代词分支加**叠词判据**：代词后面紧跟同一个字时
   （「某某」）视为叠词，不剥；单个代词（「他公司」）行为不变。

### 验证

- `tests/node/org-first-char.mjs` 16 项：三类残留全清零，
  且「他是公司」「我公司」「该公司」「贵公司」仍保持原样（F-06 原意不回退）
- golden 57/57 保持；召回 98.7% / hardRecall 95.2% 未回退；质量护栏 12 项全过

> 注：`FUNCTION_CHARS` 里仍保留「全」（「全公司」是真实高频虚词搭配），
> 若将来发现「全X公司」也被误剥，按同样方式加进例外集即可。

---

## 10. 3 字人名末字被非名字符集拦掉，脱敏后残留

**状态：部分修复 · 严重度：高 · 修复日期：2026-12-03**

### 现象

真实姓名脱敏后**只脱了前两个字**，末字留在文件里：

```
欧阳修   → ⟦PII:PERSON:0001⟧修        ← 残留「修」
王羲之   → ⟦PII:PERSON:0001⟧之        ← 残留「之」
司马相如 → ⟦PII:PERSON:0001⟧相如       ← 4 字名，超出候选长度
林徽因   → 林徽因                       ← 完全漏检（第二字「徽」被拦）
诸葛亮   → 诸葛亮                       ← 完全漏检（「诸」不是单字姓氏）
上官婉儿 → 上官婉儿                     ← 完全漏检（「上」不是单字姓氏）
```

### 根因

`NON_NAME_CHARS`（recognizers.mjs:192）是长期为压误报逐轮累加出来的字符集，
里面混进了大量**真实人名用字**：`修`、`相`、`之`、`徽`、`明`、`华` 等。
通用人名识别器对候选名的**每一字**都套这个闸，于是：
「欧阳修」的 3 字候选被「修」拦掉，退化取出 2 字候选「欧阳」。

### 已修部分

**3 字人名的末字不再参与非名字符闸**（只看第二字）：

- 「欧阳修」→ 整段脱敏 ✅
- 「王羲之」→ 整段脱敏 ✅
- 2 字名的判定完全不变，golden 57/57 保持
- 3 字候选本身已受「右侧必须非 CJK」约束，放宽末字风险可控；
  召回 98.7% / hardRecall 95.2% 与质量护栏 12 项均未回退

### 未修部分（已知限制）

| 情形 | 例子 | 原因 | 修它要动什么 |
|---|---|---|---|
| 复姓 | 诸葛亮 / 上官婉儿 | `surnames.txt` 只有 262 个**单字**姓氏，没有复姓；`COMPOUND_SURNAMES` 只用于名单型识别器 | 给通用路径加复姓前缀扫描，需重跑 golden |
| 第二字是生僻人名字 | 林徽因（「徽」在 NON 里） | 该集合里混着 `徽`/`相` 等真名字 | 逐个从集合里剔除，每剔一个都要重跑召回与误报护栏 |
| 4 字名 | 司马相如 | 候选长度只试 3 字和 2 字 | 加 4 字候选，误报风险高（更难与短语区分） |

这三条都属于「改识别器核心、需要重新校准基线」的范畴，与 §7.1-C 的识别精度
长期项同源，不适合在本轮收尾时仓促动。**已实测确认影响面**：17 个真实姓名样本里，
高频姓名的漏检与残留已清零，剩下的都是复姓/生僻字/四字名这类低频情形。

### 验证

```bash
node -e "
const {Engine}=await import('./packages/core/src/index.mjs');
const e=new Engine({dbPath:':memory:'});
for(const n of ['欧阳修','王羲之','王晓明','李建国']){
  const r=e.redact(n,e.registry.createSession(),'t');
  console.log(n,'->',r.text);
}" --input-type=module
# 期望四个都整段变成 ⟦PII:PERSON:0001⟧
```

`tests/node/org-first-char.mjs` 与本条共用同一份回归入口（机构首字与人名末字
是同一类「剥离后残留」缺陷）。

---

## 附：本次复核未采纳为 issue 的观察

写在这里避免下次重复调研：

| 观察 | 为什么不算 issue |
|---|---|
| `ORG_GENERIC_NAMES` 里列了「财务处」但漏了「财务部」，导致两者行为不一致 | 属于上一条 #3 的子情形，合并处理 |
| `packages/core/src/documents/readonly.mjs` 对扫描件 PDF 返回空单元 | 这是**正确行为**（没有文本层），且已有提示文案，不是缺陷 |
| `.xls` 回写丢公式 | SheetJS community 版限制，已在 `PLAN-productization.md` §3.5 与 README 明确披露，属已知取舍 |
| 不同批次映射合并时占位符重号 | 已按「剔除冲突项并保留占位符」处理，见 `PLAN-productization.md` 缺陷 #13，是有意的安全取舍 |