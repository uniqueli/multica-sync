'use strict';
// multica-sync 的离线行为测试。运行：npm test
//
// 每次 multica 调用都打到假的 CLI（只记录调用、按预设回复、绝不联网），HOME 指向临时目录，
// 所以测试不会碰真实的 ~/.claude、~/.zcode、~/.multica-sync。
// 假 CLI 返回的字段结构（assignee_type / user_type / trigger_comment_id …）取自 multica 0.14.0 的真实返回。
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, '..', 'bin', 'multica-sync.js');
const AGENT = 'agent-0001';
const OTHER_AGENT = 'agent-0002';
const MEMBER = 'member-0001';
const T0 = new Date('2026-01-01T00:00:00Z');
const HOUR = 3600 * 1000;

// 假的 multica CLI。调用记录追加到 STUB_LOG（每行一个 JSON），回复与失败由 STUB_STATE 决定：
//   fail:     命中即失败的命令前缀，如 ['issue subscriber list']
//   failWith: { 命令前缀: [须同时出现的 flag] }，如 { 'issue comment add': ['--attachment'] }
//   reply:    { 命令前缀: 返回的 JSON }，没设置的命令返回 {}
const STUB = [
  '#!/usr/bin/env node',
  "'use strict';",
  "const fs = require('fs');",
  'const args = process.argv.slice(2);',
  "const state = JSON.parse(fs.readFileSync(process.env.STUB_STATE, 'utf8'));",
  'const content = {};',
  "args.forEach((a, i) => {",
  "  if (a === '--content-file' || a === '--attachment') { try { content[a.slice(2)] = fs.readFileSync(args[i + 1], 'utf8'); } catch {} }",
  '});',
  "fs.appendFileSync(process.env.STUB_LOG, JSON.stringify({ args, content }) + '\\n');",
  '// 命令键按前缀匹配，issue id 出现在哪个位置都不影响，如 "issue get" 匹配 "issue get ISSUE-1 --output json"',
  "const line = args.join(' ');",
  "const hit = k => line === k || line.startsWith(k + ' ');",
  "const failKey = (state.fail || []).find(hit);",
  'const failWithKey = Object.keys(state.failWith || {}).find(hit);',
  "if (failKey || (failWithKey && state.failWith[failWithKey].every(f => args.includes(f)))) {",
  "  console.error('stub: simulated failure of ' + (failKey || failWithKey));",
  '  process.exit(1);',
  '}',
  "const replyKey = Object.keys(state.reply || {}).filter(hit).sort((a, b) => b.length - a.length)[0];",
  'const reply = replyKey ? state.reply[replyKey] : undefined;',
  "process.stdout.write(reply === undefined ? '{}' : JSON.stringify(reply));",
  '',
].join('\n');

function sandbox(t, cwdSegments = ['project']) {
  // 取真实路径：macOS 的临时目录在 /var 下，那是 /private/var 的符号链接，
  // 子进程里 process.cwd() 拿到的是真实路径，夹具必须和它一致
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'multica-sync-test-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const cwd = path.join(root, ...cwdSegments);
  const bin = path.join(root, 'bin');
  const log = path.join(root, 'calls.jsonl');
  const stateFile = path.join(root, 'stub-state.json');
  for (const d of [home, cwd, bin]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(stateFile, '{}');
  fs.writeFileSync(path.join(bin, 'multica'), STUB, { mode: 0o755 });
  return {
    root, home, cwd,
    state: (s) => fs.writeFileSync(stateFile, JSON.stringify(s)),
    // MULTICA_CLI_PATH 指向假 CLI，所以无论 PATH 里有什么，真实的 multica 都不可能被调用
    run: (args, extraEnv = {}) => spawnSync(process.execPath, [SCRIPT, ...args], {
      cwd, input: '', encoding: 'utf8',
      env: {
        HOME: home,
        PATH: [bin, path.dirname(process.execPath)].join(path.delimiter),
        MULTICA_CLI_PATH: path.join(bin, 'multica'),
        STUB_LOG: log, STUB_STATE: stateFile,
        ...extraEnv,
      },
    }),
    calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : []),
  };
}

const isCall = (c, ...prefix) => prefix.every((p, i) => c.args[i] === p);
const comments = (sb) => sb.calls().filter(c => isCall(c, 'issue', 'comment', 'add'));
const stateDir = (sb) => path.join(sb.home, '.multica-sync');
// 目录绑定：从 v0.2.0 起就是 ~/.multica-sync/links.json，结构没变
const linkOf = (sb) => {
  const f = path.join(stateDir(sb), 'links.json');
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8'))[sb.cwd] : undefined;
};
// 当前目录已经绑定了一个 issue
function bind(sb, issueId) {
  fs.mkdirSync(stateDir(sb), { recursive: true });
  fs.writeFileSync(path.join(stateDir(sb), 'links.json'), JSON.stringify({ [sb.cwd]: { issueId, tool: 'file', updatedAt: '2026-11-17T06:37:07.892Z' } }));
}
// ~/.multica-sync 下任何文件里都不该再出现这个目录（换个文件名也逃不掉）
function stateMentionsCwd(sb) {
  if (!fs.existsSync(stateDir(sb))) return false;
  return fs.readdirSync(stateDir(sb)).some(f => fs.readFileSync(path.join(stateDir(sb), f), 'utf8').includes(sb.cwd));
}
const issueGet = (assignee_type, assignee_id = null) => ({ id: 'ISSUE-1', assignee_type, assignee_id });
const sub = (user_type, user_id) => ({ user_type, user_id });
// 本次测试进程"所在的 Multica run"：一条评论触发的 run，属于 AGENT
const ownRun = { id: 'task-1', agent_id: AGENT, squad_id: null, status: 'running', trigger_comment_id: 'comment-9' };

// 在工作目录里放一个 markdown 文件，返回 push --file 的参数
function pushFile(sb, extra = [], text = '# 记录\n\n今天的改动说明。\n', name = 'note.md') {
  fs.writeFileSync(path.join(sb.cwd, name), text);
  return ['push', '--file', name, ...extra];
}

// Claude Code 把 cwd 里所有非字母数字字符编码成 "-" 作为项目目录名
// （实测与 ~/.claude/projects 下全部真实目录名一致）
const claudeDirFor = (home, cwd) => path.join(home, '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
function claudeSession(home, cwd, id, prompt, mtime) {
  const dir = claudeDirFor(home, cwd);
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, id + '.jsonl');
  fs.writeFileSync(f, [
    JSON.stringify({ type: 'user', cwd, sessionId: id, message: { role: 'user', content: prompt } }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } }),
  ].join('\n') + '\n');
  fs.utimesSync(f, mtime, mtime);
}
// 一个简单的 zcode 会话：一次提问、一轮追问（用下面定义的 zRecord 写成真实的窗口格式）
function zcodeSession(home, id, prompt, mtime, systemBytes = 0) {
  const sys = { role: 'system', content: 's'.repeat(systemBytes) };
  const u = zUser(prompt);
  writeZcode(home, id, [
    zRecord(id, 0, [sys, u], { text: 'done' }),
    zRecord(id, 0, [sys, u, zAssistant('done'), zUser('第二轮')], { text: 'done 2' }),
  ], mtime);
}
// zcode 的 rollout：每行是一次模型请求的快照。messages 是从 messageOffset 起的一段"窗口"
// （tail 是最近 64 条，delta 是新增的几条），messageCount 是当时对话的总条数，response 是这次请求的回复
const zRecord = (id, offset, messages, response = {}, kind = 'tail') => ({
  type: 'model_io', sessionId: id,
  request: { messageOffset: offset, messageCount: offset + messages.length, messagesKind: kind, messages },
  response: { text: '', toolCalls: [], ...response },
});
const zUser = (content) => ({ role: 'user', content });
const zAssistant = (text, toolCalls = []) => ({ role: 'assistant', content: text ? [{ type: 'text', text }] : [], toolCalls });
const zTool = (toolCallId, content) => ({ role: 'tool', toolCallId, content, isError: false });
function writeZcode(home, id, records, mtime) {
  const dir = path.join(home, '.zcode', 'cli', 'rollout');
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, 'model-io-' + id + '.jsonl');
  fs.writeFileSync(f, records.map(r => JSON.stringify(r)).join('\n') + '\n');
  fs.utimesSync(f, mtime, mtime);
}
// Cursor 的 agent 对话记录（实测 Cursor 3.34.8）：~/.cursor/projects/<目录名>/agent-transcripts/<会话id>/<会话id>.jsonl。
// 目录名 = cwd 把非字母数字换成 "-"、连续的压成一个、去掉首尾的（wx-feservice1.0 → wx-feservice1-0）。
// 每行 {"role","message"}：用户输入包在 <timestamp>…</timestamp>\n<user_query>…</user_query> 里，不带 <timestamp> 的
// user 消息是系统注入的上下文；assistant 消息里是 text 块和 tool_use 块，没有工具结果；另有 {"type":"turn_ended"} 标记
const cursorDirFor = (home, cwd) => path.join(home, '.cursor', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, ''));
const cUser = (text, time = 'Wednesday, Dec 9, 2026, 10:38 AM (UTC+8)') => ({ role: 'user', message: { content: [{ type: 'text', text: `<timestamp>${time}</timestamp>\n<user_query>\n${text}\n</user_query>` }] } });
const cInjected = (text) => ({ role: 'user', message: { content: [{ type: 'text', text }] } });
const cText = (text) => ({ role: 'assistant', message: { content: [{ type: 'text', text }] } });
const cTool = (name, input) => ({ role: 'assistant', message: { content: [{ type: 'tool_use', name, input }] } });
const cEnd = { type: 'turn_ended', status: 'success' };
function writeCursor(dir, id, records, mtime) {
  fs.mkdirSync(path.join(dir, id), { recursive: true });
  const f = path.join(dir, id, id + '.jsonl');
  fs.writeFileSync(f, records.map(r => JSON.stringify(r)).join('\n') + '\n');
  fs.utimesSync(f, mtime, mtime);
}
const cursorSession = (sb, id, records, mtime) => writeCursor(path.join(cursorDirFor(sb.home, sb.cwd), 'agent-transcripts'), id, records, mtime);
const NOTICE = '<system-reminder>\n[SYSTEM NOTIFICATION - NOT USER INPUT]\n后台任务结束\n</system-reminder>';
// 把一个会话发到安全的人力 issue 上，返回发出去的 markdown。as 是会话所属的工具（默认 zcode；'cursor' 是 Cursor 的对话记录）
function postedMarkdown(t, records, env = {}, as = 'zcode') {
  const sb = sandbox(t);
  if (as === 'cursor') cursorSession(sb, 'sess_win', records, T0); else writeZcode(sb.home, 'sess_win', records, T0);
  sb.state({ reply: { 'issue get': issueGet('member', MEMBER), 'issue subscriber list': [sub('member', MEMBER)] } });
  const r = sb.run(['push', '--latest', '--issue', 'ISSUE-1'], env);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(comments(sb).length, 1);
  return comments(sb)[0].content['content-file'];
}

