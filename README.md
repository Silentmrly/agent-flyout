# Agent Flyout

> Windows 10/11 桌面悬浮 AI 配额监控胶囊 & 跨端 MCP 协作工作台  
> Lightweight Windows floating HUD for **Claude**, **Codex (OpenAI)**, **Antigravity**, and **DSH (DeepSeek)** — real-time dual-ring quota telemetry, cross-agent MCP blackboard, lossless config management, and developer productivity tools.

![Windows 10/11](https://img.shields.io/badge/Platform-Windows%2010%2F11%20x64-0078d4?style=flat-square)
![Electron](https://img.shields.io/badge/Electron-35-47848f?style=flat-square)
![React](https://img.shields.io/badge/React-19-61dafb?style=flat-square)
![Zero Native Addons](https://img.shields.io/badge/Native%20C%2B%2B%20Addons-Zero-10a37f?style=flat-square)
![License](https://img.shields.io/badge/License-MIT-blue?style=flat-square)

---

## 界面预览 Preview

<p align="center">
  <img src="docs/screenshots/capsule.png" alt="Floating Capsule with Dual Quota Rings" />
</p>

| 浅色主面板 (Light Flyout) | 深色主面板 (Dark Flyout) | 设置与开关面板 (Settings) |
| :---: | :---: | :---: |
| <img src="docs/screenshots/flyout-light.png" width="260" alt="Light Flyout" /> | <img src="docs/screenshots/flyout-dark.png" width="260" alt="Dark Flyout" /> | <img src="docs/screenshots/settings-light.png" width="260" alt="Settings Drawer" /> |

---

## 核心特性 Features

### 1. 悬浮胶囊与双同心环监控
- **双环配额视图**：外环展示 `5h` 短周期限额，内环展示 `7天/周` 限额；若某端仅存在单类窗口（如 Codex 仅周额度或 DSH 仅余额），自动回退为单环显示。
- **四端品牌图标与余额直显**：内置 Claude / Codex / Antigravity / DeepSeek (DSH) 矢量图标，DSH 胶囊直接展示剩余人民币余额。
- **平滑无边框桌面渲染**：采用 Electron `transparent: true` 配合 Win32 `WS_POPUP`（`0x94000000`）实现 8-bit 逐像素 Alpha 抗锯齿圆角；支持左键拖拽、**靠边自动贴边收起开关**、全屏应用/游戏自动隐身、以及 **鼠标穿透模式 (`Alt+Shift+X`)**。

### 2. 四端无侵入配额采集
- **Claude**：支持配置只读 OAuth Token 实时拉取 `5h / 7d` 官方利用率，或自动扫描 `~/.claude/projects/*.jsonl` 结合自定义预算阈值做本地加权测算。
- **Codex (OpenAI)**：通过 `codex app-server --stdio` JSON-RPC 实时读取账户与速率窗口，异常或未运行 CLI 时平滑回退 `~/.codex/sessions` 本地记录。
- **Antigravity**：自动发现 `~/.gemini/antigravity/daemon/hub_*.json` 实时获取多模型池（Gemini / Claude & GPT 的 5h 与 7天桶）及活跃会话列表，支持一键前置跳转对应 IDE 窗口。
- **DSH (DeepSeek)**：读取 `~/.dsh/.dshw-usage.json` 监控实时账户余额与消费上限告警。

### 3. 跨 Agent 协作黑板与按需唤醒（协作室）
- **标准 MCP Server (`scripts/mcp-server.mjs`)**：内置本地 HTTP + Stdio MCP Server（兼容 `2025-03-26` 与 `2024-11-05` 协议握手），向 Claude / Codex / Antigravity 统一暴露协作工具：
  - `quota_read_summary`
  - `board_read_messages` / `board_post_message` / `board_share_context`
  - `board_acquire_write_lock` / `board_release_write_lock`
- **三重安全防线**：
  - **默认只读参谋**：未勾选「允许改代码」时仅以只读计划/审查模式唤醒；勾选只对下一条消息生效，发送后自动恢复只读。写权限只能由你在面板中授予，Agent 通过 MCP 发出的消息一律只读。
  - **目录写互斥锁**：同工作区同一时间仅允许一个 Agent 持有写锁（10 分钟 TTL 防死锁，支持面板一键强制解锁）。
  - **密钥自动脱敏 + 2 轮熔断 + 一键急停**：发送前自动剥离 API Key / Token，自动对话超过 2 轮自动熔断等待人工放行（轮次由 Hub 按会话链在服务端计数，Agent 无法自行重置）。

- **提醒节奏**：额度低于 15% 时每轮下探只提醒一次（回升到 20% 以上才会再次提醒）；「本轮完成」提示 12 秒后自动消失，不会挡住随后的低额度提醒。
- **省电采集**：会话日志按增量读取，只解析新追加的行；官方额度接口与 Codex app-server 至少间隔 60 秒才调用一次，失败时保留上一次的官方数字。

### 4. 三端无损配置托管与 MCP 统一开关
- **一键安全挂载与无损还原**：挂载前自动生成原配置 SHA-256 备份，并在 Codex `config.toml` 中链式保留原有 `notify` 钩子；随时可一键 100% 还原。
- **MCP 统一开关面板**：集中查看、一键启停 Claude / Codex / Antigravity 的 MCP 服务；停用时无损暂存参数与环境变量，重新开启即刻恢复，并支持「一处录入、三端 TOML/JSON 自动同步」。

### 5. 开发者生产力工具集
- **快捷启动与 Prompt 库**：按最近工作区一键启动 Claude / Codex / Antigravity，管理常用 Prompt 模板；「放入协作室」只把模板填进协作室输入框，确认 @目标 后再发送，不会直接唤醒 Agent。
- **Git 变更速览**：查看分支、未提交改动统计（`diff --stat`）与文件列表，一键打包 Git Diff（含已暂存改动与新增文件清单）送交指定 Agent 审查；没有改动时不会唤醒 Agent，中文文件名正常显示。
- **代理与网络健康度**：读取 Windows 系统代理状态并实测 Anthropic / OpenAI / Google TLS 握手延迟。
- **灵活定制**：浅色 / 深色 / 跟随系统三态主题、`0.7x–1.8x` 界面缩放、4 个 Agent 独立显示开关以及模块化页签排序。

---

## 下载与使用 Quick Start

### 方式一：直接下载便携版 `.exe`（推荐）
1. 前往本仓库 [Releases](../../releases) 页面下载 `Agent-Flyout-0.1.0-Portable.exe`。
2. 无需安装 Node.js 或任何运行时，双击即可启动并驻留系统托盘。

> **提示**：如果你是从源码自行构建了 `release/win-unpacked/` 免解压目录版，请勿将 `win-unpacked/Agent Flyout.exe` 单独复制到桌面（它需要同级 `icudtl.dat` 与 `resources/`）；桌面使用请直接放单文件 `Portable.exe` 或右键创建快捷方式。

### 方式二：从源码运行与打包

**环境要求**：Windows 10/11 (x64)、Node.js >= 20、pnpm >= 9（无需任何 C++ / Rust / Python 编译工具链）。

```powershell
# 1. 安装依赖
pnpm install

# 2. 运行全部单元测试（Vitest）与类型检查
pnpm test
pnpm typecheck

# 3. 构建主进程与渲染进程并直接运行
pnpm build
pnpm start

# 4. 或静默重启桌面悬浮窗（自动结束旧开发进程）
wscript.exe launch-silent.vbs

# 5. 打包生成 release/Agent-Flyout-0.1.0-Portable.exe 与 release/win-unpacked/
pnpm run package:win
```

---

## 全局快捷键 Shortcuts

| 快捷键 | 功能 |
| :--- | :--- |
| `Alt + Shift + A` | 展开 / 收起主面板 |
| `Alt + Shift + X` | 开启 / 关闭鼠标穿透模式 |
| 胶囊左键单击 / 拖拽 | 单击（位移 `< 3px`）展开面板；拖拽移动或靠边停靠 |
| 胶囊 / 托盘右键 | 快捷菜单（刷新额度、鼠标穿透、图钉常开、贴边开关、退出） |
| 面板页签上 `← / →`、`Home / End` | 切换页签（焦点跟随） |

---

## 项目结构 Structure

```text
agent-flyout/
├── build/                      # 应用图标资源 (icon.ico)
├── docs/screenshots/           # 文档展示截图
├── scripts/
│   ├── win32-bridge.ps1        # 常驻 Win32 桥接守护脚本 (WS_POPUP / 全屏检测 / 窗口前置)
│   ├── mcp-server.mjs          # 标准 Stdio MCP Server
│   ├── hook-relay.mjs          # Codex / Claude Hook 状态中继
│   ├── gen-icon.ps1            # 256x256 RGBA 图标生成脚本
│   └── e2e-electron-check.mjs  # Electron 无头自检与抗锯齿边缘验证脚本
├── src/
│   ├── main/                   # Electron 主进程（采集器、SQLite/JSON 存储、MCP Hub、窗口管理）
│   ├── renderer/               # React 19 + Vite UI（胶囊、主面板、设置抽屉与 6 大模块）
│   └── shared/                 # 共享类型、定价换算、双环算法、脱敏器与窗口几何计算
└── tests/                      # Vitest 单元测试与 E2E 测试套件
```

---

## 许可 License

[MIT](./LICENSE)
