# multica-sync

把本地 AI 编码会话（Claude Code / ZCode / Cursor / 任意 markdown / jsonl）同步到 Multica issue，
以**纯记录评论**形式呈现，同步不会触发任何 agent：

1. 向已有 issue 发布前检查 assignee 和订阅者：assignee 是 agent / squad，或挂着 agent 订阅者 → 拒绝，
   并列出走得通的做法（见"被拒绝时"）；查不到订阅者时同样拒绝。`--dry-run` 指向已有 issue 时会做同样的检查并把结果写进预览
2. 新建的 issue 不分配 assignee；非交互环境新建前必须带 `--yes`，发布失败自动把新 issue 置为 cancelled
3. 会话内容里的提及都会被打断，不形成 mention：`@名字`，以及会话里抄来的 `[@名字](mention://…)` 链接
   （平台按链接目标识别提及，所以链接目标不会原样发出去）
4. 参数严格解析：未知参数、拼错的 flag 直接报错，不会被静默忽略后照常发布
5. 发布前给疑似密钥打码：已知前缀的令牌（Multica、OpenAI、GitHub 等）、私钥块、名字像密钥而值像随机串的赋值，
   输出里会说明打了几处。会话里常有 env 输出和配置文件，工具输出哪怕截断也足以带出一个令牌

## 安装

```bash
npm i -g multica-sync   # 或免安装直接 npx multica-sync
multica-sync init       # 为检测到的工具装 skill（Claude Code / ZCode / Cursor）
```

前置：`multica` CLI 已登录（`~/.multica/config.json` 存在）。脚本优先使用 `$MULTICA_CLI_PATH`
（daemon 在 agent run 里会注入），其次用 PATH 里的 `multica`。Node ≥ 18，零依赖。

## 使用

```bash
# 在项目目录里：先看有哪些会话（id + 首句预览），再预览、核对、发布
multica-sync sessions
multica-sync push --session <id> --dry-run     # 核对预览里的"首个请求"；目标是已有 issue 时还会给出安全检查结果
multica-sync push --session <id>               # 同一命令去掉 --dry-run

multica-sync push --file ./chat.md --dry-run   # 同步本地聊天记录（.md 原样；.jsonl 自动识别 claude / zcode / cursor）
multica-sync push --file ./chat.md --yes       # 当前目录没绑定 issue 时会新建，非交互环境需 --yes
multica-sync push --title <标题> --new --yes   # 这次新建一个 issue 发布，不看当前目录绑定的 issue

multica-sync status                           # 当前目录关联状态
multica-sync link <issue-id>                  # 手动关联 / unlink 解除
```

同一目录重复 push 会续用同一个 issue；超过 6000 字符自动转为"摘要评论 + 完整会话附件"，
附件失败自动降级为内联全文。

push 常用参数：`--latest`（多候选时取最新）、`--issue`、`--new`（这次新建一个 issue 发布）、`--title`、`--project`、
`--summary-only`、`--no-tool-results`（默认带工具输出：成功的截断到 300 字符，失败的保留 2000 字符）、
`--tool-result-chars N`、`--inline`（强制全文内联）、`--tool auto|claude|zcode`。完整说明：`multica-sync help push`。

## 被拒绝时

目标 issue 上有 agent 时工具不会发布。输出里除了原因，还有"可以这样做"——带完整参数的命令，是这次的参数换了个目标，
原样就能跑：

1. **换一个目标**（不会触发 agent）：发到另一个人认领、没有 agent 订阅的 issue，或者用 `--new` 新建一个 issue 专门存这份记录
2. **一定要发到这个 issue**：先做完列出的命令（把 assignee 换成人、取消 agent 的订阅），再从预览开始原样重跑。
   这会改变别人的自动化，动之前先和相关的人确认

两点容易踩的：

- agent 被指派或在 issue 上跑过之后会一直是订阅者，所以只把 assignee 换成人还会被拦，取消订阅之后才会放行
- 如果你其实是想让 agent 接着这段会话干活，那是另一件事：先按第 1 种把会话发出去，再主动指派，见"会话接手"

取消订阅的命令用 `--user-id <uuid>`（精确匹配），agent 的名字跟在行尾的注释里。

## 各工具形态

