#!/usr/bin/env node
/**
 * multica-sync — 把本地 AI 编码会话 / 聊天记录同步到 Multica issue（纯记录，不触发 agent）
 *
 * 用法:
 *   multica-sync push [--session ID | --file PATH | --latest] [--issue ID | --new] [--parent COMMENT-ID]
 *                     [--title T] [--project ID] [--summary-only] [--no-tool-results]
 *                     [--tool-result-chars N] [--inline] [--own-run] [--dry-run] [--yes]
 *                     被拒绝（目标 issue 上有 agent）时，输出里会列出走得通的做法
 *   multica-sync sessions [--limit N] [--all] [--tool auto|claude|zcode|cursor]
 *   multica-sync status | link <issue-id> | unlink | init | help [push] | version
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { execFileSync } = require('child_process');

const VERSION = '1.1.0';
const ZWSP = '\u200b'; // 零宽空格：打断 @mention，防止误触发 agent
const INLINE_LIMIT = 6000; // 超过则摘要+附件（附件失败自动回退内联）
const STATE_DIR = path.join(os.homedir(), '.multica-sync');
const LINKS = path.join(STATE_DIR, 'links.json'); // 与 v0.2.0 是同一个文件，已有的目录绑定直接沿用
const TITLE_PREFIX = '[sync] ';

const die = (msg) => { console.error('✗ ' + msg); process.exit(1); };
const info = (msg) => console.log(msg);

// ---------- CLI 调用 ----------
function multicaBin() { return process.env.MULTICA_CLI_PATH || 'multica'; }
function run(cmd, args) {
  return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}
function multicaTry(args) {
  try { return { ok: true, out: run(multicaBin(), args) }; }
  catch (e) { return { ok: false, msg: String((e && e.stderr) || e.message || e).slice(0, 400) }; }
}
function multica(args) {
  const r = multicaTry(args);
  if (!r.ok) die(`multica ${args.join(' ')} 失败:\n  ${r.msg}`);
  return r.out;
}

function loadLinks() { try { return JSON.parse(fs.readFileSync(LINKS, 'utf8')); } catch { return {}; } }
function saveLinks(l) { fs.mkdirSync(STATE_DIR, { recursive: true }); fs.writeFileSync(LINKS, JSON.stringify(l, null, 2)); }
const cwdKey = () => process.cwd();

function cleanMentions(text) {
  return String(text)
    // 链接式提及 [@名字](mention://agent/<id>)：平台按链接目标识别提及，去掉目标只留文字
    .replace(/\[((?:\\.|[^\]\\])*)\]\(\s*mention:\/\/[^)\s]*\s*\)/gi, '$1')
    // 不在链接语法里的 mention:// 地址：打断协议名
    .replace(/mention:\/\/\S*/gi, (m) => `mention:${ZWSP}//${m.slice('mention://'.length)}`)
    // @提及 → @<零宽空格>提及，Multica 不再识别为 mention
    .replace(/@([A-Za-z0-9_\u4e00-\u9fa5.-]{2,})/g, `@${ZWSP}$1`);
}
function stripTags(s) { return String(s || '').replace(/<[^>]+>/g, ''); }
function firstLine(s, n = 60) { return (s || '').replace(/\s+/g, ' ').trim().slice(0, n); }

// ---------- 会话发现 ----------
// Claude Code 的项目目录名 = cwd 里所有非字母数字字符（含 "." "_"）替换成 "-"，
// 与 ~/.claude/projects 下的真实目录名逐一核对过。只替换斜杠的话，路径里带句点的目录都找不到。
function claudeProjectDir(cwd) { return path.join(os.homedir(), '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-')); }
function jsonlIn(dir) { return fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.endsWith('.jsonl')).map(f => path.join(dir, f)) : []; }
function allClaudeJsonl() {
  const root = path.join(os.homedir(), '.claude', 'projects');
  if (!fs.existsSync(root)) return [];
  const out = [];
  for (const d of fs.readdirSync(root)) {
    const p = path.join(root, d);
    try { if (fs.statSync(p).isDirectory()) out.push(...jsonlIn(p)); } catch { /* 读不了的目录跳过 */ }
  }
  return out;
}
// 当前项目目录下的 claude 会话；all 为真时是全盘
function findClaudeSessionFiles(sessionId, all) {
  const local = jsonlIn(claudeProjectDir(process.cwd()));
  if (sessionId) {
    // 先在当前项目目录里找，找不到再全盘（按文件名前缀匹配）
    const pool = local.length ? local.concat(allClaudeJsonl().filter(f => !local.includes(f))) : allClaudeJsonl();
    const hit = pool.find(f => path.basename(f).startsWith(sessionId));
    return hit ? [hit] : [];
  }
  return all ? allClaudeJsonl() : local;
}
function zcodeRolloutFiles() {
  const dir = path.join(os.homedir(), '.zcode', 'cli', 'rollout');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(f => f.endsWith('.jsonl')).map(f => path.join(dir, f));
}
// zcode 的 rollout 是一个平铺目录，不按项目分，只能全盘找；子 agent 的会话不是同步对象
function findZcodeSessionFiles(sessionId) {
  const files = zcodeRolloutFiles().filter(f => !path.basename(f).includes('subagent'));
  if (sessionId) { const hit = files.find(f => path.basename(f).includes(sessionId)); return hit ? [hit] : []; }
  return files;
}
// Cursor 的 agent 对话记录（实测 Cursor 3.34.8）：~/.cursor/projects/<目录名>/agent-transcripts/<对话id>/<对话id>.jsonl。
// 目录名 = cwd 把非字母数字换成 "-"、连续的压成一个、去掉首尾的（Cursor 程序里的编码函数就是这样，wx-feservice1.0 → wx-feservice1-0）。
// 只有 agent 对话会落盘，Cursor 的普通聊天和 Tab 不在其中
function cursorProjectDir(cwd) { return path.join(os.homedir(), '.cursor', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '')); }
// 当前项目目录下的 Cursor 对话（all 为真时是全盘）。按对话 id 找时先看 AGENT_TRANSCRIPTS：agent 执行命令时 Cursor 用它指出记录目录
function findCursorSessionFiles(sessionId, all) {
  const dirs = [];
  if (sessionId && process.env.AGENT_TRANSCRIPTS) dirs.push(process.env.AGENT_TRANSCRIPTS);
  const projects = path.join(os.homedir(), '.cursor', 'projects');
  if (fs.existsSync(projects)) {
    const names = all ? fs.readdirSync(projects) : [path.basename(cursorProjectDir(process.cwd()))];
    for (const d of names) dirs.push(path.join(projects, d, 'agent-transcripts'));
  }
  const out = [];
  for (const t of dirs) {
    if (!fs.existsSync(t)) continue;
    for (const d of fs.readdirSync(t)) {
      const p = path.join(t, d);
      // 有的记录直接放在 agent-transcripts 下，文件名是编码过的对话 id
      if (d.endsWith('.jsonl')) { if (fs.statSync(p).isFile()) out.push(p); continue; }
      const f = path.join(p, d + '.jsonl');
      if (fs.existsSync(f)) out.push(f);
    }
  }
  if (sessionId) { const hit = out.find(f => path.basename(f).includes(sessionId)); return hit ? [hit] : []; }
  return out;
}

