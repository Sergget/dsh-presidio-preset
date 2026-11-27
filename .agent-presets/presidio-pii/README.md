# presidio-pii — DSH Agent Preset

为 DeepSeek Harness (DSH) 提供本地可逆 PII 脱敏能力。全程离线，零外部依赖
（不装 spaCy/PyTorch，也不装 Python 包），运行时只需 Node ≥22.5 与 DSH 本体。

本目录包含**两种集成形态**，适用不同的 DSH 运行时：

| 形态 | 文件 | 适用运行时 | 当前状态 |
|------|------|-----------|---------|
| **bundle 声明行 preset**（推荐，唯一正路） | `bundle/package.json` + `bundle/cordis.patch.yml` | dsh 0.2.x（本机实测 0.2.1-rc.5） | ✅ 已装并验证 |
| 目录式预设（已废弃） | `agent.cordis.yml` + `preset.yml` + `skills/` | 仅旧版 dsh | ⚠️ dsh 0.2.x 不再读取该目录 |
| 数据目录配置源（活的） | `preset.json` | 全部版本 | ✅ `entity_types` / `config` 由 `node_pii/hooks.mjs` 读取 |

> **要跑测试？直接看 [`START-HERE.md`](START-HERE.md)** —— 里面有可直接粘贴到新会话的启动提示词，
> 以及每条约束的实测依据。

## 标准 cordis preset（推荐用法）

### 工作原理

主路径是**运行时结果侧强制脱敏**：`dsh-presidio-pii` Cordis 插件挂在 `tools/post-execute`
waterfall 上，默认对所有工具的文本结果在写入 session log 与进入上下文之前强制脱敏，
模型无感、不可跳过。助手回复里的占位符由 `agent/assistant-stream` 在显示侧还原。

```
用户提出敏感文档任务
      │
      ▼
agent 通过四件套（read_redacted / write_raw / restore / ls）读写文本
      │
      ▼
tools/post-execute waterfall：dsh-presidio-pii 对工具文本结果强制脱敏
（PII → ⟦PII:TYPE:0001⟧），在写入 session log 与进入上下文之前完成
      │
      ▼
模型只看到脱敏副本：分析、编辑、送入 LLM 上下文
      │
      ▼
agent/assistant-stream 在显示侧还原占位符 → 用户看到明文
```

**没有 CLI**：Python 引擎（`presidio_pii/`、`presidio_pii.cli`）已随 Node 引擎迁移
全部退役，任何 `python -m presidio_pii.cli` 调用都不再存在。原 CLI 的四类场景现在这样处理：

| 原 CLI 场景 | 现在 |
|---|---|
| Office 二进制（docx/xlsx/pptx） | 让用户先另存为 `.txt`/`.md`/`.csv`，再用 `read_redacted` 读 |
| 交付还原后的明文 | `write_raw`（自动还原占位符）或 `restore`（只读展示） |
| 离线批量处理 | 用 `read_redacted` + `write_raw` 逐文件走，或直接用 `node_pii/` 的 ESM API |
| 验证 redact → restore 无损 | `node tests/node/protocol-smoke.mjs` |

边界：session log 存的是脱敏后结果，但 `tool/call` 的原始参数仍会落盘；图片通道
（PII 预设里 `read_image` 已隐藏）、base64 / UTF-16 编码内容与用户直接粘贴进输入框的
文本不在守卫覆盖内；引擎异常时走 fail-closed，读取被阻断而不是放行明文。
详见 [`skills/presidio-pii/SKILL.md`](skills/presidio-pii/SKILL.md) 第五节。

与透明拦截方案（`preset.json` 钩子）的关系：旧方案想在 **LLM 请求侧**改写 prompt/响应，
dsh 0.2.x 的 LLM 请求深度冻结（扩展只读），没有该挂载点。现行方案改在**工具结果侧**
强制脱敏——是运行时强制改写而非 agent 工作流里的显式步骤，不依赖模型自律。

### 部署

> **⚠️ 重要**：`$DSH_HOME/.agent-presets/<id>/` 目录机制在 dsh 0.2.x **已废弃**——官方技能文档
> `editing-cordis-compositions` 明确「Nothing reads that directory any more」。把目录拷进去
> **不会**出现在 preset 菜单。唯一正路是 bundle 声明行（下述步骤 1-2）。

1. 用 bundle 安装 preset（本目录 `bundle/` 下双件套：`package.json` + `cordis.patch.yml`，
   plugins 对齐 **当前 dsh 版本**的 `preset-standard` 权威定义）：
   - **方式 A（推荐）**：在 dsh 会话内用 `plugin_manager` 工具，
     `action: install_bundle`，`target` 指向本 `bundle/` 目录绝对路径。
   - **方式 B**：把 `bundle/cordis.patch.yml` 的内容追加到 **home 层**
     `$DSH_HOME/cordis.patch.yml`（对所有 profile 生效）。
     **不要在 profile 层再插一份**：home 层 + profile 层同时 `insert` 同 id 行会触发
     `Duplicate agent preset`，同样表现为「加载失败」。本机当前唯一权威声明就在 home 层。