| 工具 | 入口 | 说明 |
|---|---|---|
| Claude Code | `/multica-sync` skill（~/.claude/skills/） | 自动读当前会话 jsonl |
| ZCode | skill（~/.agents/skills/） | 自动读 rollout 会话 |
| Cursor | 全局规则（~/.cursor/rules/） | 自动读 agent 对话记录（工具调用有，工具输出没有） |
| 终端 | 直接 `multica-sync` | 同上 |

## 在 Multica agent run 内记录

Multica 的 agent run 里带有 `MULTICA_TASK_ID`，或者（桌面版实测）只有 `MULTICA_TASK_ENV_FILE`——工具两者都认。此时：

- 评论触发的 run 只能回复到触发评论下，工具会按本次 run 的记录自动带上 `--parent`，不用自己找评论 id
- 目标 issue 是人力认领且没有 agent 订阅的：照常发布
- 目标是本次 run 自己正在处理的 agent issue：加 `--own-run`。它只放行"本次 run 的 agent 是这个 issue 上
  唯一的 agent"——assignee 是别的 agent、挂着别的 agent 订阅者、issue 或 run 属于 squad，都会拒绝。
  被拒绝时只列出换目标的做法：issue 上的人和订阅不由 run 里的 agent 去改
- 不写目录绑定：agent run 的工作目录是每个任务一份的临时目录，绑定它没有意义

```bash
multica-sync push --issue <本次 run 的 issue-id> --own-run
```

## 会话接手（handoff）

同步上去的会话是 agent 的现成交接材料。想让 Multica 的 agent 接着干：

```bash
multica issue assign <issue-id> --to <agent名>                             # 立即触发，agent 读到全部评论（含同步的会话）
multica issue comment add <issue-id> --content "接上文，继续把 XX 改完"     # 已有 agent 认领时
```

注意：assign / mention 即触发（消耗额度）；长会话若走了附件形式，评论里写明"读附件完整会话"。
不触发是默认状态，主动 assign 就是解除——同一机制的两面。

## 1.1.0 的变化

- Cursor 的 agent 对话可以直接同步了。Cursor 把它们保存在本机（`~/.cursor/projects/<项目>/agent-transcripts/`），
  工具按当前目录找到，每次提问（带时间）、回复、每一次工具调用的名称和参数都在，工具的输出不在（Cursor 不保存）。
  当前对话是哪一份：有 `CURSOR_CONVERSATION_ID` 时按它选中（Cursor 3.34.8 的程序代码里，agent 执行命令时会带上这个
  环境变量；这一点没有在 Cursor 里逐一实测，找不到对应记录时工具会提示并退回按候选选择）；没有时取本项目最近更新的对话，
  靠预览核对
- 1.0.1 及以前，Cursor 只能走"让 agent 把对话整理成 markdown 再 `--file` 上传"，发出去的是一份摘要，工具调用全都不在里面；
  把原始记录交给 `--file` 会被当成 Claude Code 的记录，得到一份空文档。现在 `--file` 认得出 Cursor 的记录
- `--tool` 多了 `cursor`；`sessions` 列出当前项目的 Cursor 对话

## 1.0.1 的变化

- 被拒绝时说明原因之外，还列出走得通的做法（见"被拒绝时"）：换一个 issue、用 `--new` 新建一个 issue 专门存，
  以及一定要发到这个 issue 时要先做完的命令。1.0.0 只给一句"先确认队友意图"
- `--new`：这次新建一个 issue 发布，不看当前目录的绑定
- 被拒绝时显示每个 agent 订阅者的名字（按 id 查），取消订阅的命令用 `--user-id`（精确匹配），整行可以直接复制执行。
  1.0.0 只显示一串 id，提示里的 `<agent名>` 无从填起
- agent 认领的 issue：说明只把 assignee 换成人还会被拦（agent 仍是订阅者）。1.0.0 的提示只让换 assignee，
  照做之后会再被拦一次
- 头部的"首个请求"一行也清洗提及：短会话和 `--summary-only` 是把头部原样发出去的，1.0.0 只清洗正文

## 相对 v0.2.0 的变化

修复：

- `push --help`、拼错的 flag 不再被静默吞掉后照常发布（v0.2.0 会真的建 issue 并发评论）
- assignee 检查读真实字段 `assignee_type`（v0.2.0 读的嵌套 `assignee` 对象并不存在，检查从未生效），并拦截 squad
- 订阅者检查读真实字段 `user_type`（v0.2.0 读的 `type` / `kind` 不存在），且查不到订阅者时拒绝发布
- 找 Claude 会话时的目录名编码与 Claude Code 一致（所有非字母数字字符都编码成 `-`），路径里带句点的目录
  （比如 Multica agent 的工作目录）现在能找到了；`sessions --all` 真正全盘扫描