// 只读文件开头找预览：按块读、只解析完整的行、找到即停。
// zcode 会话的一行是一次请求的完整快照，首行就有几百 KB，按固定字节数截断会解析失败、预览恒为空。
function previewFrom(file, extract) {
  const fd = fs.openSync(file, 'r');
  try {
    const CHUNK = 256 * 1024, LIMIT = 16 * 1024 * 1024;
    let pending = Buffer.alloc(0), read = 0;
    const firstHit = (buf) => {
      for (const line of buf.toString('utf8').split('\n')) { const hit = extract(line); if (hit) return hit; }
      return '';
    };
    while (read < LIMIT) {
      const buf = Buffer.alloc(CHUNK);
      const n = fs.readSync(fd, buf, 0, CHUNK, null);
      read += n;
      pending = Buffer.concat([pending, buf.subarray(0, n)]);
      if (n === 0) return firstHit(pending); // 文件尾：剩下的就是最后一行
      const lastNl = pending.lastIndexOf(0x0a);
      if (lastNl < 0) continue; // 这一行还没读完
      const hit = firstHit(pending.subarray(0, lastNl));
      if (hit) return hit;
      pending = pending.subarray(lastNl + 1);
    }
    return '';
  } finally { fs.closeSync(fd); }
}
const parseLine = (line) => { try { return JSON.parse(line); } catch { return null; } };
function claudePreview(file) {
  return previewFrom(file, (line) => {
    const d = parseLine(line);
    if (!d || d.type !== 'user' || d.isSidechain || d.isCompactSummary) return '';
    const c = d.message && d.message.content;
    const text = typeof c === 'string' ? c : (Array.isArray(c) ? c.filter(b => b.type === 'text').map(b => b.text).join('') : '');
    const t = String(text).trim();
    return t && !t.startsWith('<') && !/^You are running/.test(t) && !isContinuation(t) && !isSkillNotice(t) ? t : '';
  });
}
// zcode 消息的纯文本：content 是字符串，或 [{ type: 'text', text }] 这样的块数组
function zcodeText(c) {
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return '';
  return c.filter(b => typeof b === 'string' || (b && (b.type || '') === 'text')).map(b => typeof b === 'string' ? b : (b.text || '')).join('');
}
// 用户消息的正文：去掉系统提醒块（提醒后面常常跟着用户真正输入的话）；
// 剩下的部分仍是 XML 包裹（命令输出、后台任务通知之类）的，不算用户输入
function zcodeUserText(m) {
  const t = zcodeText(m.content).replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
  return t && !t.startsWith('<') ? t : '';
}
// 上下文被压缩后，系统把它生成的摘要作为一条 user 消息放进新的上下文（Claude Code 还会给这条消息标 isCompactSummary）。
// 它不是用户说的话：单独成节，不计入提问
const isContinuation = (text) => /^This session is being continued from a previous conversation/.test(String(text));
// 压缩请求里系统注入的指令：它排在对话末尾、角色是 user，但不是用户说的话
const isCompactionPrompt = (text) => /^CRITICAL: Respond with TEXT ONLY\. Do NOT call any tools\.[\s\S]*<summary>/.test(String(text));
// Claude Code 加载 skill 时会把 "Base directory for this skill: …" 作为一条 user 消息写进记录，它不是用户说的话
const isSkillNotice = (text) => /^Base directory for this skill:/.test(String(text));
function zcodePreview(file) {
  // 按顺序找窗口里第一条真实的用户提问
  return previewFrom(file, (line) => {
    const d = parseLine(line);
    const msgs = (d && d.request && Array.isArray(d.request.messages)) ? d.request.messages : [];
    for (const m of msgs) {
      if (!m || m.role !== 'user') continue;
      const t = zcodeUserText(m);
      if (t && !isContinuation(t) && !isCompactionPrompt(t)) return t;
    }
    return '';
  });
}
// Cursor 把用户输入包成 <timestamp>…</timestamp>\n<user_query>…</user_query>；不带 <timestamp> 的 user 消息是系统注入的上下文，不算提问。
// 返回 { time, text }：time 是压成一行的提问时间（认不出的写法时为空）。不是用户输入时返回 null
function cursorUserText(text) {
  const t = String(text);
  const stamped = t.match(/^<timestamp>([^<]*)<\/timestamp>/);
  if (!stamped) return null;
  // 实测的写法："Wednesday, Dec 9, 2026, 10:38 AM (UTC+8)" → "12-09 10:38"
  const MONTHS = { Jan: '01', Feb: '02', Mar: '03', Apr: '04', May: '05', Jun: '06', Jul: '07', Aug: '08', Sep: '09', Oct: '10', Nov: '11', Dec: '12' };
  const m = stamped[1].match(/[,\s](Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{1,2}), (\d{4}), (\d{1,2}):(\d{2}) (AM|PM)/);
  const time = m ? `${MONTHS[m[1]]}-${m[2].padStart(2, '0')} ${String((Number(m[4]) % 12) + (m[6] === 'PM' ? 12 : 0)).padStart(2, '0')}:${m[5]}` : '';
  const body = t.slice(stamped[0].length).replace(/^\s*<user_query>\s*/, '').replace(/\s*<\/user_query>\s*$/, '').trim();
  return { time, text: body };
}
function cursorPreview(file) {
  return previewFrom(file, (line) => {
    const d = parseLine(line);
    if (!d || d.role !== 'user' || !d.message) return '';
    const u = cursorUserText(zcodeText(d.message.content));
    return u && u.text ? u.text : '';
  });
}
// ZCode / Claude Code 执行命令时会把当前会话 id 放进环境变量，有它就不用靠预览去猜；Cursor 的是当前对话 id
function envSession() {
  for (const name of ['ZCODE_SESSION_ID', 'CLAUDE_SESSION_ID', 'CLAUDE_CODE_SESSION_ID', 'CURSOR_CONVERSATION_ID']) {
    if (process.env[name]) return { name, id: process.env[name] };
  }
  return null;
}
function describeSession(c) {
  const prev = c.tool === 'claude' ? claudePreview(c.f) : c.tool === 'cursor' ? cursorPreview(c.f) : zcodePreview(c.f);
  // zcode 的文件名带 model-io- 前缀；列表里显示与预览头部一致的会话 id，它也能直接传给 --session
  const id = path.basename(c.f, '.jsonl').replace(/^model-io-/, '');
  const env = envSession();
  return `${id}  [${c.tool}] ${fs.statSync(c.f).mtime.toLocaleString('zh-CN')}${env && id.includes(env.id) ? '  ← 当前会话' : ''}\n    ${firstLine(prev, 80) || '(最近一段里没有用户提问)'}`;
}
// claude（当前项目目录或全盘）+ cursor（当前项目目录或全盘）+ zcode（全盘），按修改时间倒序
function listCandidates(o) {
  const tool = o.tool && o.tool !== 'auto' ? o.tool : null;
  let cands = [];
  if (tool !== 'zcode' && tool !== 'cursor') cands = cands.concat(findClaudeSessionFiles(null, o.all).map(f => ({ f, tool: 'claude' })));
  if (tool !== 'claude' && tool !== 'cursor') cands = cands.concat(findZcodeSessionFiles(null).map(f => ({ f, tool: 'zcode' })));
  if (tool !== 'zcode' && tool !== 'claude') cands = cands.concat(findCursorSessionFiles(null, o.all).map(f => ({ f, tool: 'cursor' })));
  return cands.sort((a, b) => fs.statSync(b.f).mtimeMs - fs.statSync(a.f).mtimeMs);
}
function pickSession(o) {
  const tool = o.tool && o.tool !== 'auto' ? o.tool : null;
  // 显式的 --session 最优先；其次是环境变量里的当前会话（--latest 是显式选择，也排在它前面）
  const wanted = o.session ? { id: o.session } : (o.latest ? null : envSession());
  if (wanted) {
    let hit = null;
    if (wanted.name === 'CURSOR_CONVERSATION_ID') {
      const c = findCursorSessionFiles(wanted.id, true);
      if (c.length) hit = { f: c[0], tool: 'cursor' };
    } else {
      if (tool !== 'zcode' && tool !== 'cursor') { const a = findClaudeSessionFiles(wanted.id, true); if (a.length) hit = { f: a[0], tool: 'claude' }; }
      if (!hit && tool !== 'claude' && tool !== 'cursor') { const b = findZcodeSessionFiles(wanted.id); if (b.length) hit = { f: b[0], tool: 'zcode' }; }
      if (!hit && tool !== 'claude' && tool !== 'zcode') { const c = findCursorSessionFiles(wanted.id, true); if (c.length) hit = { f: c[0], tool: 'cursor' }; }
    }
    if (hit) {
      if (wanted.name) info(`🔎 已按环境变量 ${wanted.name} 选中当前会话 ${wanted.id}`);
      return hit;
    }
    if (o.session) die(`未找到会话 ${o.session}（claude、cursor 全盘 + zcode 全盘）`);
    if (wanted.name === 'CURSOR_CONVERSATION_ID') {
      // 环境变量和记录文件名的对应关系没有逐一验证过，对话刚开始时记录也可能还没落盘：说清楚，再按候选选，靠预览核对
      info(`ℹ 环境变量 ${wanted.name} 指向的对话 ${wanted.id} 还没有对应的记录（对话刚开始时可能还没落盘）。下面按候选选择，发布前请核对预览`);
    } else if (wanted.name && zcodeRolloutFiles().some(f => path.basename(f).includes(wanted.id))) {
      // 被派来代做同步的子 agent 也带着会话环境变量，但值是它自己的会话：明说，再退回按候选选择
      info(`ℹ 环境变量 ${wanted.name} 指向的是子 agent 会话（${wanted.id}），它不是同步对象；请用 --session 指定要同步的会话，或按候选列表选择`);
    } else {
      // 环境变量明确指定了当前会话，找不到就是找不到，不能悄悄换成别的会话。
      // ZCode 会在会话文件变大后重写它，期间文件短暂不存在，所以提示稍后重试
      die(`环境变量 ${wanted.name} 指向的会话 ${wanted.id} 没有找到。ZCode 可能正在重写会话文件，稍等后原样重试；仍不行再运行 multica-sync sessions 查看现有会话`);
    }
  }
  const cands = listCandidates(o);
  if (!cands.length) die('未找到会话。在项目目录里运行，或 multica-sync sessions 查看，或 --file 指定文件。');
  if (cands.length > 1 && !o.latest) {
    info(`找到 ${cands.length} 个候选会话，为避免选错请显式指定（--session <id>，或 --latest 取最新后先用 --dry-run 核对）:`);
    for (const c of cands.slice(0, 8)) info(describeSession(c));
    die('（完整列表: multica-sync sessions）');
  }
  return cands[0];
}

