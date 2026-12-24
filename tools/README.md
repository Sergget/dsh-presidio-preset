# 测试与门禁工具

全部为 Node / PowerShell 实现，不依赖 Python，也不依赖 DSH 即可运行。

## 1. 安装与自检 — `install.ps1` / `verify_install.ps1`

```powershell
# 安装（校验 Node ^24.22.3 || >=26.13.1 + 统一插件包完整性，引导 bundle 安装）
pwsh -NoProfile -File tools/install.ps1 -Repo . -DshHome $env:DSH_HOME
pwsh -NoProfile -File tools/install.ps1 -Repo . -DshHome $env:DSH_HOME -DryRun

# 安装后自检（Node 引擎语法 / 集成测试 / bundle 启用 / 冲突残留 / preset 可解析）
pwsh -NoProfile -File tools/verify_install.ps1 -Repo . -DshHome $env:DSH_HOME
```

## 2. 阶段门禁 — `check_phase1_gates.mjs`

门禁①②③：预设 `plugins` 数组不得出现 `dsh-tool-executor-ptc`；不得出现
`PII_GUARD_FAIL_OPEN=1`；spill 目录占位符形态检查。

```powershell
node tools/check_phase1_gates.mjs   # 通过输出 GATE_PHASE1_DONE，exit 0
```

## 3. 预设插件解析 — `verify_preset_plugins.mjs`

验证 preset 声明里每条子插件在当前 DSH 版本可解析，且无重复 id。

```powershell
node tools/verify_preset_plugins.mjs
```

## 4. 路径漂移检查 — `check_paths.ps1`

扫描仓库源码/配置里是否残留作者机器绝对路径（`E:[/\\]Code`）。命中则逐条列出
`文件:行号` 并 exit 1，无命中打印 PASS 并 exit 0。历史文档（`*.md`）不作为漂移源。

```powershell
pwsh -NoProfile -File tools/check_paths.ps1 -Repo .
```

## 5. guard 单元验证 — `test-pii-guard.mjs`

用 mock redact 验证 guard 的脱敏/透传决策，不依赖 spawn。

```powershell
node tools/test-pii-guard.mjs   # exit 0 = PASS
```

## 5.1 引擎副本一致性 — `check-engine-sync.mjs`

插件必须自包含（装进 `<DSH_HOME>` 后访问不到仓库的 `packages/core/`），
因此 `plugins/dsh-presidio-pii/node_pii/` 是一份真实实现而非薄壳。
本工具校验它与 `packages/core/src/` 逐字节一致：

```powershell
node tools/check-engine-sync.mjs         # ENGINE_SYNC_PASS，exit 0
node tools/check-engine-sync.mjs --fix   # 用 core 覆盖插件副本
```

`hooks.mjs`（路径推断必须按各自布局）与 `index.mjs`（core 公共出口，插件不用）不参与比对。
**改引擎的正确姿势**：只改 `packages/core/src/`，然后 `--fix` 同步到插件。

## 6. 回归测试套件

位于 `tests/node/` 与 `tests/js/`，直接 `node <file>` 运行：

| 文件 | 覆盖面 |
|------|--------|
| `tests/node/engine-equivalence.mjs` | Node 引擎对 57 组 golden 逐字等价 |
| `tests/node/extended-fields.mjs` | 扩展字段（AGE/BIRTH_DATE 等 7 类）parity |
| `tests/node/protocol-smoke.mjs` | stdio `redact`/`restore` 协议烟测 |
| `tests/node/guard-fs-tools.mjs` | 四件套安全文件工具（33 项） |
| `tests/node/preset-runtime-types.mjs` | preset 运行时实体类型与还原 |
| `tests/js/plugin_terms.mjs` | 屏蔽词设置页 UI/API（75 项） |
| `tests/js/plugin_unified.mjs` | 统一插件集成（40 项） |
| `tests/js/plugin_display.mjs` | 显示侧还原（方案 B） |
| `tests/js/plugin_jobs.mjs` | 后台任务 / shell 守卫 |

引擎实现位于 `packages/core/src/`（`@dsh-pii/core`），顶层 `node_pii/` 是转发薄壳。
改引擎时只改 core，再用 `node tools/check-engine-sync.mjs --fix` 同步插件内嵌副本。

`plugin_display.mjs`、`plugin_jobs.mjs` 需要传入 guard 路径，`plugin_terms.mjs` 需要
传入 terms 路径：

```powershell
node tests/js/plugin_terms.mjs   plugins/dsh-presidio-pii/lib/terms.js
node tests/js/plugin_display.mjs plugins/dsh-presidio-pii/lib/guard.js
node tests/js/plugin_jobs.mjs    plugins/dsh-presidio-pii/lib/guard.js
```

## 7. 已退役的工具

以下 Python 工具随 Node 引擎迁移一并删除，不要再作为验收依据：

`release_gate.py`、`standalone_check.py`、`verify_check.py`、`dsh_sim.py`、
`gen_test_corpus.py`、`gen_corpus_v2.py`、`eval_corpus.py`、`build_truthset.py`、
`external_corpus_check.py`、`gen_equivalence_golden.py`、`check_runtime_types.py`、
`finalize-planB.ps1`（wheel 构建链已随 `pyproject.toml` 一并移除）。

历史版本见 `master` 分支与 `docs/archive/`。
