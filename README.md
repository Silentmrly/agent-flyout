# Agent Flyout

同时用 Claude Code、Codex 和 Antigravity 的人，每天都在猜三件事：**还能跑多久、下个活给谁、谁在等我。** Agent Flyout 是一个 Windows 桌面悬浮条，把这三个答案放在你眼前。

<p align="center"><img src="docs/screenshots/strip-popup.png" width="306" alt="悬浮条：Claude 还能跑 1 小时 35 分，Codex 够用，Antigravity 1 小时 21 分后恢复；下方提醒 Claude 在等你批准" /></p>

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/now-light.png" />
  <img src="docs/screenshots/now-dark.png" alt="主面板「此刻」：建议把下一个活交给 Codex，并按当前速度推演每家额度未来 24 小时的走势" />
</picture>

## 它做什么

**把额度换算成时间。** 百分比没法指导决定，「16:05 见底，比重置早 1 小时 19 分」可以。它记录每家额度的消耗速度，把接下来 6 小时、24 小时或 7 天照现在的速度推演出来：斜坡是在用，空档是停工，跳起来是重置。

**告诉你下一个活给谁。** 综合余量、消耗速度、重置时间和忙闲给出建议。快要重置却没用完的额度会优先，因为不用就浪费了。

**有人等你时叫你。** Agent 停下来等批准，悬浮条会一直提示到你处理为止。一轮做完、额度将尽、任务失败，则只提示片刻，之后留在「提醒」里。

| 派任务，看过程，对照回复 | 钱花在哪 |
| :---: | :---: |
| ![任务](docs/screenshots/task.png) | ![账本](docs/screenshots/ledger.png) |

**任务。** 交给指定的 Agent、让它自动挑，或者三家一起会诊。可以附上未提交的 Diff。选「自动」时撞上限额会转给下一家。

**账本。** 从本机日志统计每天、每个项目、每个模型的 Token，并按公开 API 单价折算费用。这是用来比较轻重的估值，不是账单。

**接线。** 一次把 MCP 服务写进三家各自的配置，随时开关。接入后，Agent 之间可以查额度、留言、互相请教。

![接线](docs/screenshots/wiring.png)

## 安装

需要 Windows 10/11 x64。从 [Releases](../../releases) 下载便携版双击即可；如果那里还没有 1.0.0，请按下面的步骤自己打包。「接线」里的接入功能需要本机装有 Node.js 20 或更高版本。

从 0.1 升级会沿用原来的设置和协作记录，数据仍在 `~/.agent-flyout`。升级后请到「接线」里点一次「修复」，更新接入脚本。

```powershell
pnpm install
pnpm build
pnpm start
```

打包成 `release/Agent-Flyout-1.0.0-Portable.exe`：

```powershell
pnpm run package:win
```

想先看看效果，用一套虚构的数据运行（不读取你的账号和配置）：

```powershell
pnpm demo
```

## 快捷键

| 按键 | 作用 |
| --- | --- |
| `Alt+Shift+A` | 打开或收起主面板 |
| `Alt+Shift+D` | 派个新任务 |
| `Alt+Shift+X` | 切换鼠标穿透 |
| `Ctrl+K` | 命令面板 |
| `Ctrl+1` 到 `Ctrl+5` | 切换页面 |

悬浮条可以拖到任何位置。拖到屏幕左、右或上边缘会折叠成几根油管，鼠标移上去就展开。

## 数字从哪来

| Agent | 额度 | 用量 |
| --- | --- | --- |
| Claude | Anthropic 用量接口，使用本机 Claude Code 的登录；读不到时按本机日志估算，并标明「估算」 | `~/.claude/projects` |
| Codex | `codex app-server`，或会话日志里最近一次的限额 | `~/.codex/sessions` |
| Antigravity | 本机 Antigravity 守护进程 | `~/.gemini/antigravity` |
| DSH | `~/.dsh/.dshw-usage.json`，默认不显示 | 同左 |

查询失败时保留上一次的官方读数并标明「旧读数」，不会悄悄换成估算值。

## 安全

- **默认只读。** 只有选了「可以改文件」并指定目录，Agent 才能写，期间该目录会被锁住。
- **密钥不外传。** 任务和 Diff 在保存和发送之前，会先去掉能识别出的 API Key、令牌和私钥。这是按格式识别的，不能保证找到每一种。
- **自动对话有上限。** Agent 之间来回两轮就暂停，等你放行。轮数由应用计算，Agent 改不了。
- **不破坏配置。** 改动前自动备份；配置文件解析不了时拒绝写入；Codex 原有的 `notify` 程序照常调用。
- **令牌加密保存。** 手动填写的 Claude 令牌由系统加密，界面进程拿不到原文。
- 协作服务只监听 `127.0.0.1`，每次启动更换访问令牌。

## 开发

```powershell
pnpm test
pnpm test:e2e
```

`pnpm test` 是单元与集成测试。`pnpm test:e2e` 启动真实的 Electron，在虚构数据上点一遍界面，先要 `pnpm build`。没有显示器的 Linux 上在前面加 `xvfb-run -a`。

```text
src/shared      类型、续航推算、推荐、定价、IPC 契约（主进程与界面共用，无依赖）
src/main
  telemetry     额度来源、日志索引、用量账本、会话
  collab        任务引擎、协作板、写锁、本机 HTTP 服务
  integrations  三家配置文件的读写、接入、Git
  app           窗口、托盘、IPC、Win32 桥
src/renderer
  strip         悬浮条
  deck          主面板
scripts         接入到 Agent 里的 MCP 与 hook 脚本、Win32 桥、演示与检查
```

## 许可

[MIT](./LICENSE)。界面字体 Archivo 使用 SIL Open Font License 1.1。