// ---------- 渲染器 ----------
function renderClaude(file) {
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  const turns = [];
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
      if (texts && !isSkillNotice(texts)) turns.push(d.isCompactSummary || isContinuation(texts) ? { role: 'summary', text: texts } : { role: 'user', text: texts });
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
// zcode 的每条记录只带一段消息窗口（tail 是最近 64 条，delta 是新增的几条，full 是到目前为止的全部），
// messageOffset 是窗口在整个上下文里的起点。按"绝对序号 = messageOffset + 下标"归并：文件里出现过的消息都能拼回来，
// 也不会因为只看每条记录的最后一条用户消息，就把排在系统通知前面的提问丢掉。
//
// 归并要按"代"分开。上下文被压缩后 ZCode 把序号清零重来（full 窗口从 0 开始），压缩前后的记录不能放进同一个
// 序号空间，否则序号更小的压缩后消息会排到压缩前的前面。一代之内，窗口末尾的序号（messageCount）只增不减：
//   - 不变：同一段对话被重发，或末尾被改写（压缩请求会在窗口末尾插入指令），不另起一代
//   - 变小：要么是序号重新开始（与已有消息对不上），要么是同一对话里回退重发（重叠的部分完全相同，比如重新生成）
// 回退重发不另起一代，撤回点之后的消息和回复作废。各代按时间顺序拼接。
// 文件本身只保留最近若干条记录，所以长会话只能拼出最近一段，coverage 记录这一段的范围。
function renderZcode(file) {
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  let sessionId = path.basename(file);
  const epochs = [];
  const sameMessage = (a, b) => a.role === b.role && JSON.stringify([a.content, a.toolCalls || null, a.toolCallId || null]) === JSON.stringify([b.content, b.toolCalls || null, b.toolCallId || null]);
  for (const line of lines) {
    let d; try { d = JSON.parse(line); } catch { continue; }
    if (d.sessionId) sessionId = d.sessionId;
    const req = d.request || {};
    if (!Array.isArray(req.messages)) continue;
    const offset = Number.isInteger(req.messageOffset) ? req.messageOffset : 0;
    const count = Number.isInteger(req.messageCount) ? req.messageCount : null;
    let ep = epochs[epochs.length - 1];
    if (ep && count !== null && ep.maxCount !== null && count <= ep.maxCount) {
      let rewound = count === ep.maxCount, overlap = 0, mismatch = false;
      if (!rewound) {
        req.messages.forEach((m, i) => {
          const prev = ep.byIndex.get(offset + i);
          if (prev === undefined) return;
          overlap++;
          if (!sameMessage(prev, m)) mismatch = true;
        });
        rewound = overlap > 0 && !mismatch;
      }
      if (rewound) {
        for (const k of [...ep.byIndex.keys()]) if (k >= count) ep.byIndex.delete(k);
        ep.responses = ep.responses.filter(r => r.index < count);
      } else ep = null;
    }
    if (!ep) { ep = { byIndex: new Map(), responses: [], tailResponse: null, first: null, maxCount: null }; epochs.push(ep); }
    if (count !== null) ep.maxCount = ep.maxCount === null ? count : Math.max(ep.maxCount, count);
    if (ep.first === null || offset < ep.first) ep.first = offset;
    req.messages.forEach((m, i) => ep.byIndex.set(offset + i, m));
    // 每条记录的回复及其绝对序号；通常已经出现在下一条记录的窗口里
    if (count !== null) ep.responses.push({ index: count, response: d.response || {} });
    else ep.tailResponse = d.response || {}; // 没有序号信息的旧格式：回复只能接在最后
  }
  const results = new Map(); // toolCallId -> { text, isError }
  for (const ep of epochs) for (const m of ep.byIndex.values()) {
    if (m && m.role === 'tool' && m.toolCallId && !results.has(m.toolCallId)) {
      results.set(m.toolCallId, { text: zcodeText(m.content), isError: m.isError === true || String(m.isError).toLowerCase() === 'true' });
    }
  }
  const turns = [];
  const addAssistant = (text, toolCalls) => {
    if ((text || '').trim()) turns.push({ role: 'assistant', text: text.trim() });
    for (const tc of toolCalls || []) {
      const r = results.get(tc.id);
      turns.push({ role: 'tool', text: `🔧 ${tc.name}(${firstLine(JSON.stringify(tc.input || {}), 80)})`, result: r ? r.text : undefined, isError: r ? r.isError : false });
    }
  };
  epochs.forEach((ep, i) => {
    if (i < epochs.length - 1) {
      // 压缩请求的回复是模型应系统要求写的摘要，不是对用户说的话；它的正文已经作为下一代的"上下文摘要"出现
      ep.responses = ep.responses.filter(r => !/<summary>[\s\S]*<\/summary>/.test(r.response.text || ''));
    }
    for (const { index, response } of ep.responses) {
      const text = response.text || '';
      if (!ep.byIndex.has(index) && (text.trim() || (response.toolCalls || []).length)) {
        ep.byIndex.set(index, { role: 'assistant', content: text ? [{ type: 'text', text }] : [], toolCalls: response.toolCalls || [] });
      }
    }
    for (const index of [...ep.byIndex.keys()].sort((a, b) => a - b)) {
      const m = ep.byIndex.get(index);
      if (!m) continue;
      if (m.role === 'user') {
        const t = zcodeUserText(m);
        if (!t || isCompactionPrompt(t)) continue;
        turns.push(isContinuation(t) ? { role: 'summary', text: t } : { role: 'user', text: t });
      } else if (m.role === 'assistant') addAssistant(zcodeText(m.content), m.toolCalls);
    }
    if (ep.tailResponse) addAssistant(ep.tailResponse.text, ep.tailResponse.toolCalls);
  });
  const ranges = epochs.map((ep) => {
    const indexes = [...ep.byIndex.keys()];
    return indexes.length ? `${ep.first + 1}–${Math.max(...indexes) + 1}` : null;
  }).filter(Boolean);
  let coverage = null;
  if (ranges.length && epochs[0].first > 0) {
    coverage = ranges.length === 1
      ? `第 ${ranges[0]} 条消息`
      : ranges.map((r, i) => `${i === 0 ? '压缩前' : '压缩后'}第 ${r} 条`).join('、') + '消息';
  }
  return { tool: 'zcode', turns, sessionId, coverage };
}
// Cursor 的记录一行是一条消息，文件顺序就是对话顺序。只保存了工具调用的名称和参数，没有工具的输出
function renderCursor(file) {
  const turns = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const d = parseLine(line);
    if (!d || !d.message) continue;
    const blocks = Array.isArray(d.message.content) ? d.message.content : (typeof d.message.content === 'string' ? [{ type: 'text', text: d.message.content }] : []);
    if (d.role === 'user') {
      const u = cursorUserText(zcodeText(blocks));
      if (u && u.text) turns.push({ role: 'user', text: u.text, time: u.time });
    } else if (d.role === 'assistant') {
      for (const b of blocks) {
        if (b && b.type === 'text' && (b.text || '').trim()) turns.push({ role: 'assistant', text: b.text.trim() });
        if (b && b.type === 'tool_use') turns.push({ role: 'tool', text: `🔧 ${b.name}(${firstLine(JSON.stringify(b.input || {}), 80)})` });
      }
    }
  }
  return { tool: 'cursor', turns, sessionId: path.basename(file, '.jsonl'), note: 'Cursor 的对话记录里没有工具的输出（只保存了每次调用的名称和参数）' };
}
// 一行会话记录属于哪种工具：zcode（type 是 model_io，或带 request）、Cursor 的 agent 对话（顶层是 role + message）、
// 其余按 Claude Code。从文件开头往下找第一条认得出的记录：这两种文件的开头都可能先放几行标记。
// 找不到认得出的记录时返回 ''，调用方沿用旧逻辑按 Claude Code 处理
function jsonlFormat(file) {
  return previewFrom(file, (line) => {
    const d = parseLine(line);
    if (!d) return '';
    if (d.type === 'model_io' || d.request) return 'zcode';
    if (d.role && d.message) return 'cursor';
    if (d.type === 'user' || d.type === 'assistant') return 'claude';
    return '';
  });
}
const TOOL_LABELS = { zcode: 'ZCode', claude: 'Claude', cursor: 'Cursor' };
const renderBy = (tool, file) => (tool === 'zcode' ? renderZcode : tool === 'cursor' ? renderCursor : renderClaude)(file);
function formatResult(t, chars) {
  if (t.isError) {
    const body = String(t.result || '(无输出)').slice(0, 2000);
    return body.split('\n').map(l => `>   ↳ ${l}`).join('\n') + '\n';
  }
  const one = String(t.result || '').replace(/\s+/g, ' ').trim().slice(0, chars);
  return one ? `>   ↳ ${one}\n` : '';
}
function renderMarkdown(sess, { summaryOnly, toolResults = true, toolResultChars = 300 }) {
  const users = sess.turns.filter(t => t.role === 'user');
  const tools = sess.turns.filter(t => t.role === 'tool');
  const toolNames = [...new Set(tools.map(t => t.text.slice(2, t.text.indexOf('(')).trim()))];
  const head = [
    `**会话同步** · 工具: ${sess.tool} · 同步于 ${new Date().toLocaleString('zh-CN')}`,
    '',
    `- 会话: \`${sess.sessionId}\``,
    `- 轮次: ${users.length} 次提问 / ${sess.turns.filter(t => t.role === 'assistant').length} 次回复`,
    tools.length ? `- 工具调用: ${tools.length} 次 (${toolNames.slice(0, 6).join(', ')}${toolNames.length > 6 ? '…' : ''})` : '',
    sess.note ? `- 说明: ${sess.note}` : undefined,
    // 头部也会把第一条提问复述一遍：短会话和 --summary-only 是把头部原样发出去的，这里的提及同样要打断
    `- 首个请求: ${firstLine(cleanMentions(stripTags(users[0] && users[0].text)), 80) || '(空)'}`,
    sess.coverage ? `- 覆盖范围: ${sess.coverage}（会话文件只保留最近一段，更早的内容${sess.turns.some(t => t.role === 'summary') ? '见“上下文摘要”' : '不在其中'}）` : '',
    ''
  ].filter(x => x !== undefined).join('\n');
  if (summaryOnly) return head + '\n*(仅摘要模式，未附完整会话)*\n';
  const body = sess.turns.map(t => {
    // Cursor 的记录带每次提问的时间，一份对话常常跨好几天
    if (t.role === 'user') return `\n### 🧑 用户${t.time ? `（${t.time}）` : ''}\n\n${t.text}\n`;
    if (t.role === 'summary') return `\n### 📎 上下文摘要\n\n*（上下文被压缩时由系统生成，概括了此前的对话）*\n\n${t.text}\n`;
    if (t.role === 'assistant') return `\n### 🤖 ${TOOL_LABELS[sess.tool] || sess.tool}\n\n${t.text}\n`;
    let out = `\n> ${t.text}\n`;
    if (toolResults && t.result !== undefined) out += formatResult(t, toolResultChars);
    return out;
  }).join('');
  return head + '\n---\n' + cleanMentions(body);
}

