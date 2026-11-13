---
name: multica-sync
description: >-
  Sync the current AI coding session to a Multica issue as an inert comment
  (never triggers agents). Use when the user asks to 同步会话/上传会话/记录到
  Multica, or says multica-sync, "sync to multica", "传到multica".
---

# multica-sync：把当前会话同步到 Multica

把本地会话内容发布为 Multica issue 上的**纯记录评论**。工具自带防误触设计
（不建 agent assignee、检查订阅者、清洗 @mention），可放心使用。

## 何时使用

用户说"同步到 multica / 上传会话 / multica-sync"时。

## 步骤

1. 在**用户当前项目目录**下运行（会话按目录定位）：

```bash
multica-sync push --dry-run   # 先预览
multica-sync push             # 确认后正式发布
```

2. 可选参数：
   - `--summary-only`：只发摘要，不附完整会话
   - `--no-tool-results`：不带工具输出（默认带，交接/排障场景建议保持默认）
   - `--issue <id>`：发到指定 issue（不指定则自动创建 `[sync]` 前缀的新 issue）
   - `--title <t>`：新 issue 的标题
   - `--tool claude|zcode`：会话来源不明确时显式指定
   - `--file <path>`：同步任意 markdown / jsonl 文件

3. 命令输出会给出 issue 链接 ID。同一目录再次 push 会自动续用同一个 issue。

## 安全机制（自动生效）

- 新建的 issue 不分配 assignee、不添加订阅者 → 评论不触发任何 agent
- 向已有 issue 发布前会检查：assignee 是 agent 或存在 agent 订阅者时**拒绝执行**，
  并提示处理命令
- 会话内容中的 `@提及` 会被零宽字符打断，不会形成 mention

## 前置条件

- 已安装 multica CLI 并登录（`~/.multica/config.json` 存在）
- 未安装本工具时：`npx multica-sync` 或 `npm i -g multica-sync`
