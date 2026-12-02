# 已知问题清单

> 记录**已实测复现、可以着手修**的缺陷与能力缺口。与 `SECURITY-NOTES.md` 的分工：
> 那份写「天生代价」和已评估的风险面，这份写「该修的具体问题」。
>
> 每条必定包含：现象、复现命令、根因（代码位置）、影响面、修法建议、验证方式。
> 状态取值：`开放` / `修复中` / `已修复` / `不修（附理由）`。
>
> 最近更新：2026-12-02 · 复核环境：`refactor/node-pii-engine`，HEAD `b88f830`，Node v26.13.1

## 索引

| # | 问题 | 严重度 | 状态 |
|---|---|---|---|
| 1 | 两字名第二字是数字，人名识别一律漏检 | **高** | 开放 |
| 2 | docx/xlsx 的文档属性（作者、公司）完全不脱敏 | **高** | 开放 |
| 3 | 通用部门名被黑名单排除，同列内脱敏不一致且不提示 | 中 | 开放 |
| 4 | 往返还原不是字节级原样（XML 数字实体被解码） | 低 | 开放 |
| 5 | GUI 无 `scan` 入口、白名单写死为空、无打包配置 | 中 | 开放 |
| 6 | GUI README 记录的文件后缀与实际不符（`.mjs` vs `.cjs`） | 低 | 开放 |

---

## 1. 两字名第二字是数字，人名识别一律漏检

**状态：开放 · 严重度：高**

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

**状态：开放 · 严重度：高**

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

**状态：开放 · 严重度：中**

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

**状态：开放 · 严重度：低**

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

### 修法建议

两条，都不影响正确性，按需选：

- **不修**，但在 README 与 `--report` 输出里写明「还原后字节可能不同，内容等价」
- 或在 `escapeXml()` 里保持「原文是什么形式就写回什么形式」——需要记录原节点用了哪种编码，
  改动面大、收益低

**倾向第一种**：写清边界即可，不值得为字节一致增加复杂度。

---

## 5. GUI 无 `scan` 入口、白名单写死为空、无打包配置

**状态：开放 · 严重度：中**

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

`tests/gui/worker.mjs` 现有 50 项测试全绿；补完后应新增白名单与 scan 的用例。

---

## 6. GUI README 记录的文件后缀与实际不符

**状态：开放 · 严重度：低**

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

## 附：本次复核未采纳为 issue 的观察

写在这里避免下次重复调研：

| 观察 | 为什么不算 issue |
|---|---|
| `ORG_GENERIC_NAMES` 里列了「财务处」但漏了「财务部」，导致两者行为不一致 | 属于上一条 #3 的子情形，合并处理 |
| `packages/core/src/documents/readonly.mjs` 对扫描件 PDF 返回空单元 | 这是**正确行为**（没有文本层），且已有提示文案，不是缺陷 |
| `.xls` 回写丢公式 | SheetJS community 版限制，已在 `PLAN-productization.md` §3.5 与 README 明确披露，属已知取舍 |
| 不同批次映射合并时占位符重号 | 已按「剔除冲突项并保留占位符」处理，见 `PLAN-productization.md` 缺陷 #13，是有意的安全取舍 |