// ---------- 安全检查 ----------

test('拒绝向 agent 认领的 issue 发布', (t) => {
  const sb = sandbox(t);
  sb.state({ reply: { 'issue get': issueGet('agent', AGENT), 'issue subscriber list': [sub('member', MEMBER)] } });
  const r = sb.run(pushFile(sb, ['--issue', 'ISSUE-1']));
  assert.notEqual(r.status, 0, r.stdout);
  assert.match(r.stderr, /assignee 是 agent/);
  assert.equal(comments(sb).length, 0);
});

test('拒绝向 squad 认领的 issue 发布', (t) => {
  const sb = sandbox(t);
  sb.state({ reply: { 'issue get': issueGet('squad', 'squad-0001'), 'issue subscriber list': [] } });
  const r = sb.run(pushFile(sb, ['--issue', 'ISSUE-1']));
  assert.notEqual(r.status, 0, r.stdout);
  assert.match(r.stderr, /squad/);
  assert.equal(comments(sb).length, 0);
});

test('拒绝向有 agent 订阅者的 issue 发布', (t) => {
  const sb = sandbox(t);
  sb.state({ reply: { 'issue get': issueGet('member', MEMBER), 'issue subscriber list': [sub('member', MEMBER), sub('agent', AGENT)] } });
  const r = sb.run(pushFile(sb, ['--issue', 'ISSUE-1']));
  assert.notEqual(r.status, 0, r.stdout);
  assert.match(r.stderr, /agent 订阅者/);
  assert.equal(comments(sb).length, 0);
});

test('被 agent 订阅者拦下时显示 agent 的名字，并给出可直接执行的取消订阅命令', (t) => {
  // 订阅者记录里只有 user_id。只给一串 id 的话，人不知道是哪个 agent；--user <名字> 是模糊匹配，
  // 名字里还可能有空格和特殊字符，所以命令用 --user-id（精确匹配），名字跟在后面给人看
  const sb = sandbox(t);
  sb.state({
    reply: {
      'issue get': issueGet('member', MEMBER),
      'issue subscriber list': [sub('member', MEMBER), sub('agent', AGENT), sub('agent', OTHER_AGENT)],
      ['agent get ' + AGENT]: { id: AGENT, name: '牛马' },
      ['agent get ' + OTHER_AGENT]: { id: OTHER_AGENT, name: '小 马`二号' },
    },
  });
  const r = sb.run(pushFile(sb, ['--issue', 'ISSUE-1']));
  assert.notEqual(r.status, 0, r.stdout);
  const [summary, ...rest] = r.stderr.trim().split('\n');
  assert.match(summary, /^✗ 没有发布：issue ISSUE-1 有 agent 订阅者: 牛马、小 马`二号，评论会触发。$/);
  assert.deepEqual(rest.filter(l => l.includes('subscriber remove')), [
    `       multica issue subscriber remove ISSUE-1 --user-id ${AGENT}   # 牛马`,
    `       multica issue subscriber remove ISSUE-1 --user-id ${OTHER_AGENT}   # 小 马\`二号`,
  ]);
  // 只按 id 查订阅者里出现的 agent
  assert.deepEqual(sb.calls().filter(c => isCall(c, 'agent', 'get')).map(c => c.args[2]).sort(), [AGENT, OTHER_AGENT].sort());
  assert.equal(comments(sb).length, 0);
});

test('查不到 agent 名字时显示 id，取消订阅命令照样能用', (t) => {
  const sb = sandbox(t);
  sb.state({ fail: ['agent get'], reply: { 'issue get': issueGet('member', MEMBER), 'issue subscriber list': [sub('agent', AGENT)] } });
  const r = sb.run(pushFile(sb, ['--issue', 'ISSUE-1']));
  assert.notEqual(r.status, 0, r.stdout);
  assert.match(r.stderr, /^✗ 没有发布：issue ISSUE-1 有 agent 订阅者: agent-0001，评论会触发。/);
  assert.ok(r.stderr.includes(`       multica issue subscriber remove ISSUE-1 --user-id ${AGENT}\n`), r.stderr);
  assert.doesNotMatch(r.stderr, /#/);
  assert.equal(comments(sb).length, 0);
});

test('按 id 查到的不是这个 agent 时，不用它返回的名字', (t) => {
  const sb = sandbox(t);
  sb.state({
    reply: { 'issue get': issueGet('member', MEMBER), 'issue subscriber list': [sub('agent', AGENT)], 'agent get': { id: OTHER_AGENT, name: '别的 agent' } },
  });
  const r = sb.run(pushFile(sb, ['--issue', 'ISSUE-1']));
  assert.notEqual(r.status, 0, r.stdout);
  assert.match(r.stderr, /^✗ 没有发布：issue ISSUE-1 有 agent 订阅者: agent-0001，评论会触发。/);
  assert.doesNotMatch(r.stderr, /别的 agent/);
});

// ---------- 被拒绝之后怎么办 ----------

test('被拒绝时列出走得通的做法：换一个目标（含新建 issue），或者先做完几件事再发', (t) => {
  // 只给原因的话，人（和 agent）不知道下一步能做什么。做法里的命令由这次的参数推出来，原样就能跑
  const sb = sandbox(t);
  sb.state({ reply: { 'issue get': issueGet('member', MEMBER), 'issue subscriber list': [sub('agent', AGENT)], 'agent get': { id: AGENT, name: '牛马' } } });
  const r = sb.run(pushFile(sb, ['--issue', 'ISSUE-1']));
  assert.notEqual(r.status, 0, r.stdout);
  assert.equal(r.stderr, [
    '✗ 没有发布：issue ISSUE-1 有 agent 订阅者: 牛马，评论会触发。',
    '',
    '可以这样做：',
    '  1. 换一个目标（都不会触发 agent）：发到一个人认领、没有 agent 订阅的 issue，或者新建一个 issue 专门存：',
    '       multica-sync push --file note.md --issue <issue-id> --dry-run',
    '       multica-sync push --file note.md --new --dry-run',
    '  2. 一定要发到 ISSUE-1：先做完下面这些（会改变别人的自动化，动之前先和相关的人确认），再原样重跑：',
    `       multica issue subscriber remove ISSUE-1 --user-id ${AGENT}   # 牛马`,
    '',
  ].join('\n'));
  assert.equal(comments(sb).length, 0);
});

test('dry-run 的预览里同样列出这些做法', (t) => {
  const sb = sandbox(t);
  zcodeSession(sb.home, 'sess_1', '预览用的会话', T0);
  sb.state({ reply: { 'issue get': issueGet('member', MEMBER), 'issue subscriber list': [sub('agent', AGENT)] } });
  const r = sb.run(['push', '--latest', '--issue', 'ISSUE-1', '--dry-run']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /会被拒绝[^\n]*\n可以这样做：/);
  // 列出的命令一律以 --dry-run 结尾：换过的目标先预览
  assert.match(r.stdout, /       multica-sync push --latest --issue <issue-id> --dry-run\n/);
  assert.match(r.stdout, /       multica-sync push --latest --new --dry-run\n/);
  assert.match(r.stdout, /--- 预览 ---/, '原因和做法之后，内容预览照常给出');
  assert.equal(comments(sb).length, 0);
});

test('被拒绝的是目录绑定的 issue 时，列出的命令照样能直接用', (t) => {
  const sb = sandbox(t);
  bind(sb, 'ISSUE-1');
  sb.state({ reply: { 'issue get': issueGet('member', MEMBER), 'issue subscriber list': [sub('agent', AGENT)] } });
  const r = sb.run(pushFile(sb));
  assert.notEqual(r.status, 0, r.stdout);
  assert.match(r.stderr, /       multica-sync push --file note\.md --issue <issue-id> --dry-run\n       multica-sync push --file note\.md --new --dry-run\n  2\./);
});

test('列出的命令里，带空格或特殊字符的参数加引号', (t) => {
  const sb = sandbox(t);
  sb.state({ reply: { 'issue get': issueGet('member', MEMBER), 'issue subscriber list': [sub('agent', AGENT)] } });
  const r = sb.run(pushFile(sb, ['--issue', 'ISSUE-1', '--title', "fix: 登录 页"]));
  assert.match(r.stderr, /multica-sync push --file note\.md --title 'fix: 登录 页' --new --dry-run\n/);
});

test('assignee 是 agent 时说明只换 assignee 还不够，并把要做的命令都列出来', (t) => {
  // 实测：agent 被指派或在 issue 上跑过之后会一直是订阅者，把 assignee 换成人之后仍然被拦
  const sb = sandbox(t);
  sb.state({ reply: { 'issue get': issueGet('agent', AGENT), 'issue subscriber list': [sub('agent', AGENT), sub('member', MEMBER)], 'agent get': { id: AGENT, name: '牛马' } } });
  const r = sb.run(pushFile(sb, ['--issue', 'ISSUE-1']));
  assert.notEqual(r.status, 0, r.stdout);
  assert.match(r.stderr, /^✗ 没有发布：issue ISSUE-1 的 assignee 是 agent，评论会触发它。只把 assignee 换成人还不够[^\n]*\n/);
  assert.match(r.stderr, new RegExp(`  2\\. 一定要发到 ISSUE-1[^\\n]*\\n       multica issue assign ISSUE-1 --to <你的名字>\\n       multica issue subscriber remove ISSUE-1 --user-id ${AGENT}   # 牛马\\n$`));
});

test('agent 认领但上面已经没有 agent 订阅者时，只需要把 assignee 换成人', (t) => {
  const sb = sandbox(t);
  sb.state({ reply: { 'issue get': issueGet('agent', AGENT), 'issue subscriber list': [] } });
  const r = sb.run(pushFile(sb, ['--issue', 'ISSUE-1']));
  assert.notEqual(r.status, 0, r.stdout);
  assert.match(r.stderr, /assignee 是 agent/);
  assert.doesNotMatch(r.stderr, /还会被拦|subscriber remove/);
  assert.match(r.stderr, /  2\. 一定要发到 ISSUE-1[^\n]*\n       multica issue assign ISSUE-1 --to <你的名字>\n$/);
});

test('squad 认领的 issue 也一样：换 assignee，并取消 agent 的订阅', (t) => {
  const sb = sandbox(t);
  sb.state({ reply: { 'issue get': issueGet('squad', 'squad-0001'), 'issue subscriber list': [sub('agent', AGENT)] } });
  const r = sb.run(pushFile(sb, ['--issue', 'ISSUE-1']));
  assert.notEqual(r.status, 0, r.stdout);
  assert.match(r.stderr, /assignee 是 squad/);
  assert.match(r.stderr, new RegExp(`       multica issue assign ISSUE-1 --to <你的名字>\\n       multica issue subscriber remove ISSUE-1 --user-id ${AGENT}\\n$`));
});

test('--own-run 被拒绝时只给换目标的做法，不替人改 issue 上的人和订阅', (t) => {
  const sb = sandbox(t);
  sb.state({ reply: {
    'issue get': issueGet('agent', AGENT),
    'issue subscriber list': [sub('agent', AGENT), sub('agent', OTHER_AGENT), sub('member', MEMBER)],
    'issue runs': [ownRun],
  } });
  const r = sb.run(pushFile(sb, ['--issue', 'ISSUE-1', '--own-run']), { MULTICA_TASK_ID: 'task-1' });
  assert.notEqual(r.status, 0, r.stdout);
  assert.match(r.stderr, /^✗ 没有发布：issue ISSUE-1 有 agent 订阅者: agent-0002，评论会触发。\n/);
  assert.match(r.stderr, /可以这样做（不会触发 agent）：\n  换一个目标[^\n]*\n {7}multica-sync push --file note\.md --issue <issue-id> --dry-run\n {7}multica-sync push --file note\.md --new --dry-run\n$/);
  // --own-run 只对本次 run 自己的 issue 有效，换目标后不能带着；issue 上的人和订阅不由 run 里的 agent 去改
  assert.doesNotMatch(r.stderr, /--own-run --dry-run|issue assign|subscriber remove/);
});

test('参数用错或读不到 issue 时只给原因，不列做法', (t) => {
  const outside = sandbox(t);
  outside.state({ reply: { 'issue get': issueGet('agent', AGENT), 'issue subscriber list': [sub('agent', AGENT)] } });
  const r1 = outside.run(pushFile(outside, ['--issue', 'ISSUE-1', '--own-run']));
  assert.notEqual(r1.status, 0);
  assert.match(r1.stderr, /MULTICA_TASK_ID/);
  assert.doesNotMatch(r1.stderr, /可以这样做/);

  const unreadable = sandbox(t);
  unreadable.state({ fail: ['issue get'] });
  const r2 = unreadable.run(pushFile(unreadable, ['--issue', 'ISSUE-1']));
  assert.notEqual(r2.status, 0);
  assert.match(r2.stderr, /读取 issue ISSUE-1 失败/);
  assert.doesNotMatch(r2.stderr, /可以这样做/);
});

test('订阅者查询失败时拒绝发布', (t) => {
  const sb = sandbox(t);
  sb.state({ fail: ['issue subscriber list'], reply: { 'issue get': issueGet('member', MEMBER) } });
  const r = sb.run(pushFile(sb, ['--issue', 'ISSUE-1']));
  assert.notEqual(r.status, 0, r.stdout);
  assert.match(r.stderr, /订阅者/);
  assert.equal(comments(sb).length, 0);
});

test('订阅者返回格式无法识别时拒绝发布', (t) => {
  const sb = sandbox(t);
  sb.state({ reply: { 'issue get': issueGet('member', MEMBER), 'issue subscriber list': { unexpected: true } } });
  const r = sb.run(pushFile(sb, ['--issue', 'ISSUE-1']));
  assert.notEqual(r.status, 0, r.stdout);
  assert.match(r.stderr, /订阅者/);
  assert.equal(comments(sb).length, 0);
});

test('向人力认领、无 agent 订阅者的 issue 正常发布', (t) => {
  const sb = sandbox(t);
  sb.state({ reply: { 'issue get': issueGet('member', MEMBER), 'issue subscriber list': [sub('member', MEMBER)] } });
  const r = sb.run(pushFile(sb, ['--issue', 'ISSUE-1']));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(comments(sb).length, 1);
  assert.equal(comments(sb)[0].args[3], 'ISSUE-1');
  // 查 agent 名字只在被拒绝时才需要，正常发布不多调 multica
  assert.equal(sb.calls().filter(c => isCall(c, 'agent', 'get')).length, 0);
});

// ---------- 参数严格解析 ----------

test('push --help 只打印用法，不调用 multica', (t) => {
  const sb = sandbox(t);
  const r = sb.run(pushFile(sb, ['--help']));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /--dry-run/);
  assert.match(r.stdout, /--yes/);
  assert.equal(sb.calls().length, 0);
});