2. **验证（需先重启 DSH）**：
   - 清单漂移：`node tools/verify_preset_plugins.mjs`（仓库根目录）逐项校验 preset 的
     每条子插件在**当前 dsh 版本**可 `require.resolve`，防止 dsh 升级后旧子路径残留。
   - 组合层：`dsh --profile web --dump-config` 输出应**恰好一行** `preset-presidio-pii`，
     且不含 `tool-subagent-list-agents` / `modelSelectionSettings`（0.2.2-rc.1 起已移除/改名）。
   - GUI：重启后新建会话，Agent Preset 选择器应出现「PII 防护模式」且**不带「加载失败」徽标**。
3. `$DSH_HOME/.agent-presets/presidio-pii/` 旧目录可删——官方迁移指引明确
   「Install it, verify the row, then delete the legacy directory」。仓库内保留本目录作为权威源。

> **⚠️ 必须重启 DSH（GUI）**：dsh 0.2.x **没有 patch 热加载**。`patchReload: "live"` 只存在于
> **web** profile 的 `package.json`，desktop profile 没有该字段；asar 全量检索中 `patchReload`
> 零命中（它是 profile 声明字段，不是代码字符串）。改完 patch 必须重启 Electron 应用，
> 只刷新浏览器无效。

已在 dsh 0.2.2-rc.1 上实测（2026-11-10 修复「加载失败」后）：
`node tools/verify_preset_plugins.mjs` 全绿；`dsh --profile web --dump-config` exit 0、
`preset-presidio-pii` 恰好一行（23 个插件行 + persona）。
0.2.1-rc.5 -> 0.2.2-rc.1 升级时 `@deepseek-ai/dsh-tool-subagent-control/list-agents`
子路径导出被删除（功能并入主包），旧清单残留会让 registry 激活时子插件导入失败，
preset 被标记 `broken`，GUI 显示「加载失败」；`modelSelectionSettings` 同期改为
`modelSelection` / `modelDiscovery`。升级 dsh 后必须重跑上述校验。

### 配置

数据目录默认 `$DSH_HOME/data/presidio-pii/`，可用 bundle `config.dataDir`、
`PII_GUARD_DATA_DIR` 或 `PII_GUARD_REPO` 覆盖。配置来源优先级：
**环境变量 > preset.json > 内置默认值**。

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `PII_DSH_DB_PATH` | `<数据目录>/sessions.db` | 映射库位置 |
| `PII_DSH_LOG_PATH` | `<数据目录>/hook_log.jsonl` | 流程日志；`0` 关闭 |
| `PII_DSH_WHITELIST` | 无 | 白名单文件（每行一个关键词，`#` 注释） |
| `PII_DSH_CUSTOM_RULES` | 无 | 自定义规则文件，分号分隔（**仅 `.json` 正则模板**） |
| `PII_DSH_RULES_RELOAD` | `1` | 规则热更新检查间隔（秒）；`0` 关闭 |
| `PII_DSH_PRESET` | 无 | 覆盖 `preset.json` 路径 |

## preset.json（数据目录配置源）

`preset.json` 不再是钩子契约入口——Python 钩子（`entrypoint` / `hooks` / `hook.py`）
已随 `presidio_pii/` 一并删除。但它的 `config` 与 `entity_types` 仍是**活配置**，
由 `node_pii/hooks.mjs` 直接读取：

- `config.db_path` / `config.whitelist_path` / `config.custom_rules_path`
- `config.rules_reload_interval`
- `entity_types`（设置页会写它）

`_hooks_notice` 字段保留为历史说明，不再有运行时含义。

## 识别实体

`ID_NUMBER`(身份证,含校验位)、`PHONE_NUMBER`、`EMAIL_ADDRESS`、`CREDIT_CODE`(统一社会信用代码)、`BANK_CARD`(Luhn 通过 0.80 / 未通过降级 0.45 保留)、`PASSPORT`(护照)、`LICENSE_PLATE`(车牌)、`IP_ADDRESS`/`MAC_ADDRESS`、`PERSON`(中文人名)、`LOCATION`(县级行政区)、`ORGANIZATION`、`JOB_TITLE`。另含扩展字段 7 类（`AGE`、`BIRTH_DATE`、`GENDER`、`ETHNICITY`、`EDUCATION`、`IM_ACCOUNT`、`EMPLOYEE_ID`），由内置规则库 `rule_libraries/extended-fields.json` 提供。

## 白名单

命中白名单的区域不脱敏；与白名单重叠的实体一并跳过（白名单写 `合肥市数据资源局` 时，
其中的 `合肥市` 也不会被单独脱敏）。

```bash
# 环境变量指向白名单文件
export PII_DSH_WHITELIST=/path/to/whitelist.txt
```

文件格式：

```
# 每行一个关键词
国家数据局
智数科技
合肥市数据资源局
```

