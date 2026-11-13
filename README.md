# multica-sync

把本地 AI 编码会话（Claude Code / ZCode / 任意 markdown）同步到 Multica issue，
以**纯记录评论**形式呈现——内置三重防护，绝不误触发 agent：

1. 自动创建的 issue 不分配 assignee、不添加订阅者
2. 向已有 issue 发布前检查：assignee 是 agent / 存在 agent 订阅者 → 拒绝并给出处理命令
3. 会话内容中的 `@提及` 用零宽字符打断，不形成 mention

## 安装

```bash
npm i -g multica-sync   # 或免安装直接 npx multica-sync
multica-sync init       # 为检测到的工具装 skill（Claude Code / ZCode / Cursor）
```

## 使用

```bash
# 在项目目录里，把最近一次会话同步上去（先预览再发布）
multica-sync push --dry-run
multica-sync push

# 常用参数
multica-sync push --summary-only          # 只发摘要
multica-sync push --no-tool-results       # 不带工具输出（默认带：成功截断300字符，失败保留2000字符）
multica-sync push --tool-result-chars 500 # 调整成功结果的截断长度
multica-sync push --issue <id>            # 发到指定 issue
multica-sync push --file <md|jsonl>       # 同步任意文件（jsonl 自动嗅探格式）
multica-sync push --tool claude|zcode     # 显式指定会话来源

multica-sync status                       # 当前目录关联状态
multica-sync link <issue-id>              # 手动关联 / unlink 解除
```

同一项目目录重复 push 自动续用同一 issue；超过 6000 字符的会话自动转为
"摘要评论 + 完整 transcript 附件"。工具调用默认附带输出结果（成功截断、失败保留全文），交接排障时最有用。

## 各工具形态

| 工具 | 入口 | 说明 |
|---|---|---|
| Claude Code | `/multica-sync` skill（~/.claude/skills/） | 自动读当前会话 jsonl |
| ZCode | skill（~/.agents/skills/） | 自动读最近 rollout 会话 |
| Cursor | 全局规则（~/.cursor/rules/） | 先存 markdown 再 `--file` 上传 |
| 终端 | 直接 `multica-sync` | 同上 |

## 前置条件

- `multica` CLI 已登录（`~/.multica/config.json` 存在）
- Node ≥ 18（零依赖）

## 会话接手（handoff，实测可用）

同步上去的会话是 agent 的现成交接材料。想让 Multica 的 agent 接着干：

```bash
multica issue assign <issue-id> <agent名>     # 立即触发，agent 读到全部评论(含同步的会话)
multica issue comment add <issue-id> --content "接上文，继续把 XX 改完"
```

注意：assign/mention 即触发（消耗额度）；长会话若走了附件形式，评论里写明"读附件完整会话"。
不触发是默认状态，主动 assign 就是解除——同一机制的两面。

## 注意

- 同步是单向的（本地 → Multica）；队友的回复用 `multica issue get <id>` 查看
- 评论会出现在 issue 时间线（markdown 渲染），不是原生 agent run 的流式聊天 UI
