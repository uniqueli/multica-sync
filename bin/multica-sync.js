#!/usr/bin/env node
/**
 * multica-sync — 把本地 AI 编码会话同步到 Multica issue（纯记录，不触发 agent）
 *
 * 用法:
 *   multica-sync push [--tool auto|claude|zcode|file] [--file PATH] [--session ID]
 *                     [--issue ID] [--title T] [--summary-only] [--dry-run]
 *   multica-sync status
 *   multica-sync link <issue-id> | unlink
 *   multica-sync init          # 为检测到的工具安装 skill (claude/zcode/cursor)
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ZWSP = '\u200b'; // 零宽空格：打断 @mention，防止误触发 agent
const INLINE_LIMIT = 6000; // 超过则正文放摘要、全文走附件
const STATE_DIR = path.join(os.homedir(), '.multica-sync');
const LINKS = path.join(STATE_DIR, 'links.json');

// ---------- 工具函数 ----------
const die = (msg) => { console.error('✗ ' + msg); process.exit(1); };
const info = (msg) => console.log(msg);

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts });
}
function multica(args, opts = {}) {
  try { return run('multica', args, opts); }
  catch (e) { die(`multica ${args.join(' ')} 失败: ${String(e.stderr || e.message).slice(0, 300)}`); }
}
function loadLinks() { try { return JSON.parse(fs.readFileSync(LINKS, 'utf8')); } catch { return {}; } }
function saveLinks(l) { fs.mkdirSync(STATE_DIR, { recursive: true }); fs.writeFileSync(LINKS, JSON.stringify(l, null, 2)); }
const cwdKey = () => process.cwd();

function cleanMentions(text) {
  // @提及 → @​提及 (零宽空格打断)，Multica 不再识别为 mention
  return text.replace(/@([A-Za-z0-9_\u4e00-\u9fa5.-]{2,})/g, `@${ZWSP}$1`);
}
function formatResult(t, chars) {
  if (t.isError) {
    const body = String(t.result || '(无输出)').slice(0, 2000);
    return body.split('\n').map(l => `>   ↳ ${l}`).join('\n') + '\n';
  }
  const one = String(t.result || '').replace(/\s+/g, ' ').trim().slice(0, chars);
  return one ? `>   ↳ ${one}\n` : '';
}
function stripTags(s) { return String(s || '').replace(/<[^>]+>/g, ''); }
function firstLine(s, n = 60) { return (s || '').replace(/\s+/g, ' ').trim().slice(0, n); }

// ---------- 会话发现 ----------
function findClaudeSession(sessionId) {
  const dir = path.join(os.homedir(), '.claude', 'projects');
  if (!fs.existsSync(dir)) return null;
  // 项目目录 = cwd 编码（/ → -）；找不到精确目录时全量找该 sessionId
  const encoded = process.cwd().replace(/\//g, '-');
  let files = [];
  const projDir = path.join(dir, encoded);
  if (fs.existsSync(projDir)) files = fs.readdirSync(projDir).filter(f => f.endsWith('.jsonl')).map(f => path.join(projDir, f));
  if (sessionId) {
    const hit = (files.length ? files : getAllJsonl(dir)).find(f => path.basename(f).startsWith(sessionId));
    return hit || null;
  }
  if (!files.length) return null;
  return files.map(f => ({ f, m: fs.statSync(f).mtimeMs })).sort((a, b) => b.m - a.m)[0].f;
}
function getAllJsonl(dir) {
  const out = [];
  for (const d of fs.readdirSync(dir)) {
    const p = path.join(dir, d);
    if (fs.statSync(p).isDirectory()) for (const f of fs.readdirSync(p)) if (f.endsWith('.jsonl')) out.push(path.join(p, f));
  }
  return out;
}
function findZcodeSession(sessionId) {
  const dir = path.join(os.homedir(), '.zcode', 'cli', 'rollout');
  if (!fs.existsSync(dir)) return null;
  let files = fs.readdirSync(dir).filter(f => f.endsWith('.jsonl') && !f.includes('subagent')).map(f => path.join(dir, f));
  if (sessionId) { const hit = files.find(f => path.basename(f).includes(sessionId)); return hit || null; }
  if (!files.length) return null;
  return files.map(f => ({ f, m: fs.statSync(f).mtimeMs })).sort((a, b) => b.m - a.m)[0].f;
}

// ---------- 渲染器 ----------
function renderClaude(file) {
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  const turns = [];
  // pass1: 收集 tool_use_id -> {text,isError}
  const results = {};
  for (const line of lines) {
    let d0; try { d0 = JSON.parse(line); } catch { continue; }
    if (d0.type !== 'user' || d0.isSidechain) continue;
    const blks = Array.isArray(d0.message && d0.message.content) ? d0.message.content : [];
    for (const b of blks) {
      if (b.type !== 'tool_result' || !b.tool_use_id) continue;
      let text = '';
      if (typeof b.content === 'string') text = b.content;
      else if (Array.isArray(b.content)) text = b.content.map(x => typeof x === 'string' ? x : (x.type === 'text' ? x.text : (x.type === 'image' ? '[图片]' : ''))).join('');
      results[b.tool_use_id] = { text: String(text), isError: !!b.is_error };
    }
  }
  for (const line of lines) {
    let d; try { d = JSON.parse(line); } catch { continue; }
    if (d.isSidechain) continue;
    const msg = d.message; if (!msg) continue;
    const blocks = Array.isArray(msg.content) ? msg.content : [{ type: 'text', text: String(msg.content || '') }];
    if (d.type === 'user') {
      const texts = blocks.filter(b => b.type === 'text').map(b => b.text || '').join('').trim();
      if (texts) turns.push({ role: 'user', text: texts }); // 纯 tool_result 的 user 行跳过
    } else if (d.type === 'assistant') {
      for (const b of blocks) {
        if (b.type === 'text' && (b.text || '').trim()) turns.push({ role: 'assistant', text: b.text.trim() });
        if (b.type === 'tool_use') {
          const r = results[b.id];
          turns.push({ role: 'tool', text: `🔧 ${b.name}(${firstLine(JSON.stringify(b.input || {}), 80)})`, result: r ? r.text : undefined, isError: r ? r.isError : false });
        }
      }
    }
  }
  return { tool: 'claude', turns, sessionId: (lines[0] && JSON.parse(lines[0]).sessionId) || path.basename(file) };
}
function renderZcode(file) {
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  const turns = [];
  let sessionId = path.basename(file);
  // pass1: 收集 toolCallId -> {text,isError} (role:tool 消息, tail 重复取首个)
  const results = {};
  for (const line of lines) {
    let d0; try { d0 = JSON.parse(line); } catch { continue; }
    for (const m of ((d0.request || {}).messages) || []) {
      if (m.role !== 'tool' || !m.toolCallId || results[m.toolCallId]) continue;
      let text = '';
      if (typeof m.content === 'string') text = m.content;
      else if (Array.isArray(m.content)) text = m.content.map(x => typeof x === 'string' ? x : (x.type === 'text' ? x.text : (x.type === 'image' ? '[图片]' : ''))).join('');
      results[m.toolCallId] = { text: String(text), isError: String(m.isError).toLowerCase() === 'true' };
    }
  }
  for (const line of lines) {
    let d; try { d = JSON.parse(line); } catch { continue; }
    if (d.sessionId) sessionId = d.sessionId;
    const reqMsgs = (d.request && d.request.messages) || [];
    // 取本条 request 的最后一条 user 消息（tail 视图，逐轮推进）
    for (let i = reqMsgs.length - 1; i >= 0; i--) {
      const m = reqMsgs[i];
      if (m.role !== 'user') continue;
      const c = typeof m.content === 'string' ? m.content
        : (Array.isArray(m.content) ? m.content.filter(b => (b.type || '') === 'text' || typeof b === 'string').map(b => typeof b === 'string' ? b : b.text).join('') : '');
      const t = String(c || '').trim();
      if (t && !t.startsWith('<')) { turns.push({ role: 'user', text: t }); } // 跳过系统注入的 XML 包裹
      break;
    }
    const resp = d.response || {};
    if ((resp.text || '').trim()) turns.push({ role: 'assistant', text: resp.text.trim() });
    for (const tc of resp.toolCalls || []) {
      const name = (tc.function && tc.function.name) || tc.name || 'tool';
      const r = results[tc.id];
      turns.push({ role: 'tool', text: `🔧 ${name}(${firstLine(JSON.stringify((tc.function && tc.function.arguments) || tc.arguments || tc.input || {}), 80)})`, result: r ? r.text : undefined, isError: r ? r.isError : false });
    }
  }
  // 去重：request.tail 会导致同一条 user 消息在多条记录里重复出现
  const seen = new Set(); const dedup = [];
  for (const t of turns) {
    if (t.role === 'user') { if (seen.has(t.text)) continue; seen.add(t.text); }
    dedup.push(t);
  }
  return { tool: 'zcode', turns: dedup, sessionId };
}
function renderMarkdown(sess, { summaryOnly, toolResults = true, toolResultChars = 300 }) {
  const users = sess.turns.filter(t => t.role === 'user');
  const tools = sess.turns.filter(t => t.role === 'tool');
  const toolNames = [...new Set(tools.map(t => t.text.slice(2, t.text.indexOf('('))))];
  const head = [
    `**会话同步** · 工具: ${sess.tool} · ${new Date().toLocaleString('zh-CN')}`,
    '',
    `- 会话: \`${sess.sessionId}\``,
    `- 轮次: ${users.length} 次提问 / ${sess.turns.filter(t => t.role === 'assistant').length} 次回复`,
    tools.length ? `- 工具调用: ${tools.length} 次 (${toolNames.slice(0, 6).join(', ')}${toolNames.length > 6 ? '…' : ''})` : '',
    `- 首个请求: ${firstLine(stripTags(users[0] && users[0].text), 80) || '(空)'}`,
    ''
  ].filter(x => x !== undefined).join('\n');
  if (summaryOnly) return head + '\n*(仅摘要模式，未附完整会话)*\n';
  const body = sess.turns.map(t => {
    if (t.role === 'user') return `\n### 🧑 用户\n\n${t.text}\n`;
    if (t.role === 'assistant') return `\n### 🤖 ${sess.tool === 'zcode' ? 'ZCode' : 'Claude'}\n\n${t.text}\n`;
    let out = `\n> ${t.text}\n`;
    if (toolResults && t.result !== undefined) out += formatResult(t, toolResultChars);
    return out;
  }).join('');
  return head + '\n---\n' + cleanMentions(body);
}

// ---------- Multica 安全检查 ----------
function issueSafety(issueId) {
  const detail = JSON.parse(multica(['issue', 'get', issueId, '--output', 'json']));
  const assignee = detail.assignee || detail.data?.assignee;
  if (assignee && (assignee.type === 'agent' || assignee.kind === 'agent')) {
    die(`issue ${issueId} 的 assignee 是 agent (${assignee.name || assignee.id})，评论会触发它。先 \`multica issue assign ${issueId} <你的名字> --no-start\` 或换一个 issue。`);
  }
  const subs = JSON.parse(multica(['issue', 'subscriber', 'list', issueId, '--output', 'json']));
  const list = Array.isArray(subs) ? subs : (subs.subscribers || subs.data || []);
  const agents = list.filter(s => (s.type || s.kind) === 'agent');
  if (agents.length) {
    die(`issue ${issueId} 有 agent 订阅者: ${agents.map(a => a.name || a.id).join(', ')}，评论会触发。先 \`multica issue subscriber remove ${issueId} <agent名>\`（请确认队友意图）。`);
  }
  return true;
}
function createIssue(title) {
  const out = multica(['issue', 'create', '--title', cleanMentions(title), '--allow-duplicate', '--output', 'json']);
  const d = JSON.parse(out);
  const id = d.id || d.data?.id || d.ID;
  if (!id) die('创建 issue 失败: ' + out.slice(0, 200));
  return id;
}

// ---------- push ----------
function cmdPush(opts) {
  // 1. 定位会话
  let sess = null;
  if (opts.file) {
    const f = path.resolve(opts.file);
    if (!fs.existsSync(f)) die('文件不存在: ' + f);
    if (f.endsWith('.md') || f.endsWith('.markdown')) {
      sess = { tool: 'file', turns: [], sessionId: path.basename(f), raw: fs.readFileSync(f, 'utf8') };
    } else { // jsonl 嗅探格式
      const first = fs.readFileSync(f, 'utf8').split('\n')[0];
      try { const d = JSON.parse(first); sess = (d.type === 'model_io' || d.request) ? renderZcode(f) : renderClaude(f); }
      catch { die('无法识别的 jsonl 格式: ' + f); }
    }
  } else {
    const tool = opts.tool === 'auto' ? null : opts.tool;
    if (tool === 'claude' || !tool) { const f = findClaudeSession(opts.session); if (f) sess = renderClaude(f); }
    if (!sess && (tool === 'zcode' || !tool)) { const f = findZcodeSession(opts.session); if (f) sess = renderZcode(f); }
    if (!sess) die(`未找到会话（tool=${tool || 'auto'}）。在项目目录里运行，或用 --file/--session 指定。`);
  }

  // 2. 渲染
  let md;
  if (sess.tool === 'file') {
    md = `**会话同步** · 来源文件 · ${new Date().toLocaleString('zh-CN')}\n\n---\n\n${cleanMentions(sess.raw)}`;
  } else {
    md = renderMarkdown(sess, { summaryOnly: opts.summaryOnly, toolResults: !opts.noToolResults, toolResultChars: parseInt(opts.toolResultChars || '300', 10) });
  }
  const preview = md.length > 500 ? md.slice(0, 500) + `\n…(共 ${md.length} 字符)` : md;
  const stats = sess.tool === 'file' ? { turns: '-', tools: '-' } : {
    turns: sess.turns.filter(t => t.role === 'user').length, tools: sess.turns.filter(t => t.role === 'tool').length
  };
  info(`📄 会话: ${sess.tool} · ${stats.turns} 轮提问 · ${md.length} 字符`);

  // 3. 确定 issue
  const links = loadLinks();
  let issueId = opts.issue || links[cwdKey()]?.issueId;
  let created = false;
  if (opts.dryRun) {
    if (!issueId) info('🔀 dry-run: 将创建新 issue（标题: [sync] ' + (opts.title || firstLine(sess.turns[0]?.text || sess.tool)) + '）');
    else info(`🔀 dry-run: 将评论到 issue ${issueId}`);
    info('\n--- 预览 ---\n' + preview);
    return;
  }
  if (!issueId) {
    const realUser = sess.turns?.find(t => t.role === 'user' && !t.text.startsWith('<') && !/^You are running/.test(t.text));
    const title = opts.title || firstLine(stripTags(realUser?.text) || sess.tool, 50);
    issueId = createIssue(`[sync] ${title}`);
    created = true;
    info(`🆕 已创建 issue ${issueId}（无 assignee、无订阅者 → 评论不会触发 agent）`);
  } else {
    issueSafety(issueId); // 有 agent 则拒绝
    info(`🎯 目标 issue ${issueId} 安全检查通过`);
  }
  links[cwdKey()] = { issueId, tool: sess.tool, updatedAt: new Date().toISOString() };
  saveLinks(links);

  // 4. 发布：短文内联；长文摘要+附件
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'multica-sync-'));
  try {
    if (md.length <= INLINE_LIMIT) {
      const f = path.join(tmpDir, 'comment.md');
      fs.writeFileSync(f, md);
      multica(['issue', 'comment', 'add', issueId, '--content-file', f, '--allow-external-file']);
      info('💬 已发布完整会话评论');
    } else {
      const summary = md.split('\n---\n')[0] + `\n\n*(完整会话 ${md.length} 字符，见附件)*`;
      const sf = path.join(tmpDir, 'summary.md');
      const full = path.join(tmpDir, `session-${Date.now()}.md`);
      fs.writeFileSync(sf, cleanMentions(summary));
      fs.writeFileSync(full, md);
      multica(['issue', 'comment', 'add', issueId, '--content-file', sf, '--attachment', full, '--allow-external-file']);
      info('💬 已发布摘要评论 + 完整会话附件');
    }
    info(`✅ 同步完成 → issue ${issueId}`);
  } finally { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} }
}

// ---------- status / link / init ----------
function cmdStatus() {
  const links = loadLinks();
  const l = links[cwdKey()];
  let who = '未知';
  try { const c = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.multica', 'config.json'), 'utf8')); who = c.server_url; } catch {}
  info(`Multica server: ${who}`);
  info(`当前目录: ${process.cwd()}`);
  info(l ? `已关联 issue: ${l.issueId} (${l.tool}, 更新于 ${l.updatedAt})` : '未关联 issue（push 时将自动创建）');
}
function cmdInit() {
  const src = path.join(__dirname, '..', 'skills');
  let n = 0;
  const ccDir = path.join(os.homedir(), '.claude', 'skills', 'multica-sync');
  if (fs.existsSync(path.dirname(path.dirname(ccDir)))) { // ~/.claude 存在
    fs.mkdirSync(ccDir, { recursive: true });
    fs.copyFileSync(path.join(src, 'SKILL.md'), path.join(ccDir, 'SKILL.md'));
    info('✓ Claude Code skill → ~/.claude/skills/multica-sync/'); n++;
  }
  const zcDir = path.join(os.homedir(), '.agents', 'skills', 'multica-sync');
  fs.mkdirSync(zcDir, { recursive: true });
  fs.copyFileSync(path.join(src, 'SKILL.md'), path.join(zcDir, 'SKILL.md'));
  info('✓ ZCode/通用 skill → ~/.agents/skills/multica-sync/'); n++;
  const curRules = path.join(os.homedir(), '.cursor', 'rules');
  if (fs.existsSync(path.dirname(curRules))) {
    fs.mkdirSync(curRules, { recursive: true });
    fs.copyFileSync(path.join(src, 'cursor-rule.mdc'), path.join(curRules, 'multica-sync.mdc'));
    info('✓ Cursor 规则 → ~/.cursor/rules/multica-sync.mdc'); n++;
  }
  info(`完成: ${n} 处安装。重启对应工具后生效。`);
}

// ---------- 入口 ----------
function parseArgs(argv) {
  const cmd = argv[0] || 'help';
  const opts = { _: [] };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--tool') opts.tool = argv[++i];
    else if (a === '--file') opts.file = argv[++i];
    else if (a === '--session') opts.session = argv[++i];
    else if (a === '--issue') opts.issue = argv[++i];
    else if (a === '--title') opts.title = argv[++i];
    else if (a === '--summary-only') opts.summaryOnly = true;
    else if (a === '--no-tool-results') opts.noToolResults = true;
    else if (a === '--tool-result-chars') opts.toolResultChars = argv[++i];
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--force') opts.force = true;
    else opts._.push(a);
  }
  return { cmd, opts };
}
const { cmd, opts } = parseArgs(process.argv.slice(2));
switch (cmd) {
  case 'push': cmdPush(opts); break;
  case 'status': cmdStatus(); break;
  case 'link': {
    const id = opts._[0]; if (!id) die('用法: multica-sync link <issue-id>');
    const links = loadLinks(); links[cwdKey()] = { issueId: id, updatedAt: new Date().toISOString() }; saveLinks(links);
    info(`🔗 ${process.cwd()} → issue ${id}`); break;
  }
  case 'unlink': { const links = loadLinks(); delete links[cwdKey()]; saveLinks(links); info('已解除关联'); break; }
  case 'init': cmdInit(); break;
  default:
    info(`multica-sync v${require('../package.json').version}
用法:
  multica-sync push [--tool auto|claude|zcode|file] [--file PATH] [--session ID]
                    [--issue ID] [--title T] [--summary-only] [--dry-run]
  multica-sync status        查看当前目录的关联状态
  multica-sync link <id>     手动关联 issue
  multica-sync unlink        解除关联
  multica-sync init          为检测到的工具安装 skill`);
}