## 自定义识别规则

内置实体覆盖不到的业务标识符（工号、会员号、订单号、内部编号等）可通过规则文件扩展，无需改引擎源码。DSH agent 可直接按模板生成规则文件并注入 `custom_rules_path` 或环境变量 `PII_DSH_CUSTOM_RULES`。

### 接入开关（三层等价）

| 层 | 写法 |
| --- |---|
| preset.json | `"config": { "custom_rules_path": "rules.json" }` |
| 环境变量 | `export PII_DSH_CUSTOM_RULES=/path/rules.json` |
| Node API | `loadCustomRules(path)` / `engine.reloadCustomRules()`（`node_pii/custom_rules.mjs`） |

多个文件用分号 `;` 分隔。

> **⚠️ 只支持 JSON 规则**：Python 代码规则（`.py` 提供 `analyze()`）在 Node 引擎下无法
> 等价执行。`.py` 路径会被识别、跳过并打印 `[custom_rules]` 告警——若规则文件里只有
> `.py` 条目，等于没有自定义规则。

### 正则模板（JSON）

```json
[
  {
    "name": "employee_id",
    "entity_type": "EMPLOYEE_ID",
    "pattern": "工号[:：\\s]*([A-Z]\\d{6})",
    "score": 0.9,
    "priority": 3,
    "context_hint": ["工号", "编号"],
    "negative_hint": ["示例", "如"]
  }
]
```

| 字段 | 必填 | 说明 |
|------|------|------|
| `name` | 是 | 规则名，唯一 |
| `entity_type` | 是 | 产出实体类型，决定占位符形态 `⟦PII:EMPLOYEE_ID:0001⟧` |
| `pattern` | 是 | 正则；含捕获组时实体取组 1（`工号: A123456` 只脱敏号码） |
| `score` | 否 | 置信分，默认 0.80 |
| `priority` | 否 | 0-99 整数，默认 99；仅等长重叠时比大小，数字越小越优先 |
| `context_hint` | 否 | 匹配点前方 20 字符内需含任一提示词才生效（压误报） |
| `negative_hint` | 否 | 前方 20 字符内含任一词则跳过（排除示例/演示文本） |
| `validator` | 否 | `"模块路径:函数名"`，接收整段匹配文本，返回 false 丢弃；相对路径按规则文件所在目录解析 |

非法正则的规则跳过并写 stderr（`[custom_rules]` 前缀）。环境变量 / preset 注入统一走
宽松模式：单个规则失败不阻断引擎初始化。

### 与引擎的协作

自定义规则与内置识别器走同一通道，自动获得：

- **白名单豁免**：命中白名单的自定义实体同样跳过
- **冲突仲裁**：与内置实体重叠时按长度 > 优先级 > 起点裁决；`priority` 只影响等长重叠。
  内置优先级见 `engine.PRIO`（`ID_NUMBER=0` … `MAC_ADDRESS=12`），自定义类型默认 99。
  想让自定义实体在同一 span 上胜过内置类型，把 `priority` 调得比它更小
- **还原映射**：新 `entity_type` 自动进入会话映射库，还原链路无需额外配置

注意：自定义规则在**原文**上匹配（不经过全角/插值归一化）。若需要容忍全角变体，在 pattern 中自行兼容，如 `[０-９\d]`。

### 规则热更新

引擎按规则文件的签名（mtime + size）检测变更，默认每秒最多检查一次；文件改动后
下一次识别自动生效，无需重启 DSH。

- 检查间隔：preset 的 `rules_reload_interval` 或环境变量 `PII_DSH_RULES_RELOAD`（秒）
- 关闭自动检查：设为 `0`（仍可显式重载）
- 加载失败（文件被删、JSON 损坏、规则全部非法）：保留上一份可用规则并写 stderr，
  避免运行中静默变成「不脱敏」

### agent 生成规则的最小工作流

1. 确认内置实体确实覆盖不了（先用 `read_redacted` 读样本，看产出的占位符类型）
2. 按上面的 JSON 模板写规则，`entity_type` 用业务语义命名（大写下划线）
3. 用带正反例的样本验证：正例应产出 `⟦PII:<TYPE>:0001⟧`，反例（示例文本、近似串）应保持原文
4. 注入 `PII_DSH_CUSTOM_RULES` 或写入 preset.json 的 `custom_rules_path`，多轮对话回归一遍还原；改完规则文件后热更新自动生效
5. 规则文件纳入版本管理；含业务敏感示例的先脱敏再提交

## 安全注意

- 映射库含明文 PII，数据目录与 `.pii_presidio_store/` 均在 `.gitignore` 中，勿提交、勿同步
- 会话结束后可调用 `SessionRegistry.delete_session(sid)` 清除映射
- 自定义规则只从 `PII_DSH_CUSTOM_RULES` / `custom_rules_path` 指向的 JSON 文件加载，
  规则文件应与配置一样受访问控制保护，勿指向不可信来源