test('拼错的参数直接报错，不调用 multica', (t) => {
  const sb = sandbox(t);
  const r = sb.run(pushFile(sb, ['--issue', 'ISSUE-1', '--dry-runn']));
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /未知参数: --dry-runn/);
  assert.equal(sb.calls().length, 0);
});

test('缺值的参数直接报错，不调用 multica', (t) => {
  const sb = sandbox(t);
  const r = sb.run(pushFile(sb, ['--issue']));
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /--issue 需要一个值/);
  assert.equal(sb.calls().length, 0);
});

test('--tool 取值非法时直接报错', (t) => {
  const sb = sandbox(t);
  const r = sb.run(pushFile(sb, ['--tool', 'windsurf', '--issue', 'ISSUE-1']));
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /--tool/);
  assert.equal(sb.calls().length, 0);
});

test('多余的位置参数直接报错，不会静默忽略', (t) => {
  const sb = sandbox(t);
  zcodeSession(sb.home, 'sess_1', '已有的会话', T0);
  sb.state({ reply: { 'issue get': issueGet('member', MEMBER), 'issue subscriber list': [] } });
  // 忘了写 --file：note.md 被当成位置参数，不能就这样去同步别的会话
  const r = sb.run(['push', 'note.md', '--issue', 'ISSUE-1']);
  assert.notEqual(r.status, 0, r.stdout);
  assert.match(r.stderr, /未知参数: note\.md/);
  assert.equal(comments(sb).length, 0);
});

// ---------- 新建 issue 需确认 ----------

test('非交互环境新建 issue 必须带 --yes', (t) => {
  const sb = sandbox(t);
  const r = sb.run(pushFile(sb));
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /--yes/);
  assert.equal(sb.calls().length, 0);
});

test('dry-run 不调用 multica，也不写目录绑定', (t) => {
  const sb = sandbox(t);
  const r = sb.run(pushFile(sb, ['--dry-run']));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /预览/);
  assert.equal(sb.calls().length, 0);
  assert.equal(fs.existsSync(stateDir(sb)), false);
});

test('dry-run 指向会被拒绝的 issue 时，在预览里说明原因', (t) => {
  const sb = sandbox(t);
  zcodeSession(sb.home, 'sess_1', '预览用的会话', T0);
  sb.state({ reply: { 'issue get': issueGet('agent', AGENT), 'issue subscriber list': [] } });
  const r = sb.run(['push', '--latest', '--issue', 'ISSUE-1', '--dry-run']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /会被拒绝/);
  assert.match(r.stdout, /assignee 是 agent/);
  assert.match(r.stdout, /预览/, '拦截原因要和内容预览一起给出');
  assert.equal(comments(sb).length, 0);
  assert.equal(stateMentionsCwd(sb), false);
});

test('dry-run 指向可以发布的 issue 时，说明安全检查通过', (t) => {
  const sb = sandbox(t);
  zcodeSession(sb.home, 'sess_1', '预览用的会话', T0);
  sb.state({ reply: { 'issue get': issueGet('member', MEMBER), 'issue subscriber list': [sub('member', MEMBER)] } });
  const r = sb.run(['push', '--latest', '--issue', 'ISSUE-1', '--dry-run']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /安全检查通过/);
  assert.equal(comments(sb).length, 0);
});

test('dry-run 时查不到目标 issue，提示原因但不中断预览', (t) => {
  const sb = sandbox(t);
  zcodeSession(sb.home, 'sess_1', '预览用的会话', T0);
  sb.state({ fail: ['issue get'] });
  const r = sb.run(['push', '--latest', '--issue', 'ISSUE-1', '--dry-run']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /读取 issue ISSUE-1 失败/);
  assert.match(r.stdout, /预览/);
});

test('dry-run 的预览同时给出开头和结尾', (t) => {
  // 结尾是最近的内容，agent 靠它确认选中的是当前会话（能看到自己刚执行的命令）
  const sb = sandbox(t);
  const filler = Array.from({ length: 40 }, (_, i) => zAssistant(`中间的第 ${i} 段回复，写得足够长以便超过预览的长度。`.repeat(3)));
  writeZcode(sb.home, 'sess_long', [zRecord('sess_long', 0, [zUser('开头的问题'), ...filler, zUser('结尾的提问')], { text: '最后的回复' })], T0);
  const r = sb.run(['push', '--dry-run']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /结尾的提问/);
  assert.match(r.stdout, /最后的回复/);
  assert.ok(r.stdout.indexOf('结尾的提问') < r.stdout.indexOf('最后的回复'));
});

test('带 --yes 时创建 issue 并发布', (t) => {
  const sb = sandbox(t);
  sb.state({ reply: { 'issue create': { id: 'ISSUE-NEW' } } });
  const r = sb.run(pushFile(sb, ['--yes']));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(comments(sb).length, 1);
  assert.equal(comments(sb)[0].args[3], 'ISSUE-NEW');
});

// ---------- 目录绑定与回滚 ----------

test('发布成功后把目录绑定写进 links.json', (t) => {
  const sb = sandbox(t);
  sb.state({ reply: { 'issue create': { id: 'ISSUE-NEW' } } });
  sb.run(pushFile(sb, ['--yes']));
  assert.equal(linkOf(sb).issueId, 'ISSUE-NEW');
});

test('沿用 v0.2.0 的 links.json 里已有的目录绑定', (t) => {
  const sb = sandbox(t);
  bind(sb, 'ISSUE-OLD');
  sb.state({ reply: { 'issue get': issueGet('member', MEMBER), 'issue subscriber list': [] } });
  const r = sb.run(pushFile(sb));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(sb.calls().some(c => isCall(c, 'issue', 'create')), false);
  assert.equal(comments(sb)[0].args[3], 'ISSUE-OLD');
});

test('--new 不看当前目录的绑定，新建一个 issue 发布', (t) => {
  // 目录绑定着的 issue 交给了 agent 之后，再同步会被拦；--new 让这份记录去一个新的 issue
  const sb = sandbox(t);
  bind(sb, 'ISSUE-OLD');
  sb.state({ reply: { 'issue create': { id: 'ISSUE-NEW' } } });
  const r = sb.run(pushFile(sb, ['--new', '--yes']));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(comments(sb).length, 1);
  assert.equal(comments(sb)[0].args[3], 'ISSUE-NEW');
  assert.equal(sb.calls().some(c => isCall(c, 'issue', 'get')), false, '不去读绑定着的旧 issue');
  // 和其他发布一样：发布成功后当前目录绑定到这次发布的 issue
  assert.equal(linkOf(sb).issueId, 'ISSUE-NEW');
});

test('--new 的预览写明将新建 issue，不读旧 issue，也不动绑定', (t) => {
  const sb = sandbox(t);
  bind(sb, 'ISSUE-OLD');
  const r = sb.run(pushFile(sb, ['--new', '--dry-run']));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /将创建新 issue/);
  assert.equal(sb.calls().length, 0);
  assert.equal(linkOf(sb).issueId, 'ISSUE-OLD');
});

