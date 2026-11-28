# @dsh-pii/gui — Windows 桌面脱敏工具

Electron 外壳 + `@dsh-pii/core`。给不写命令行的用户一个「拖进去、点一下」的入口。

## 结构

```
src/
├── main/
│   ├── index.mjs     主进程：窗口、IPC、对话框
│   ├── preload.mjs   最小白名单桥（渲染进程拿不到 fs/electron）
│   └── worker.mjs    批量任务执行体（worker_threads，UI 不冻结）
└── renderer/
    ├── index.html    界面骨架
    ├── style.css     样式
    └── app.mjs       交互逻辑（不含任何识别/解析）
```

## 职责边界（重要）

- **识别与文档解析全在 `@dsh-pii/core`**，GUI 不重复实现。
- **渲染进程只做 UI**：经 preload 暴露的 `window.api` 走 IPC，无 `fs`、无 `child_process`。
- **完整 PII 永不上屏**：worker 下发的预览一律经 `maskForPreview` 掩码
  （`张伟` → `张*`，`13800138000` → `13*******00`）。
- 只读格式（`.pdf` / `.doc` / `.xls`）在界面上标注「仅检测（不回写）」。

## 运行

```bash
# 依赖已随根 workspace 安装
npm install

# 启动（需要 Electron 二进制）
npm --workspace @dsh-pii/gui exec electron .
# 或
npx electron packages/gui
```

## ⚠️ 当前环境限制

**Electron 二进制在本机下载失败**（`install.js` → `fetch failed`），原因与
SheetJS CDN 相同：对外网络受限。因此：

| 能力 | 状态 |
|---|---|
| `worker.mjs`（业务逻辑） | ✅ 已实现并通过 25 项测试 |
| 主进程 / preload / 渲染层（代码） | ✅ 已实现 |
| 启动窗口、真实点击验证 | ❌ 本环境无法验证（缺二进制） |
| electron-builder 打包 | ❌ 同上，且从未来过 |

**可验证的部分已隔离测透**：`tests/gui/worker.mjs` 直接驱动 worker_threads，
覆盖脱敏、还原、映射、掩码预览、只读检测、批量错误隔离、不支持格式报错。

网络可用后，需要补做的验证：

1. `npx electron packages/gui` 能起窗口
2. 拖入 xlsx → 点一下 → 生成 `-redacted`（GUI 手测）
3. 选中输出目录后产物落在该目录（worker 已测，需确认 IPC 传参链路）
4. electron-builder 出绿色版 + NSIS 安装包，在干净 Windows 上双击可用

## 平台

本期仅 Windows（与产品计划 D0 一致）。路径全部经 `node:path`，未使用
PowerShell 专有能力，将来补 Linux 只需加打包配置与测试。