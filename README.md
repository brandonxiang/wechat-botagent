# wechat-botagent

把**个人微信 Bot** 的私聊文本转给本机 Pi，并在同一聊天中回复。项目参考 `seatalk-botagent` 的本地 CLI、扫码授权、会话续接和命令交互；微信接入使用 [腾讯 OpenClaw 微信插件](https://github.com/Tencent/openclaw-weixin)（`@tencent-weixin/openclaw-weixin` 2.4.10）公开实现中的 iLink 接口，不依赖 OpenClaw 运行时。

这是个人微信接入，不是企业微信（WeCom）、公众号或群机器人 Webhook。当前只支持一个已扫码账号的私聊文本；不支持群聊、媒体、卡片或后台服务管理。

## 快速开始

需要 macOS 或 Linux、Node.js 22.13+、pnpm（版本见 `package.json` 的 `packageManager`），以及已配置可用模型的 Pi CLI。不再需要 Go 或 Make。

```sh
cd ~/github/wechat-botagent
pnpm install --frozen-lockfile
pnpm start init
pnpm start check-config
pnpm start run
```

从 Go 版迁移时，先停止旧进程，再执行 `pnpm install --frozen-lockfile`、`pnpm start check-config` 和 `pnpm start run`。原有配置、授权、轮询游标和 Pi 会话可直接沿用，无需重新扫码；不要让 Go 版和 Node.js 版同时读取同一个 Bot。Go 版源码仍可在 Git 提交 `dfdd30e` 查看。

1. `init` 会在终端显示二维码和微信返回的扫码链接（若本次有 HTTPS 链接）。用手机微信扫码，或在浏览器打开链接后按页面提示操作。如微信要求，回到终端输入手机显示的数字验证码。保持同一个 `init` 进程运行，直到授权成功。
2. `run` 启动后，在已绑定的 Bot 私聊里发送 `/status`。收到状态后再发一条普通问句，验证 Pi 能生成回复。按 `Ctrl-C` 停止。
3. `/help` 查看命令；`/new` 开始新的 Pi 会话，不删除旧会话。正常重启会续接当前会话。

首次可用 `pnpm start init --model provider/model` 选模型，用 `--workspace "$HOME/work/project"` 设工作目录，或用 `--pi /path/to/pi` 指定可执行文件。未指定模型时使用 Pi 自身的默认配置。默认工作目录是 `~/.wechat-botagent/workspace`。

### 仅显示扫码链接

```sh
pnpm start init --qr-link
```

这与腾讯的 `npx -y @tencent-weixin/openclaw-weixin-cli@latest install` 使用同一套微信 iLink 扫码入口，但该命令安装的是 **OpenClaw** 通道插件。本项目直接向微信请求链接，不需要安装 OpenClaw。链接是临时登录凭据，请勿转发；若微信本次未提供网页链接，可去掉 `--qr-link`，使用终端二维码。

## 本机数据和权限

- `~/.wechat-botagent/config.json` 保存微信凭据和设置。只处理**扫码账号**发来的用户消息，忽略群聊和其他发送者。不要共享二维码、配置或会话文件。
- 每个 Bot/扫码账号组合的轮询游标、最近消息 ID 摘要及 Pi 会话保存在 `~/.wechat-botagent/accounts/`。Pi 会话可能包含消息和回复；文本也会发送给在 Pi 中配置的模型服务商。
- 默认不开放 Pi 工具，并关闭扩展、MCP、技能、模板和项目上下文文件。要允许文件读取，可在本地配置中设置 `"read_tools": true` 后重启；只启用 `read,grep,find,ls`，不开放 shell 或写入。**工作目录不是沙箱**：启用读取后，Pi 仍可能访问当前系统用户有权访问的其他文件，不要在不接受此风险的环境中启用。
- 同一配置目录只应运行一个 `init` 或 `run`。令牌过期时停止服务再运行 `init`；如微信报告已绑定但不签发新凭据，需要在微信端先处理旧绑定。

## 当前限制

消息串行处理，长任务会阻塞同一账号的新消息和命令；单次 Pi 调用最长 5 分钟。回复过长会分段，发送失败时记录错误但不自动重发。程序会尽力去重，但在回复与状态落盘之间异常退出时仍可能重复。

## 开发检查

源码仍是 JavaScript。`pnpm typecheck` 使用 TypeScript 的 `checkJs` 和 JSDoc 严格检查 `src/`，不生成构建文件。`pnpm check` 先做类型检查，再运行 Node.js 测试。测试使用模拟服务，不连接真实微信或模型；实际扫码、区域路由和收发仍需用真实账号验收。
