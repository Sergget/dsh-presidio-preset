# 安全边界与已知风险

> 本文件记录**已确认、经过评估但选择不在代码里消除**的风险面。它不是待办清单，而是
> 「这类能力天生带来的代价」说明书：每一项都写明风险来源、当前缓解、残余风险和适用
> 前提，便于使用者按自己的威胁模型决定是否启用。
>
> 配套：[RELEASE-GATE.md](RELEASE-GATE.md)（发布判据）、[archive/CODE-REVIEW-20261118.md](archive/CODE-REVIEW-20261118.md)（原始审查条目）、[NODE-ENGINE.md](NODE-ENGINE.md)（Node 引擎权威文档；guard 运行时已切换为 `node_pii/`，安全语义与 Python 版逐字对齐，含 icacls ACL 收紧 parity）。
>
> **⚠️ 2026-11-27 修订（Python 引擎退役）**：原第 1 节（CLI 明文映射 CSV）与原第 2 节
> （`.py` 代码规则以 import 执行）描述的能力已随 `presidio_pii/`、`pyproject.toml` 与
> `presidio_pii.cli` 删除而**整体消失**。两节已改写为「这些风险已不存在」的记录，
> 并列出它们退场后新增的边界。第 3–5 节仍然适用。

---

## 1. CLI 已退役：不再产生明文映射 CSV

> **状态变更**：本节描述的风险已随 CLI 一起消失。保留说明以免旧文档继续误导。

原 `presidio_pii/cli.py` 的 `redact` 会在写出脱敏文件的同时生成两个伴生文件
`<out>.mapping.csv`（占位符 ↔ **原文**）与 `<out>.session.csv`（元数据）。只要脱敏目录
整体拷走，映射就跟着走，脱敏等于失效——这是产物级可逆脱敏的固有代价。

**现在**：Node 引擎没有 CLI，也**不再导出任何 CSV 映射**。映射只存在于 DSH 插件路径的
SQLite 会话库（见第 3 节），不产生可散播的明文文件。

### 仍然存在的等价风险

- 会话映射库 `sessions.db` 本身是**明文**（见第 3 节）。拿到 db 文件 = 拿到原文。
- `.gitignore` 里 `*.mapping.csv` / `*.session.csv` 的规则保留着，用于兜住用户自己
  用旧版 CLI 生成的历史文件——这些旧文件仍可能散落在本地磁盘上，需要用户自行清理。

### 使用前提（必须遵守）

1. 不要再用旧版 `presidio_pii.cli` 生成新的脱敏产物；该模块已不存在。
2. 若本地还留着历史 `*.mapping.csv` / `*.session.csv`，单独保管，不要与脱敏正文一起外发。
3. 数据目录下的 `sessions.db` 按第 3 节的 ACL 要求保护。

---

## 2. 代码规则已退役：不再 `import` 执行任意代码

> **状态变更**：本节描述的风险已随 `.py` 规则支持一并消失。

原 `presidio_pii/custom_rules.py` 的 `_import_path()` 会用
`importlib.util.spec_from_file_location` + `spec.loader.exec_module(mod)` 加载 `.py`
规则文件，**加载即执行**，模块顶层代码拥有当前进程的全部权限。

### 现在为什么不存在了

Node 引擎**只支持 JSON 正则规则**。`node_pii/custom_rules.mjs` 遇到 `.py` 路径会跳过并打印
`[custom_rules]` 告警——不加载、不执行、不 eval。因此：

- 「能改规则文件的人 = 能在进程里执行任意代码的人」这个等号**不再成立**。
- 也不再有 `_resolve_validator()` 那种 `"模块路径:函数名"` 的代码引用机制。

### 新增的对应边界

- **JSON 规则的 `validator` 字段**仍可指向校验函数，但实现方式已改为 Node 侧内置，
  不再 import 外部文件。若某份历史规则 JSON 里写了 Python 风格的 validator 引用，
  该规则会被跳过——属于功能丢失，不是安全回归。
- **正则 ReDoS**：自定义 JSON 规则由用户/管理员编写，引擎侧未做复杂度限制
  （guard-terms 的屏蔽词通道另有结构化括号树校验，不适用自定义规则文件）。
  写 `(a+)+` 这类嵌套量词仍可能拖慢匹配，规则文件应与配置同等受访问控制。

