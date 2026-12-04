# 发布 Runbook

> 用途：发布前后的操作手册。判据与证据以 [RELEASE-GATE.md](RELEASE-GATE.md) 为准，
> 未拍板处标 **待定**，不代替决策。

> **⚠️ 2026-11-27 重写说明（Python 引擎退役）**：`pyproject.toml`、`release/*.whl`、
> `release/*.json` 清单与 `tools/release_gate.py`、`tools/finalize-planB.ps1` 均已删除。
> 原文中「构建可复现 wheel」「干净 venv 安装」「清单绑定 HEAD」等章节随之作废。
> 本文件已按 **Node 单运行时、无构建产物** 重写；历史版本见 git 历史。

## 0. 当前基线

| 项 | 值 |
|---|---|
| 运行时 | Node ≥22.5（`node:sqlite` 内置），零 npm 依赖 |
| 引擎 | `node_pii/` 8 个零依赖 ESM 模块；插件内嵌逐字节副本 |
| 插件包 | `plugins/dsh-presidio-pii/`（Host + Client 统一 bundle，package 版本 `0.2.0`） |
| 发布产物 | **无**。没有 wheel、没有构建物；「发布」= 把仓库副本同步到 DSH 安装位 |
| 安装方式 | `tools/install.ps1` 引导 `plugin_manager install_bundle` |
| 安装自检 | `tools/verify_install.ps1`（Node 引擎语法 / 集成测试 / bundle 启用 / 冲突残留 / preset 可解析） |
| 安装一致性判据 | 仓库副本 与 `<DSH_HOME>/profiles/<profile>/node_modules/dsh-presidio-pii/` 逐字节一致 |
| 分支 | `refactor/node-pii-engine`；`master` 保留 Python 时代完整历史 |

## 1. 发布前检查

一条命令跑全部（32 套，31 个测试文件 + 1 个副本一致性检查）：

```powershell
npm test
```

它会依次跑引擎等价、归一化边界、文档层四套、CLI、GUI worker、插件层与副本一致性。
全部输出 `ALL_*_PASS` 才算绿。单独跑某一套：

```powershell
# 1.1 引擎与归一化
node tests/node/engine-equivalence.mjs      # EQUIVALENCE: 57/57, ALL_GOLDEN_MATCH
node tests/normalize-sep.mjs                # 18 项：实体插值要吞、两实体相邻不吞

# 1.2 文档层
node tests/doc/roundtrip.mjs                # 81 项：8 种纯文本格式往返 + 映射 CSV 编解码
node tests/doc/ooxml.mjs                    # 33 项：docx/xlsx/pptx + run 拆分
node tests/doc/fidelity.mjs                 # 15 项：样式/结构/段落数不变
node tests/doc/xls.mjs                      # 25 项：.xls 读写往返（含公式限制）
node tests/doc/readonly.mjs                 # 10 项：pdf/doc 识别 + 拒绝回写
node tests/doc/paths.mjs                    # DOC_PATHS 45 passed：中文/空格/深层/特殊字符路径
node tests/doc/real-corpus.mjs              # DOC_REAL_CORPUS：42 份真实文档（缺素材 SKIP）
node tests/perf.mjs                         # PERF 4 passed：防 O(n²) 回归

# 1.3 CLI 与 GUI
node tests/cli/integration.mjs              # 56 项：往返、批量、三种输出模式、退出码
node tests/cli/mapping-workflow.mjs         # 39 项：大模型改名换目录→还原、跨批次重号、覆盖写回
node tests/cli/mapping-crypto.mjs           # 26 项：映射库加密（口令错/缺口令/篡改检测/索引加密/损坏容器）
node tests/cli/placeholder-precheck.mjs     # 17 项：被模型改坏的占位符只报候选、不自动替换
node tests/cli/mapping-batches.mjs          # 22 项：批次清单与清理（默认干跑）
node tests/cli/cli-passphrase-args.mjs      # 21 项：口令/--encrypt 参数校验（防静默降级成明文）
node tests/gui/worker.mjs                   # 67 项：GUI 业务逻辑（含目录输入、加密、预检）

# 1.4 插件层与引擎内其余测试
node tests/node/extended-fields.mjs         # NODE_EXTENDED_FIELDS_PASS 12
node tests/node/protocol-smoke.mjs          # PROTOCOL_SMOKE: 3/3
node tests/node/guard-fs-tools.mjs          # GUARD_FS_TOOLS 33
node tests/node/preset-runtime-types.mjs    # 8 项
node tests/js/plugin_terms.mjs   plugins/dsh-presidio-pii/lib/terms.js   # 75
node tests/js/plugin_unified.mjs                                         # 40
node tests/js/plugin_display.mjs plugins/dsh-presidio-pii/lib/guard.js   # ALL PASS
node tests/js/plugin_jobs.mjs    plugins/dsh-presidio-pii/lib/guard.js   # ALL PASS

# 1.5 门禁与一致性
node tools/check-engine-sync.mjs            # ENGINE_SYNC_PASS（core 与插件副本不漂移）
node tools/check_phase1_gates.mjs           # GATE_PHASE1_DONE
node tools/verify_preset_plugins.mjs
pwsh -NoProfile -File tools/check_paths.ps1 -Repo .                      # PASS
pwsh -NoProfile -File tools/verify_install.ps1 -Repo . -DshHome $env:DSH_HOME
```