- 提示里的处理命令改为 CLI 0.14.0 的语法（`issue assign --to`、`issue subscriber remove --user`）
- 链接式提及 `[@名字](mention://agent/<id>)` 也会被打断。旧版只处理 `@名字`，会话里从 Multica 抄来的
  `mention://` 链接会原样发出去，平台按链接目标识别提及

新增：

- `sessions` 子命令、`--parent`（run 内自动）、`--yes` 确认、发布失败撤销新 issue、附件失败降级内联、
  `--project`、`--inline`、优先使用 `$MULTICA_CLI_PATH`、`--own-run`（见上）
- `--dry-run` 指向已有 issue 时顺带做安全检查，拒绝原因在预览里就能看到
- 在 ZCode / Claude Code 里按环境变量（`ZCODE_SESSION_ID` / `CLAUDE_SESSION_ID`）自动选中当前会话，
  `sessions` 列表里标出 `← 当前会话`；环境变量指定的会话找不到时直接报错，不会换成别的会话
- `--dry-run` 的预览同时给出内容的开头和结尾（结尾是最近的命令和输出，用来确认选中的是当前会话）
- 发布前给疑似密钥打码（见开头第 5 条）
- 在 Multica agent run 内，没有 `MULTICA_TASK_ID` 时从 `MULTICA_TASK_ENV_FILE` 取任务 id（桌面版的 run 里只有后者），
  `--own-run` 和自动 `--parent` 开箱可用
- ZCode 渲染按消息窗口归并（见"注意"），窗口里的每条用户提问都保留，跟在系统提醒后面的正文也保留；
  会话中途压缩过上下文时，压缩前后的消息按时间顺序排列，系统生成的摘要单独成节，不再被当成用户提问

目录绑定仍是 `~/.multica-sync/links.json`，v0.2.0 的绑定升级后直接沿用。

## 注意

- 同步是单向的（本地 → Multica）；队友的回复用 `multica issue comment list <id>` 查看
- 评论会出现在 issue 时间线（markdown 渲染），不是原生 agent run 的流式聊天 UI
- Cursor 只保存 agent 对话的记录（`~/.cursor/projects/<项目>/agent-transcripts/`）：每次提问、回复、工具调用的名称和参数都在，
  工具的输出不在。Cursor 的普通聊天和 Tab 不落盘，读不到；这时可以让 Cursor 把对话整理成 markdown，用 `--file` 上传。
  实测的是 Cursor 3.34.8；别的版本如果记录换了位置，`multica-sync sessions --tool cursor` 会列不出来
- ZCode 的 rollout 文件只保留会话**最近一段**模型请求（约 64 条消息），长会话只能同步到这部分，评论头部的
  `覆盖范围` 一行会写明范围；文件变大后 ZCode 会重写它，期间可能短暂报 `未找到会话`，稍后重试即可。
  完整对话在 ZCode 自己的数据库里，本工具不读取它。ZCode 的会话目录也不按项目分，`sessions` 列出的是全部 ZCode 会话
- 会话中途压缩过上下文时（ZCode、Claude Code 都会），压缩前的对话、系统生成的“上下文摘要”、压缩后的对话按时间顺序排列；
  摘要单独成节（`📎 上下文摘要`），不算用户提问。摘要概括了会话文件里已经不在的更早内容，交接时值得先读
- 打码只覆盖把握大的几类形态，不是万能的：不在这些形态里的敏感信息（内网地址、个人数据、没有已知前缀的口令）仍会原样
  发出，发布前请看预览。打码只作用于发布的内容，本地会话记录不变
- 没有会话环境变量时（终端里直接用、或被派来代做同步的子 agent），按候选列表和修改时间选择，多候选时用
  `--session` 或 `--latest` 指定，并用 `--dry-run` 核对是不是要同步的那个会话

## 开发

```bash
npm test
```

测试完全离线：`multica` 调用全部打到假 CLI，HOME 指向临时目录，不会碰真实的 `~/.claude`、`~/.zcode`、`~/.multica-sync`。