// ---------- Multica 安全检查 ----------
// 字段取自 multica 0.14.0 的真实返回：issue 是扁平的 assignee_type / assignee_id（没有嵌套的 assignee 对象），
// 订阅者是 { user_type, user_id }。agent 认领或跑过 run 的 issue 上会自动挂着 agent 订阅者。
// agent 的 assignee_id、run 记录的 agent_id、订阅者的 user_id 是同一个 id。
// 读不到时返回 { error }，由调用方决定是中断发布还是只在预览里提示
function readIssueAgents(issueId) {
  const g = multicaTry(['issue', 'get', issueId, '--output', 'json']);
  const parsed = g.ok ? parseLine(g.out) : null;
  if (!parsed || typeof parsed !== 'object') return { error: `读取 issue ${issueId} 失败，检查 --issue 是否正确。` };
  const detail = parsed.data || parsed;
  // 查不到订阅者就无法确认安全：拒绝，而不是放行
  const r = multicaTry(['issue', 'subscriber', 'list', issueId, '--output', 'json']);
  if (!r.ok) return { error: `无法确认 issue ${issueId} 的订阅者（${firstLine(r.msg, 120)}）。为避免触发 agent，不能向它发布。` };
  const subs = parseLine(r.out);
  const list = Array.isArray(subs) ? subs : (subs && (subs.subscribers || subs.data));
  if (!Array.isArray(list)) return { error: `无法确认 issue ${issueId} 的订阅者（返回格式无法识别）。为避免触发 agent，不能向它发布。` };
  const agentSubscribers = list.filter(s => (s.user_type || s.type || s.kind || s.subscriber_type) === 'agent');
  return { assigneeType: detail.assignee_type, assigneeId: detail.assignee_id, agentSubscribers };
}
// 订阅者记录里只有 user_id。按 id 查 agent 的名字：被拦下时得让人知道是哪个 agent。
// 查不到、或查到的不是这个 id，返回 null（agent get 的返回里 name 可能带换行，压成一行）
function agentName(id) {
  if (!id) return null;
  const r = multicaTry(['agent', 'get', id, '--output', 'json']);
  const d = r.ok ? parseLine(r.out) : null;
  const a = d && (d.data || d);
  const name = a && a.id === id && typeof a.name === 'string' ? a.name.replace(/\s+/g, ' ').trim() : '';
  return name || null;
}
// 当前进程在 Multica agent run 内时的任务 id。daemon 的说明是注入 MULTICA_TASK_ID；但桌面版的 run 里实测只有
// MULTICA_TASK_ENV_FILE——一个 JSON 文件 {"active":true,"env":{"MULTICA_TASK_ID":…,"MULTICA_TOKEN":…}}，任务结束后
// 被清成 {"active":false}。环境变量没有时就从这个文件里取；只取任务 id，文件里的令牌不输出也不用
function taskId() {
  if (process.env.MULTICA_TASK_ID) return process.env.MULTICA_TASK_ID;
  const f = process.env.MULTICA_TASK_ENV_FILE;
  if (!f) return '';
  try {
    const d = JSON.parse(fs.readFileSync(f, 'utf8'));
    const id = d && d.env && d.env.MULTICA_TASK_ID;
    return d && d.active !== false && typeof id === 'string' ? id : '';
  } catch { return ''; }
}
// 当前进程若在 Multica agent run 内，返回它在 issue runs 里对应的记录
function currentRun(issueId) {
  const id = taskId();
  if (!id) return { taskId: id, run: null };
  const r = multicaTry(['issue', 'runs', issueId, '--active', '--output', 'json']);
  if (!r.ok) return { taskId: id, run: null };
  const d = parseLine(r.out);
  const runs = Array.isArray(d) ? d : ((d && (d.runs || d.data)) || []);
  return { taskId: id, run: runs.find(x => x && x.id === id) || null };
}
// 返回 null（可以发布），或者 { text, onTarget, fix }：
//   text     拒绝的原因
//   onTarget 原因是不是"这个 issue 上有 agent"。是的话记录还有别的去处可换（见 waysForward）；
//            参数用错、读不到 issue 时没有"换个目标"可言
//   fix      一定要发到这个 issue 时得先做完的事（命令行）。
// ownRun（--own-run）：允许 run 里的 agent 把记录发到自己这个 issue 上，但只放行"它是该 issue 上唯一的 agent"。
// run 里的 agent 不替人改 issue 上的人和订阅，这时 fix 为空
function safetyRefusal(issueId, ownRun) {
  const a = readIssueAgents(issueId);
  if (a.error) return { text: a.error, onTarget: false, fix: [] };
  // 订阅者记录里只有 user_id：显示成名字，每个订阅者配一条可直接执行的取消订阅命令。
  // 命令用 --user-id：精确匹配，也不用管名字里的空格和特殊字符（--user <名字> 是模糊匹配）；
  // 名字放在行尾的注释里，整行可以直接复制执行
  const describe = (x) => {
    const name = x.name || agentName(x.user_id);
    return {
      label: name || x.id || x.user_id,
      cmd: `multica issue subscriber remove ${issueId} ${x.user_id ? `--user-id ${x.user_id}` : '--user <agent名>'}${name ? `   # ${name}` : ''}`,
    };
  };
  const reassignCmd = `multica issue assign ${issueId} --to <你的名字>`;
  const unsubCmds = (list) => list.map(x => describe(x).cmd);
  // 拦人的订阅者：人的流程里是全部 agent 订阅者；--own-run 里去掉本次 run 自己的 agent
  let others = a.agentSubscribers;
  if (ownRun) {
    const { taskId: task, run } = currentRun(issueId);
    if (!task) return { text: '--own-run 只能在 Multica agent run 内使用（没有 MULTICA_TASK_ID，也没有可用的 MULTICA_TASK_ENV_FILE）。', onTarget: false, fix: [] };
    if (!run) return { text: `--own-run：当前任务 ${task} 不在 issue ${issueId} 的运行记录里（multica issue runs ${issueId} --output json），已拒绝发布。`, onTarget: false, fix: [] };
    if (run.squad_id) return { text: '--own-run：本次 run 属于 squad，无法确认不会触发 squad 里的其他 agent，已拒绝发布。', onTarget: true, fix: [] };
    if (a.assigneeType === 'squad') return { text: `issue ${issueId} 的 assignee 是 squad，评论可能触发 squad 里的 agent。`, onTarget: true, fix: [] };
    if (a.assigneeType === 'agent' && a.assigneeId !== run.agent_id) return { text: `issue ${issueId} 的 assignee 是另一个 agent，评论会触发它。`, onTarget: true, fix: [] };
    others = a.agentSubscribers.filter(s => s.user_id !== run.agent_id);
  } else if (a.assigneeType === 'agent') {
    // 实测：agent 被指派或在 issue 上跑过之后会一直是订阅者，把 assignee 换成人之后仍然会被拦
    const stillSubscribed = a.agentSubscribers.length ? '只把 assignee 换成人还不够：agent 被指派或在 issue 上跑过之后会一直是订阅者，换完还会被拦。' : '';
    return { text: `issue ${issueId} 的 assignee 是 agent，评论会触发它。${stillSubscribed}`, onTarget: true, fix: [reassignCmd, ...unsubCmds(a.agentSubscribers)] };
  } else if (a.assigneeType === 'squad') {
    return { text: `issue ${issueId} 的 assignee 是 squad，评论可能触发 squad 里的 agent。`, onTarget: true, fix: [reassignCmd, ...unsubCmds(a.agentSubscribers)] };
  }
  if (others.length) {
    const shown = others.map(describe);
    // --own-run：issue 上的其他订阅不由 run 里的 agent 去动，只给换目标这一条路
    return { text: `issue ${issueId} 有 agent 订阅者: ${shown.map(x => x.label).join('、')}，评论会触发。`, onTarget: true, fix: ownRun ? [] : shown.map(x => x.cmd) };
  }
  return null;
}
// 放进给用户执行的命令里：只含 shell 安全字符时原样写，其余（空格、引号、中文等）用单引号包起来。<…> 是留给用户填的占位符
function shellArg(s) {
  if (/^<[^<>\s]*>$/.test(s) || /^[A-Za-z0-9_@%+=:,./-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, `'\\''`)}'`;
}
// 被拒绝时给出走得通的路。命令由这次的参数推出来：去掉指向这个 issue 的参数（--issue、--parent 连同它们的值，--own-run），
// 换上别的目标。换过的目标先预览，所以一律以 --dry-run 结尾（这次本来就在预览时，它也只是挪到了末尾）
function waysForward(issueId, fix) {
  const kept = [];
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--issue' || argv[i] === '--parent') { i++; continue; }
    if (argv[i] === '--own-run' || argv[i] === '--dry-run') continue;
    kept.push(argv[i]);
  }
  const cmd = (...extra) => ['multica-sync', ...kept, ...extra, '--dry-run'].map(shellArg).join(' ');
  const retarget = ['       ' + cmd('--issue', '<issue-id>'), '       ' + cmd('--new')];
  if (!fix.length) {
    return ['可以这样做（不会触发 agent）：', '  换一个目标：发到一个人认领、没有 agent 订阅的 issue，或者新建一个 issue 专门存：', ...retarget].join('\n');
  }
  return [
    '可以这样做：',
    '  1. 换一个目标（都不会触发 agent）：发到一个人认领、没有 agent 订阅的 issue，或者新建一个 issue 专门存：',
    ...retarget,
    `  2. 一定要发到 ${issueId}：先做完下面这些（会改变别人的自动化，动之前先和相关的人确认），再原样重跑：`,
    ...fix.map(c => '       ' + c),
  ].join('\n');
}
// 评论触发的 run 只能回复到触发评论（平台规则）。没给 --parent 时，按本次 run 的记录自动带上
function autoParent(issueId) {
  const { run } = currentRun(issueId);
  return (run && run.trigger_comment_id) || null;
}
function createIssue(title, project) {
  const args = ['issue', 'create', '--title', cleanMentions(title), '--allow-duplicate', '--output', 'json'];
  if (project) args.push('--project', project);
  const out = multica(args);
  const d = parseLine(out);
  const id = (d && (d.id || (d.data && d.data.id))) || null;
  if (!id) die('创建 issue 失败: ' + out.slice(0, 200));
  return id;
}

