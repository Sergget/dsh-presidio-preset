# 手工测试清单

> 用途：自动化测试覆盖不到的部分。GUI 窗口交互、真实 Word 文档、打包产物
> 这三类必须有交互式桌面和真实素材，只能人工做。
>
> 环境：Windows + 桌面。CLI 部分任意终端即可。
> 最后更新：2026-11-30

## 准备工作

用一个**临时目录**做测试，不要碰 `testdata_v2/`——那是召回率评估的基线，
被覆盖后 `tests/ner/recall.mjs` 的数据就不准了。

```powershell
# 建测试目录并准备素材
$T = "$env:TEMP\pii-manual-$(Get-Date -Format HHmmss)"
New-Item -ItemType Directory -Path $T | Out-Null
Copy-Item testdata_v2\resume\resume-01.docx $T\
Copy-Item testdata_v2\resume\resume-01.docx "$T\有空格 的文件.docx"
"联系人 张三，电话 13800138000，身份证 110101199001011234。" | Out-File "$T\plain.txt" -Encoding utf8
Write-Host "测试目录: $T"
```

启动 GUI：

```powershell
npx electron packages/gui --user-data-dir="$env:TEMP\pii-gui-profile"
```

> `--user-data-dir` 必需。不指定时 Electron 会去 `%APPDATA%` 建配置目录，
> 在受限环境下静默失败、窗口不出现。详见 `packages/gui/LAUNCH-NOTES.md`。

---

## A. GUI 窗口交互（**最高优先级**）

自动化测试只覆盖了 worker 里的业务逻辑，窗口这一层完全没测过。
以下每条都要点、要拖、要看界面对不对。

### A1 启动与基础（各 1 分钟）

- [ ] 窗口能打开，标题「PII 脱敏工具」，默认在「脱敏」Tab
- [ ] 打开 DevTools（Ctrl+Shift+I），Console **无红色报错**
  - 重点看有没有 `preload 加载失败`——有的话所有按钮都会失灵
- [ ] 在 Console 执行 `window.api`，应返回对象（不是 `undefined`）

### A2 文件选择

- [ ] 点「选择文件」→ 弹出文件对话框，能多选
- [ ] 点「选择文件夹」→ 弹出目录对话框
- [ ] 选中后按钮文字变成「开始脱敏（N 项）」，N 与实际相符
- [ ] 重复选同一文件不会重复计数（去重生效）

### A3 拖拽

- [ ] 拖 1 个 txt 到虚线框 → 框变色 → 松手后计数 +1
- [ ] 拖一个**文件夹**进去 → 应被接受（worker 会自己展开）
- [ ] 拖入后点「开始脱敏」→ 结果列表里应出现目录下的每个文件

### A4 脱敏执行

- [ ] 拖 `resume-01.docx` 进去 → 开始脱敏
- [ ] 进度条从 0% 走到 100%，中间显示 `(1/1) resume-01.docx`
- [ ] 结果区显示「已脱敏 N 处」与实体分布
- [ ] 识别预览里是 `PERSON: 张*` 这样的**掩码**，**没有明文姓名**
- [ ] 结果区出现蓝色提示框，写明「批次映射库已生成」及其路径
- [ ] 产物落在 `resume-01-redacted/resume-01.docx`
- [ ] **用 Word 打开产物**：格式、表格、字体应与原文件一致，敏感处变 `⟦PII:...⟧`

### A5 输出目录

- [ ] 点「更改」→ 选一个目录 → 界面显示该路径
- [ ] 再脱敏一次 → 产物落进选定目录
- [ ] 点「恢复默认」→ 路径行隐藏，再脱敏产物回到源文件旁

### A6 覆盖写回（**小心，不可撤销**）

- [ ] 勾选「覆盖写回原文件」→ 输出目录行置灰（互斥生效）
- [ ] 点「开始脱敏」→ **弹出确认框**，写明文件数与「无法撤销」
- [ ] 点「取消」→ 什么都没变
- [ ] 再点一次，确认 → 原文件被改写，**不产生** `-redacted/` 目录
- [ ] 原文件旁生成 `xxx.docx.mapping.csv`
- [ ] `xxx.docx.mapping.csv` 存在，且原文件目录下有 `.pii-mappings/`

### A7 还原

- [ ] 切到「还原」Tab
- [ ] 把 `resume-01-redacted/resume-01.docx` 拖进去 → 开始还原
- [ ] 结果区显示「已还原 N 处」，N 与脱敏时相同
- [ ] 蓝色提示写明产物路径与原文件不变
- [ ] 产物 `resume-01-restored/resume-01.docx` 用 Word 打开，**内容与原始文件逐字一致**

### A8 还原的失败场景（**重点**）

这几条是刚修的缺陷，必须亲眼确认界面提示正确。

- [ ] 把脱敏产物**改名**后放进别的目录（无任何映射），点还原
  - 期望：结果区红色提示「未找到映射文件」