test('--new 没有 --yes 时同样拒绝新建', (t) => {
  const sb = sandbox(t);
  const r = sb.run(pushFile(sb, ['--new']));
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /--yes/);
  assert.equal(sb.calls().length, 0);
});

test('--new 和 --issue、--parent、--own-run 不能同时用', (t) => {
  for (const other of [['--issue', 'ISSUE-1'], ['--parent', 'comment-1'], ['--own-run']]) {
    const sb = sandbox(t);
    const r = sb.run(pushFile(sb, ['--new', '--dry-run', ...other]));
    assert.notEqual(r.status, 0, `${other.join(' ')}: ${r.stdout}`);
    assert.match(r.stderr, /--new 和 --/);
    assert.equal(sb.calls().length, 0);
  }
});

test('在 Multica run 内用 --new 新建 issue 发布：不带 --parent，也不写目录绑定', (t) => {
  // 评论触发的 run 里，触发评论属于原来的 issue，新 issue 上不能回复到它下面
  const sb = sandbox(t);
  sb.state({ reply: { 'issue create': { id: 'ISSUE-NEW' }, 'issue runs': [] } });
  const r = sb.run(pushFile(sb, ['--new', '--yes']), { MULTICA_TASK_ID: 'task-1' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(comments(sb)[0].args[3], 'ISSUE-NEW');
  assert.equal(comments(sb)[0].args.includes('--parent'), false);
  assert.equal(stateMentionsCwd(sb), false);
});

test('新建 issue 后发布失败：取消该 issue，且不留目录绑定', (t) => {
  const sb = sandbox(t);
  sb.state({ fail: ['issue comment add'], reply: { 'issue create': { id: 'ISSUE-NEW' } } });
  const r = sb.run(pushFile(sb, ['--yes']));
  assert.notEqual(r.status, 0);
  assert.equal(sb.calls().some(c => isCall(c, 'issue', 'status', 'ISSUE-NEW') && c.args[3] === 'cancelled'), true);
  assert.equal(stateMentionsCwd(sb), false, '发布失败后目录不应绑到一个已取消的 issue');
});

test('向已有 issue 发布失败时不取消 issue', (t) => {
  const sb = sandbox(t);
  sb.state({ fail: ['issue comment add'], reply: { 'issue get': issueGet('member', MEMBER), 'issue subscriber list': [] } });
  const r = sb.run(pushFile(sb, ['--issue', 'ISSUE-1']));
  assert.notEqual(r.status, 0);
  assert.equal(sb.calls().some(c => isCall(c, 'issue', 'status')), false);
});

// ---------- 发布通道 ----------

test('超过 6000 字符走摘要加附件', (t) => {
  const sb = sandbox(t);
  sb.state({ reply: { 'issue get': issueGet('member', MEMBER), 'issue subscriber list': [] } });
  const long = '# 长会话\n\n' + 'x'.repeat(7000);
  const r = sb.run(pushFile(sb, ['--issue', 'ISSUE-1'], long));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(comments(sb).length, 1);
  assert.equal(comments(sb)[0].args.includes('--attachment'), true);
  assert.match(comments(sb)[0].content['content-file'], /见附件/);
  // 附件是完整的渲染稿（带头部信息），正文原样在里面；头部的时间是同步时间，要标明
  assert.match(comments(sb)[0].content.attachment, /^\*\*会话同步\*\* · 来源文件 · 同步于 \d{4}\/\d{1,2}\/\d{1,2}/);
  assert.ok(comments(sb)[0].content.attachment.includes(long));
});

test('附件失败时降级为内联全文', (t) => {
  const sb = sandbox(t);
  sb.state({ failWith: { 'issue comment add': ['--attachment'] }, reply: { 'issue get': issueGet('member', MEMBER), 'issue subscriber list': [] } });
  const long = '# 长会话\n\n' + 'x'.repeat(7000);
  const r = sb.run(pushFile(sb, ['--issue', 'ISSUE-1'], long));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(comments(sb).length, 2);
  assert.equal(comments(sb)[1].args.includes('--attachment'), false);
  assert.ok(comments(sb)[1].content['content-file'].length > 6000);
});

test('新建 issue 的标题带 [sync] 前缀', (t) => {
  const sb = sandbox(t);
  sb.state({ reply: { 'issue create': { id: 'ISSUE-NEW' } } });
  const r = sb.run(pushFile(sb, ['--yes']));
  assert.equal(r.status, 0, r.stderr);
  const create = sb.calls().find(c => isCall(c, 'issue', 'create'));
  const title = create.args[create.args.indexOf('--title') + 1];
  assert.match(title, /^\[sync\] /);
});

test('正文里的 @提及 用零宽字符打断', (t) => {
  const sb = sandbox(t);
  sb.state({ reply: { 'issue get': issueGet('member', MEMBER), 'issue subscriber list': [] } });
  sb.run(pushFile(sb, ['--issue', 'ISSUE-1'], '请 @agent-bot 看一下\n'));
  assert.ok(comments(sb)[0].content['content-file'].includes('@\u200bagent-bot'));
});

test('链接式提及只留文字，mention:// 目标不会原样发出去', (t) => {
  // 平台按链接目标识别提及：会话里抄来的 [@名字](mention://agent/<id>) 原样发出去会真的触发 agent
  const sb = sandbox(t);
  sb.state({ reply: { 'issue get': issueGet('member', MEMBER), 'issue subscriber list': [] } });
  const r = sb.run(pushFile(sb, ['--issue', 'ISSUE-1'], [
    '请 [@liguojing](mention://member/11111111-2222-3333-4444-555555555555) 看',
    '派给 [@worker](mention://agent/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee) 处理',
    '不带 @ 的 [liguojing](mention://member/11111111-2222-3333-4444-555555555555)',
    '裸地址 mention://agent/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    '普通链接 [文档](https://example.com/a) 保持不变',
  ].join('\n') + '\n'));
  assert.equal(r.status, 0, r.stderr);
  const md = comments(sb)[0].content['content-file'];
  assert.doesNotMatch(md, /mention:\/\//);
  assert.match(md, /@\u200bliguojing/);
  assert.match(md, /@\u200bworker/);
  assert.match(md, /不带 @ 的 liguojing\n/);
  assert.match(md, /\[文档\]\(https:\/\/example\.com\/a\)/);
});

test('头部的“首个请求”里的提及同样被打断', (t) => {
  // 短会话（≤6000 字符）和 --summary-only 走内联，头部不经 publish 里对摘要的二次清洗，得在渲染时洗干净
  const first = zUser('@牛马 帮我改登录页，叫上 [@小马](mention://agent/11111111-1111-1111-1111-111111111111)');
  for (const extra of [[], ['--summary-only']]) {
    const sb = sandbox(t);
    writeZcode(sb.home, 'sess_win', [zRecord('sess_win', 0, [first], { text: '好的' })], T0);
    sb.state({ reply: { 'issue get': issueGet('member', MEMBER), 'issue subscriber list': [] } });
    const r = sb.run(['push', '--latest', '--issue', 'ISSUE-1', ...extra]);
    assert.equal(r.status, 0, r.stderr);
    const md = comments(sb)[0].content['content-file'];
    assert.match(md, /- 首个请求: @\u200b牛马 帮我改登录页，叫上 @\u200b小马/);
    assert.doesNotMatch(md, /mention:\/\//);
  }
});

test('头部的工具名列表没有多余的空格', (t) => {
  const md = postedMarkdown(t, [zRecord('sess_win', 0, [zUser('看看')], { toolCalls: [{ id: 'c1', name: 'Bash', input: { command: 'ls' } }] })]);
  assert.match(md, /- 工具调用: 1 次 \(Bash\)/);
});

// ---------- 会话发现 ----------

test('zcode 会话首行超过 64KB 时仍能显示首句预览', (t) => {
  const sb = sandbox(t);
  zcodeSession(sb.home, 'sess_big', '帮我修登录 bug', T0, 200000);
  const r = sb.run(['sessions']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /帮我修登录 bug/);
});

test('sessions --all 列出其他项目目录的 claude 会话', (t) => {
  const sb = sandbox(t);
  claudeSession(sb.home, path.join(sb.root, 'other-project'), 'c-remote', '别的项目的会话', T0);
  const r = sb.run(['sessions', '--all']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /c-remote/);
  assert.match(r.stdout, /别的项目的会话/);
});

test('当前目录路径含句点和下划线时也能找到 claude 会话', (t) => {
  // Multica agent 的工作目录长这样，Claude Code 会把 "." 和 "_" 都编码成 "-"
  const sb = sandbox(t, ['multica_workspaces_desktop-multica.example.com', 'workspace-1', 'task-7', 'workdir']);
  claudeSession(sb.home, sb.cwd, 'c-dot', 'agent run 里的会话', T0);
  const r = sb.run(['push', '--dry-run', '--latest']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /agent run 里的会话/);
});

test('--latest 取 claude 与 zcode 中最新的那个', (t) => {
  const sb = sandbox(t);
  claudeSession(sb.home, sb.cwd, 'c-old', '较早的 claude 会话', T0);
  zcodeSession(sb.home, 'z-new', '较新的 zcode 会话', new Date(T0.getTime() + HOUR));
  const r = sb.run(['push', '--dry-run', '--latest']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /较新的 zcode 会话/);
  assert.doesNotMatch(r.stdout, /较早的 claude 会话/);
});

test('多个候选且未指定时报错并列出，不调用 multica', (t) => {
  const sb = sandbox(t);
  claudeSession(sb.home, sb.cwd, 'c-1', 'claude 会话', T0);
  zcodeSession(sb.home, 'z-1', 'zcode 会话', new Date(T0.getTime() + HOUR));
  const r = sb.run(['push', '--dry-run']);
  assert.notEqual(r.status, 0);
  assert.match(r.stdout, /候选/);
  assert.match(r.stdout, /claude 会话/);
  assert.match(r.stdout, /zcode 会话/);
  assert.equal(sb.calls().length, 0);
});

test('--session 能找到其他项目目录的 claude 会话', (t) => {
  const sb = sandbox(t);
  claudeSession(sb.home, sb.cwd, 'c-local', '当前项目的会话', T0);
  claudeSession(sb.home, path.join(sb.root, 'other-project'), 'c-remote', '别的项目的会话', T0);
  const r = sb.run(['push', '--session', 'c-remote', '--dry-run']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /别的项目的会话/);
});

test('--tool zcode 只在 zcode 会话里选', (t) => {
  const sb = sandbox(t);
  claudeSession(sb.home, sb.cwd, 'c-1', 'claude 会话', T0);
  zcodeSession(sb.home, 'z-1', 'zcode 会话', T0);
  const r = sb.run(['push', '--dry-run', '--tool', 'zcode', '--latest']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /zcode 会话/);
  assert.doesNotMatch(r.stdout, /claude 会话/);
});

// ---------- zcode 的消息窗口 ----------

test('zcode 窗口里的用户提问全部保留，不被排在后面的系统通知挤掉', (t) => {
  const md = postedMarkdown(t, [zRecord('sess_win', 0, [
    zUser('帮我修登录 bug'),
    zAssistant('好的', [{ id: 'c1', name: 'Read', input: { file: 'a.js' } }]),
    zTool('c1', 'file content'),
    zUser(NOTICE),
  ], { text: '继续处理' })]);
  assert.match(md, /帮我修登录 bug/);
  assert.doesNotMatch(md, /SYSTEM NOTIFICATION/);
  assert.match(md, /1 次提问/);
  assert.match(md, /file content/);
  assert.match(md, /继续处理/);
  assert.match(md, /\*\*会话同步\*\* · 工具: zcode · 同步于 \d{4}\/\d{1,2}\/\d{1,2}/);
});

test('zcode 用户消息里跟在系统提醒后面的正文保留', (t) => {
  const md = postedMarkdown(t, [zRecord('sess_win', 0, [
    zUser('<system-reminder>\n待办提醒\n</system-reminder>\n\n把结果同步到 multica'),
  ], { text: '好的' })]);
  assert.match(md, /把结果同步到 multica/);
  assert.doesNotMatch(md, /待办提醒/);
});

test('zcode 多条记录按消息序号归并，不丢早期提问也不重复', (t) => {
  const m1 = zUser('第一问'), a1 = zAssistant('答一'), m2 = zUser('第二问');
  const md = postedMarkdown(t, [
    zRecord('sess_win', 0, [m1, a1, m2], { text: '答二' }),
    zRecord('sess_win', 0, [m1, a1, m2, zAssistant('答二'), zUser('第三问')], { text: '最后的回复' }),
  ]);
  // 头部的"首个请求"一行会重复第一问，所以只数正文
  const body = md.slice(md.indexOf('\n---\n'));
  for (const s of ['第一问', '第二问', '第三问', '答一', '答二', '最后的回复']) {
    assert.equal(body.split(s).length - 1, 1, `${s} 应恰好出现一次`);
  }
  assert.doesNotMatch(md, /覆盖范围/);
});

test('zcode 会话文件只剩最近一段时，头部写明覆盖范围', (t) => {
  // 窗口从第 97 条消息开始（下标 96），加上最后的响应，共覆盖到第 99 条
  const md = postedMarkdown(t, [zRecord('sess_win', 96, [zAssistant('接着做'), zUser('最近的问题')], { text: '好的' })]);
  assert.match(md, /覆盖范围: 第 97–99 条/);
  assert.match(md, /最近的问题/);
});

test('sessions 预览取窗口里最早的真实提问', (t) => {
  const sb = sandbox(t);
  writeZcode(sb.home, 'sess_win', [zRecord('sess_win', 0, [zUser('帮我修登录 bug'), zAssistant('好的'), zUser(NOTICE)], { text: '继续' })], T0);
  const r = sb.run(['sessions']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /帮我修登录 bug/);
});

test('sessions 列表里没有首句预览时说明原因', (t) => {
  // 空白会让人以为候选不相关；其实只是会话被截断，最近一段里没有用户提问
  const sb = sandbox(t);
  writeZcode(sb.home, 'sess_tail', [zRecord('sess_tail', 96, [zAssistant('接着做'), zUser(NOTICE)], { text: '好的' })], T0);
  const r = sb.run(['sessions']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /sess_tail/);
  assert.match(r.stdout, /最近一段里没有用户提问/);
});

// ---------- 上下文压缩之后 ----------
// 结构取自真实的会话文件。压缩前：滑动窗口（tail），窗口末尾的序号一直在涨；最后一条记录的回复是压缩请求的产物
// （<analysis>…</analysis><summary>…</summary>）。压缩后：完整窗口（full），消息序号从 0 重新开始，
// 其中第一条带文字的 user 消息是系统注入的续接摘要。Claude Code 把同一段摘要写成一条 isCompactSummary 的 user 消息。
const SUMMARY_TEXT = 'This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\nSummary:\n1. Primary Request and Intent:\n- 评估小伙伴更新的版本\n</summary>';
const COMPACTION_OUTPUT = '<analysis>逐条梳理对话</analysis>\n<summary>\n1. Primary Request and Intent:\n- 评估小伙伴更新的版本\n</summary>';
const COMPACTION_PROMPT = [
  'CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.',
  '- Do NOT use Read, Bash, Grep, Glob, Edit, Write, or ANY other tool.',
  'Your task is to create a detailed summary of the conversation so far, paying close attention to the user’s explicit requests.',
  'Your entire response must be plain text: an <analysis> block followed by a <summary> block.',
].join('\n');
function compactedRecords() {
  return [
    // 序号 200–202，回复落在序号 203
    zRecord('sess_c', 200, [zUser('压缩前的第一问'), zAssistant('压缩前的答一'), zUser('压缩前的第二问')], { text: '压缩前的答二' }),
    // 压缩请求：窗口是 202–203，回复是摘要本身（序号 204）
    zRecord('sess_c', 202, [zUser('压缩前的第二问'), zAssistant('压缩前的答二')], { text: COMPACTION_OUTPUT }),
    // 序号从 0 重新开始：0 是系统消息，1 是续接摘要；回复落在序号 4
    zRecord('sess_c', 0, [{ role: 'system', content: 's' }, zUser(SUMMARY_TEXT), zAssistant('压缩后的答'), zUser('压缩后的提问')], { text: '最新的回复' }, 'full'),
  ];
}

test('zcode 压缩前后的消息按时间顺序排列', (t) => {
  // 压缩后序号从 0 重新开始：放进同一个序号空间归并的话，序号更小的压缩后消息会排到压缩前的前面
  const md = postedMarkdown(t, compactedRecords());
  const body = md.slice(md.indexOf('\n---\n'));
  const at = (s) => body.indexOf(s);
  assert.ok(at('压缩前的第一问') >= 0 && at('压缩前的第二问') >= 0 && at('压缩后的提问') >= 0 && at('最新的回复') >= 0, body);
  assert.ok(at('压缩前的第一问') < at('压缩前的第二问'));
  assert.ok(at('压缩前的第二问') < at('压缩后的提问'));
  assert.ok(at('压缩后的提问') < at('最新的回复'));
});

test('zcode 的续接摘要单独成节，不算用户提问', (t) => {
  const md = postedMarkdown(t, compactedRecords());
  // 摘要紧跟在这一节的标题和说明后面，不再挂在"用户"名下
  assert.match(md, /### 📎 上下文摘要\n\n\*[^\n]*\*\n\nThis session is being continued from a previous conversation/);
  assert.match(md, /- 首个请求: 压缩前的第一问/);
  assert.match(md, /- 轮次: 3 次提问/);
});

test('zcode 压缩请求的回复不作为对话内容，摘要只出现一次', (t) => {
  const md = postedMarkdown(t, compactedRecords());
  assert.doesNotMatch(md, /逐条梳理对话/);
  assert.equal(md.split('评估小伙伴更新的版本').length - 1, 1);
});

test('zcode 压缩后头部写明两段各自的覆盖范围', (t) => {
  const md = postedMarkdown(t, compactedRecords());
  assert.match(md, /- 覆盖范围: 压缩前第 201–204 条、压缩后第 1–5 条消息（会话文件只保留最近一段，更早的内容见“上下文摘要”）/);
});

test('sessions 预览跳过续接摘要', (t) => {
  // 压缩前的记录被轮转掉之后，文件里只剩压缩后的记录：首句预览不能是那段摘要的套话
  const sb = sandbox(t);
  writeZcode(sb.home, 'sess_c', compactedRecords().slice(2), T0);
  const r = sb.run(['sessions']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /压缩后的提问/);
  assert.doesNotMatch(r.stdout, /This session is being continued/);
});

test('sessions 预览里只剩摘要时说明原因，不拿摘要充数', (t) => {
  const sb = sandbox(t);
  writeZcode(sb.home, 'sess_c', [zRecord('sess_c', 0, [zUser(SUMMARY_TEXT), zAssistant('压缩后的答')], { text: '继续' }, 'full')], T0);
  const r = sb.run(['sessions']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /最近一段里没有用户提问/);
  assert.doesNotMatch(r.stdout, /This session is being continued/);
});

test('zcode 重新生成最后一条回复时，被放弃的回复不出现在记录里', (t) => {
  // 本机的会话文件里没有见过回退重发的记录，这里按"重发的窗口与已有消息完全相同"来构造。
  // 如果把序号倒退一律当成新的一代，同一段对话就会被重复一遍
  const u1 = zUser('第一问'), a1 = zAssistant('答一'), u2 = zUser('第二问');
  const md = postedMarkdown(t, [
    zRecord('sess_r', 0, [u1, a1, u2], { text: '被放弃的答二' }),
    zRecord('sess_r', 0, [u1, a1, u2], { text: '重新生成的答二' }),
  ]);
  assert.match(md, /重新生成的答二/);
  assert.doesNotMatch(md, /被放弃的答二/);
  const body = md.slice(md.indexOf('\n---\n'));
  for (const s of ['第一问', '答一', '第二问']) assert.equal(body.split(s).length - 1, 1, `${s} 应恰好出现一次`);
});

test('zcode 回退到更早的位置重发时，不另起一代，撤回的消息作废', (t) => {
  const u1 = zUser('第一问'), a1 = zAssistant('答一'), u2 = zUser('第二问');
  const md = postedMarkdown(t, [
    zRecord('sess_r', 0, [u1, a1, u2, zAssistant('原来的答二'), zUser('被撤回的第三问')], { text: '原来的答三' }),
    zRecord('sess_r', 0, [u1, a1, u2], { text: '重新生成的答二' }),
  ]);
  const body = md.slice(md.indexOf('\n---\n'));
  for (const s of ['第一问', '答一', '第二问']) assert.equal(body.split(s).length - 1, 1, `${s} 应恰好出现一次`);
  assert.match(body, /重新生成的答二/);
  for (const s of ['原来的答二', '被撤回的第三问', '原来的答三']) assert.equal(body.includes(s), false, `${s} 已被撤回`);
});

test('claude 的续接摘要单独成节，不算用户提问', (t) => {
  const sb = sandbox(t);
  const dir = claudeDirFor(sb.home, sb.cwd);
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, 'c-1.jsonl');
  fs.writeFileSync(f, [
    JSON.stringify({ type: 'user', cwd: sb.cwd, sessionId: 'c-1', message: { role: 'user', content: '最初的问题' } }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '最初的回答' }] } }),
    JSON.stringify({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto' }, cwd: sb.cwd, sessionId: 'c-1' }),
    JSON.stringify({ type: 'user', isCompactSummary: true, cwd: sb.cwd, sessionId: 'c-1', message: { role: 'user', content: SUMMARY_TEXT } }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '压缩后的回答' }] } }),
  ].join('\n') + '\n');
  fs.utimesSync(f, T0, T0);
  const r = sb.run(['push', '--latest', '--issue', 'ISSUE-1', '--dry-run']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /### 📎 上下文摘要/);
  assert.match(r.stdout, /- 首个请求: 最初的问题/);
  assert.match(r.stdout, /- 轮次: 1 次提问/);
  const list = sb.run(['sessions']);
  assert.match(list.stdout, /最初的问题/);
  assert.doesNotMatch(list.stdout, /This session is being continued/);
});

