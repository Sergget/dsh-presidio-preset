# PII 防护模式 — 测试集与核对指南

本文档用于验证 PII 脱敏/还原链路是否正常，确保在源码仓库测试环境下不硬编码任何本机绝对路径。

## 一、Node 引擎与统一插件回归测试

在源仓库根目录执行以下命令（全部使用相对路径与 `import.meta.url` 自动定位）：

```powershell
node tests/node/engine-equivalence.mjs
node tests/node/extended-fields.mjs
node tests/node/guard-fs-tools.mjs
node tests/node/preset-runtime-types.mjs
node tests/node/protocol-smoke.mjs
node tests/js/plugin_unified.mjs
node tests/js/plugin_terms.mjs plugins/dsh-presidio-pii/lib/terms.js
node tests/js/plugin_display.mjs plugins/dsh-presidio-pii/lib/guard.js
node tests/js/plugin_jobs.mjs plugins/dsh-presidio-pii/lib/guard.js
```

## 二、阶段门禁

```powershell
node tools/check_phase1_gates.mjs
pwsh -NoProfile -File tools/verify_install.ps1 -Repo . -DshHome $env:DSH_HOME
```

## 三、红线

1. `*-redacted/`、`*.mapping.csv`、`.pii_presidio_store/`、`testdata_v2/truth.json` 含明文或真值，禁止提交、外传或贴入对话上下文。
2. 三项判定（无明文泄漏、还原逐字节一致、占位符清零）任一不通过时，禁止宣称链路就绪。
3. Python 引擎（`presidio_pii/`、`tools/*.py`）已退役，不要再用 `pytest`、`python tools/verify_check.py` 之类命令作为验收依据。
