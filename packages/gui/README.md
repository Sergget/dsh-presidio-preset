# @dsh-pii/gui — Windows 桌面脱敏工具

Electron 外壳 + `@dsh-pii/core`。给不写命令行的用户一个「拖进去、点一下」的入口。

## 结构

```
src/
├── main/
│   ├── index.cjs     主进程：窗口、IPC、对话框
│   ├── preload.cjs   最小白名单桥（渲染进程拿不到 fs/electron）
│   └── worker.cjs    批量任务执行体（worker_threads，UI 不冻结）
└── renderer/
    ├── index.html    界面骨架
    ├── style.css     样式
    └── app.mjs       交互逻辑（不含任何识别/解析）
```

> 主进程与 worker **必须是 `.cjs`**（Electron 22 主进程不支持 ESM，原因见
> `LAUNCH-NOTES.md`）；渲染进程的 `app.mjs` 是 ESM。别被「业务逻辑在
> `worker.mjs`」这类旧文档误导——文件早已改名。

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

## ⚠️ Electron 二进制就位，但本环境无法起窗口

二进制已从 npmmirror 镜像下载并安装（`node_modules/electron/dist/electron.exe`，
45.5.0，158,528,093 字节，ZIP 校验通过）。但**窗口仍无法在本环境启动**，实测如下：

| 尝试 | 结果 |
|---|---|
| `electron.exe --version` | ✅ 输出 `v45.5.0` |
| 不加 `--no-sandbox --disable-gpu` 直接跑 | ❌ exit 3，无输出 |
| 最小 ESM 主进程（`--no-sandbox --disable-gpu`） | 打印第一行后卡住，`app.whenReady()` **永不 resolve** |
| 加 `--disable-software-rasterizer` | ❌ **Segmentation fault**（JS 执行前，原生层崩溃） |
| 会话环境 | `SESSIONNAME=Console`，但无真正交互式桌面 |

**根因**：本机是受限执行环境（无交互式桌面会话）。Electron 的 GUI 子系统
无法初始化——`ready` 事件不触发，进一步禁用软件光栅化直接段错误。

**这不是代码缺陷**：业务逻辑全部隔离在 `worker.cjs`，不依赖 Electron，
已由 `tests/gui/worker.mjs` 的 67 项测试独立跑通（脱敏、还原、映射、掩码预览、
只读检测、scan 模式、白名单、批量错误隔离、不支持格式报错）。

要在有桌面的 Windows 上完成验证，执行：

```powershell
# 1. 起窗口
npx electron packages/gui

# 2. 手测：拖入 xlsx → 点一下 → 生成 -redacted
# 3. 确认输出目录选择生效
```

## 打包

```bash
npm --workspace @dsh-pii/gui run dist          # NSIS 安装包（含产物校验）
npm --workspace @dsh-pii/gui run dist:portable # 只出便携版
npm --workspace @dsh-pii/gui run dist:dir      # 只出绿色目录（最快，用于排查）
```

配置在 `electron-builder.yml`。三个必须特别处理的点：

1. **`worker.cjs` 要解包**（`asarUnpack`）——`worker_threads` 无法从 asar 归档内
   加载脚本。主进程已做路径回退：优先 `app.asar.unpacked/…`，开发模式回退原路径。
2. **`@dsh-pii/core` 是 workspace 包**，electron-builder 不跟随 workspace 链接，
   直接打会漏掉 core。`scripts/stage-runtime.mjs` 在打包前把它复制到
   `node_modules/@dsh-pii/core` 与 `vendor/core/`，`pretest` 也会跑一次避免副本过期。
3. **core 在 asar 外再放一份**（`extraResources` → `resources/core`）——实测
   electron-builder 会重解析依赖树，只靠 node_modules 里的副本会被清空
   （曾打出 core 只有 assets、没有 src 的包）。两份互为校验。

打包后自动跑两个检查（`scripts/`）：

- `verify-dist.mjs`：解 asar 核对关键文件、worker 是否解包、是否夹带映射库
- `smoke-dist.mjs`：**用产物里的引擎真跑一次脱敏与 xlsx 解析**——
  文件在 ≠ 能加载，fflate 之类只有真解析时才炸

> ⚠️ 本机已实测：`dist:dir` 与 NSIS 安装包都能产出，`verify + smoke` 全过
> （产物 189 KB，PE + NSIS 标识有效）。**但窗口仍未在干净 Windows 上跑过**
> （本机无交互式桌面，见上方 LAUNCH-NOTES）；portable 目标会自启动自校验，
> 在这个环境下必然失败，不是配置问题。
> 验收清单见 `docs/MANUAL-TEST-CHECKLIST.md` C 组。
>
> CI 里的 `dist` job 会在 windows-latest 上做同样的打包含验证。

## 依赖安装说明（给后续维护者）

Electron 二进制在**受限网络**下很难拿到：

- GitHub 直连：约 6KB/s，且连接被周期性掐断（`server closed abruptly`）
- GitHub 走代理：约 90KB/s，151MB 需 30 分钟+
- **npmmirror 镜像：4.4MB/s，34 秒完成** ← 推荐

```bash
curl -L -o el.zip \
  https://registry.npmmirror.com/-/binary/electron/45.5.0/electron-v45.5.0-win32-x64.zip
unzip -q -o el.zip -d node_modules/electron/dist
echo "electron.exe" > node_modules/electron/path.txt
```

> 踩过的坑：**不要并发跑多个 `curl -C -` 写同一个文件**——会让文件超出应有大小
> 且 ZIP 结构错乱，无法恢复，只能重下。

## 平台

本期仅 Windows（与产品计划 D0 一致）。路径全部经 `node:path`，未使用
PowerShell 专有能力，将来补 Linux 只需加打包配置与测试。