test('zcode 压缩请求的指令不作为用户发言', (t) => {
  // 实测：压缩请求在窗口末尾插入一条角色为 user 的指令（总条数因此 +1），排在最后的系统提醒之前
  const sys = { role: 'system', content: '提醒' };
  const md = postedMarkdown(t, [
    zRecord('sess_p', 0, [zUser('第一问'), zAssistant('答一'), zUser('再问一句'), sys], { text: '答二' }),
    zRecord('sess_p', 1, [zAssistant('答一'), zUser('再问一句'), zUser(COMPACTION_PROMPT), sys], { text: COMPACTION_OUTPUT }),
    zRecord('sess_p', 0, [sys, zUser(SUMMARY_TEXT), zAssistant('压缩后的答')], { text: '最新的回复' }, 'full'),
  ]);
  assert.doesNotMatch(md, /Respond with TEXT ONLY/);
  assert.match(md, /- 轮次: 2 次提问/);
});

test('zcode 压缩请求改写窗口末尾而总条数不变时，不另起一代', (t) => {
  // 实测压缩请求会改写窗口末尾（同一序号上的消息变了）。这里构造总条数没有增加的情形：
  // 如果把"重叠部分对不上"一律当成序号重新开始，压缩前的最后一段对话就会被重复一遍
  const sys = { role: 'system', content: '提醒' };
  const md = postedMarkdown(t, [
    zRecord('sess_p', 0, [zUser('第一问'), zAssistant('答一'), zUser('再问一句'), sys], { text: '答二' }),
    zRecord('sess_p', 1, [zAssistant('答一'), zUser('再问一句'), zUser(COMPACTION_PROMPT)], { text: COMPACTION_OUTPUT }),
    zRecord('sess_p', 0, [sys, zUser(SUMMARY_TEXT), zAssistant('压缩后的答')], { text: '最新的回复' }, 'full'),
  ]);
  const body = md.slice(md.indexOf('\n---\n'));
  for (const s of ['第一问', '答一', '再问一句', '压缩后的答']) assert.equal(body.split(s).length - 1, 1, `${s} 应恰好出现一次`);
  assert.doesNotMatch(md, /Respond with TEXT ONLY/);
  assert.match(md, /### 📎 上下文摘要/);
});

test('sessions 预览跳过压缩请求的指令', (t) => {
  const sb = sandbox(t);
  writeZcode(sb.home, 'sess_p', [zRecord('sess_p', 96, [zAssistant('接着做'), zUser(COMPACTION_PROMPT)], { text: COMPACTION_OUTPUT })], T0);
  const r = sb.run(['sessions']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /最近一段里没有用户提问/);
  assert.doesNotMatch(r.stdout, /Respond with TEXT ONLY/);
});

// ---------- 发布前给疑似密钥打码 ----------
// 实测：Multica agent run 里 agent 执行了 cat "$MULTICA_TASK_ENV_FILE"，输出里的 MULTICA_TOKEN 进了会话记录，
// 工具输出哪怕截断到 300 字符也足够带出令牌，于是被原样发到了 issue 上

test('工具输出里的 Multica 令牌被打码，输出里说明打码了几处', (t) => {
  const sb = sandbox(t);
  writeZcode(sb.home, 'sess_leak', [zRecord('sess_leak', 0, [
    zUser('看一下任务环境'),
    zAssistant('好的', [{ id: 'c1', name: 'Bash', input: { command: 'cat "$MULTICA_TASK_ENV_FILE"' } }]),
    zTool('c1', '{"active":true,"env":{"MULTICA_TASK_ID":"01a2419e-7696-71c2-bd47-412f663b5d04","MULTICA_TASK_SLOT":"0","MULTICA_TOKEN":"mat_b2faa408b6feb752cd3'),
    zAssistant('找到了任务 id'),
  ], { text: 'done' })], T0);
  sb.state({ reply: { 'issue get': issueGet('member', MEMBER), 'issue subscriber list': [] } });
  const r = sb.run(['push', '--latest', '--issue', 'ISSUE-1']);
  assert.equal(r.status, 0, r.stderr);
  const md = comments(sb)[0].content['content-file'];
  assert.doesNotMatch(md, /mat_b2faa408/);
  assert.match(md, /"MULTICA_TOKEN":"\[已打码\]/);
  assert.match(md, /"MULTICA_TASK_ID":"01a2419e-7696-71c2-bd47-412f663b5d04"/, '任务 id 不是密钥，要保留');
  assert.match(r.stdout, /疑似密钥/);
  // 预览阶段就要看得到，发布前能发现
  const d = sb.run(['push', '--latest', '--issue', 'ISSUE-1', '--dry-run']);
  assert.match(d.stdout, /疑似密钥/);
  assert.doesNotMatch(d.stdout, /mat_b2faa408/);
});

test('已知前缀的令牌、私钥块、Bearer、JWT 都会打码', (t) => {
  const sb = sandbox(t);
  sb.state({ reply: { 'issue get': issueGet('member', MEMBER), 'issue subscriber list': [] } });
  const r = sb.run(pushFile(sb, ['--issue', 'ISSUE-1'], [
    '# 排障记录',
    'curl 用的是 Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
    '另一个接口的 token: Bearer QmFzTYXlzNDU2Nzg5MDEyMzQ1Njc4OWFiY2RlZmdoaWo',
    '模型密钥 sk-proj-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ',
    '另一个 sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJ',
    'GitHub 令牌 ghp_abcdefghijklmnopqrstuvwxyz0123456789012345',
    '智谱风格的密钥 0123456789abcdef0123456789abcdef.AbCdEfGhIjKlMnOp',
    '```',
    '-----BEGIN RSA PRIVATE KEY-----',
    'MIIEowIBAAKCAQEA0Z3VS5JJcds3xfn+ygWyF8PkmkyVhjLZClYOv3OtdhSMs5B0',
    'dYF0XV4eF4Xe5H7pQn0mT0jP0oV1cXyQwErTyUiOpAsDfGhJkLzXcVbNmAs3Qw',
    '-----END RSA PRIVATE KEY-----',
    '```',
    '下面这行是普通文字，task-management-dashboard-20241105-release-notes 不该被动到',
    '',
  ].join('\n')));
  assert.equal(r.status, 0, r.stderr);
  const md = comments(sb)[0].content['content-file'];
  for (const secret of ['eyJhbGciOiJIUzI1NiIs', 'QmFzTYXlzNDU2Nzg5', 'sk-proj-abcdef', 'sk-ant-api03', 'ghp_abcdef', '0123456789abcdef0123456789abcdef.AbCdEfGh', 'MIIEowIBAAKCAQEA', 'dYF0XV4eF4Xe5H7p']) {
    assert.equal(md.includes(secret), false, `${secret} 不该原样出现`);
  }
  assert.equal(md.split('[已打码]').length - 1, 7);
  assert.match(md, /Authorization: Bearer \[已打码\]/);
  assert.match(md, /token: Bearer \[已打码\]/);
  assert.match(md, /-----BEGIN RSA PRIVATE KEY-----\[已打码\]-----END RSA PRIVATE KEY-----/);
  assert.match(md, /task-management-dashboard-20241105-release-notes 不该被动到/);
  // 输出里说明打了几处、分别是哪几类
  assert.match(r.stdout, /内容里有 7 处疑似密钥，已打码（[^]*JWT ×1[^]*Bearer 令牌 ×1/);
});

test('名字像密钥、值像随机串的赋值会打码；代码标识符、id 和短口令不动', (t) => {
  const sb = sandbox(t);
  sb.state({ reply: { 'issue get': issueGet('member', MEMBER), 'issue subscriber list': [] } });
  const r = sb.run(pushFile(sb, ['--issue', 'ISSUE-1'], [
    'DATABASE_PASSWORD=Zx9kQ2mV7pL4wR8t',
    '"api_key": "AK9fab7c1d2e3f4a5b6c7d8e9f0a1b2c3d"',
    '报错在 config.database.password, 这一行',
    'const token = process.env.MULTICA_TOKEN',
    '"token_id":"01a2419e-7696-71c2-bd47-412f663b5d04"',
    'password = "hunter2"',
    '',
  ].join('\n')));
  assert.equal(r.status, 0, r.stderr);
  const md = comments(sb)[0].content['content-file'];
  assert.match(md, /DATABASE_PASSWORD=\[已打码\]/);
  assert.match(md, /"api_key": "\[已打码\]"/);
  assert.equal(md.includes('Zx9kQ2mV7pL4wR8t'), false);
  assert.equal(md.includes('AK9fab7c1d2e3f4a5b6c7d8e9f0a1b2c3d'), false);
  assert.match(md, /报错在 config\.database\.password, 这一行/);
  assert.match(md, /const token = process\.env\.MULTICA_TOKEN/);
  assert.match(md, /"token_id":"01a2419e-7696-71c2-bd47-412f663b5d04"/);
  assert.match(md, /password = "hunter2"/);
});

// ---------- Claude Code 的系统提示不计入提问 ----------

test('claude 加载 skill 时的系统提示不算用户提问', (t) => {
  // 实测：Claude Code 加载 skill 时会把 "Base directory for this skill: …" 作为一条 user 消息写进记录
  const sb = sandbox(t);
  const dir = claudeDirFor(sb.home, sb.cwd);
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, 'c-1.jsonl');
  fs.writeFileSync(f, [
    JSON.stringify({ type: 'user', cwd: sb.cwd, sessionId: 'c-1', message: { role: 'user', content: 'You are running as a local coding agent for a Multica workspace.' } }),
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'Base directory for this skill: /Users/u/.claude/skills/multica-sync' } }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '开始处理' }] } }),
  ].join('\n') + '\n');
  fs.utimesSync(f, T0, T0);
  const r = sb.run(['push', '--latest', '--issue', 'ISSUE-1', '--dry-run']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /- 轮次: 1 次提问/);
  assert.doesNotMatch(r.stdout, /Base directory for this skill/);
  assert.match(r.stdout, /开始处理/);
});