// ---------- 发布（含降级链） ----------
function publish(issueId, md, o) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'multica-sync-'));
  try {
    const base = ['issue', 'comment', 'add', issueId];
    if (o.parent) base.push('--parent', o.parent);
    const inlinePost = () => {
      const f = path.join(tmp, 'comment.md');
      fs.writeFileSync(f, md);
      return multicaTry([...base, '--content-file', f, '--allow-external-file']);
    };
    if (o.inline || md.length <= INLINE_LIMIT) {
      const r = inlinePost();
      return r.ok ? { ok: true, channel: 'inline' } : r;
    }
    const summary = md.split('\n---\n')[0] + `\n\n*(完整会话 ${md.length} 字符，见附件)*`;
    const sf = path.join(tmp, 'summary.md');
    const full = path.join(tmp, `session-${Date.now()}.md`);
    fs.writeFileSync(sf, cleanMentions(summary));
    fs.writeFileSync(full, md);
    const r = multicaTry([...base, '--content-file', sf, '--attachment', full, '--allow-external-file']);
    if (r.ok) return { ok: true, channel: 'attachment' };
    info(`⚠ 附件通道失败（${firstLine(r.msg, 120)}），自动降级为内联全文`);
    const r2 = inlinePost();
    return r2.ok ? { ok: true, channel: 'inline (附件失败已降级)' } : r2;
  } finally { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} }
}

