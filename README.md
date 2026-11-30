# wechat-botagent

把**个人微信 Bot** 的私聊文本转给本机 Pi、Claude Code 或 Codex，并在同一聊天中回复。项目参考 `seatalk-botagent` 的本地 CLI、扫码授权、会话续接和命令交互；微信接入使用 [腾讯 OpenClaw 微信插件](https://github.com/Tencent/openclaw-weixin)（`@tencent-weixin/openclaw-weixin` 2.4.10）公开实现中的 iLink 接口，不依赖 OpenClaw 运行时。

这是个人微信接入，不是企业微信（WeCom）、公众号或群机器人 Webhook。当前只支持一个已扫码账号的私聊文本；不支持群聊、媒体、卡片或后台服务管理。

## 快速开始

需要 macOS 或 Linux、Node.js 22.13+，以及一个已登录或配置可用模型的本地 Agent CLI（默认用 Pi；也可[选择 Claude Code 或 Codex](#选择后端)）。npm 包发布后，不必克隆项目或安装 pnpm，直接运行：

```sh
npx -y wechat-botagent@latest
```

首次运行会显示二维码和微信返回的扫码链接（如有）。用手机微信扫码或按链接页面的提示授权；如需验证码，在终端输入手机显示的数字。授权成功后程序自动开始收消息。以后运行同一条命令会直接启动，无需重新扫码。按 `Ctrl-C` 停止。

在微信 Bot 私聊里发送 `/status` 验证连接和后端，再发一条普通问句验证回复。`/help` 查看命令，`/new` 新建会话，`/thread` 查看会话列表，`/thread 1` 切回编号 1 的会话。

### 从源码运行

```sh
cd ~/github/wechat-botagent
pnpm install --frozen-lockfile
pnpm start
```

从 Go 版迁移时，先停止旧进程。原有配置、授权、轮询游标和 Pi 会话可直接沿用，无需重新扫码；不要让两个版本同时读取同一个 Bot。Go 版源码仍可在 Git 提交 `dfdd30e` 查看。

如需单独授权或更改模型，可用 `npx -y wechat-botagent@latest init --model provider/model`（源码版：`pnpm start init --model provider/model`）。`init` 也支持 `--workspace "$HOME/work/project"` 和 `--pi /path/to/pi`。未指定模型时使用 Pi 自身的默认配置；默认工作目录是 `~/.wechat-botagent/workspace`。

### 仅显示扫码链接

```sh
npx -y wechat-botagent@latest --qr-link
```

这与腾讯的 `npx -y @tencent-weixin/openclaw-weixin-cli@latest install` 使用同一套微信 iLink 扫码入口，但该命令安装的是 **OpenClaw** 通道插件。本项目直接向微信请求链接，不需要安装 OpenClaw。链接是临时登录凭据，请勿转发；若微信本次未提供网页链接，可去掉 `--qr-link`，使用终端二维码。

## 选择后端

只需安装并登录所选 CLI，不必同时安装三个。首次扫码时可以在本机指定后端，例如 `pnpm start init --receiver claude --model sonnet` 或 `pnpm start init --receiver codex`（npm 版将 `pnpm start` 换成 `npx -y wechat-botagent@latest`）。`--pi`、`--claude`、`--codex` 可以指定对应 CLI 的路径。

已有微信授权时，停止 Bot，编辑 `~/.wechat-botagent/config.json` 中的 `receiver`，然后重启。不需要重新扫码，也不能从微信远程切换。配置示例（只添加所需字段，不要覆盖账号配置）：

```json
{
  "receiver": "claude",
  "claude_model": "sonnet"
}
```

| `receiver` | 可选模型字段 | 可选 CLI 路径字段 |
| --- | --- | --- |
| `pi`（默认） | `model`，格式为 `provider/model` | `pi_command` |
| `claude` | `claude_model` | `claude_command` |
| `codex` | `codex_model` | `codex_command` |

模型未设置时使用对应 CLI 的默认模型。三个后端各自保留 Thread 和会话历史，换回时可继续；轮询游标和去重记录由同一个微信账号共用。文本和会话内容会发送给所选 CLI 使用的模型服务商。Claude Code 与 Codex 的会话记录还会保存在各自 CLI 的本机数据目录，Bot 只保存会话绑定。

Claude Code 以关闭内置工具、技能和 MCP 的非交互模式运行；Codex 以只读沙箱、禁止审批的模式运行，关闭 shell、网络搜索、插件和 hooks，并不加载用户配置。`read_tools` 只对 Pi 生效。请只使用可信的本机 CLI 和工作区；CLI 可能仍受系统或组织策略影响。真实使用前可先运行 `pnpm start check-config` 确认本地配置。

## 可选：登记项目

在本机 `~/.wechat-botagent/config.json` 中加入以下字段，保留原有微信授权和设置：

```json
{
  "project_roots": ["~/github"],
  "projects": [{"path": "~/work/another-project", "alias": "other"}]
}
```

- `project_roots` 扫描第一层子目录（含指向目录的符号链接），跳过不存在的根目录。`projects` 登记单独的现有目录，可以用 `alias` 覆盖默认目录名。相对路径以配置文件所在目录为基准；同一实际目录只列一次，同名项目会加数字后缀。别名不能包含空白、控制字符或路径分隔符，也不能用纯数字、`.`、`..` 或 `--default`。
- 在微信私聊发送 `/project-list`，按名称查看项目及编号（不显示本机绝对路径）。发送 `/new other` 或 `/new 2`，在对应项目开启新会话。新增或修改项目无需重启；列表变化后编号可能变化，建议用项目名或先重新查看列表。
- 工作区随会话保存，重启后继续使用。`/new` 在当前工作区新开会话；`/new --default` 回到默认工作区并新开会话。如果当前项目已移除或项目配置有误，项目会话不会继续调用当前后端，可切换到其他有效项目或返回默认工作区。登记项目不会改变工具权限。

## 在私聊中切换会话

`/new` 会保留旧会话并创建一个新 Thread。发送 `/thread` 可查看本账号的 Thread 编号、工作区和当前选中项；发送 `/thread <编号>` 可继续当前后端的已有会话，不创建新会话。编号和选中项在重启后保留。这是在同一个微信私聊里切换会话上下文，不会新建微信聊天。

发送 `/thread rename 登录问题排查` 可给当前 Thread 改名。名称可含空格，但必须为单行，最多 60 个字符。名称会显示在 `/thread` 列表中，重启后保留；编号和会话记录不变，仍按编号切换。

升级时，原先选中的会话自动作为 Thread 1；升级前已被 `/new` 替换的会话不会自动加入列表。项目从配置移除后，其 Thread 仍会列出，但重新登记该项目之前不会在该工作区调用后端。

## 本机数据和权限

- `~/.wechat-botagent/config.json` 保存微信凭据和设置。只处理**扫码账号**发来的用户消息，忽略群聊和其他发送者。不要共享二维码、配置或会话文件。
- 每个 Bot/扫码账号组合的轮询游标、最近消息 ID 摘要和会话状态保存在 `~/.wechat-botagent/accounts/`。本机会话可能包含消息和回复。
- 默认不开放 Pi 工具，并关闭扩展、MCP、技能、模板和项目上下文文件。要允许文件读取，可在本地配置中设置 `"read_tools": true` 后重启；只启用 `read,grep,find,ls`，不开放 shell 或写入。**工作目录不是沙箱**：启用读取后，Pi 仍可能访问当前系统用户有权访问的其他文件，不要在不接受此风险的环境中启用。
- 同一配置目录只应运行一个实例。令牌过期时停止服务再运行 `init`；如微信报告已绑定但不签发新凭据，需要在微信端先处理旧绑定。

## 当前限制

消息串行处理，长任务会阻塞同一账号的新消息和命令；单次后端调用最长 5 分钟。回复过长会分段，发送失败时记录错误但不自动重发。程序会尽力去重，但在回复与状态落盘之间异常退出时仍可能重复。

## 常见问题

如果微信 `/status` 正常，但普通消息触发「Pi 模型授权刷新失败」，请在本机重新登录 Pi 当前使用的模型服务商。例如使用 OpenAI Codex 时：`pi auth login openai-codex`。这是 Pi 的模型授权问题，不需要重新扫码绑定微信。

## 开发检查

源码仍是 JavaScript。`pnpm typecheck` 使用 TypeScript 的 `checkJs` 和 JSDoc 严格检查 `src/`，不生成构建文件。`pnpm check` 先做类型检查，再运行 Node.js 测试。测试使用模拟服务，不连接真实微信或模型；实际扫码、区域路由和收发仍需用真实账号验收。