---

## 3. 本地映射库与日志的落地形态

| 载体 | 路径 | 内容 | 保护 |
|---|---|---|---|
| 会话映射库 | `.pii_presidio_store/sessions.db` | 占位符 ↔ 原文，**明文** | `icacls /inheritance:r`，仅当前用户 + SYSTEM + Administrators（POSIX 走 0700/0600） |
| 规则热更新日志 | `.pii_presidio_store/hook_log.jsonl` | 事件元数据 + 脱敏文本指纹 | 指纹为 **HMAC-SHA256**（密钥 `journal_hmac.key`，0600），非裸 SHA256，无法离线反查短 PII |
| 屏蔽词规则 | `.pii_presidio_store/user_terms_rules.json` | 用户填的屏蔽词，明文 | 依赖文件系统权限 |
| 白名单 | `config.whitelist_path` 指定的文件 | 不脱敏的词，明文 | 依赖文件系统权限 |

### 残余风险

- `sessions.db` 与规则文件**都是明文**——它们必须能被引擎直接读取，加密会引入密钥管理
  问题并把故障面扩大到「密钥丢了 = 历史映射全废」。保护手段是文件系统 ACL，不是加密。
- ACL 加固在 Windows 上依赖 `icacls`；命令失败只告警不阻断，因此**加固失败时库仍可读**。
  发布前应验证一次实际 ACL（`icacls <db>` 只应列出三个主体）。
- 备份/同步工具若以管理员身份运行，会绕过用户级 ACL。

### 使用前提

1. `.pii_presidio_store/` 及其内容**不得进入**版本库、打包制品、云同步目录。
2. 共享机器上不要把 `$DSH_HOME` 放在所有人可读的位置。
3. 迁移机器时，`sessions.db` 与 `journal_hmac.key` 需一并处理——只带 db 会导致旧指纹
   无法比对（不影响脱敏与还原，只影响日志一致性）。

---

## 4. 配置损坏时的降级方向（fail-safe 而非 fail-open）

`preset.json` 是运行时活配置：设置页保存的实体类型勾选（顶层 `entity_types`）与白名单
路径（`config.whitelist_path`）都从这里读，改完不重启 DSH 也生效（按 `mtime + size`
签名热更新）。**配置读不出来时往哪个方向降级，是有安全含义的选择**——这里刻意分成
两个场景，都往「多脱敏」方向走：

| 场景 | 行为 | 为什么这样选 |
|---|---|---|
| 进程首次加载时 preset 损坏 | 回退到**全部 20 类启用**，stderr 告警 | 此时没有任何「上一次好配置」可继承；全部启用 = 最大脱敏覆盖，不会漏脱敏 |
| 运行中热更新时 preset 损坏 | **保留旧值不动**，stderr 告警一次 | 用户可能已把 20 类收窄成 2 类；重置成全开等于静默扩大脱敏面，收窄的意图丢失 |

实现上靠 `PresetUnreadable` 异常把「字段缺失」和「读不出来」分开：字段缺失是合法的
「全部启用」，读不出来是异常状态，必须由调用方决定降级方向，不能由实体类型解析函数
自己静默返回空列表冒充前者。

签名（`mtime + size`）在读取失败时仍然推进，避免坏状态每次调用都刷日志；用户修好
文件后签名变化会再次触发重载。

### 残余风险

- 损坏期间用户改了别的字段（比如屏蔽词路径），要等下次修好 preset 才会被应用。
- 「全部启用」包含 `PERSON`/`LOCATION`/`ORGANIZATION`，在中文文本上召回偏高，会
  产生较多占位符——这是刻意的过度脱敏，不是精度回归。
- 环境变量 `PII_DSH_ENTITY_TYPES` 优先于 preset，损坏 preset 不影响环境变量路径。

---

## 5. 已知盲区（不构成缺陷，但要知道）