- [ ] 制造跨批次冲突：分别脱敏两个文件到同一输出目录，再把第二个产物改名
      放到别处，还原时让它自动找到 `.pii-mappings/`
  - 期望：**红色提示**「有 N 种占位符没找到对应原文」，且列出的占位符原样留在文件里
  - **绝不能**把另一个文件的原文填进来（对照原文件核对号码）
- [ ] 把脱敏产物里的占位符改成全角冒号 `⟦PII：PERSON:0001⟧`，再还原
  - 期望：提示有占位符未还原，不静默通过

### A9 只读格式

- [ ] 拖一个 `.pdf` 进去 → 结果状态显示「仅检测（不回写）」
- [ ] 不产生任何输出文件
- [ ] 拖 `.doc` / `.xls` 同样处理

### A10 异常输入

- [ ] 拖一个 `.exe` 或 `.zip` 进去 → 状态显示「失败：不支持的格式 .exe」
- [ ] 混着拖：一个正常 txt + 一个 exe → 正常的成功、坏的报告失败，不互相影响

---

## B. 真实 Word 文档（**第二优先级**）

现有 42 份语料全是代码生成的，没有人工编辑痕迹。真实文档会暴露
run 拆分、修订、批注、文本框等问题。

准备：用 Word 或 WPS **手工**做一个 docx，包含：

- [ ] 同一段里切换字体/字号/加粗，让一个人名被拆在多个 run 里
- [ ] 开启修订，改几个字后**接受**修订
- [ ] 加一条批注（含人名）
- [ ] 插入一个文本框，里面写手机号
- [ ] 页眉和页脚各写一个人名
- [ ] 一个表格，单元格里含身份证号

然后：

- [ ] `pii redact 手工.docx` → 脱敏成功
- [ ] 用 Word 打开产物：**格式全部保留**，批注/页眉/页脚/文本框都还在
- [ ] `pii restore 手工-redacted/手工.docx` → 还原
- [ ] **解开 docx 的 XML 逐字对比原文**
      （`unzip 手工.docx word/document.xml`，与还原产物对比）
- [ ] 漏检检查：把产物里的 `⟦PII:` 全部搜出来，确认没有遗留明文人名/电话

---

## C. GUI 打包（**阻塞发布**）

打包配置已补齐（`electron-builder.yml` + `scripts/stage-runtime.mjs`），
但**产物尚未在干净机器上实测**。以下前两项是配置项（已完成，需复核），
其余是必须人工做的验收。

- [x] 加 `electron-builder` 依赖与 `electron-builder.yml`（`win.target`: `nsis` + `portable`）
- [x] 加 `scripts.dist` / `dist:portable` / `dist:dir`
- [x] `@dsh-pii/core` 通过 `stage-runtime.mjs` 复制进 `node_modules`，进 asar
- [x] `worker.cjs` 配进 `asarUnpack`，主进程按 `app.asar.unpacked` 路径回退
- [ ] 产出绿色版目录与 NSIS 安装包（本地跑 `npm --workspace @dsh-pii/gui run dist`）
- [ ] 检查产物体积与内容：解压 `resources/app.asar`，确认 `node_modules/@dsh-pii/core`
      存在且 `src/main/worker.cjs` 在 `app.asar.unpacked/` 下
- [ ] **在一台没装 Node、没装 Electron 的干净 Windows 上**：
  - [ ] 双击能启动
  - [ ] 完整跑一遍 A2→A7
  - [ ] 处理一个中文路径 + 空格路径的 docx
  - [ ] 点「开始脱敏」真能跑出结果（不是只看窗口能开——worker 路径错了就卡在这）
- [ ] 卸载后无残留注册表项（NSIS 版）

> 已处理的坑：`worker.cjs` 原先用绝对路径创建 worker，进 asar 后会起不来。
> 现在 `index.cjs` 优先取 `app.asar.unpacked/src/main/worker.cjs`，开发模式回退原路径。
> 但**必须实测**「开始脱敏」按钮——这条路径只有真跑过才算数。

---

## D. CLI 补充（可选）

自动化已覆盖 56 项，这几条是人工更容易判断的：

- [ ] `pii redact .`（当前目录）→ 输出目录名、跳过规则符合预期
- [ ] 中文路径、含空格路径、超长路径各跑一次
- [ ] `--overwrite` 不带 `--force` → 拒绝执行并列出将覆盖的文件
- [ ] `--overwrite` 与 `-o` 同用 → 报错退出码 2
- [ ] `pii restore` 缺映射 → 退出码 1，stderr 提示 `--mapping`

---

## 记录结果

测试完记录：

| 项 | 结果 | 备注 |
|---|---|---|
| A1–A10 | | |
| B | | |
| C | | |
| D | | |

发现的问题按「能否复现 / 是否阻塞发布」分类，复现步骤写清楚。
阻塞项修完前不要发布——尤其 C 组不通过，就等于只交付了一个源码包。
