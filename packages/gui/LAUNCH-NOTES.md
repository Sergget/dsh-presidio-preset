# Electron 在本机的启动问题（诊断记录）

## 结论先行

**本机无法启动 Electron 窗口，是环境不兼容，不是代码问题。**

已排除：代码缺陷、二进制损坏、参数缺失、硬件加速。
剩余嫌疑：Windows 11 IoT LTSC + 第三方软件（搜狗输入法 / 微信）的进程注入。

## 精确的崩溃位置

用分级探针拿到了确凿证据——崩溃发生在 `app.whenReady()` 等待期间：

```
[T1 探针日志]
已导入                      ← 写出来了
已禁用硬件加速               ← 写出来了
已追加 switch                ← 写出来了
（没有"ready ✓"）            ← app.whenReady() 永不 resolve，进程段错误
```

**JS 代码执行正常，崩在 Electron 初始化 Chromium 主循环时。**
任何 JS 层的 `disableHardwareAcceleration()` / `appendSwitch()` 都来不及生效。

## 完整测试矩阵（每种重复 3 次）

| 命令 | 结果 |
|---|---|
| `electron --version` | exit `0x80000003`（沙箱失败） |
| `electron --no-sandbox --version` | ✅ `v45.5.0` |
| `--no-sandbox` + 应用 | exit `0xC0000005` ×3 |
| `+ --disable-gpu` | exit `0xC0000005` ×3 |
| `+ --disable-gpu-compositing` | exit `0xC0000005` ×3 |
| `+ --disable-gpu-sandbox --in-process-gpu` | exit `0xC0000005` ×3 |
| `+ --disable-software-rasterizer` | exit `0xC0000005` ×3（**曾有一次存活，复测证明是偶发**） |
| `--single-process` | exit `0xC0000005` |
| `--no-zygote` | exit `0xC0000005` |
| `--use-angle=swiftshader` | exit `0xC0000005` |

> ⚠️ 注意「曾有一次存活」：6 参数组合在早期测试中成功过 1 次（进程存活 12 秒），
> 但随后重复 5 次变成 4 崩 1 活，最终 3/3 全崩。**这是不稳定竞态，不能作为"找到了
> 可用配置"的依据。** 记录在此以免后人重蹈覆辙。

`--version` 能跑而启动应用就崩，本身就说明：Chromium 命令行解析没问题，
崩在图形/窗口子系统初始化。

## 本机环境特征

| 项 | 值 |
|---|---|
| 系统 | Windows 11 IoT 企业版 LTSC（build 26100） |
| 显示适配器 | GameViewer Virtual Display Adapter（**已禁用**）、NVIDIA GTX 960 |
| 常驻注入类进程 | SogouCloud、SogouImeBroker、SOGOUSmartAssistant ×2 |
| | WeChatAppEx ×7 |

禁用虚拟显示器后**仍然崩溃**，所以它不是主因（虽然多个候选之一）。

## 如果要继续排查

按性价比排序：

1. **退出搜狗输入法**后重试（`SogouImeBroker` 是 DLL 注入主力）
2. **退出微信**后重试（7 个 WeChatAppEx 进程）
3. 换一台干净机器验证
4. 在虚拟机里跑（Windows Sandbox 最简单）

若在干净机器上能起窗口，即可确认是本机软件冲突。

## 对项目的影响

**GUI 的业务逻辑不受影响**，它在 `src/main/worker.mjs` 中，不依赖 Electron：

- `tests/gui/worker.mjs` 的 28 项测试直接驱动 `worker_threads` 验证了脱敏、还原、
  映射、掩码预览、只读检测、批量错误隔离
- 缺失的只是窗口渲染层的验证

## `npm start` 的参数

`packages/gui/package.json` 里保留了：

```json
"start": "electron --no-sandbox --disable-gpu ... .",
"start:plain": "electron ."
```

这些参数在本机**无效**（仍崩），保留是因为在正常环境不需要它们，
而在某些受限环境（无沙箱权限）去掉 `--no-sandbox` 反而起不来。
建议按环境二选一，不要默认全加——它们会禁用 GPU 加速。