// ---------- 自动选中当前会话 ----------

test('设置了 ZCODE_SESSION_ID 时自动选中当前会话', (t) => {
  const sb = sandbox(t);
  zcodeSession(sb.home, 'sess_a', '甲会话的提问', T0);
  zcodeSession(sb.home, 'sess_b', '乙会话的提问', new Date(T0.getTime() + HOUR));
  const r = sb.run(['push', '--dry-run'], { ZCODE_SESSION_ID: 'sess_a' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /ZCODE_SESSION_ID/);
  assert.match(r.stdout, /甲会话的提问/);
  assert.doesNotMatch(r.stdout, /乙会话的提问/);
  const list = sb.run(['sessions'], { ZCODE_SESSION_ID: 'sess_a' });
  assert.match(list.stdout.split('\n').find(l => l.includes('sess_a')), /当前会话/);
});

test('环境变量指向的会话找不到时直接报错，不换成别的会话', (t) => {
  // ZCode 会在会话文件变大后重写它，期间文件短暂不存在；这时如果静默退回候选，就会把别的会话发出去
  const sb = sandbox(t);
  zcodeSession(sb.home, 'sess_other', '另一个会话的提问', T0);
  const r = sb.run(['push', '--dry-run'], { ZCODE_SESSION_ID: 'sess_missing' });
  assert.notEqual(r.status, 0, r.stdout);
  assert.match(r.stderr, /ZCODE_SESSION_ID/);
  assert.match(r.stderr, /sess_missing/);
  assert.doesNotMatch(r.stdout, /另一个会话的提问/);
});

test('环境变量指向的会话找不到时，带 --yes 也不会调用 multica', (t) => {
  const sb = sandbox(t);
  zcodeSession(sb.home, 'sess_other', '另一个会话的提问', T0);
  sb.state({ reply: { 'issue create': { id: 'ISSUE-NEW' } } });
  const r = sb.run(['push', '--yes'], { ZCODE_SESSION_ID: 'sess_missing' });
  assert.notEqual(r.status, 0);
  assert.equal(sb.calls().length, 0);
});

test('环境变量指向子 agent 会话时明确提示，而不是静默退回', (t) => {
  // 被派来代做同步的子 agent 也有 ZCODE_SESSION_ID，但值是它自己的会话；子 agent 会话不是同步对象
  const sb = sandbox(t);
  zcodeSession(sb.home, 'sess_subagent_agent_x', '子 agent 的任务', T0);
  zcodeSession(sb.home, 'sess_main', '主会话的提问', new Date(T0.getTime() + HOUR));
  const r = sb.run(['push', '--dry-run'], { ZCODE_SESSION_ID: 'sess_subagent_agent_x' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /子 agent 会话/);
  assert.doesNotMatch(r.stdout, /已按环境变量/);
  assert.match(r.stdout, /主会话的提问/);
});

test('sessions 列表里的会话 id 与预览头部的一致', (t) => {
  // zcode 的文件名带 model-io- 前缀，列表里如果直接显示文件名，会让人以为是另一个会话
  const sb = sandbox(t);
  zcodeSession(sb.home, 'sess_a', '甲会话的提问', T0);
  const list = sb.run(['sessions']);
  assert.match(list.stdout, /sess_a/);
  assert.doesNotMatch(list.stdout, /model-io-/);
  const r = sb.run(['push', '--dry-run', '--latest']);
  assert.match(r.stdout, /- 会话: `sess_a`/);
  // 列表里显示的 id 要能直接拿去 --session
  const byId = sb.run(['push', '--session', 'sess_a', '--dry-run']);
  assert.equal(byId.status, 0, byId.stderr);
  assert.match(byId.stdout, /甲会话的提问/);
});

// ---------- 在 Multica agent run 内 ----------

test('在评论触发的 Multica run 内自动带上 --parent', (t) => {
  const sb = sandbox(t);
  sb.state({ reply: {
    'issue get': issueGet('member', MEMBER),
    'issue subscriber list': [sub('member', MEMBER)],
    'issue runs': [ownRun],
  } });
  const r = sb.run(pushFile(sb, ['--issue', 'ISSUE-1']), { MULTICA_TASK_ID: 'task-1' });
  assert.equal(r.status, 0, r.stderr);
  const i = comments(sb)[0].args.indexOf('--parent');
  assert.equal(comments(sb)[0].args[i + 1], 'comment-9');
});

test('--own-run 允许记录到本次 run 自己的 agent issue', (t) => {
  const sb = sandbox(t);
  sb.state({ reply: {
    'issue get': issueGet('agent', AGENT),
    'issue subscriber list': [sub('agent', AGENT), sub('member', MEMBER)],
    'issue runs': [ownRun],
  } });
  const r = sb.run(pushFile(sb, ['--issue', 'ISSUE-1', '--own-run']), { MULTICA_TASK_ID: 'task-1' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(comments(sb).length, 1);
  const i = comments(sb)[0].args.indexOf('--parent');
  assert.equal(comments(sb)[0].args[i + 1], 'comment-9');
});

test('--own-run 在 issue 上还有别的 agent 时拒绝', (t) => {
  const sb = sandbox(t);
  sb.state({ reply: {
    'issue get': issueGet('agent', AGENT),
    'issue subscriber list': [sub('agent', AGENT), sub('agent', OTHER_AGENT), sub('member', MEMBER)],
    'issue runs': [ownRun],
  } });
  const r = sb.run(pushFile(sb, ['--issue', 'ISSUE-1', '--own-run']), { MULTICA_TASK_ID: 'task-1' });
  assert.notEqual(r.status, 0, r.stdout);
  assert.match(r.stderr, /agent 订阅者/);
  assert.equal(comments(sb).length, 0);
});

test('--own-run 在 assignee 是别的 agent 时拒绝', (t) => {
  const sb = sandbox(t);
  sb.state({ reply: {
    'issue get': issueGet('agent', OTHER_AGENT),
    'issue subscriber list': [sub('member', MEMBER)],
    'issue runs': [ownRun],
  } });
  const r = sb.run(pushFile(sb, ['--issue', 'ISSUE-1', '--own-run']), { MULTICA_TASK_ID: 'task-1' });
  assert.notEqual(r.status, 0, r.stdout);
  assert.match(r.stderr, /assignee/);
  assert.equal(comments(sb).length, 0);
});

test('--own-run 在 run 之外拒绝', (t) => {
  const sb = sandbox(t);
  sb.state({ reply: {
    'issue get': issueGet('agent', AGENT),
    'issue subscriber list': [sub('agent', AGENT), sub('member', MEMBER)],
  } });
  const r = sb.run(pushFile(sb, ['--issue', 'ISSUE-1', '--own-run']));
  assert.notEqual(r.status, 0, r.stdout);
  assert.match(r.stderr, /MULTICA_TASK_ID/);
  assert.equal(comments(sb).length, 0);
});

test('--own-run 在当前任务不是该 issue 的 run 时拒绝', (t) => {
  const sb = sandbox(t);
  sb.state({ reply: {
    'issue get': issueGet('agent', AGENT),
    'issue subscriber list': [sub('agent', AGENT), sub('member', MEMBER)],
    'issue runs': [ownRun],
  } });
  const r = sb.run(pushFile(sb, ['--issue', 'ISSUE-1', '--own-run']), { MULTICA_TASK_ID: 'task-other' });
  assert.notEqual(r.status, 0, r.stdout);
  assert.match(r.stderr, /issue runs/);
  assert.equal(comments(sb).length, 0);
});

test('--own-run 在 squad 认领的 issue 上拒绝', (t) => {
  const sb = sandbox(t);
  sb.state({ reply: {
    'issue get': issueGet('squad', 'squad-0001'),
    'issue subscriber list': [sub('member', MEMBER)],
    'issue runs': [ownRun],
  } });
  const r = sb.run(pushFile(sb, ['--issue', 'ISSUE-1', '--own-run']), { MULTICA_TASK_ID: 'task-1' });
  assert.notEqual(r.status, 0, r.stdout);
  assert.match(r.stderr, /squad/);
  assert.equal(comments(sb).length, 0);
});

test('在 Multica agent run 内发布后不写目录绑定', (t) => {
  // 实测：agent run 的工作目录是每个任务一份的临时目录，run 里同步一次就多一条绑定，links.json 里会越积越多。
  // 绑定是给人在自己的项目目录里重复同步用的
  const sb = sandbox(t);
  sb.state({ reply: { 'issue get': issueGet('member', MEMBER), 'issue subscriber list': [sub('member', MEMBER)] } });
  const r = sb.run(pushFile(sb, ['--issue', 'ISSUE-1']), { MULTICA_TASK_ID: 'task-1' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(comments(sb).length, 1);
  assert.equal(stateMentionsCwd(sb), false);
});

// ---------- 桌面版 run 的任务环境文件 ----------
// 实测（Multica 桌面版的 daemon + Claude Code runtime）：agent 的 shell 里没有 MULTICA_TASK_ID，只有 MULTICA_TASK_ENV_FILE，
// 它指向一个 JSON 文件 {"active":true,"env":{"MULTICA_TASK_ID":…,"MULTICA_TOKEN":…}}；任务结束后文件被清成 {"active":false}
function taskEnvFile(sb, data) {
  const f = path.join(sb.root, 'task-env.json');
  fs.writeFileSync(f, JSON.stringify(data));
  return f;
}

test('没有 MULTICA_TASK_ID 时从 MULTICA_TASK_ENV_FILE 里取任务 id，自动带上 --parent', (t) => {
  const sb = sandbox(t);
  const f = taskEnvFile(sb, { active: true, env: { MULTICA_TASK_ID: 'task-1', MULTICA_TOKEN: 'mat_filesecret9876543210' } });
  sb.state({ reply: { 'issue get': issueGet('member', MEMBER), 'issue subscriber list': [sub('member', MEMBER)], 'issue runs': [ownRun] } });
  const r = sb.run(pushFile(sb, ['--issue', 'ISSUE-1']), { MULTICA_TASK_ENV_FILE: f });
  assert.equal(r.status, 0, r.stderr);
  const i = comments(sb)[0].args.indexOf('--parent');
  assert.equal(comments(sb)[0].args[i + 1], 'comment-9');
});

test('--own-run 在只有 MULTICA_TASK_ENV_FILE 的 run 内放行，文件里的令牌不出现在输出里', (t) => {
  const sb = sandbox(t);
  const f = taskEnvFile(sb, { active: true, env: { MULTICA_TASK_ID: 'task-1', MULTICA_TOKEN: 'mat_filesecret9876543210' } });
  sb.state({ reply: { 'issue get': issueGet('agent', AGENT), 'issue subscriber list': [sub('agent', AGENT), sub('member', MEMBER)], 'issue runs': [ownRun] } });
  const r = sb.run(pushFile(sb, ['--issue', 'ISSUE-1', '--own-run']), { MULTICA_TASK_ENV_FILE: f });
  assert.equal(r.status, 0, r.stdout);
  assert.equal(comments(sb).length, 1);
  assert.doesNotMatch(r.stdout + r.stderr, /mat_filesecret/);
});

test('任务环境文件已失效时不当作在 run 内', (t) => {
  const sb = sandbox(t);
  const f = taskEnvFile(sb, { active: false });
  sb.state({ reply: { 'issue get': issueGet('agent', AGENT), 'issue subscriber list': [sub('agent', AGENT)] } });
  const r = sb.run(pushFile(sb, ['--issue', 'ISSUE-1', '--own-run']), { MULTICA_TASK_ENV_FILE: f });
  assert.notEqual(r.status, 0, r.stdout);
  assert.match(r.stderr, /MULTICA_TASK_ID/);
  assert.equal(comments(sb).length, 0);
});

// ---------- Cursor 的 agent 对话记录 ----------
// 之前 Cursor 只能走"让 agent 把对话整理成 markdown 再 --file 上传"：发出去的是摘要，工具调用全都不在里面；
// 把原始记录交给 --file 又会被当成 claude 记录，渲染出一份空文档

test('Cursor 的对话记录：提问、回复、每一次工具调用都在，系统注入的消息不算提问', (t) => {
  const md = postedMarkdown(t, [
    cInjected('<available_subagent_types>\n可用的子 agent 类型\n</available_subagent_types>'),
    cUser('扫描结果空态怎么做'),
    cTool('Read', { path: 'src/scan.vue' }),
    cTool('Grep', { pattern: 'scanSummary' }),
    cText('空态在 ScanPanelEmpty.vue 里。'),
    cEnd,
    cUser('再加上补扫页', 'Thursday, Dec 10, 2026, 10:19 AM (UTC+8)'),
    cTool('Write', { path: 'src/rescan.vue', content: 'x'.repeat(300) }),
  ], {}, 'cursor');
  assert.match(md, /\*\*会话同步\*\* · 工具: cursor · 同步于 \d{4}\/\d{1,2}\/\d{1,2}/);
  // 一份对话常常跨好几天：每次提问带上时间
  assert.match(md, /### 🧑 用户（12-09 10:38）\n\n扫描结果空态怎么做\n/);
  assert.match(md, /### 🧑 用户（12-10 10:19）\n\n再加上补扫页\n/);
  assert.match(md, /### 🤖 Cursor\n\n空态在 ScanPanelEmpty\.vue 里。\n/);
  assert.match(md, /> 🔧 Read\(\{"path":"src\/scan\.vue"\}\)\n/);
  assert.match(md, /> 🔧 Grep\(\{"pattern":"scanSummary"\}\)\n/);
  assert.doesNotMatch(md, /available_subagent_types|turn_ended/);
  assert.match(md, /- 轮次: 2 次提问 \/ 1 次回复\n- 工具调用: 3 次 \(Read, Grep, Write\)\n- 说明: Cursor 的对话记录里没有工具的输出[^\n]*\n- 首个请求: 扫描结果空态怎么做\n/);
});

test('Cursor 的提问时间换了一种写法时，提问照常保留，只是不带时间', (t) => {
  const md = postedMarkdown(t, [cUser('这个按钮改一下', '2026/12/10 10:19'), cText('好的')], {}, 'cursor');
  assert.match(md, /### 🧑 用户\n\n这个按钮改一下\n/);
  assert.match(md, /- 轮次: 1 次提问 \/ 1 次回复/);
});

test('--file 给的是 Cursor 的对话记录时按 Cursor 渲染，不会变成一份空文档', (t) => {
  const sb = sandbox(t);
  const f = path.join(sb.cwd, '4f191709-5ebe-4e85-b961-cf020f7ec125.jsonl');
  // 第一行不是对话（Cursor 会写 turn_ended 这类标记），也要认得出是哪种记录
  fs.writeFileSync(f, [cEnd, cUser('这个按钮的颜色改一下'), cTool('Read', { path: 'a.vue' }), cText('好的')].map(r => JSON.stringify(r)).join('\n') + '\n');
  sb.state({ reply: { 'issue get': issueGet('member', MEMBER), 'issue subscriber list': [] } });
  const r = sb.run(['push', '--file', f, '--issue', 'ISSUE-1']);
  assert.equal(r.status, 0, r.stderr);
  const md = comments(sb)[0].content['content-file'];
  assert.match(md, /工具: cursor · 同步于/);
  assert.match(md, /- 会话: `4f191709-5ebe-4e85-b961-cf020f7ec125`\n/);
  assert.match(md, /- 轮次: 1 次提问 \/ 1 次回复\n- 工具调用: 1 次 \(Read\)\n/);
  assert.match(md, /🔧 Read\(\{"path":"a\.vue"\}\)/);
});

test('在当前目录能找到 Cursor 的对话记录，--latest 取最近更新的那份', (t) => {
  const sb = sandbox(t);
  cursorSession(sb, 'old-1', [cUser('较早的对话')], T0);
  cursorSession(sb, 'cur-1', [cUser('当前的对话', 'Thursday, Dec 10, 2026, 4:46 PM (UTC+8)'), cText('好的')], new Date(T0.getTime() + HOUR));
  // 别的项目目录下的对话不在候选里
  cursorSession({ home: sb.home, cwd: path.join(sb.root, 'other') }, 'other-1', [cUser('别的项目的对话')], T0);
  sb.state({ reply: { 'issue get': issueGet('member', MEMBER), 'issue subscriber list': [] } });
  const r = sb.run(['push', '--tool', 'cursor', '--latest', '--issue', 'ISSUE-1']);
  assert.equal(r.status, 0, r.stderr);
  const md = comments(sb)[0].content['content-file'];
  assert.match(md, /工具: cursor · 同步于/);
  assert.match(md, /- 会话: `cur-1`\n/);
  assert.match(md, /当前的对话/);
  assert.doesNotMatch(md, /别的项目的对话|较早的对话/);
});

test('--tool auto 时 Cursor 的对话记录也在候选里，多个候选时同样要求显式指定', (t) => {
  const sb = sandbox(t);
  cursorSession(sb, 'c-1', [cUser('第一份')], T0);
  cursorSession(sb, 'c-2', [cUser('第二份')], new Date(T0.getTime() + HOUR));
  const r = sb.run(['push', '--dry-run']);
  assert.notEqual(r.status, 0);
  assert.match(r.stdout, /找到 2 个候选会话/);
  assert.match(r.stdout, /c-1\s+\[cursor\][^\n]*\n\s+第一份/);
  assert.equal(sb.calls().length, 0);
});

test('Cursor 的项目目录名：非字母数字换成 "-"，连续的压成一个，去掉首尾的', (t) => {
  const sb = sandbox(t, ['wx-feservice1.0', 'my__dir']);
  cursorSession(sb, 'c-1', [cUser('目录名带句点和下划线')], T0);
  const r = sb.run(['push', '--tool', 'cursor', '--latest', '--dry-run']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /目录名带句点和下划线/);
});

test('有 CURSOR_CONVERSATION_ID 时选中当前的 Cursor 对话，不取最近更新的那份', (t) => {
  const sb = sandbox(t);
  cursorSession(sb, 'cur-9', [cUser('当前这份对话')], T0);
  cursorSession(sb, 'newer-1', [cUser('同一项目里更晚更新的另一份')], new Date(T0.getTime() + HOUR));
  sb.state({ reply: { 'issue get': issueGet('member', MEMBER), 'issue subscriber list': [] } });
  const r = sb.run(['push', '--issue', 'ISSUE-1'], { CURSOR_CONVERSATION_ID: 'cur-9' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /已按环境变量 CURSOR_CONVERSATION_ID 选中当前会话 cur-9/);
  assert.match(comments(sb)[0].content['content-file'], /当前这份对话/);
});

test('Cursor 把记录目录放在别处时，按 AGENT_TRANSCRIPTS 找当前对话', (t) => {
  const sb = sandbox(t);
  const elsewhere = path.join(sb.root, 'elsewhere', 'agent-transcripts');
  writeCursor(elsewhere, 'cur-7', [cUser('放在别处的当前对话')], T0);
  cursorSession(sb, 'local-1', [cUser('项目目录下的另一份')], new Date(T0.getTime() + HOUR));
  sb.state({ reply: { 'issue get': issueGet('member', MEMBER), 'issue subscriber list': [] } });
  const r = sb.run(['push', '--issue', 'ISSUE-1'], { CURSOR_CONVERSATION_ID: 'cur-7', AGENT_TRANSCRIPTS: elsewhere });
  assert.equal(r.status, 0, r.stderr);
  assert.match(comments(sb)[0].content['content-file'], /放在别处的当前对话/);
});

test('CURSOR_CONVERSATION_ID 指向的对话还没有记录时，提示后按候选继续预览', (t) => {
  // 对话刚开始时记录可能还没落盘。环境变量和记录文件名的对应关系没有逐一验证过，所以这里不当成致命错误
  const sb = sandbox(t);
  cursorSession(sb, 'only-1', [cUser('项目里仅有的一份')], T0);
  const r = sb.run(['push', '--dry-run'], { CURSOR_CONVERSATION_ID: 'not-on-disk' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /CURSOR_CONVERSATION_ID 指向的对话 not-on-disk 还没有对应的记录/);
  assert.match(r.stdout, /项目里仅有的一份/);
});

test('同时有 Cursor 的环境变量和 claude 的会话环境变量时，选中 claude 的当前会话', (t) => {
  const sb = sandbox(t);
  claudeSession(sb.home, sb.cwd, 'claude-1', 'claude 的对话', T0);
  cursorSession(sb, 'c-1', [cUser('Cursor 的对话')], new Date(T0.getTime() + HOUR));
  const r = sb.run(['push', '--dry-run'], { CLAUDE_SESSION_ID: 'claude-1', CURSOR_CONVERSATION_ID: 'c-1' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /已按环境变量 CLAUDE_SESSION_ID 选中当前会话 claude-1/);
  assert.match(r.stdout, /claude 的对话/);
});

test('sessions --tool cursor 列出本项目的 Cursor 对话，预览是第一条真实提问', (t) => {
  const sb = sandbox(t);
  cursorSession(sb, 'a', [cInjected('<available_subagent_types>\n注入的内容\n</available_subagent_types>'), cUser('第一条真实提问')], T0);
  cursorSession(sb, 'b', [cUser('另一份对话')], new Date(T0.getTime() + HOUR));
  const list = sb.run(['sessions', '--tool', 'cursor']);
  assert.equal(list.status, 0, list.stderr);
  assert.equal((list.stdout.match(/\[cursor\]/g) || []).length, 2);
  assert.match(list.stdout, /a\s+\[cursor\][^\n]*\n\s+第一条真实提问/);
  assert.doesNotMatch(list.stdout, /available_subagent_types/);
  // 当前的 Cursor 对话有标记
  const marked = sb.run(['sessions', '--tool', 'cursor'], { CURSOR_CONVERSATION_ID: 'b' });
  assert.match(marked.stdout, /b\s+\[cursor\][^\n]*← 当前会话/);
});

test('--session 能指定 Cursor 的对话', (t) => {
  const sb = sandbox(t);
  cursorSession(sb, 'a', [cUser('较早的那份')], T0);
  cursorSession(sb, 'b', [cUser('较晚的那份')], new Date(T0.getTime() + HOUR));
  const r = sb.run(['push', '--session', 'a', '--dry-run']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /工具: cursor ·/);
  assert.match(r.stdout, /较早的那份/);
});