另外人工确认两项：

```powershell
git status --porcelain     # 有无未提交改动，记录进发布说明
git rev-parse HEAD
```

> **GUI 窗口未验证**：Electron 二进制已从 npmmirror 就位并通过 ZIP 校验，
> 但本机为无交互式桌面的受限环境——`app.whenReady()` 不触发，禁用软件光栅化会
> 段错误。发布前**必须**在有桌面的 Windows 上补做 `npx electron packages/gui`
> + 拖一个 xlsx 走完整流程，并完成 electron-builder 打包验证。

> **不再有聚合门禁脚本**。上列命令的退出码与末行输出就是判据；任何一项非全绿即阻断发布，
> 不允许「看起来能用」放行。门禁清单里标 `RETIRED` 的项（#6/#8/#9/#10/#12）既无判据也无证据，
> 既不算通过也不算阻断。

## 2. 同步到 DSH 安装位

插件用普通 `import` 加载，改文件后必须**完全重启** DSH 进程。

```powershell
# 托盘右键 → 完全退出 DSH（不是关窗口）

# 方式 A（推荐）：用安装脚本引导 bundle 安装
pwsh -NoProfile -File tools/install.ps1 -Repo . -DshHome $env:DSH_HOME

# 方式 B：手工同步插件目录到安装位后完全重启
#   <DSH_HOME>/profiles/<profile>/node_modules/dsh-presidio-pii/
```

安装后在 **DSH 会话内**（不是普通 shell）用 `plugin_manager list_bundles` 确认插件已启用。
**不要用 grep 判断**——`bundle patch` 通过 `link` 注入，不会写进 profile 的 patch 文件。

### 2.1 必须记录的发布信息

| 字段 | 本次值 / 取法 |
|---|---|
| 提交 | `git rev-parse HEAD` |
| 插件包版本 | `plugins/dsh-presidio-pii/package.json` 的 `version` |
| 引擎文件哈希 | `node_pii/*.mjs` 与 `plugins/dsh-presidio-pii/node_pii/*.mjs` 应完全一致 |
| 词表哈希 | `assets/*.txt` 与 `plugins/dsh-presidio-pii/assets/*.txt` 应完全一致 |
| 测试记录 | 第 1 节各条命令的末行输出 |
| DSH 版本 | `plugin_manager` 查得；preset 插件解析依赖此版本 |

一致性可一键复核：

```powershell
diff node_pii plugins/dsh-presidio-pii/node_pii -Recurse
diff assets   plugins/dsh-presidio-pii/assets   -Recurse
```

无输出即一致；有差异必须先同步，否则仓库与安装位行为不同源。

## 3. 覆盖能力边界（发布说明中必须写明）

能力按**使用端**区分——DSH 插件是纯文本拦截，CLI/GUI 才有文档层。这个差别必须讲清楚，
否则用户会以为装了插件就能处理 Office 文件。

| 能力 | DSH 插件 | CLI / GUI | 说明 |
|---|---|---|---|
| 纯文本（txt/md/csv/json/xml/html/eml） | ✅ | ✅ | 插件拦截工具结果；CLI/GUI 处理文件 |
| `.docx` / `.xlsx` / `.pptx` | ❌ | ✅ | CLI/GUI 用 fflate 原位替换 XML，**格式与样式保留** |
| `.xls` | ❌ | ✅ | SheetJS 整簿读写；**公式会丢失**，样式可能变化 |
| `.rtf` | ❌ | ⚠️ | 脱敏后输出为纯文本（原地改需重编码代码页，风险高于收益） |
| `.pdf` / `.doc` | ❌ | ⚠️ 只读 | 仅识别并报告，不回写原格式 |
| jieba 分词（nr/ns 词性过滤） | ❌ | ❌ | 永久放弃（Node 侧不引入 nodejieba） |
| Python 代码规则（`.py` 的 `analyze()`） | ❌ | ❌ | 跳过并告警，仅支持 JSON 正则规则 |
| 图片内文字、base64/UTF-16 编码载荷 | ❌ | ❌ | 已知缺口 |

> **`.xls` 的注意事项**：能写 BIFF8 的 SheetJS community 版**不写公式**（Pro 版才有），
> 脱敏后公式单元格只剩计算结果；整簿重写也可能改变样式。依赖放在 `vendor/xlsx-0.20.3.tgz`
> （不依赖构建期网络，`npm audit` 0 漏洞）。发布说明应引导用户尽量用 `.xlsx`：
> 它走原位替换，公式与样式都不受影响。

### 发布说明必写的三句话