| 盲区 | 说明 | 参考 |
|---|---|---|
| base64 / UTF-16 / 图片内文字 | 编码后的 PII 不识别；图片文字不 OCR | [DECISION-shell-redaction.md](DECISION-shell-redaction.md) §3 |
| **Office 二进制在 DSH 插件侧不可处理** | 插件只做纯文本拦截，shell 里直接读 `.docx`/`.xlsx`/`.pptx` 会得到乱码，等于绕过脱敏。**处置**：这类文件必须走 CLI/GUI（它们有文档层），插件侧只发告警提示 | 插件 `guard.js` 的 office 告警分支 |
| **映射文件默认是明文钥匙** | CLI/GUI 的 `redact` 生成两类映射：<br>① 产物旁 `<产物>.mapping.csv`<br>② 输出目录的 `.pii-mappings/<批次>.csv`（汇总）+ `.index.json`（记录源文件名）<br>**默认明文**，误把目录整体外发就会连钥匙一起泄露。**已提供加密**（`--encrypt` + 口令，scrypt+AES-256-GCM，CSV 与索引一并加密），但**默认不开启**——口令丢失等于永久无法还原，是否开启由用户判断 | `packages/core/src/mapping-crypto.mjs`；CLI 输出时按加密状态给不同警告 |
| **加密只管映射，不管产物** | 加密后 `.pii-mappings` 可以安全外发/归档，但**脱敏产物本身仍应只发必要的人**。加密不提供防篡改之外的访问控制——口令一旦泄漏，密文等同明文 | 同上；`decryptText` 用 GCM 校验，密文被改动会报错而不是返回半截内容 |
| **索引同样加密** | `.index.json` 记录源文件名，文件名本身可能就是 PII（`张三-2026工资.xlsx`）。因此加密与映射 CSV 同口径，不能只加密码表 | `writeMappingSet(..., {passphrase})` |
| **映射库会随批次累积** | `.pii-mappings/` 每跑一次脱敏就多一对文件，永不自动清理，且没有 `prune` 子命令。**处置：用 `--encrypt` 减少明文面** | **待办**：见 PLAN-productization §7.1-B3 |
| **索引泄露文件名** | `.index.json` 记录源文件名与产物的对应关系。文件名本身可能就是 PII（`张三-2026工资.xlsx`），即使内容已脱敏 | 加密方案应同时覆盖索引；或提供 `--no-index` 只写 CSV |
| **跨批次占位符重号** | 每次脱敏的占位符都从 `0001` 开始，多个批次合并时同一占位符会指向不同原文。**当前处置：冲突项一律不还原、原样保留占位符并打印冲突详情**——宁可留占位符，也不猜（猜错等于把甲的原文填进乙的文件，比不还原严重得多） | `collectMappingsInDir()` 剔除冲突项；CLI 还原后打印冲突候选与来源 |
| **映射库会随批次累积** | `.pii-mappings/` 每跑一次脱敏就多一对文件，永不自动清理。里面全是明文，**积累越多泄露面越大**，且没有 `prune` 子命令 | **待办**：见 PLAN-productization §7.1-B3 |
| **只读格式的提取不完整** | `.pdf` 只取文本层（扫描件为 0）；`.doc` 读不到页眉页脚/批注；`.xls` 是低置信度字符串扫描，可能漏检。**都不能当作完整覆盖** | `packages/core/src/documents/readonly.mjs` 的 `READ_ONLY_NOTES` |
| **RTF 回写会转纯文本** | 原地改 RTF 需按代码页重编码中文，风险高于收益，因此脱敏输出是纯文本而非原格式 | `packages/core/src/documents/text.mjs` 的 `writeRtf` |
| **文档回写的中间产物** | 文档层逐单元替换后写盘，中间产物与源文件同目录；还原依赖 mapping.csv | 已并入上一条「映射文件是明文钥匙」 |
| shell 参数不做写入侧还原 | 写侧还原只覆盖 `write`/`edit`/`apply_patch`/`str_replace_editor` 的参数；把占位符传进 shell 命令不会被还原 | 插件 `WRITE_TOOLS` 常量 |
| bash 同构 | 本机无 bash，未验证 | 门禁 #5 |
| 自定义规则类型不受白名单约束 | `USER_TERM` 等自定义类型始终启用，勾选列表管不到 | `node_pii/engine.mjs` 的实体类型过滤 |
| 文本指纹可关联 | 同一段 PII 在同一密钥下指纹稳定，可用于关联分析 | 见第 3 节 |