function confirm(q) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise(res => rl.question(q, a => { rl.close(); res(/^y(es)?$/i.test((a || '').trim())); }));
}

// 预览：短内容全给；长内容给开头和结尾。结尾是最近的内容，用来确认选中的是当前会话（能看到刚执行的命令）
function previewOf(md) {
  const HEAD = 600, TAIL = 400;
  return md.length <= HEAD + TAIL ? md : `${md.slice(0, HEAD)}\n\n…(中间省略 ${md.length - HEAD - TAIL} 字符)…\n\n${md.slice(-TAIL)}`;
}

// ---------- 发布前给疑似密钥打码 ----------
// 会话里常有 env 输出、配置文件、curl 命令。实测：Multica agent run 里 agent 执行了 cat "$MULTICA_TASK_ENV_FILE"，
// 输出里的 MULTICA_TOKEN 进了会话记录——工具输出哪怕截断到 300 字符也足够带出令牌，于是被原样发到了 issue 上。
// 只处理把握大的几类（已知前缀的令牌、私钥块、名字明显是密钥而值像随机串的赋值），其余不动
const SECRET_PATTERNS = [
  ['Multica 令牌', /\bmat_[A-Za-z0-9]{6,}/g],
  ['OpenAI / Anthropic 密钥', /\bsk-(?:ant-)?[A-Za-z0-9_-]{16,}/g],
  ['GitHub 令牌', /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/g],
  ['AWS 密钥', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
  ['Google API 密钥', /\bAIza[0-9A-Za-z_-]{35}\b/g],
  ['Slack 令牌', /\bxox[baprs]-[A-Za-z0-9-]{10,}/g],
  ['GitLab / HuggingFace / Shopify 令牌', /\b(?:glpat-[A-Za-z0-9_-]{20,}|hf_[A-Za-z0-9]{30,}|shpat_[A-Za-z0-9]{30,})/g],
  ['JWT', /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g],
  ['Bearer 令牌', /(?<=\bBearer\s+)[A-Za-z0-9._~+/-]{15,}/g], // 只打码令牌，保留 Bearer 这个词
  ['智谱 / BigModel 密钥', /\b[0-9a-f]{32}\.[A-Za-z0-9]{12,}\b/g],
];
const PRIVATE_KEY_BLOCK = /(-----BEGIN [A-Z ]*PRIVATE KEY-----)([\s\S]*?)(-----END [A-Z ]*PRIVATE KEY-----|$)/g;
// KEY=value / "KEY": "value"。值要同时含字母和数字、至少 16 位才像随机串：代码里的标识符（config.database.password）、
// 环境变量引用（process.env.X）、短口令都不会被误伤；*_id 是标识不是密钥，UUID 也不算
const ASSIGNED_SECRET = /((?:["'`]|^|\b)[A-Za-z0-9_.-]*(?:token|api[_-]?key|secret|password|passwd|authorization|credential)(?![_-]?id)[A-Za-z0-9_.-]*["'`]?\s*(?::=|=>|[:=])\s*["'`]?)([A-Za-z0-9_\-./+=]{16,})/gi;
const looksLikeUUID = (v) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
function redactSecrets(text) {
  const hits = {};
  const bump = (kind) => { hits[kind] = (hits[kind] || 0) + 1; };
  let out = String(text).replace(PRIVATE_KEY_BLOCK, (m, begin, body, end) => {
    if (!body.trim()) return m;
    bump('私钥');
    return `${begin}[已打码]${end}`;
  });
  for (const [kind, re] of SECRET_PATTERNS) {
    out = out.replace(re, () => { bump(kind); return '[已打码]'; });
  }
  out = out.replace(ASSIGNED_SECRET, (m, head, value) => {
    if (!/[A-Za-z]/.test(value) || !/\d/.test(value) || looksLikeUUID(value)) return m;
    bump('密钥赋值');
    return `${head}[已打码]`;
  });
  return { text: out, hits };
}

// ---------- push ----------
async function cmdPush(o) {
  // 1. 定位内容
  let sess;
  if (o.file) {
    const f = path.resolve(o.file);
    if (!fs.existsSync(f)) die('文件不存在: ' + f);
    if (/\.(md|markdown)$/i.test(f)) {
      sess = { tool: 'file', turns: [], sessionId: path.basename(f), raw: fs.readFileSync(f, 'utf8') };
    } else if (f.endsWith('.jsonl')) {
      const first = fs.readFileSync(f, 'utf8').split('\n')[0];
      if (!parseLine(first)) die('无法识别的 jsonl 格式: ' + f);
      sess = renderBy(jsonlFormat(f) || 'claude', f);
    } else die('--file 仅支持 .md / .markdown / .jsonl');
  } else {
    const c = pickSession(o);
    sess = renderBy(c.tool, c.f);
  }

  // 2. 渲染，然后给疑似密钥打码（预览和发布用的是同一份内容）
  let md = sess.tool === 'file'
    ? `**会话同步** · 来源文件 · 同步于 ${new Date().toLocaleString('zh-CN')}\n\n---\n\n${cleanMentions(sess.raw)}`
    : renderMarkdown(sess, { summaryOnly: o.summaryOnly, toolResults: !o.noToolResults, toolResultChars: parseInt(o.toolResultChars || '300', 10) });
  const redacted = redactSecrets(md);
  md = redacted.text;
  const users = sess.turns.filter(t => t.role === 'user');
  const realUser = users.find(t => !t.text.startsWith('<') && !/^You are running/.test(t.text));
  info(`📄 内容: ${sess.tool} · ${users.length} 轮提问 · ${md.length} 字符`);
  const redactTotal = Object.values(redacted.hits).reduce((a, b) => a + b, 0);
  if (redactTotal) info(`⚠ 内容里有 ${redactTotal} 处疑似密钥，已打码（${Object.entries(redacted.hits).map(([k, n]) => `${k} ×${n}`).join('，')}）。如果其中有仍然有效的密钥，请尽快轮换`);

  // 3. 确定 issue：--issue 指定的 > 当前目录绑定的；--new 是这次新建一个，不看绑定
  const links = loadLinks();
  let issueId = o.issue || (o.new ? '' : (links[cwdKey()] || {}).issueId);
  const newTitle = TITLE_PREFIX + (o.title || firstLine(stripTags((realUser || {}).text || ''), 50) || sess.sessionId);
  if (o.dryRun) {
    if (!issueId) info(`🔀 dry-run: 将创建新 issue「${newTitle}」并发布（正式发布需加 --yes）`);
    else {
      info(`🔀 dry-run: 将评论到 issue ${issueId}${o.parent ? `（回复评论 ${o.parent}）` : taskId() ? '（在 Multica agent run 内：评论触发的 run 会自动回复到触发评论）' : ''}`);
      // 预览阶段就把拦截原因摆出来，免得用户确认了才发布失败；这里只做只读检查，不发布
      const why = safetyRefusal(issueId, o.ownRun);
      // 原因后面跟上走得通的做法，用户（或 agent）不用再自己琢磨下一步
      info(why ? `⚠ 正式发布会被拒绝：${why.text}${why.onTarget ? `\n${waysForward(issueId, why.fix)}` : ''}` : '✓ 目标 issue 安全检查通过');
    }
    info('\n--- 预览 ---\n' + previewOf(md));
    return;
  }
  let created = false;
  if (!issueId) {
    if (!o.yes) {
      if (process.stdin.isTTY && process.stdout.isTTY) {
        const ok = await confirm(`将创建新 issue「${newTitle}」并发布，继续? [y/N] `);
        if (!ok) { info('已取消，未创建任何内容。'); return; }
      } else {
        die(`${o.new ? '--new 是新建 issue 并发布' : '未指定 --issue 且当前目录未 link，将新建 issue 并发布'}。非交互环境请加 --yes（先 --dry-run 预览并让用户确认），或先 multica-sync link <issue-id>。`);
      }
    }
    issueId = createIssue(newTitle, o.project);
    created = true;
    info(`🆕 已创建 issue ${issueId}（无 assignee、无订阅者 → 评论不会触发 agent）`);
  } else {
    const why = safetyRefusal(issueId, o.ownRun);
    if (why) die(`没有发布：${why.text}${why.onTarget ? `\n\n${waysForward(issueId, why.fix)}` : ''}`);
    info(`🎯 目标 issue ${issueId} 安全检查通过${o.ownRun ? '（--own-run：记录到本次 run 自己的 issue）' : ''}`);
  }
  if (!o.parent) {
    const p = autoParent(issueId);
    if (p) { o.parent = p; info(`🔁 当前在 Multica agent run 内，自动回复到触发评论 ${p}`); }
  }

  // 4. 发布；新建的 issue 发布失败就撤销它（目录绑定只在发布成功后才写，所以不会留下失效绑定）
  const r = publish(issueId, md, o);
  if (!r.ok) {
    if (created) {
      const c = multicaTry(['issue', 'status', issueId, 'cancelled']);
      info(c.ok ? `⚠ 发布失败，已自动撤销本次新建的 issue ${issueId}` : `⚠ 发布失败，且自动撤销 issue ${issueId} 也失败，请手动处理`);
    }
    let hint = '';
    if (taskId() && !o.parent) hint = '\n  当前在 Multica agent run 内：评论触发的 run 只能回复到触发评论。可用 `multica issue runs <issue-id> --output json` 找到 id 等于任务 id 的记录，把它的 trigger_comment_id 作为 --parent 传入。';
    die(`发布失败:\n  ${r.msg}${hint}`);
  }
  // 绑定是给人在自己的项目目录里重复同步用的；agent run 的工作目录是每个任务一份的临时目录，不绑定
  if (!taskId()) {
    links[cwdKey()] = { issueId, tool: sess.tool, updatedAt: new Date().toISOString() };
    saveLinks(links);
  }
  info(`💬 已发布（通道: ${r.channel}）→ issue ${issueId}`);
  info('✅ 同步完成');
}

// ---------- sessions / status / link / unlink / init ----------
function cmdSessions(o) {
  const limit = parseInt(o.limit || '20', 10);
  if (!(limit > 0)) die('--limit 需要一个正整数');
  const items = listCandidates(o);
  if (!items.length) die(`没有找到会话。${o.all ? '' : '换个项目目录运行，或加 --all 全盘扫描。'}`);
  info(`共 ${items.length} 个会话（${o.all ? '全盘' : '当前目录的 claude、cursor 对话，和全部 zcode 会话'}），按时间倒序前 ${Math.min(limit, items.length)} 个:\n`);
  for (const c of items.slice(0, limit)) info(describeSession(c));
  info('\n同步某一个: multica-sync push --session <上面的 id> --dry-run   # 先预览，确认是当前会话再发布');
}
function cmdStatus() {
  const l = loadLinks()[cwdKey()];
  let server = '未知';
  try { server = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.multica', 'config.json'), 'utf8')).server_url || '默认'; } catch {}
  info(`multica CLI: ${multicaBin()}${process.env.MULTICA_CLI_PATH ? '（来自 MULTICA_CLI_PATH）' : '（来自 PATH）'}`);
  info(`Multica server: ${server}`);
  info(`当前目录: ${process.cwd()}`);
  info(l ? `已关联 issue: ${l.issueId} (${l.tool}, 更新于 ${l.updatedAt})` : '未关联 issue（push 时将创建新 issue，或先 link <issue-id>）');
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

// ---------- 参数解析 ----------
const COMMANDS = ['push', 'sessions', 'status', 'link', 'unlink', 'init'];
const BOOL_FLAGS = new Set(['summary-only', 'no-tool-results', 'inline', 'dry-run', 'yes', 'latest', 'all', 'own-run', 'new']);
const VALUE_FLAGS = new Set(['tool', 'session', 'file', 'issue', 'parent', 'title', 'project', 'tool-result-chars', 'limit']);
const FLAG_MAP = { 'summary-only': 'summaryOnly', 'no-tool-results': 'noToolResults', 'tool-result-chars': 'toolResultChars', 'dry-run': 'dryRun', 'own-run': 'ownRun' };

function parseArgs(argv) {
  const cmd = argv[0];
  if (!cmd || cmd === 'help' || cmd === '-h' || cmd === '--help') return { cmd: 'help', opts: { topic: argv[1] } };
  if (cmd === 'version' || cmd === '--version' || cmd === '-v') return { cmd: 'version', opts: {} };
  if (!COMMANDS.includes(cmd)) {
    die(`未知命令: ${cmd}（可用: ${COMMANDS.join(', ')}；--help 查看用法）`);
  }
  const opts = { _: [] };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') return { cmd: 'help', opts: { topic: cmd } };
    if (!a.startsWith('--')) { opts._.push(a); continue; }
    const name = a.replace(/^--/, '');
    if (BOOL_FLAGS.has(name)) opts[FLAG_MAP[name] || name] = true;
    else if (VALUE_FLAGS.has(name)) {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) die(`--${name} 需要一个值`);
      opts[FLAG_MAP[name] || name] = v;
    } else die(`未知参数: ${a}（--help 查看用法）`);
  }
  // 位置参数只有 link <issue-id> 用；其余命令收到位置参数多半是漏写了 --file / --session，不能静默忽略
  if (cmd !== 'link' && opts._.length) die(`未知参数: ${opts._[0]}（--help 查看用法；文件用 --file，会话用 --session）`);
  if (opts.tool && !['auto', 'claude', 'zcode', 'cursor'].includes(opts.tool)) die(`--tool 只支持 auto|claude|zcode|cursor，收到: ${opts.tool}`);
  // --new 是"这次新建一个 issue 发布"，和"发到哪个已有 issue"的参数互斥
  const pointsToExisting = { issue: '--issue 指向的是已有的 issue', parent: '--parent 是已有 issue 上的评论', ownRun: '--own-run 是记录到本次 run 自己的 issue' };
  const clash = Object.keys(pointsToExisting).find(k => opts.new && opts[k]);
  if (clash) die(`--new 和 --${clash.replace(/[A-Z]/g, c => '-' + c.toLowerCase())} 不能同时用：--new 是新建一个 issue 发布，${pointsToExisting[clash]}`);
  return { cmd, opts };
}

function usage(topic) {
  if (topic === 'push') {
    info(`multica-sync push — 同步会话/文件到 Multica issue

  --session <id>     指定会话 id（文件名前缀匹配；claude、cursor 全盘 + zcode 全盘）
  --file <path>      上传本地聊天记录文件（.md 直接同步；.jsonl 自动识别 claude/zcode/cursor 格式）
  --latest           多候选时显式取最新（发布前先用 --dry-run 核对"首个请求"）
  --tool auto|claude|zcode|cursor   cursor 是 Cursor 的 agent 对话记录（只有名称和参数，没有工具输出）
  --issue <id>       目标 issue（缺省用当前目录 link 的 issue，否则新建）
  --new              这次新建一个 issue 发布，不看当前目录的绑定（不能和 --issue / --parent / --own-run 同用）
  --parent <cid>     回复到指定评论线程。在 Multica agent run 内会按本次 run 自动带上
  --title <t>        新建 issue 的标题（自动加 [sync] 前缀）
  --project <id>     新建 issue 归属项目
  --summary-only     只发摘要
  --no-tool-results  不带工具输出
  --tool-result-chars <n>  工具输出截断长度（默认 300）
  --inline           强制全文内联（不走附件）
  --own-run          在 Multica agent run 内，记录到本次 run 自己的 agent issue（该 issue 上不能有其他 agent）
  --dry-run          只预览不发布
  --yes              非交互环境下确认新建 issue（交互环境改为 y/N 询问）`);
    return;
  }
  info(`multica-sync v${VERSION} — 同步本地 AI 会话/聊天记录到 Multica（纯记录，不触发 agent）

用法:
  multica-sync push [--session ID | --file PATH | --latest] [--issue ID | --new] [--parent COMMENT-ID]
                     [--title T] [--project ID] [--summary-only] [--no-tool-results]
                     [--tool-result-chars N] [--inline] [--own-run] [--dry-run] [--yes]
  multica-sync sessions [--limit N] [--all] [--tool auto|claude|zcode|cursor]   列出本地会话（id + 首句预览）
  multica-sync status                          查看当前目录关联状态
  multica-sync link <issue-id>                 手动关联 issue
  multica-sync unlink                          解除关联
  multica-sync init                            为检测到的工具安装 skill（claude / zcode / cursor）

发布通道: ≤${INLINE_LIMIT} 字符内联；更长走 摘要+附件；附件失败自动降级内联全文。
子命令用法: multica-sync help push`);
}

// ---------- 入口 ----------
(async () => {
  const { cmd, opts } = parseArgs(process.argv.slice(2));
  switch (cmd) {
    case 'help': usage(opts.topic); break;
    case 'version': info(`multica-sync v${VERSION}`); break;
    case 'push': await cmdPush(opts); break;
    case 'sessions': cmdSessions(opts); break;
    case 'status': cmdStatus(); break;
    case 'init': cmdInit(); break;
    case 'link': {
      const id = opts._[0]; if (!id) die('用法: multica-sync link <issue-id>');
      const links = loadLinks(); links[cwdKey()] = { issueId: id, updatedAt: new Date().toISOString() }; saveLinks(links);
      info(`🔗 ${process.cwd()} → issue ${id}`); break;
    }
    case 'unlink': { const links = loadLinks(); delete links[cwdKey()]; saveLinks(links); info('已解除关联'); break; }
  }
})().catch(e => die(e && e.stack ? e.stack.split('\n').slice(0, 3).join('\n') : String(e)));