1. **装 DSH 插件 ≠ 能处理 Office 文件**，Office 需走 CLI 或 GUI。
2. **映射文件是还原钥匙**，含明文原文，只能与脱敏产物分开保管。
3. **`.pdf` / `.doc` 只出检测报告**，不能指望它们生成脱敏后的原格式文件；
   且 `.xls` 会丢公式。

## 4. MANUAL：DSH 进程内 E2E（需人工）

1. 托盘图标右键 → **完全退出** DSH。
2. 重新启动 DSH，选择 `presidio-pii` 预设。
3. 用 `read_redacted` 读 `testdata_v2/paper/paper-01.md`（前 8 行）：出现 `⟦PII:PERSON:xxxx⟧`，
   且无明文人名。
4. 读 `testdata_v2/negative/normal-01.md`：PERSON / ID_NUMBER / PHONE_NUMBER / BANK_CARD
   计数均为 0。
5. `pwsh` 执行 `Get-Content testdata_v2/paper/paper-01.md`：输出含占位符、无明文人名。
6. `pwsh` 执行无 PII 命令（`git status`、`Get-Process`）：输出与未拦截时逐字节一致。
7. `pwsh` 后台跑 `Get-Content`，再用 `job_output` 续读：输出含占位符、无明文人名。
8. `job_list` 查看任务：命令/描述回显里的人名与电话已变占位符。
9. 助手回答里让模型复述占位符：显示侧应还原成明文，且 session log 里仍是占位符。

通过判据：9 步均符合，且 `hook_log.jsonl` 新增对应记录（`n_replaced > 0`，日志不含明文）。

## 5. 回退方案

「发布」不产生构建物，回退就是回到上一个提交的插件副本：

```powershell
# 1. 回退仓库副本到上一个已验收提交
git checkout <上一个验收提交> -- plugins/dsh-presidio-pii node_pii assets rule_libraries

# 2. 重新同步到 DSH 安装位并完全重启 DSH
pwsh -NoProfile -File tools/install.ps1 -Repo . -DshHome $env:DSH_HOME

# 3. 验证回退
node tests/node/engine-equivalence.mjs
node tests/js/plugin_unified.mjs
pwsh -NoProfile -File tools/verify_install.ps1 -Repo . -DshHome $env:DSH_HOME
```

回退数据（可选）：把数据目录下的 `sessions.db` 替换为发布前快照（发布前应先做快照）。

**注意**：不要用 `.bak-pii-*` 之类的本地备份目录做回退——它们未被版本控制，
已在 2026-11-27 清理中删除。回退基线一律取自 git 提交。

## 6. 上线后 24 小时观察

| 观察项 | 具体看什么 | 异常信号 / 处置 |
|---|---|---|
| 脱敏有效性 | 抽样当日工具输出，检查是否出现明文手机号/身份证/银行卡（只记条数，不复制明文） | 出现明文 → 立即回退（第 5 节） |
| `hook_log.jsonl` | 新增行数、`n_replaced` 分布、`entities` 类型分布、JSON 解析失败行数（只含元数据） | 失败行持续增长 → 并发写/截断问题 |
| 日志落盘风险 | 日志只存元数据；原文仅在 `sessions.db` | 文件须留在 `.gitignore` 内、限制访问；轮转上限 10 MB |
| 延迟 | 大文件读写的耗时 | 明显变慢 → 检查 Node 服务是否重启/排队 |
| 插件异常 | DSH 日志中的 `[pii-guard] redact failed, blocking result` 与工具结果被阻断 | 出现即表示引擎不可用（fail-closed 已生效）。查 `PII_GUARD_NODE` / `PII_GUARD_REPO` 后重启插件。**不要**为此设 `PII_GUARD_FAIL_OPEN=1` 绕过 |
| 误伤反馈 | 表格对齐、路径被替换导致命令失败、JSON 可解析但值不可回填 | 按 [DECISION-shell-redaction.md](DECISION-shell-redaction.md) 第 4 节口径记录 |
| 磁盘增长 | 数据目录（`sessions.db`、日志） | 清理策略 **待定** |

## 7. 待定事项清单

1. ~~restore 自动接线~~ → 已拍板**方案 B**（显示侧还原 + `full`/`mask`/`off` 三档）。
2. shell 已拍板 P1-全 + P2 + isError；剩余待定：base64/UTF-16/图片内文字、bash 同构。
3. ~~溯源路径 A/B~~ → 随清单与 wheel 删除而作废，溯源改由 git 提交承担。
4. 打 tag 仍待定。
5. ~~锁定构建后端~~ → 随 `pyproject.toml` 删除而作废。
6. `hook_log.jsonl` 的保留期限与访问控制。
7. 已知检测缺口是否接受为残余风险（含 Office 格式彻底不支持这一新增缺口）。
8. **新门禁判据**：原 14 项里 6 项已 RETIRED，需要按 Node 单运行时重新定义
   （尤其是「Office 格式」从「不可用但不泄露」变成了「完全不支持」，判据要重写）。
