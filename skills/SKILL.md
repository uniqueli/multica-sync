---
name: multica-sync
description: >-
  Sync the current AI coding session or a local chat log to a Multica issue as
  an inert comment (never triggers agents). Use when the user asks to
  同步会话/上传会话/记录到 Multica, or says multica-sync, "sync to multica",
  "传到multica".
---

# multica-sync：把本地会话/聊天记录同步到 Multica

把本地会话发布为 Multica issue 上的**纯记录评论**。工具自带防误触，同步不会触发任何 agent：
不向 agent 认领或有 agent 订阅的 issue 发布，新建的 issue 不分配人，正文里的提及
（`@名字`、`[@名字](mention://…)` 链接）都会被打断。

## 何时使用

用户说"同步到 multica / 上传会话 / 记录到 multica / 传到multica"时。

## 步骤

**1. 确认工具可用。** 运行 `multica-sync version`，输出须为 v1.0.0 或更高。命令找不到时：知道装在哪就用
那个绝对路径代替下文的 `multica-sync`；没装就 `npm i -g multica-sync`，或把下文的 `multica-sync` 换成
`npx multica-sync@latest`。版本更低时先升级再继续，旧版本会静默忽略不认识的参数。

**2. 预览。** 在用户当前项目目录下运行。用户指定了 issue 就把 `--issue` 一起带上，让预览和正式发布指向同一个目标：

```bash
multica-sync push --issue <issue-id> --dry-run                       # 用户指定了 issue
multica-sync push --title <一句话主题> --dry-run                       # 没指定：发到当前目录已绑定的 issue，没绑定就用这个标题新建
multica-sync push --file ./chat记录.md --issue <issue-id> --dry-run    # 同步本地聊天记录文件：.md 原样发，.jsonl 自动识别 claude / zcode 格式
```

预览给出内容的开头和结尾。核对三处，前两处不过就别发布：

- **选的是不是当前会话。** 有 `已按环境变量 … 选中当前会话` 一行就是。没有这一行时（比如你是被派来代做同步的
  子 agent，工具会提示环境变量指向的是子 agent 会话），运行 `multica-sync sessions` 列出候选（会话 id、工具、
  最后修改时间、首句预览）；当前目录没有结果就加 `--all` 全盘扫描。首句预览为空只说明会话被截断，不代表不相关。
  对最像的一两个加 `--session <id>` 重新预览，确认预览里看得到本次对话的内容：开头的 `- 首个请求:` 一行，
  或结尾你刚执行过的命令和输出。看得到就继续；都对不上时把候选里最像的那一条和预览头部给用户看，由用户确认
  是哪个会话，或请用户给一个会话文件用 `--file` 同步。不要自己猜
- **发到哪里。** `🔀 dry-run:` 一行写的是 `将评论到 issue …` 时，下一行必须是 `安全检查通过`，出现 `会被拒绝`
  就按"工具拒绝发布时"处理；写的是 `将创建新 issue` 时没有这两行，属正常
- **内容全不全。** 出现 `- 覆盖范围:` 一行，说明 ZCode 只保留了会话的最近一段，只能同步这部分（这时 `首个请求`
  多半是空的，`轮次` 里可能是 0 次提问，都属正常）。照常发布，发布后把这一行告诉用户。会话还在进行时这个范围
  会随新消息前移，确认预览后尽快发布

预览或发布报 `未找到会话`，而刚才还预览过同一个会话：这是 ZCode 正在重写会话文件，`sessions` 里这时也可能
看不到它。稍等后原样重试，仍不行就告诉用户稍后再试，不要因此改用别的会话或文件。

**3. 正式发布。** 把预览给用户看，用户同意后去掉 `--dry-run`、其余参数原样保留再跑一遍。
预览里写的是 `将创建新 issue` 时加 `--yes`，你执行命令的环境没有终端，不加会被拒绝：

```bash
multica-sync push --session <id> --issue <issue-id>    # 预览是"将评论到 issue …"
multica-sync push --title <一句话主题> --yes            # 预览是"将创建新 issue"：保留预览时的参数，再加 --yes
```

发布后把输出里的 issue id 告诉用户。发布成功后当前目录会自动绑定这个 issue，之后在同一目录同步免带 `--issue`；
`multica-sync status` 查看绑定，`unlink` 解除，`link <issue-id>` 改为绑定到指定的 issue。
要把同步交给子 agent 代做时，先 `echo $ZCODE_SESSION_ID` 取得当前会话 id，让它用 `--session <id>` 指定。

**4. 在 Multica agent run 内。** 只在 Multica agent run 里适用：预览里 `🔀 dry-run:` 那一行写明“在 Multica agent run 内”
时才看这一步，否则跳过。这时工具会自动把评论回复到本次 run 的触发评论下，目标 issue 二选一：人力认领且没有 agent
订阅的 issue，按上面的步骤发；本次 run 自己正在处理的 agent issue，用户明确要求记录到这里才加 `--own-run`，
issue 上有别的 agent 时工具会拒绝。

## 工具拒绝发布时

拒绝是为了不触发 agent。不要绕过，按表里处理：

| 输出里的原因 | 处理 |
|---|---|
| assignee 是 agent 或 squad | 换一个 issue，或让用户先 `multica issue assign <id> --to <用户名字>` |
| 有 agent 订阅者 | 先向用户确认意图 |
| `--own-run` 开头 | 不在该 issue 的 run 内，或 issue 上还有别的 agent：换目标 |
| 将新建 issue 并发布 | 缺 `--yes`：先把预览给用户确认，再加上 |

## 其他参数

`--latest` 多候选时取最新的一个 · `--summary-only` 只发摘要 · `--no-tool-results` 不带工具输出（默认带）·
`--tool-result-chars N` 工具输出截断长度（默认 300）· `--inline` 强制全文内联 · `--title` `--project` 新建 issue 的
标题（自动加 `[sync]` 前缀）和归属项目 · `--tool auto|claude|zcode` 限定会话来源（`push` 和 `sessions` 都可用）。
6000 字符以内内联发布，更长走"摘要 + 附件"，附件失败自动降级为内联全文。

## 前置条件

`multica` CLI 已登录（`~/.multica/config.json` 存在），工具优先使用 `$MULTICA_CLI_PATH`。
