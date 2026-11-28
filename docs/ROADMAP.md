# 开发计划备忘

记录已定方向与待办事项，避免决策丢失。

> **2026-11-27 修订**：产品化主线（核心引擎抽包 + CLI/GUI/DSH 三端 + 文档层）
> 见 [PLAN-productization.md](PLAN-productization.md)。本文保留识别层/NER 的
> 纵向路线，与产品化计划并行。

> **⚠️ 2026-11-27 修订（Python 引擎退役）**：本文件中涉及 `presidio_pii/`、CLI 子命令、
> `pyproject.toml` optional 依赖与 `tools/*.py` 评估脚本的内容均已失效——这些能力随提交
> `9df5a8d` 全部删除。NER 路线调研已迁移到 [NER_ENGINE_PLAN.md](NER_ENGINE_PLAN.md)
> （ONNX + 中文 BERT，Node 侧实现），本文保留历史基线数据作为对照。

## 1. 历史基线（v0.1，Python 时代，已归档）

以下数据由已删除的 Python 引擎测得，**仅供对照**，不能用当前的 Node 引擎复现：

- 规则识别 + 可选 jieba 分词（`nr` 人名 / `ns` 地名 / 词边界对齐）
- 白名单：`--whitelist FILE` / `--keep TERM` / 环境变量 `PII_DSH_WHITELIST`
- 合成测试语料：原 `tools/gen_test_corpus.py` + `tools/eval_corpus.py`（已删除）
- 基线指标（12 份合成文档，155 条真值）：

| 类型 | 召回 |
|---|---|
| PERSON / LOCATION / ID / PHONE / EMAIL / CREDIT | 100% |
| ORGANIZATION | 98.8% |
| 公司/单位简称（hard） | 95.8% |

> 注：这些数字含 jieba 词性过滤增益，而 Node 引擎固定走无 jieba 的 fallback 分支，
> 因此当前实现的 ORGANIZATION 召回率**大概率低于**上表。要做基线对比需重建语料评估链路。

## 2. NER 模型分档（待实施）

> 实施路线已改为 Node 侧 ONNX（`onnxruntime-node` / `@huggingface/transformers`），
> 详见 [NER_ENGINE_PLAN.md](NER_ENGINE_PLAN.md)。本节保留档位设计供决策参考。

目标：补足「人名出现在无标点、无引导词的上下文」时的召回缺口。

| 档位 | 代表模型 | 参数 | 体积(int8) | 常驻内存 | 单段延迟 | 定位 |
|---|---|---|---|---|---|---|
| `none` | 规则（无分词） | — | 0 | ~50MB | 0.5–2ms | **默认（当前）** |
| `tiny` | `ckiplab/albert-tiny-chinese-ner` 一类 | ~4M | 5–15MB | ~50MB | 3–10ms | CI / 低配 / 离线 |
| `base` | `bert-base-chinese` 微调 NER | 102M | 100–120MB | ~500MB | 30–80ms | 推荐启用 |

硬件结论：**无需 GPU**。CPU 推理即可。真正成本是 ONNX runtime 依赖与首次模型加载。

### 为什么 tiny 不作为默认

- 域偏移：公开 tiny NER 多在 MSRA/新闻语料训练，政务公文句式泛化差；参数量小，跨域退化快
- 行为不确定性：模型误报不可追溯，规则误报可定位；隐私工具里「结果随模型版本漂移」比慢几毫秒更难处理
- 省下的资源在本场景不是瓶颈（体积 15MB vs 120MB，延迟都是毫秒级）

### tiny 的价值（保留理由）

1. CI 集成测试：不拉 110MB 模型即可验证 NER 管线（下载/加载/滑窗/合并）
2. 低配与内网：8GB 以下内存、无 AVX2、完全离线环境
3. 基线对照：量化「多花 100MB 换多少召回」

## 3. 架构草案（Node 侧）

> 原草案是 Python 包结构（`presidio_pii/ner/*.py` + `pyproject.toml` optional 依赖 +
> CLI `models` 子命令），已随 Python 引擎作废。Node 侧的具体模块设计见
> [NER_ENGINE_PLAN.md](NER_ENGINE_PLAN.md)；下面是抽象层划分，供对照。

```
node_pii/ner/
├── registry.mjs      # 模型清单（随包分发的静态 JSON，不含模型本体）
├── downloader.mjs    # 显式下载 + sha256 校验 + 断点续传
├── runtime.mjs       # ONNX 会话：懒加载、常驻
└── backend.mjs       # detect(text) -> [{start, end, type, score}]
```

- 清单字段：`id / params / size_mb / url / sha256 / license / labels / quality`
- 缓存：`<数据目录>/models/<id>/`，**不自动下载**
- 依赖：`onnxruntime-node` 或 `@huggingface/transformers`（会打破「零 npm 依赖」，
  因此必须是可选、显式启用的路径）
- 合并：NER 结果作为候选与规则结果并集，走现有「长实体优先」裁决；加两道闸——
  置信度阈值（≥0.7）、命中文本不得是词典常用词
- **无 CLI**：Python CLI 已退役，启用方式改为 preset `config` 或环境变量

## 4. 分阶段

| 阶段 | 内容 | 完成标准 |
|---|---|---|
| P0 | 规则（无分词）+ 白名单 | 已完成（Node 引擎） |
| P1 | NER 管线骨架 + tiny 接入（假 backend 先行） | CI 可跑通全链路，默认不启用 |
| P2 | 人工真值集（30–50 句）评估 tiny vs base | 输出增量召回 / 增量误报对比 |
| P3 | base 接入 + 配置项 + 文档 | 默认仍为 none，需显式开启 |

## 5. 决策门槛

用真值集（人工标注 PERSON / LOCATION / ORGANIZATION）跑三套配置：

| 配置 | 关注 |
|---|---|
| 规则（无分词） | 基线 = 当前实现 |
| + tiny | 增量召回 vs 新增误报 |
| + base | 增量召回 vs 新增误报 |

判定：**每多识别一个真名，是否值得多一个误报**。tiny 若为 1:3 而 base 为 1:0.3，tiny 只保留在 CI。

## 6. 风险

- **许可证**：清单中 `license` 必填；CC-BY-NC 类模型不得用于商用
- **模型漂移**：升级模型必须重跑真值集，指标不得回退
- **滑窗边界**：512 token / stride 64，跨段实体需拼接去重，测试必须覆盖「实体跨段」
- **依赖体积**：ONNX runtime + tokenizer 约 30–50MB，仅在启用 NER 时引入
- **零依赖承诺**：引入 npm 依赖会破坏当前「只需 Node 标准库」的安装体验，
  需同时评估离线安装与内网场景
