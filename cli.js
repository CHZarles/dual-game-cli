'use strict';

// 一个无聊的小游戏 · 终端版
// 复用 server.js 的房间接口：同一个邀请码、同一个裁判，
// 开两个终端就能对打，也可以和浏览器里的对手打。
// 零依赖，只用 Node 内置模块和全局 fetch（Node 20+）。
//
// 整屏界面：顶上一条窗口栏，下面是固定的战况卡，中间是滚动的对话流，
// 底下是提示条和输入行。整屏铺一层自己的底色，终端本身透什么颜色都不影响。
//
// --claude 换个皮：整屏装成 Claude Code，不铺底色、用终端自己的前景色，
// 对话流是 > 和 ⏺，输入行是一条 > ，底下一条快捷键条；/ 弹出命令菜单。

const fs = require('node:fs');
const path = require('node:path');

const SESSION_FILE = path.join(__dirname, '.cli-sessions.json');
const PING_MS = 15000;
const RECONNECT_MS = 3000;
const MAX_TEXT = 200;

const DEFAULT_BASE = 'http://127.0.0.1:5000';
const LOW_HP = '#ff6b60';
const TITLE_INK = '#8b7cff';

let BASE = DEFAULT_BASE;
let COLOR = true;
let CLAUDE = false;   // 伪装模式：界面和交互装成 Claude Code
let TOKEN = '';
let CODE = '';
let NAME = '';
let running = true;
let stopping = false;
let pingTimer = null;
let eventCtl = null;

const ui = {
  view: null,
  screen: false,     // 占着整屏（非交互模式不占）
  scroll: 0,         // 对话流往上翻了几行，0 就是贴底
  total: 0,          // 上一帧一共多少行，翻着看时新内容进来别乱跳
  cut: 0,            // /clear 之后只看这一段之后的历史
  plain: 0,          // 非交互模式下已经打印过的历史条目数
  said: {},          // 非交互模式下已经播报过的事件，免得重连后复述
  local: [],         // 只属于本机的提示：命令回显、断线、报错
};

const inp = {
  chars: [],         // 一行按码位拆开，光标位置才好算
  cur: 0,
  hist: [],
  hi: -1,
  draft: '',
  sel: 0,            // 伪装模式：命令菜单里选中的那一行
  menuOff: false,    // Esc 收起菜单后，别让它一按就弹回来
};

const queue = [];
let chain = Promise.resolve();

// ─────────────────────────── 参数 ───────────────────────────

function parseArgs(argv) {
  const o = {
    server: process.env.DUAL_GAME_SERVER || 'http://127.0.0.1:5000',
    code: '',
    name: '',
    token: '',
    color: !!process.stdout.isTTY && !process.env.NO_COLOR,
    claude: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    let a = argv[i];
    let v;
    const eq = a.indexOf('=');
    if (a.startsWith('--') && eq > 0) {
      v = a.slice(eq + 1);
      a = a.slice(0, eq);
    }

    switch (a) {
      case '-s': case '--server': o.server = v == null ? argv[++i] : v; break;
      case '-c': case '--code': o.code = v == null ? argv[++i] : v; break;
      case '-n': case '--name': o.name = v == null ? argv[++i] : v; break;
      case '-t': case '--token': o.token = v == null ? argv[++i] : v; break;
      case '--claude': case '--incognito': case '--disguise': o.claude = true; break;
      case '--no-color': o.color = false; break;
      case '--color': o.color = true; break;
      case '-h': case '--help': o.help = true; break;
      default:
        if (a.startsWith('-')) {
          process.stderr.write('不认识的选项：' + a + '\n（node cli.js --help 看看用法）\n');
          process.exit(2);
        }
    }
  }

  return o;
}

function normalizeBase(s) {
  let raw = String(s || '').trim();
  if (!raw) raw = DEFAULT_BASE;
  if (!/^https?:\/\//i.test(raw)) raw = 'http://' + raw;
  return raw.replace(/\/+$/, '');
}

function usage() {
  const t = (s, fg, o) => paint(s, fg, o);
  return [
    t('一个无聊的小游戏 · 终端版', TITLE_INK, { bold: true }),
    '',
    t('用法', null, { bold: true }),
    '  node cli.js [选项]',
    '',
    t('选项', null, { bold: true }),
    '  -s, --server <url>   服务地址，默认 http://127.0.0.1:5000',
    '  -c, --code <code>    邀请码；不给会问',
    '  -n, --name <name>    昵称；不给会问',
    '  -t, --token <token>  直接指定会话令牌（一般不用）',
    '      --claude         伪装模式：界面装成 Claude Code（--incognito 同义）',
    '      --no-color       关掉颜色，整块背景也一起关掉',
    '      --color          强制开颜色（管道里也能上色）',
    '  -h, --help           看这页',
    '',
    t('对局中', null, { bold: true }),
    '  直接敲一句话回车   轮到你时出手；没轮到你时是对方看得见的场外话',
    '  /roll              投一颗 20 面幸运骰（每手一次）',
    '  /chat <话>         场外话（也可以不加 /chat 直接说）',
    '  /retry             裁判走神后重新判定',
    '  /restart           重开一局（对方要同意）',
    '  /yes  /no          同意 / 拒绝对方的重开请求',
    '  /clear             清掉对话流，从头看',
    '  /leave             离开房间，把座位让出来',
    '  /quit              退出（座位留给自己，回来还是你）',
    '',
    t('键盘', null, { bold: true }),
    '  Tab 补全命令    → 吃掉灰色提示    ↑ ↓ 翻自己敲过的句子',
    '  PgUp PgDn 翻对话流    Ctrl+L 重画整屏    Ctrl+C 清行／退出',
    '',
    '两个人玩：各开一个终端，服务地址填同一个，邀请码填一样、名字填不一样，',
    '先开的人会把邀请码印在窗口里。',
    '会话令牌存在 .cli-sessions.json，下次用同一个名字进来还是原来的座位。',
  ].join('\n');
}

// ─────────────────────────── 颜色与宽度 ───────────────────────────

function rgbOf(hex) {
  const s = /^#[0-9a-fA-F]{6}$/.test(String(hex || '')) ? hex : '#1d1b19';
  return [
    parseInt(s.slice(1, 3), 16),
    parseInt(s.slice(3, 5), 16),
    parseInt(s.slice(5, 7), 16),
  ];
}

function hexOf(rgb) {
  return '#' + rgb.map((n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0')).join('');
}

function mixHex(a, b, t) {
  const A = rgbOf(a);
  const B = rgbOf(b);
  const k = Math.max(0, Math.min(1, Number(t) || 0));
  return hexOf([A[0] + (B[0] - A[0]) * k, A[1] + (B[1] - A[1]) * k, A[2] + (B[2] - A[2]) * k]);
}

// 给非整屏的输出用（管道、--help），整屏那套走 segOut
function sgr(hex, opts) {
  if (!COLOR) return '';
  const o = opts || {};
  const codes = [];
  if (o.bold) codes.push('1');
  if (o.dim) codes.push('2');
  if (o.italic) codes.push('3');
  if (o.underline) codes.push('4');
  if (o.strike) codes.push('9');
  if (hex) codes.push('38;2;' + rgbOf(hex).join(';'));
  return codes.length ? '\x1b[' + codes.join(';') + 'm' : '';
}

function paint(text, hex, opts) {
  if (!COLOR) return String(text);
  const open = sgr(hex, opts);
  return open ? open + text + '\x1b[0m' : String(text);
}

const ANSI_RE = /\x1b\[[0-9;]*m/g;
const stripAnsi = (s) => String(s).replace(ANSI_RE, '');

function stripMd(s) {
  return String(s == null ? '' : s)
    .replace(/\*\*/g, '')
    .replace(/==/g, '')
    .replace(/~~/g, '')
    .replace(/\*/g, '');
}

// 中文、emoji 算两格；对齐、折行、光标位置全靠它
function charWidth(cp) {
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x2329 || cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x1f900 && cp <= 0x1f9ff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) return 2;
  return 1;
}

function strWidth(s) {
  let w = 0;
  for (const ch of String(s)) w += charWidth(ch.codePointAt(0));
  return w;
}

function padEnd(s, n) {
  const str = String(s);
  return str + ' '.repeat(Math.max(0, n - strWidth(str)));
}

// 按显示宽度截断，末尾补省略号
function clip(s, w) {
  const str = String(s == null ? '' : s);
  if (w <= 0) return '';
  if (strWidth(str) <= w) return str;
  let out = '';
  let used = 0;
  for (const ch of str) {
    const cw = charWidth(ch.codePointAt(0));
    if (used + cw > w - 1) break;
    out += ch;
    used += cw;
  }
  return out + '…';
}

// 底色不再跟着世界那张纸走：纸偏亮，原样搬到终端里只会糊成一片。
// 换成一套固定的深色底，每个世界从一组挑过的强调色里取一个，色相不同但明度可控。
const SKIN = {
  bg: '#0b0d12',
  panel: '#151a23',
  ink: '#e9ecf4',
  inkSoft: '#a3adc0',
  muted: '#68728a',
  rule: '#232b3a',
  hp: '#e5484d',
  hpLow: '#ff6b5e',
};

// 强调色都压在近黑底上试过，够亮也够沉
const ACCENTS = ['#8b7cff', '#3dd6b5', '#4fa8ff', '#f0a63c', '#ef7aa9', '#9ad24d'];

function hash32(s) {
  let h = 2166136261;
  for (const ch of String(s)) {
    h ^= ch.codePointAt(0);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function skinOf(seed) {
  const seal = ACCENTS[hash32(seed) % ACCENTS.length];
  return {
    bg: SKIN.bg,
    panel: SKIN.panel,
    from: SKIN.bg,
    to: SKIN.bg,
    ink: SKIN.ink,
    inkSoft: SKIN.inkSoft,
    muted: SKIN.muted,
    rule: SKIN.rule,
    hp: SKIN.hp,
    hpLow: SKIN.hpLow,
    seal,
    glow: {
      lo: mixHex(seal, SKIN.bg, 0.45),
      mid: mixHex(seal, '#ffffff', 0.25),
      hi: mixHex(seal, '#ffffff', 0.5),
    },
  };
}

let palCache = { key: '', skin: null };

function paletteOf(v) {
  const seed = v && v.world ? v.world.name + '|' + (v.world.tag || '') : 'lobby';
  if (palCache.key === seed && palCache.skin) return palCache.skin;
  const skin = skinOf(seed);
  palCache = { key: seed, skin };
  return skin;
}

// ─────────────────────────── 片段 ───────────────────────────
// 一整屏每帧重画，所以文本先拆成「带样式的片段」，再按宽度折行、裁切、上色。

function segWidth(segs) {
  let w = 0;
  for (const s of segs || []) w += strWidth(s.t || '');
  return w;
}

function sameStyle(a, b) {
  return a.fg === b.fg && a.bg === b.bg && !!a.bold === !!b.bold && !!a.italic === !!b.italic
    && !!a.strike === !!b.strike && !!a.underline === !!b.underline && !!a.dim === !!b.dim;
}

// 行内 Markdown：**粗** *斜* ==扫光== ~~删除~~，样式跟着片段走，不会把 ** 劈成两半
function mdSegs(src, base, pal) {
  const s = String(src == null ? '' : src);
  const segs = [];
  const st = { bold: false, italic: false, strike: false, glow: false };
  let buf = '';

  const flush = () => {
    if (!buf) return;
    segs.push({
      t: buf,
      fg: st.glow ? (pal.glow && pal.glow.mid) || pal.seal : base,
      bold: st.bold,
      italic: st.italic,
      strike: st.strike,
      underline: st.glow,
    });
    buf = '';
  };

  const chars = Array.from(s);
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    const next = chars[i + 1];
    if (ch === '*' && next === '*') { flush(); st.bold = !st.bold; i++; continue; }
    if (ch === '=' && next === '=') { flush(); st.glow = !st.glow; i++; continue; }
    if (ch === '~' && next === '~') { flush(); st.strike = !st.strike; i++; continue; }
    if (ch === '*') { flush(); st.italic = !st.italic; continue; }
    buf += ch;
  }

  flush();
  return segs;
}

function wrapSegs(segs, width) {
  const w = Math.max(4, Number(width) || 4);
  const lines = [[]];
  let used = 0;

  for (const seg of segs || []) {
    for (const ch of Array.from(String(seg.t || ''))) {
      const cw = charWidth(ch.codePointAt(0));
      if (used + cw > w && used > 0) { lines.push([]); used = 0; }
      const cur = lines[lines.length - 1];
      const last = cur[cur.length - 1];
      if (last && sameStyle(last, seg)) last.t += ch;
      else cur.push({ t: ch, fg: seg.fg, bg: seg.bg, bold: seg.bold, italic: seg.italic, strike: seg.strike, underline: seg.underline });
      used += cw;
    }
  }

  return lines;
}

// 一段带样式的话 → 若干行，段间留空行，开头缩进两格
function proseLines(text, pal, width) {
  const lines = [];
  let blank = false;
  const w = Math.max(8, width);

  for (const raw of String(text || '').split('\n')) {
    const line = raw.replace(/\s+$/, '');
    if (!line.trim()) {
      if (!blank && lines.length) { lines.push([]); blank = true; }
      continue;
    }
    blank = false;
    const bullet = /^[-*·]\s+/.test(line);
    const body = bullet ? '• ' + line.replace(/^[-*·]\s+/, '') : line;
    for (const l of wrapSegs(mdSegs(body, pal.ink, pal), w - 2)) lines.push([{ t: '  ' }, ...l]);
  }

  while (lines.length && !lines[lines.length - 1].length) lines.pop();
  return lines;
}

// 一段片段在格子里的样子：每段都把底色重新铺一遍，段之间的 reset 才不会把背景割断
function segOut(seg, bg) {
  const text = String(seg.t == null ? '' : seg.t);
  if (!COLOR) return text;

  const fill = seg.bg || bg;
  let s = '\x1b[0m';
  if (fill) s += '\x1b[48;2;' + rgbOf(fill).join(';') + 'm';
  if (seg.fg) s += '\x1b[38;2;' + rgbOf(seg.fg).join(';') + 'm';

  const at = [];
  if (seg.bold) at.push('1');
  if (seg.dim) at.push('2');
  if (seg.italic) at.push('3');
  if (seg.underline) at.push('4');
  if (seg.strike) at.push('9');
  if (at.length) s += '\x1b[' + at.join(';') + 'm';

  return s + text;
}

// 正好 width 格：不够用底色补齐，多了按宽度裁掉，宽字符不会被劈成半个
function cells(segs, width, bg) {
  const w = Math.max(0, Number(width) || 0);
  let s = '';
  let used = 0;
  let full = false;

  for (const seg of segs || []) {
    if (full) break;
    let buf = '';
    for (const ch of Array.from(String(seg.t == null ? '' : seg.t))) {
      const cw = charWidth(ch.codePointAt(0));
      if (used + cw > w) { full = true; break; }
      buf += ch;
      used += cw;
    }
    if (buf) s += segOut({ ...seg, t: buf }, bg);
  }

  if (used < w) s += segOut({ t: ' '.repeat(w - used) }, bg);
  return s;
}

// 左右两段，中间拿空格顶开
function joinLR(left, right, width) {
  const lw = segWidth(left);
  const rw = segWidth(right);
  if (!right || !right.length) return left;
  if (lw + rw + 1 > width) return left;
  return [...left, { t: ' '.repeat(Math.max(1, width - lw - rw)) }, ...right];
}

// 状态胶囊：两端各一个半格块收圆，主体整格铺底色，字压深色保证清晰
const PILLS = ['#f4685a', '#f0a03c', '#e8c547', '#4ecfa4', '#4bb8e8', '#7f8cff', '#b57bff', '#ef7ab4', '#95c95a'];

function pillSegs(text) {
  const s = String(text);
  if (!COLOR) return [{ t: '[' + s + ']' }];
  const bg = PILLS[hash32(s) % PILLS.length];
  return [
    { t: '▌', fg: bg },
    { t: ' ' + s + ' ', fg: '#0c0e13', bg },
    { t: '▐', fg: bg },
  ];
}

function pillRow(tags, budget) {
  const segs = [];
  let used = 0;
  for (const t of tags || []) {
    const p = pillSegs(t);
    const w = segWidth(p) + (segs.length ? 1 : 0);
    if (used + w > budget) break;
    if (segs.length) segs.push({ t: ' ' });
    segs.push(...p);
    used += w;
  }
  return segs;
}

// ─────────────────────────── 对话流 ───────────────────────────

function num(n) {
  return Math.max(0, Math.round(Number(n) || 0)).toLocaleString('en-US');
}

function luckWord(n) {
  if (n <= 5) return '手气很背，硬攻容易翻车';
  if (n <= 10) return '运气一般';
  if (n <= 15) return '手气不错';
  return '大吉，这一手要出彩';
}

// 空座位在服务端只是拿槽位字母顶着，画出来会像个人叫「B」
function seatName(v, slot) {
  const n = v && v.names ? v.names[slot] : slot;
  if (n !== slot) return n || slot;
  if (v && (v.phase === 'waiting' || v.phase === 'starting')) return '空位';
  return n;
}

// 结算这一行当成战报：标签压暗，数值给颜色，扫一眼就知道这一手多重
function footerSegs(h, pal) {
  const bits = [];
  const put = (label, val, fg) => bits.push([
    { t: label, fg: pal.muted },
    { t: ' ' + val, fg: fg || pal.seal, bold: true },
  ]);
  if (h.title) put('招式', '「' + h.title + '」', pal.inkSoft);
  if (h.damage) put('伤害', num(h.damage), LOW_HP);
  if (h.absorbed) put('挡下', num(h.absorbed), pal.inkSoft);
  if (h.trueDamage) put('真伤', num(h.trueDamage), LOW_HP);
  if (h.heal) put('回血', num(h.heal), pal.glow.hi);
  if (h.guard) put('护盾', '+' + num(h.guard), pal.ink);
  if (h.selfDamage) put('自伤', num(h.selfDamage), LOW_HP);
  if (!bits.length) return null;

  const segs = [{ t: '↳ ', fg: pal.rule }];
  bits.forEach((b, i) => {
    if (i) segs.push({ t: '  ·  ', fg: pal.rule });
    segs.push(...b);
  });
  return segs;
}

// 整屏模式下说话人当头，跟在聊天框里一样；管道模式下留一个行首记号方便定位
function turnHead(n, who, pal, rich) {
  if (!rich) {
    return [
      { t: '▌ ', fg: pal.seal },
      { t: '第 ' + n + ' 手', fg: pal.muted },
      { t: ' · ', fg: pal.rule },
      { t: who, fg: pal.seal, bold: true },
    ];
  }
  return [
    { t: who, fg: pal.seal, bold: true },
    { t: '  第 ' + n + ' 手', fg: pal.muted },
  ];
}

// 出招的原话压成引用块，和旁白分开
function actionLines(text, pal, width, rich) {
  return wrapSegs([{ t: text, fg: pal.inkSoft }], width - 2)
    .map((l, i) => [{
      t: rich ? '│ ' : (i === 0 ? '▏ ' : '  '),
      fg: rich ? pal.muted : pal.rule,
    }, ...l]);
}

function turnBlock(h, v, width, rich) {
  const pal = paletteOf(v);
  const out = [[]];

  out.push(turnHead(h.n, v.names[h.actor] || h.actor, pal, rich));
  for (const l of actionLines(h.action, pal, width, rich)) out.push(l);

  for (const l of proseLines(h.narration, pal, width)) out.push(l);

  const foot = footerSegs(h, pal);
  if (foot) for (const l of wrapSegs(foot, width - 4)) out.push([{ t: '  ' }, ...l]);

  out.push([]);
  return out;
}

function sysBlock(h, v, width) {
  const pal = paletteOf(v);

  // 重开的来回由 restart 提示自己说，别再复述一遍服务端字幕
  if (h.kind === 'restart') return [];
  if (h.kind === 'world') {
    if (h.text === '正在铺开世界…') return [];
    if (String(h.text).startsWith('世界「') && v.world) {
      return [[], [
        { t: '❖ ', fg: pal.seal },
        { t: v.world.name, fg: pal.seal, bold: true },
        { t: ' · ' + v.world.tag, fg: pal.muted },
      ]];
    }
  }

  return wrapSegs([{ t: String(h.text == null ? '' : h.text), fg: pal.muted }], width - 2)
    .map((l) => [{ t: '· ', fg: pal.rule }, ...l]);
}

function chatBlock(h, v, width) {
  const pal = paletteOf(v);
  const who = v && v.names ? (v.names[h.slot] || h.slot) : h.slot;
  const head = [{ t: who + '：', fg: pal.inkSoft, bold: true }];
  const w = Math.max(8, width - segWidth(head));
  return wrapSegs([{ t: h.text, fg: pal.inkSoft }], w)
    .map((l, i) => (i === 0 ? [...head, ...l] : [{ t: '  ' }, ...l]));
}

function blockFor(h, v, width, rich) {
  if (h.type === 'turn') return turnBlock(h, v, width, rich);
  if (h.type === 'sys') return sysBlock(h, v, width);
  if (h.type === 'chat') return chatBlock(h, v, width);
  return [];
}

// 整条对话流：服务端历史打底，未判完的出手、流式旁白、本机提示接在后面
function transcript(v, width, rich) {
  const pal = paletteOf(v);
  const lines = [];
  const push = (ls) => { for (const l of ls) lines.push(l); };

  for (const h of (v.history || []).slice(ui.cut)) push(blockFor(h, v, width, rich));

  if (v.phase === 'waiting') {
    lines.push([]);
    lines.push([{ t: '还差一个人。把邀请码发过去：', fg: pal.inkSoft }]);
    lines.push([{ t: '「' + v.code + '」', fg: pal.seal, bold: true }]);
    const share = 'node cli.js' + (BASE === DEFAULT_BASE ? '' : ' -s ' + BASE)
      + ' -c ' + v.code + ' -n 你的名字';
    for (const l of wrapSegs([{ t: share, fg: pal.muted }], width - 2)) lines.push([{ t: '  ' }, ...l]);
  }

  if (v.luck) {
    lines.push([]);
    lines.push([
      { t: '◆ ', fg: pal.seal },
      { t: (v.names[v.luck.slot] || v.luck.slot) + ' 投出 ' + v.luck.value + ' / 20', fg: pal.seal, bold: true },
      { t: ' · ' + luckWord(v.luck.value), fg: pal.inkSoft },
    ]);
  }

  // 出手还没判完：先把原话留在屏上
  const p = v.pending;
  const done = p && (v.history || []).some((h) => h.type === 'turn' && h.n === p.n);
  if (p && !done) {
    lines.push([]);
    lines.push(turnHead(p.n, v.names[p.slot] || p.slot, pal, rich));
    push(actionLines(p.text, pal, width, rich));
  }

  if (v.resolving && v.live) push(proseLines(v.live, pal, width));

  if (v.restart) {
    lines.push([]);
    if (v.restart.mine) {
      lines.push([{ t: '◇ 你已经请求重开，等对方同意（/no 取消）', fg: pal.muted }]);
    } else {
      lines.push([
        { t: '◇ ', fg: pal.seal },
        { t: '「' + (v.names[v.restart.by] || v.restart.by) + '」想重开这局', fg: pal.seal, bold: true },
        { t: '   /yes 同意 · /no 拒绝', fg: pal.muted },
      ]);
    }
  }

  if (v.phase === 'over') {
    lines.push([]);
    const who = v.winner === 'draw' ? '同归于尽' : '「' + (v.names[v.winner] || v.winner) + '」赢了';
    lines.push([{ t: '✦ ', fg: pal.seal }, { t: '这局结束 · ' + who, fg: pal.seal, bold: true }]);
    lines.push([{ t: '/restart 再来一局   /quit 退出', fg: pal.muted }]);
  }

  if (v.error) {
    lines.push([]);
    for (const l of wrapSegs([{ t: v.error, fg: LOW_HP }], width - 2)) lines.push([{ t: '! ', fg: LOW_HP }, ...l]);
    lines.push([{ t: '/retry 让裁判再判一次', fg: pal.muted }]);
  }

  // 本机提示排在最后：它们都是服务端状态之后发生的事
  for (const item of ui.local) {
    const ls = wrapSegs(item.segs || [{ t: item.t }], width - 2);
    ls.forEach((l, i) => lines.push(i === 0 ? l : [{ t: '  ' }, ...l]));
  }

  while (lines.length && !lines[lines.length - 1].length) lines.pop();
  return lines;
}

// ─────────────────────────── 战况卡 ───────────────────────────

function statusRows(v, pal, inner) {
  if (!v) {
    return [
      [{ t: '正在连服务器…', fg: pal.muted }],
      [],
      [],
    ];
  }

  const worldName = v.world ? v.world.name : (v.phase === 'fighting' ? '未知场地' : '一个无聊的小游戏');
  const left = [{ t: clip(worldName, Math.max(8, inner - 22)), fg: pal.ink, bold: true }];
  if (v.world && v.world.tag) left.push({ t: '  ' + v.world.tag, fg: pal.muted });

  let right;
  if (v.phase === 'over') {
    right = [{ t: v.winner === 'draw' ? '平局' : '「' + seatName(v, v.winner) + '」胜', fg: pal.seal, bold: true }];
  } else if (v.phase === 'waiting') {
    right = [{ t: '等人入场', fg: pal.muted }];
  } else if (v.phase === 'starting') {
    right = [{ t: '铺场中', fg: pal.muted }];
  } else if (v.resolving) {
    right = [{ t: '裁判在写', fg: pal.muted }];
  } else if (v.turn === v.me) {
    right = [{ t: '轮到你 · 第 ' + v.turnNo + ' 手', fg: pal.seal, bold: true }];
  } else {
    right = [{ t: '等 ' + seatName(v, v.turn) + ' · 第 ' + v.turnNo + ' 手', fg: pal.muted }];
  }

  const max = v.maxHp || 9999;
  // 自己那栏的血条从左往右涨，对手那栏从右往左涨，中间留一道空当
  const barW = Math.max(6, Math.min(22, Math.floor((inner - 18) / 2)));

  const side = (slot) => {
    const hp = Math.max(0, Math.round(Number(v.hp && v.hp[slot]) || 0));
    const frac = max ? hp / max : 0;
    const filled = Math.max(0, Math.min(barW, Math.round(frac * barW)));
    const low = hp > 0 && frac <= 0.25;
    const mine = v.me === slot;
    const onTurn = v.phase === 'fighting' && v.turn === slot;
    const name = v.names ? v.names[slot] : slot;
    const empty = name === slot && (v.phase === 'waiting' || v.phase === 'starting');

    const plate = [
      { t: onTurn ? '▸ ' : '', fg: pal.seal, bold: true },
      {
        t: seatName(v, slot) + (mine ? ' 你' : ''),
        fg: onTurn ? pal.seal : (mine ? pal.ink : pal.inkSoft),
        bold: onTurn || mine,
      },
    ];

    const tags = [];
    if (v.guard && v.guard[slot]) tags.push('盾 ' + num(v.guard[slot]));
    for (const s of (v.status && v.status[slot]) || []) tags.push(stripMd(s));
    if (v.away && v.away[slot]) tags.push('暂离');

    // 血条做成实心粗条：竖格铺满整行高，两端用半格块收成圆头
    const hue = low ? pal.hpLow : pal.hp;
    const track = '─'.repeat(barW - (empty ? 0 : filled));
    const core = empty ? '' : '█'.repeat(filled);
    const digits = (empty ? '—'.padStart(6) : num(hp).padStart(6));
    const numFg = empty ? pal.muted : (low ? pal.hpLow : pal.ink);

    return {
      plate: empty ? [{ t: '空位', fg: pal.muted }] : plate,
      bar: [
        { t: '▌', fg: empty ? pal.rule : hue },
        { t: core, fg: hue },
        { t: track, fg: pal.rule },
        { t: ' ' + digits, fg: numFg, bold: low },
      ],
      barFlip: [
        { t: digits + ' ', fg: numFg, bold: low },
        { t: track, fg: pal.rule },
        { t: core, fg: hue },
        { t: '▐', fg: empty ? pal.rule : hue },
      ],
      tags,
    };
  };

  // 自己永远在左边，对手在右边：换座位后不用重新找自己在哪
  const order = v.me === 'B' ? ['B', 'A'] : ['A', 'B'];
  const L = side(order[0]);
  const R = side(order[1]);

  const rows = [
    joinLR(left, right, inner),
    joinLR(L.plate, R.plate, inner),
    joinLR(L.bar, R.barFlip, inner),
  ];

  const half = Math.max(8, Math.floor((inner - 1) / 2));
  const tagRow = joinLR(pillRow(L.tags, half), pillRow(R.tags, half), inner);
  rows.push(tagRow.length ? tagRow : []);

  return rows;
}

// ─────────────────────────── 输入行 ───────────────────────────

function promptText() {
  const v = ui.view;
  if (!v) return '连接 › ';
  if (v.phase === 'over') return '散场 › ';
  if (v.phase !== 'fighting') return '等待 › ';
  if (v.resolving) return '判定中 › ';
  if (v.turn === v.me && !v.pending) return '出手 › ';
  return '场外 › ';
}

function inpText() {
  return inp.chars.join('');
}

function setInput(text) {
  inp.chars = Array.from(String(text || ''));
  inp.cur = inp.chars.length;
  inp.sel = 0;
  inp.menuOff = true;   // 整句塞进来的，不再弹菜单
}

function insertText(t) {
  const cps = Array.from(String(t || ''));
  if (!cps.length) return;
  inp.chars.splice(inp.cur, 0, ...cps);
  inp.cur += cps.length;
  inp.sel = 0;
  inp.menuOff = false;
}

function backspace() {
  if (inp.cur <= 0) return;
  inp.chars.splice(inp.cur - 1, 1);
  inp.cur -= 1;
  inp.menuOff = false;
}

function killWord() {
  let i = inp.cur;
  while (i > 0 && /\s/.test(inp.chars[i - 1])) i -= 1;
  while (i > 0 && !/\s/.test(inp.chars[i - 1])) i -= 1;
  inp.chars.splice(i, inp.cur - i);
  inp.cur = i;
}

// 一行放不下时，保证光标在窗口里：往左装字，装到没地方为止
function inputWindow(avail) {
  const chars = inp.chars;
  const full = chars.join('');
  if (strWidth(full) <= avail) return { start: 0, end: chars.length, lead: '' };

  let start = inp.cur;
  let used = 0;
  while (start > 0) {
    const w = charWidth(chars[start - 1].codePointAt(0));
    if (used + w > avail - 2) break;
    used += w;
    start -= 1;
  }

  let end = inp.cur;
  let room = avail - 1 - used;
  while (end < chars.length) {
    const w = charWidth(chars[end].codePointAt(0));
    if (w > room) break;
    room -= w;
    end += 1;
  }

  return { start, end, lead: start > 0 ? '…' : '' };
}

function page() {
  return Math.max(3, Math.floor((process.stdout.rows || 24) / 2));
}

// 敲 / 时命令提示从左边扫进来，200 毫秒收住；接着往下敲字不再重播
const menuFx = { key: '', t0: 0, timer: null };

function menuFxStop() {
  if (menuFx.timer) { clearInterval(menuFx.timer); menuFx.timer = null; }
}

function menuFxOpen(key) {
  if (menuFx.key === key) return;
  const fresh = !menuFx.key && !!key && ui.screen;
  menuFx.key = key;
  menuFxStop();
  if (!fresh) return;

  menuFx.t0 = Date.now();
  menuFx.timer = setInterval(() => {
    if (!ui.screen || Date.now() - menuFx.t0 > 220) menuFxStop();
    draw();
  }, 26);
  if (menuFx.timer.unref) menuFx.timer.unref();
}

// ─────────────────────────── 画一帧 ───────────────────────────

function draw() {
  if (!ui.screen) return;
  if (CLAUDE) return drawClaude();

  const v = ui.view;
  const pal = paletteOf(v);
  const W = Math.max(24, process.stdout.columns || 80);
  const H = Math.max(8, process.stdout.rows || 24);
  const boxed = W >= 44 && H >= 12;
  const inner = boxed ? W - 4 : W;
  const bg = pal.bg || '';
  const band = pal.panel || bg;

  const rows = [];
  const pushRaw = (s) => rows.push(s);

  function pushLine(segs, onBand) {
    const b = onBand ? band : bg;
    if (!boxed) { pushRaw(cells(segs, W, b)); return; }
    pushRaw(
      cells([{ t: '│', fg: pal.rule }], 1, b)
      + cells([{ t: ' ' }], 1, b)
      + cells(segs, W - 4, b)
      + cells([{ t: ' ' }], 1, b)
      + cells([{ t: '│', fg: pal.rule }], 1, b)
    );
  }

  function pushRule(l, r) {
    if (!boxed) { pushRaw(cells([{ t: '─'.repeat(W), fg: pal.rule }], W, bg)); return; }
    pushRaw(
      cells([{ t: l, fg: pal.rule }], 1, bg)
      + cells([{ t: '─'.repeat(W - 2), fg: pal.rule }], W - 2, bg)
      + cells([{ t: r, fg: pal.rule }], 1, bg)
    );
  }

  // 顶边只留房间号靠右，报名字显得多余
  function pushTop(right) {
    const rw = strWidth(right || '');
    const segs = [{ t: '╭─', fg: pal.rule }];

    if (rw && W - rw - 6 >= 4) {
      segs.push({ t: '─'.repeat(W - rw - 6), fg: pal.rule });
      segs.push({ t: ' ' + right + ' ─╮', fg: pal.muted });
    } else {
      segs.push({ t: '─'.repeat(Math.max(0, W - 3)) + '╮', fg: pal.rule });
    }

    pushRaw(cells(segs, W, bg));
  }

  // 顶栏
  if (boxed) {
    pushTop('房间 ' + (CODE || '—') + (NAME ? ' · ' + NAME : ''));
  } else {
    pushLine([{ t: '房间 ' + (CODE || '—') + (NAME ? ' · ' + NAME : ''), fg: pal.muted }]);
  }

  // 战况：固定四行，压在自己的底色上，不再跟着对话流滚走
  const srows = statusRows(v, pal, inner);
  while (srows.length < 4) srows.push([]);
  for (const l of srows.slice(0, 4)) pushLine(l, true);

  if (boxed) pushRule('├', '┤');

  // 对话流
  const T = Math.max(1, H - (boxed ? 9 : 6));
  const all = v ? transcript(v, inner, true) : [];
  const total = all.length;
  if (ui.scroll > 0 && total > ui.total) ui.scroll += total - ui.total;
  ui.total = total;
  const maxScroll = Math.max(0, total - T);
  if (ui.scroll > maxScroll) ui.scroll = maxScroll;

  const end = total - ui.scroll;
  const start = Math.max(0, end - T);
  const vis = all.slice(start, end);

  // 像聊天窗口一样贴着输入框长：内容不满一屏时，空行都留在上面
  const lead = Math.max(0, T - vis.length);
  for (let i = 0; i < T; i++) pushLine(vis[i - lead] || []);

  if (boxed) pushRule('├', '┤');

  // 提示条
  const text = inpText();
  const hits = commandsFor(text);
  const menuKey = hits.length && text.startsWith('/') ? hits.map((c) => c.name).join('|') : '';
  menuFxOpen(menuKey);

  let hint;
  if (menuKey) {
    // 扫进来的那一下：先是一条空行，命令名从左往右铺开，铺满才挂上 Tab 提示
    const names = hits.map((c) => c.name).join('  ');
    const f = Math.min(1, Math.max(0, (Date.now() - menuFx.t0) / 190));
    const ease = 1 - Math.pow(1 - f, 3);
    const budget = Math.round(strWidth(names) * ease);
    let shown = '';
    let used = 0;
    for (const ch of Array.from(names)) {
      const cw = charWidth(ch.codePointAt(0));
      if (used + cw > budget) break;
      shown += ch;
      used += cw;
    }
    hint = [{ t: shown, fg: pal.muted }];
    if (f >= 1 && hits.length > 1) hint.push({ t: '   Tab 补全', fg: pal.muted });
  } else if (ui.scroll > 0) {
    hint = [{ t: '↑ 往回翻了 ' + ui.scroll + ' 行 · PgDn 回到底部', fg: pal.muted }];
  } else {
    hint = [{ t: '敲一句话回车出手 · / 看命令 · PgUp 翻历史 · Ctrl+L 重画', fg: pal.muted }];
  }
  pushLine(hint, true);

  // 输入行
  const prompt = promptText();
  const room = Math.max(6, inner - strWidth(prompt) - 1);
  const win = inputWindow(room);
  const shown = win.lead + inp.chars.slice(win.start, win.end).join('');
  const atEnd = win.end === inp.chars.length && inp.cur === inp.chars.length;

  let ghost = '';
  if (atEnd && text.startsWith('/')) {
    const one = commandsFor(text);
    if (one.length === 1) ghost = one[0].name.slice(text.length);
  }

  const busy = !!v && v.turn === v.me && !v.pending && v.phase === 'fighting' && !v.resolving;
  const inpSegs = [
    { t: prompt, fg: busy ? pal.seal : pal.muted, bold: true },
    { t: shown, fg: pal.ink },
  ];
  if (ghost) inpSegs.push({ t: ghost, fg: pal.muted });

  const cursorRow = rows.length;
  const cursorCol = (boxed ? 2 : 0) + strWidth(prompt)
    + strWidth(win.lead + inp.chars.slice(win.start, inp.cur).join('')) + 1;
  pushLine(inpSegs, true);

  if (boxed) pushRule('╰', '╯');

  let frame = '\x1b[?2026h\x1b[?25l';
  for (let r = 0; r < rows.length && r < H; r++) frame += '\x1b[' + (r + 1) + ';1H' + rows[r];
  frame += '\x1b[' + (cursorRow + 1) + ';' + cursorCol + 'H';
  frame += '\x1b[?25h\x1b[?2026l';
  process.stdout.write(frame);
}

// ─────────────────────────── 伪装模式 ───────────────────────────
// 整屏不铺底色：Claude Code 就是用终端自己的底色和前景色，跟着终端走才像。
// 灰阶靠 dim 属性，橙色是它唯一的强调色，菜单选中行给一块深灰底。

const CC = {
  orange: '#d97757',
  red: '#e06c60',
  green: '#4eba65',
  sel: '#373737',
  selInk: '#f2f2f2',
};

// mdSegs 只认这几个字段；颜色给 null 就让终端自己的前景色说话
const CCP = {
  ink: null,
  inkSoft: null,
  muted: null,
  rule: null,
  seal: CC.orange,
  glow: { lo: mixHex(CC.orange, '#000000', 0.5), mid: CC.orange, hi: mixHex(CC.orange, '#ffffff', 0.3) },
};

const SPIN_FRAMES = ['·', '✢', '✳', '✶', '✻', '✽'];
const SPIN_VERBS = [
  'Deliberating', 'Pondering', 'Cogitating', 'Noodling', 'Ruminating', 'Mulling',
  'Percolating', 'Synthesizing', 'Brewing', 'Puttering', 'Churning', 'Finagling',
];

const spin = { on: false, since: 0, frame: 0, verb: '' };
let spinTimer = null;

const CC_TIPS = [
  'Type / to see available commands.',
  'Press Ctrl+L to redraw the screen.',
  'Use PgUp / PgDn to scroll the transcript.',
  'Use ↑ ↓ to browse earlier prompts.',
  'Press Esc to clear the prompt.',
];

// 一行塞进框里：│ 内容 │，宽字符按两格算，不够补空格。
// 返回片段而不是整串，外层还要按整屏宽度再裁一遍。
function ccRow(segs, w, bg) {
  const bodyW = Math.max(0, w - 4);
  const padW = Math.max(0, bodyW - segWidth(segs));
  const edge = bg ? { fg: CC.selInk } : { dim: true };
  const body = bg ? segs.map((s) => ({ ...s, bg })) : segs;
  return [
    { t: '│', ...edge },
    { t: ' ', bg: bg || undefined },
    ...body,
    { t: ' '.repeat(padW), bg: bg || undefined },
    { t: ' ', bg: bg || undefined },
    { t: '│', ...edge },
  ];
}

function ccEdge(l, r, w) {
  return [{ t: l + '─'.repeat(Math.max(0, w - 2)) + r, dim: true }];
}

// 开场那张欢迎卡，跟着对话流一起往上滚走
function ccWelcome(width) {
  const w = Math.max(30, Math.min(width, 72));
  const out = [];
  out.push(ccEdge('╭', '╮', w));
  out.push(ccRow([{ t: '✻', fg: CC.orange, bold: true }, { t: ' Welcome to Claude Code!', bold: true }], w));
  out.push(ccRow([], w));
  out.push(ccRow([{ t: '  /help for help · /clear to reset the view', dim: true }], w));
  out.push(ccRow([], w));
  out.push(ccRow([{ t: '  cwd: ', dim: true }, { t: process.cwd() }], w));
  out.push(ccEdge('╰', '╯', w));
  out.push([]);
  out.push([
    { t: '  ※ ', dim: true },
    { t: 'Tip: ' + CC_TIPS[hash32(CODE || 'tip') % CC_TIPS.length], dim: true },
  ]);
  out.push([]);
  return out;
}

// 用户那句：> 名字：话
function ccUser(who, text, width) {
  const head = [{ t: '> ', dim: true }, { t: who, bold: true }, { t: '：', dim: true }];
  const pad = segWidth(head);
  return wrapSegs(mdSegs(text, null, CCP), Math.max(8, width - pad))
    .map((l, i) => (i === 0 ? [...head, ...l] : [{ t: ' '.repeat(pad) }, ...l]));
}

// 裁判的旁白：段间空行，列点换 ·，样式靠 mdSegs 拆
function ccProse(text, width) {
  const lines = [];
  let blank = false;

  for (const raw of String(text || '').split('\n')) {
    const line = raw.replace(/\s+$/, '');
    if (!line.trim()) {
      if (!blank && lines.length) { lines.push([]); blank = true; }
      continue;
    }
    blank = false;
    const bullet = /^[-*·]\s+/.test(line);
    const body = bullet ? '• ' + line.replace(/^[-*·]\s+/, '') : line;
    for (const l of wrapSegs(mdSegs(body, null, CCP), Math.max(8, width))) lines.push(l);
  }

  while (lines.length && !lines[lines.length - 1].length) lines.pop();
  return lines;
}

// 战报挂成 ⎿ 工具结果那一行
function ccFooter(h) {
  const bits = [];
  const put = (label, val, fg) => bits.push([
    { t: label + ' ', dim: true },
    { t: val, fg: fg || null, bold: true },
  ]);
  if (h.title) put('招式', '「' + h.title + '」');
  if (h.damage) put('伤害', num(h.damage), CC.red);
  if (h.absorbed) put('挡下', num(h.absorbed));
  if (h.trueDamage) put('真伤', num(h.trueDamage), CC.red);
  if (h.heal) put('回血', num(h.heal), CC.green);
  if (h.guard) put('护盾', '+' + num(h.guard));
  if (h.selfDamage) put('自伤', num(h.selfDamage), CC.red);
  if (!bits.length) return null;

  const segs = [];
  bits.forEach((b, i) => {
    if (i) segs.push({ t: ' · ', dim: true });
    segs.push(...b);
  });
  return segs;
}

function ccBlock(h, v, width) {
  const out = [];

  if (h.type === 'turn') {
    out.push(...ccUser(v.names[h.actor] || h.actor, h.action, width));
    ccProse(h.narration, Math.max(8, width - 2)).forEach((l, i) => {
      out.push(i === 0 ? [{ t: '⏺ ', bold: true }, ...l] : [{ t: '  ' }, ...l]);
    });
    const foot = ccFooter(h);
    if (foot) for (const l of wrapSegs(foot, Math.max(8, width - 7))) out.push([{ t: '  ⎿  ', dim: true }, ...l]);
    out.push([]);
    return out;
  }

  if (h.type === 'chat') {
    out.push(...ccUser(v.names[h.slot] || h.slot, h.text, width));
    out.push([]);
    return out;
  }

  // 系统字幕：重开来回由提示自己说，世界开场单独给一行
  if (h.kind === 'restart') return out;
  if (h.kind === 'world') {
    if (h.text === '正在铺开世界…') return out;
    if (String(h.text).startsWith('世界「') && v.world) {
      return [[
        { t: '⏺ ', bold: true },
        { t: '世界「' + v.world.name + '」', bold: true },
        { t: ' · ' + v.world.tag, dim: true },
      ], []];
    }
  }

  for (const l of wrapSegs([{ t: String(h.text == null ? '' : h.text), dim: true }], Math.max(8, width - 2))) {
    out.push([{ t: '· ' }, ...l]);
  }
  return out;
}

function spinnerOn(v) {
  const p = v && v.pending;
  const done = p && (v.history || []).some((h) => h.type === 'turn' && h.n === p.n);
  const on = !!(v && (v.resolving || (p && !done)));

  if (on && !spin.on) {
    spin.on = true;
    spin.since = Date.now();
    spin.frame = 0;
    spin.verb = SPIN_VERBS[Math.floor(Math.random() * SPIN_VERBS.length)];
  } else if (!on) {
    spin.on = false;
  }
  return on;
}

// ✻ Pondering… (12s · ↑ 1.2k tokens)
function ccSpinner(v) {
  const glyph = SPIN_FRAMES[spin.frame % SPIN_FRAMES.length];
  const secs = Math.max(0, Math.floor((Date.now() - spin.since) / 1000));
  const tok = Math.max(0, Math.round(((v && v.live ? v.live.length : 0) + 2) / 3));
  const bits = [secs + 's'];
  if (tok > 0) bits.push('↑ ' + (tok >= 1000 ? (tok / 1000).toFixed(1) + 'k' : tok) + ' tokens');

  return [
    { t: glyph + ' ', fg: CC.orange, bold: true },
    { t: spin.verb + '…', bold: true },
    { t: ' (' + bits.join(' · ') + ')', dim: true },
  ];
}

function ccTranscript(v, width) {
  const lines = [];
  const push = (ls) => { for (const l of ls) lines.push(l); };

  push(ccWelcome(width));

  if (v) {
    for (const h of (v.history || []).slice(ui.cut)) push(ccBlock(h, v, width));

    if (v.phase === 'waiting') {
      lines.push([]);
      const head = [{ t: '⏺ ', bold: true }];
      for (const l of wrapSegs([{ t: '还差一个人。把邀请码发过去：「' + v.code + '」' }], Math.max(8, width - 2))) {
        lines.push([...head, ...l]);
      }
      const share = 'node cli.js' + (BASE === DEFAULT_BASE ? '' : ' -s ' + BASE)
        + ' -c ' + v.code + ' -n 你的名字';
      for (const l of wrapSegs([{ t: share, dim: true }], Math.max(8, width - 2))) lines.push([{ t: '  ' }, ...l]);
      lines.push([]);
    }

    if (v.luck) {
      lines.push([]);
      lines.push([
        { t: '⏺ ', bold: true },
        { t: (v.names[v.luck.slot] || v.luck.slot) + ' 投出 ' + v.luck.value + ' / 20', bold: true },
        { t: ' · ' + luckWord(v.luck.value), dim: true },
      ]);
    }

    const p = v.pending;
    const done = p && (v.history || []).some((h) => h.type === 'turn' && h.n === p.n);
    if (p && !done) push(ccUser(v.names[p.slot] || p.slot, p.text, width));

    if (v.resolving && v.live) {
      ccProse(v.live, Math.max(8, width - 2)).forEach((l, i) => {
        lines.push(i === 0 ? [{ t: '⏺ ', fg: CC.orange }, ...l] : [{ t: '  ' }, ...l]);
      });
    }

    if (v.restart) {
      lines.push([]);
      lines.push(v.restart.mine
        ? [{ t: '⏺ ', bold: true }, { t: '你已经请求重开，等对方同意（/no 取消）', dim: true }]
        : [
          { t: '⏺ ', bold: true },
          { t: '「' + (v.names[v.restart.by] || v.restart.by) + '」想重开这局', bold: true },
          { t: '   /yes 同意 · /no 拒绝', dim: true },
        ]);
    }

    if (v.phase === 'over') {
      lines.push([]);
      const who = v.winner === 'draw' ? '同归于尽' : '「' + (v.names[v.winner] || v.winner) + '」赢了';
      lines.push([{ t: '⏺ ', bold: true }, { t: '这局结束 · ' + who, bold: true }]);
      lines.push([{ t: '  /restart 再来一局 · /quit 退出', dim: true }]);
    }

    if (v.error) {
      lines.push([]);
      for (const l of wrapSegs([{ t: v.error, fg: CC.red }], Math.max(8, width - 2))) {
        lines.push([{ t: '⏺ ', fg: CC.red }, ...l]);
      }
      lines.push([{ t: '  /retry 让裁判再判一次', dim: true }]);
    }

    // 本机提示：报错、还没轮到你这些，到点自己退场
    for (const item of ui.local) {
      const ls = wrapSegs(item.segs || [{ t: item.t }], Math.max(8, width - 5));
      ls.forEach((l, i) => lines.push(i === 0 ? [{ t: '  ⎿  ', dim: true }, ...l] : [{ t: '     ' }, ...l]));
    }

    if (spinnerOn(v)) lines.push([], ccSpinner(v));
  }

  while (lines.length && !lines[lines.length - 1].length) lines.pop();
  return lines;
}

// / 一下就把命令菜单弹在输入框上方，选中的那行压一块深灰
// 按显示宽度取前缀，不补省略号：扫进来的时候要能一格一格长
function takeW(s, w) {
  let out = '';
  let used = 0;
  for (const ch of Array.from(String(s == null ? '' : s))) {
    const cw = charWidth(ch.codePointAt(0));
    if (used + cw > w) break;
    out += ch;
    used += cw;
  }
  return out;
}

// f 是 0 到 1 的展开进度：命令名先冒出来，说明跟在后面一行一行长
function ccMenu(hits, W, f) {
  const w = Math.max(30, Math.min(W, 66));
  const maxRows = 6;
  const sel = Math.max(0, Math.min(hits.length - 1, inp.sel));
  const from = sel >= maxRows ? sel - maxRows + 1 : 0;
  const show = hits.slice(from, from + maxRows);
  const nameW = Math.min(14, hits.reduce((m, c) => Math.max(m, strWidth(c.name)), 0) + 2);
  const ff = Math.max(0, Math.min(1, Number(f == null ? 1 : f)));
  const n = Math.max(1, show.length);

  const out = [];
  out.push(ccEdge('╭', '╮', w));
  show.forEach((c, i) => {
    const on = from + i === sel;
    // 从上往下错开半行的时间长出来，命令名先落，说明跟在后面
    const p = Math.max(0, Math.min(1, (ff - (i / n) * 0.5) / 0.5));
    const desc = clip(c.en || c.text, Math.max(0, w - 4 - nameW));
    const descShown = p >= 1
      ? desc
      : takeW(desc, Math.round(strWidth(desc) * Math.max(0, (p - 0.12) / 0.88)));
    const hot = on && p > 0.5;
    out.push(ccRow([
      { t: padEnd(p <= 0 ? '' : c.name, nameW), fg: hot ? CC.selInk : null, bold: true },
      { t: descShown, fg: hot ? CC.selInk : null, dim: !hot },
    ], w, hot ? CC.sel : ''));
  });
  // 「还有几条」那行一开始就占着位置，免得长完再挤进来把上面的对话顶走
  if (hits.length > show.length) {
    const label = '… ' + (hits.length - show.length) + ' more';
    const p = Math.max(0, Math.min(1, (ff - (show.length / n) * 0.5) / 0.5));
    out.push(ccRow([{ t: p >= 1 ? label : takeW(label, Math.round(strWidth(label) * p)), dim: true }], w));
  }
  out.push(ccEdge('╰', '╯', w));
  return out;
}

function menuHits() {
  if (!CLAUDE || !ui.screen || inp.menuOff) return [];
  return commandsFor(inpText());
}

// 底边右边那截：跟 CC 的 ⏵⏵ 一样的位置，放这局的状况
function ccStatus(v) {
  if (!v) return [{ t: '⏵⏵ connecting', dim: true }];
  if (v.phase === 'over') return [{ t: '⏵⏵ 这局结束', fg: CC.orange }];
  if (v.phase !== 'fighting') {
    return [{ t: '⏵⏵ ' + (v.phase === 'starting' ? '铺场中' : '等人入场'), dim: true }];
  }
  if (v.resolving) return [{ t: '⏵⏵ 裁判在写', dim: true }];
  if (v.turn === v.me) return [{ t: '⏵⏵ 轮到你 · 第 ' + v.turnNo + ' 手', fg: CC.orange, bold: true }];
  return [{ t: '⏵⏵ 等 ' + seatName(v, v.turn) + ' · 第 ' + v.turnNo + ' 手', dim: true }];
}

function drawClaude() {
  const v = ui.view;
  const W = Math.max(24, process.stdout.columns || 80);
  const H = Math.max(8, process.stdout.rows || 24);

  const hits = menuHits();
  const menuKey = hits.length ? hits.map((c) => c.name).join('|') : '';
  menuFxOpen(menuKey);
  const menuF = menuKey ? 1 - Math.pow(1 - Math.min(1, Math.max(0, (Date.now() - menuFx.t0) / 190)), 3) : 1;
  const lines = ccTranscript(v, W);

  // 菜单是盖在对话流屁股上的，不把上面顶走
  const T = Math.max(1, H - 4);
  const total = lines.length;
  if (ui.scroll > 0 && total > ui.total) ui.scroll += total - ui.total;
  ui.total = total;
  const maxScroll = Math.max(0, total - T);
  if (ui.scroll > maxScroll) ui.scroll = maxScroll;

  const end = total - ui.scroll;
  const start = Math.max(0, end - T);
  const vis = lines.slice(start, end);

  const rows = [];
  for (let i = 0; i < T; i++) rows.push(cells(vis[i] || [], W, ''));

  if (hits.length) {
    const menuRows = ccMenu(hits, W, menuF).slice(0, T).map((r) => cells(r, W, ''));
    for (let i = 0; i < menuRows.length; i++) rows[T - menuRows.length + i] = menuRows[i];
  }

  rows.push(cells([{ t: '─'.repeat(W), dim: true }], W, ''));

  // 输入行就是一条 >，光标位置自己算
  const room = Math.max(4, W - 3);
  const win = inputWindow(room);
  const shown = win.lead + inp.chars.slice(win.start, win.end).join('');
  const cursorRow = rows.length;
  const cursorCol = 2 + strWidth(win.lead + inp.chars.slice(win.start, inp.cur).join('')) + 1;
  rows.push(cells([{ t: '> ', bold: true }, { t: shown }], W, ''));

  rows.push(cells([{ t: '─'.repeat(W), dim: true }], W, ''));

  const left = [{ t: '  ? for shortcuts', dim: true }];
  rows.push(cells(joinLR(left, ccStatus(v), W), W, ''));

  let frame = '\x1b[?2026h\x1b[?25l';
  for (let r = 0; r < rows.length && r < H; r++) frame += '\x1b[' + (r + 1) + ';1H' + rows[r];
  frame += '\x1b[' + (cursorRow + 1) + ';' + cursorCol + 'H';
  frame += '\x1b[?25h\x1b[?2026l';
  process.stdout.write(frame);
}

// ─────────────────────────── 本机提示 ───────────────────────────

// 提示只在屏上挂一会儿：报错、还没轮到你、断线这类说完就该走
const NOTE_MS = 5000;

let sweepTimer = null;

function sweepNotes() {
  const now = Date.now();
  const keep = ui.local.filter((i) => !i.until || i.until > now);
  if (keep.length === ui.local.length) return;
  ui.local = keep;
  draw();
}

function scheduleSweep() {
  if (sweepTimer) { clearTimeout(sweepTimer); sweepTimer = null; }
  let soonest = Infinity;
  for (const i of ui.local) if (i.until && i.until < soonest) soonest = i.until;
  if (soonest === Infinity) return;
  sweepTimer = setTimeout(() => {
    sweepTimer = null;
    sweepNotes();
    scheduleSweep();
  }, Math.max(60, soonest - Date.now() + 20));
}

// ttl 给 0 就是一直留着（/help 那种要慢慢看的）
function noteSegs(segs, ttl) {
  const item = { segs: segs && segs.length ? segs : [{ t: '' }] };
  const life = ttl == null ? NOTE_MS : ttl;
  if (life > 0) item.until = Date.now() + life;

  ui.local.push(item);
  if (ui.local.length > 120) ui.local.shift();

  if (!ui.screen) {
    process.stdout.write((item.segs.map((s) => (COLOR ? paint(s.t, s.fg, s) : s.t)).join('')) + '\n');
  } else {
    scheduleSweep();
  }
  draw();
}

function note(text, fg) {
  const ink = fg || (CLAUDE ? null : paletteOf(ui.view).muted);
  noteSegs([{ t: String(text == null ? '' : text), fg: ink }]);
}

function resetInput() {
  inp.chars = [];
  inp.cur = 0;
  inp.hi = -1;
  inp.draft = '';
  inp.sel = 0;
  inp.menuOff = false;
}

// ─────────────────────────── 命令 ───────────────────────────

// 提示条、Tab 补全、/help 都从这张表长出来，别三处各写一份
const COMMANDS = [
  { name: '/help', args: '', text: '看这页', en: 'Show help and available commands' },
  { name: '/roll', args: '', text: '投一颗 20 面幸运骰，每手一次', en: 'Roll a d20 for this turn' },
  { name: '/chat', args: '<话>', text: '场外话；没轮到你时直接打字也行', en: 'Say something out of turn' },
  { name: '/retry', args: '', text: '裁判走神后再判一次', en: 'Ask the judge to resolve again' },
  { name: '/restart', args: '', text: '重开一局，对方同意才生效', en: 'Request a new round' },
  { name: '/yes', args: '', text: '同意对方的重开请求', en: 'Accept the restart request' },
  { name: '/no', args: '', text: '拒绝对方的重开请求', en: 'Decline the restart request' },
  { name: '/clear', args: '', text: '清掉对话流，从头看', en: 'Clear the transcript' },
  { name: '/leave', args: '', text: '离开房间，把座位让出来', en: 'Leave the room and free the seat' },
  { name: '/quit', args: '', text: '退出；座位留着，下次回来还是你', en: 'Quit; your seat is kept' },
];

function commandHead(c) {
  return c.args ? c.name + ' ' + c.args : c.name;
}

// 输入的这一行能匹配上哪些命令；已经敲到参数就不插嘴了
function commandsFor(line) {
  const s = String(line || '');
  if (!s.startsWith('/') || /\s/.test(s)) return [];
  const p = s.toLowerCase();
  return COMMANDS.filter((c) => c.name.startsWith(p));
}

function onTab() {
  const line = inpText();

  // 伪装模式下补的是菜单里选中那条，补完就把菜单收起来
  if (CLAUDE) {
    const menu = menuHits();
    if (menu.length) {
      const c = menu[Math.max(0, Math.min(inp.sel, menu.length - 1))];
      setInput(c.args ? c.name + ' ' : c.name);
      return;
    }
  }

  const hits = commandsFor(line);
  if (!hits.length) return;

  if (hits.length === 1) {
    const c = hits[0];
    setInput(c.args ? c.name + ' ' : c.name);
    return;
  }

  const head = hits.reduce((a, b) => {
    let i = 0;
    while (i < a.name.length && i < b.name.length && a.name[i] === b.name[i]) i += 1;
    return { name: a.name.slice(0, i) };
  }).name;

  if (head.length > line.length) { setInput(head); return; }

  // 补不动了就摊一遍候选，和 fish 一样
  noteSegs([{ t: hits.map((c) => c.name).join('   '), fg: (CLAUDE ? CCP : paletteOf(ui.view)).seal }]);
}

// 只剩一个候选时，右方向键直接把灰色提示吃成正文
function acceptGhost() {
  const text = inpText();
  const hits = commandsFor(text);
  if (hits.length !== 1) return;
  const rest = hits[0].name.slice(text.length);
  if (!rest) return;
  insertText(rest + (hits[0].args ? ' ' : ''));
}

function histStep(dir) {
  if (!inp.hist.length) return;
  if (inp.hi === -1) {
    if (dir > 0) return;
    inp.draft = inpText();
    inp.hi = inp.hist.length;
  }
  const next = inp.hi + dir;
  if (next < 0) return;
  if (next >= inp.hist.length) {
    inp.hi = -1;
    setInput(inp.draft);
    return;
  }
  inp.hi = next;
  setInput(inp.hist[next]);
}

function helpNotes() {
  const pal = CLAUDE ? CCP : paletteOf(ui.view);
  const w = COMMANDS.reduce((m, c) => Math.max(m, strWidth(commandHead(c))), 0);
  // 命令表留着不消失，不然还没来得及看就没了
  for (const c of COMMANDS) {
    noteSegs([{ t: padEnd(commandHead(c), w), fg: pal.seal }, { t: '  ' + c.text, fg: pal.muted }], 0);
  }
}

async function command(line) {
  const cmd = line.split(/\s+/)[0].toLowerCase();
  const arg = line.slice(cmd.length).trim();

  switch (cmd) {
    case '/help': case '/h': case '/?':
      helpNotes();
      break;
    case '/roll': case '/r':
      await roll();
      break;
    case '/chat': case '/c':
      if (!arg) note('用法：/chat 说点什么');
      else await chat(arg);
      break;
    case '/retry':
      await retry();
      break;
    case '/restart':
      await restart();
      break;
    case '/yes': case '/y':
      await consent(true);
      break;
    case '/no': case '/n':
      await consent(false);
      break;
    case '/clear': case '/cls':
      ui.cut = ui.view && ui.view.history ? ui.view.history.length : 0;
      ui.local = [];
      ui.scroll = 0;
      draw();
      break;
    case '/leave':
      await leave();
      return;
    case '/quit': case '/q': case '/exit':
      await quit();
      return;
    default: {
      const near = commandsFor(cmd);
      note(near.length
        ? '没敲完：' + near.map((c) => c.name).join('、') + '（Tab 补全）'
        : '没有这个命令：' + cmd + '（/help 看看）', LOW_HP);
    }
  }

  draw();
}

function send(line) {
  const t = String(line == null ? '' : line);
  if (t.trim() && inp.hist[inp.hist.length - 1] !== t) {
    inp.hist.push(t);
    if (inp.hist.length > 100) inp.hist.shift();
  }

  chain = chain
    .then(() => onLine(t))
    .catch((e) => noteSegs([{ t: '! ', fg: LOW_HP }, { t: (e && e.message) || '出错', fg: LOW_HP }]))
    .then(() => {
      draw();
      if (queue.length) send(queue.shift());
    });

  return chain;
}

function submit() {
  let text = inpText();

  // 伪装模式：菜单开着时回车跑选中的那条；要带参数的先补进去让人接着敲
  const hits = menuHits();
  if (hits.length && !/\s/.test(text)) {
    const c = hits[Math.max(0, Math.min(inp.sel, hits.length - 1))];
    if (c.args) {
      setInput(c.name + ' ');
      draw();
      return;
    }
    text = c.name;
  }

  resetInput();
  draw();
  send(text);
}

async function onLine(line) {
  const text = String(line || '').trim();
  if (!text) return;
  if (text[0] === '/') return command(text);

  const v = ui.view;
  if (!v) {
    note('还没连上，等一下');
    return;
  }
  if (v.phase !== 'fighting') {
    note('现在不是出手的时候');
    return;
  }
  if (v.turn === v.me && !v.resolving && !v.pending) await act(text);
  else await chat(text);
}

// ─────────────────────────── 键盘 ───────────────────────────

function onData(chunk) {
  pend = pump(pend + String(chunk));

  // 单独一个 Esc 和别的键分得开：等 40 毫秒，后面没跟东西就当 Esc
  if (CLAUDE && pend === '\x1b') {
    if (escTimer) clearTimeout(escTimer);
    escTimer = setTimeout(() => {
      escTimer = null;
      if (pend !== '\x1b') return;
      pend = '';
      handleKey({ k: 'escape' });
    }, 40);
    if (escTimer.unref) escTimer.unref();
  } else if (escTimer) {
    clearTimeout(escTimer);
    escTimer = null;
  }

  draw();
}

function pump(s) {
  let i = 0;
  while (i < s.length) {
    const cp = String.fromCodePoint(s.codePointAt(i));

    if (cp === '\x1b') {
      const rest = s.slice(i);
      const r = readEscape(rest);
      if (!r) break;                       // 半截序列，等下一块

      if (r.key && r.key.k === 'paste-start') {
        const endIdx = rest.indexOf('\x1b[201~');
        if (endIdx < 0) break;             // 整段粘贴还没到齐
        insertPaste(rest.slice(6, endIdx));
        i += endIdx + 6;
        continue;
      }

      i += r.n;
      if (r.key) handleKey(r.key);
      continue;
    }

    i += cp.length;
    if (cp === '\r' || cp === '\n') handleKey({ k: 'enter' });
    else if (cp === '\t') handleKey({ k: 'tab' });
    else if (cp === '\x7f' || cp === '\b') handleKey({ k: 'backspace' });
    else if (cp === '\x03') handleKey({ k: 'ctrl', c: 'c' });
    else if (cp === '\x04') handleKey({ k: 'ctrl', c: 'd' });
    else if (cp === '\x01') handleKey({ k: 'home' });
    else if (cp === '\x05') handleKey({ k: 'end' });
    else if (cp === '\x02') handleKey({ k: 'left' });
    else if (cp === '\x06') handleKey({ k: 'right' });
    else if (cp === '\x0b') handleKey({ k: 'ctrl', c: 'k' });
    else if (cp === '\x15') handleKey({ k: 'ctrl', c: 'u' });
    else if (cp === '\x17') handleKey({ k: 'ctrl', c: 'w' });
    else if (cp === '\x0c') handleKey({ k: 'ctrl', c: 'l' });
    else if (cp < ' ') { /* 其余控制键不管 */ }
    else handleKey({ k: 'text', t: cp });
  }

  return s.slice(i);
}

function csiKey(fin, params) {
  if (fin === 'A') return { k: 'up' };
  if (fin === 'B') return { k: 'down' };
  if (fin === 'C') return { k: 'right' };
  if (fin === 'D') return { k: 'left' };
  if (fin === 'H') return { k: 'home' };
  if (fin === 'F') return { k: 'end' };
  if (fin === 'Z') return { k: 'shift-tab' };
  if (fin === '~') {
    const n = parseInt(String(params).split(';')[0], 10);
    if (n === 1 || n === 7) return { k: 'home' };
    if (n === 4 || n === 8) return { k: 'end' };
    if (n === 3) return { k: 'delete' };
    if (n === 5) return { k: 'pgup' };
    if (n === 6) return { k: 'pgdn' };
    if (n === 200) return { k: 'paste-start' };
    if (n === 201) return { k: 'paste-end' };
  }
  return null;
}

function readEscape(s) {
  if (s.length < 2) return null;
  const c = s[1];

  if (c === '[' || c === 'O') {
    let i = 2;
    while (i < s.length) {
      const code = s.charCodeAt(i);
      if (code >= 0x40 && code <= 0x7e) break;
      i += 1;
    }
    if (i >= s.length) return null;
    return { n: i + 1, key: csiKey(s[i], s.slice(2, i)) };
  }

  // Alt+某键：不处理，整段吞掉
  const cp = String.fromCodePoint(s.codePointAt(1));
  return { n: 1 + cp.length, key: null };
}

function insertPaste(raw) {
  const lines = String(raw || '').replace(/\r\n?/g, '\n').split('\n');
  const head = lines.shift();
  if (head) insertText(head);
  const rest = lines.filter((l) => l.trim());
  if (!rest.length) return;
  queue.length = 0;
  queue.push(...rest);
  submit();
}

function handleKey(k) {
  if (!k) return;

  switch (k.k) {
    case 'text': insertText(k.t); break;
    case 'enter': submit(); return;
    case 'backspace': backspace(); break;
    case 'delete':
      if (inp.cur < inp.chars.length) inp.chars.splice(inp.cur, 1);
      break;
    case 'left':
      if (inp.cur > 0) inp.cur -= 1;
      break;
    case 'right':
      if (inp.cur < inp.chars.length) inp.cur += 1;
      else if (!CLAUDE) acceptGhost();
      break;
    case 'home': inp.cur = 0; break;
    case 'end': inp.cur = inp.chars.length; break;
    case 'tab': onTab(); break;
    case 'up': {
      const hits = menuHits();
      if (hits.length) inp.sel = Math.max(0, Math.min(hits.length - 1, inp.sel) - 1);
      else histStep(-1);
      break;
    }
    case 'down': {
      const hits = menuHits();
      if (hits.length) inp.sel = Math.min(hits.length - 1, inp.sel + 1);
      else histStep(1);
      break;
    }
    case 'escape':
      // 菜单开着就先收菜单，已经收起了再按就清空这一行
      if (CLAUDE) {
        if (menuHits().length) inp.menuOff = true;
        else resetInput();
      }
      break;
    case 'pgup':
      ui.scroll = Math.min(ui.total, ui.scroll + page());
      break;
    case 'pgdn':
      ui.scroll = Math.max(0, ui.scroll - page());
      break;
    case 'ctrl':
      switch (k.c) {
        case 'c':
          if (inpText()) resetInput();
          else { quit(); return; }
          break;
        case 'd':
          if (!inpText()) { quit(); return; }
          break;
        case 'u':
          inp.chars.splice(0, inp.cur);
          inp.cur = 0;
          break;
        case 'k':
          inp.chars.splice(inp.cur);
          break;
        case 'w':
          killWord();
          break;
        case 'l':
          break;                       // 反正下面整个重画一遍
        default: break;
      }
      break;
    default: break;
  }

  draw();
}

// ─────────────────────────── 整屏 ───────────────────────────

function enterScreen() {
  ui.screen = true;
  process.stdout.write('\x1b[?1049h\x1b[2J\x1b[H\x1b[?25l\x1b[?2004h');
}

function leaveScreen() {
  if (!ui.screen) return;
  ui.screen = false;
  process.stdout.write('\x1b[0m\x1b[?2004l\x1b[?25h\x1b[?1049l');
}

// 窗口被关掉、被 kill 掉时也得把整屏还原，不能把终端留在备用缓冲区里
process.on('exit', () => {
  if (ui.screen) process.stdout.write('\x1b[0m\x1b[?25h\x1b[?1049l');
});
for (const sig of ['SIGTERM', 'SIGHUP']) process.on(sig, () => teardown(0));

// ─────────────────────────── 状态变化 ───────────────────────────

function applyView(v) {
  const prev = ui.view;
  ui.view = v;

  // 重开一局：手数从头来，上一局的对话流和本机提示都清掉
  if (prev && v.turnNo === 1 && prev.turnNo !== 1) {
    ui.cut = 0;
    ui.local = [];
    ui.scroll = 0;
    ui.total = 0;
    ui.plain = 0;
    ui.said = {};
  }

  if (!ui.screen) plainFlush();
  draw();
}

// 管道里没必要整屏重画：只把新判完的那几段按顺序打出来
function plainFlush() {
  const v = ui.view;
  if (!v) return;

  const hist = (v.history || []).slice(ui.cut);
  if (hist.length < ui.plain) ui.plain = 0;
  for (const h of hist.slice(ui.plain)) {
    for (const l of blockFor(h, v, 78)) {
      process.stdout.write(l.map((s) => (COLOR ? paint(s.t, s.fg, s) : s.t)).join('') + '\n');
    }
  }
  ui.plain = hist.length;

  plainSay(v);
}

// 管道里没有固定的一行，轮到你、结算、重开这些得单独说一句
const once = (key, text) => {
  if (ui.said[key]) return;
  ui.said[key] = true;
  process.stdout.write(text + '\n');
};

function plainSay(v) {
  const pal = paletteOf(v);
  const t = (s, fg) => (COLOR ? paint(s, fg, {}) : s);

  if (v.phase === 'waiting') {
    once('waiting', t('  还差一个人。邀请码「' + v.code + '」', pal.muted));
  }

  if (v.luck) {
    const who = v.names[v.luck.slot] || v.luck.slot;
    once('luck:' + v.luck.slot + ':' + v.luck.value,
      t('  🎲 ' + who + ' 投出 ' + v.luck.value + ' / 20 · ' + luckWord(v.luck.value), pal.seal));
  }

  const p = v.pending;
  const done = p && (v.history || []).some((h) => h.type === 'turn' && h.n === p.n);
  if (p && !done) {
    once('pending:' + p.n,
      '\n' + t('  ▌ 第 ' + p.n + ' 手 · ' + (v.names[p.slot] || p.slot), pal.seal)
      + '\n' + t('  ▏ ' + p.text, pal.inkSoft));
  }

  if (v.restart) {
    once('restart:' + v.restart.by + ':' + !!v.restart.mine, v.restart.mine
      ? t('  ◇ 你已经请求重开，等对方同意（/no 取消）', pal.muted)
      : '\n' + t('  ◇ 「' + (v.names[v.restart.by] || v.restart.by) + '」想重开这局   /yes 同意 · /no 拒绝', pal.seal));
  }

  if (v.phase === 'over') {
    const who = v.winner === 'draw' ? '同归于尽' : '「' + (v.names[v.winner] || v.winner) + '」赢了';
    once('over:' + v.winner,
      '\n' + t('  ✦ 这局结束 · ' + who, pal.seal) + '\n' + t('  /restart 再来一局   /quit 退出', pal.muted));
  }

  if (v.error) {
    once('err:' + v.error,
      t('  ! ' + v.error, LOW_HP) + '\n' + t('  /retry 让裁判再判一次', pal.muted));
  }

  if (v.phase === 'fighting' && v.turn === v.me && !v.resolving && !v.pending) {
    once('turn:' + v.turnNo,
      '\n' + t('  ▸ 轮到你 · 写一句话回车   /roll 投骰 · /help 命令', pal.seal));
  }
}

function onDelta(text) {
  const v = ui.view;
  if (!v || !v.pending) return;
  v.live = String(v.live || '') + String(text);
  v.resolving = true;
  draw();
}

function onChat(entry) {
  const v = ui.view;
  if (v && !(v.history || []).some((h) => h.type === 'chat' && h.at === entry.at && h.text === entry.text)) {
    (v.history || (v.history = [])).push({ type: 'chat', ...entry });
  }
  draw();
}

function handleEvent(ev) {
  if (!ev || typeof ev !== 'object') return;

  if (ev.expired) {
    teardown(0, paint('  房间已经散场了（60 分钟没有新动作）', LOW_HP));
    return;
  }

  if (ev.delta != null) return onDelta(ev.delta);
  if (ev.chat) return onChat(ev.chat);
  if (ev.draft) return;          // 终端里不画对方逐字敲的内容
  if (ev.me) return applyView(ev);
}

// ─────────────────────────── HTTP ───────────────────────────

async function api(pathname, body) {
  try {
    const res = await fetch(BASE + pathname, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: 'pd_token=' + TOKEN,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch { /* 非 JSON */ }
    return {
      ok: res.ok && data.ok !== false,
      error: res.ok ? data.error : (data.error || ('HTTP ' + res.status)),
      data,
    };
  } catch (e) {
    return { ok: false, error: '网络不通：' + ((e && e.cause && e.cause.code) || e.message), data: {} };
  }
}

async function join(code, name) {
  const headers = { 'content-type': 'application/json' };
  if (TOKEN) headers.cookie = 'pd_token=' + TOKEN;

  const res = await fetch(BASE + '/api/join', {
    method: 'POST',
    headers,
    body: JSON.stringify({ code, name }),
  });

  let data = {};
  try { data = await res.json(); } catch { /* ignore */ }
  if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));

  const cookies = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : [res.headers.get('set-cookie') || ''];
  const m = cookies.join(';').match(/pd_token=([a-f0-9]{32,})/);
  if (m) TOKEN = m[1];
  if (!TOKEN) throw new Error('服务端没有下发会话令牌');

  saveSession(code, name, TOKEN);
  return data.slot || '';
}

// ─────────────────────────── 会话存档 ───────────────────────────

function readSessions() {
  try {
    const db = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8'));
    return db && typeof db === 'object' ? db : {};
  } catch {
    return {};
  }
}

function loadSession(server, code, name) {
  const db = readSessions();
  return (db[server] && db[server][code] && db[server][code][name]) || '';
}

function saveSession(server, code, name, token) {
  const db = readSessions();
  if (!db[server]) db[server] = {};
  if (!db[server][code]) db[server][code] = {};
  db[server][code][name] = token;
  try {
    fs.writeFileSync(SESSION_FILE, JSON.stringify(db, null, 2) + '\n', { mode: 0o600 });
  } catch { /* 存不下就下次重新认领座位 */ }
}

function forgetSession() {
  const db = readSessions();
  try {
    if (db[BASE] && db[BASE][CODE] && db[BASE][CODE][NAME]) {
      delete db[BASE][CODE][NAME];
      if (!Object.keys(db[BASE][CODE]).length) delete db[BASE][CODE];
      fs.writeFileSync(SESSION_FILE, JSON.stringify(db, null, 2) + '\n', { mode: 0o600 });
    }
  } catch { /* ignore */ }
}

// ─────────────────────────── 动作 ───────────────────────────

async function act(text) {
  const body = { text: Array.from(text).slice(0, MAX_TEXT).join('') };
  const r = await api('/api/act', body);
  if (!r.ok) noteSegs([{ t: '! ', fg: LOW_HP }, { t: r.error, fg: LOW_HP }]);
}

async function chat(text) {
  const r = await api('/api/chat', { text: Array.from(text).slice(0, 60).join('') });
  if (!r.ok) noteSegs([{ t: '! ', fg: LOW_HP }, { t: r.error, fg: LOW_HP }]);
}

async function roll() {
  const r = await api('/api/roll', {});
  if (!r.ok) noteSegs([{ t: '! ', fg: LOW_HP }, { t: r.error, fg: LOW_HP }]);
}

async function retry() {
  const v = ui.view;
  if (!v) return;
  const r = await api('/api/retry', v.resolving ? { force: true } : {});
  if (!r.ok) noteSegs([{ t: '! ', fg: LOW_HP }, { t: r.error, fg: LOW_HP }]);
}

async function restart() {
  const r = await api('/api/restart', {});
  if (!r.ok) {
    noteSegs([{ t: '! ', fg: LOW_HP }, { t: r.error, fg: LOW_HP }]);
    return;
  }
  if (r.data.restarted) note('新的一局开始了');
}

async function consent(yes) {
  const v = ui.view;
  if (!v || !v.restart) {
    note('现在没有待回应的重开请求');
    return;
  }
  const r = await api(yes ? '/api/restart' : '/api/restart/cancel', {});
  if (!r.ok) noteSegs([{ t: '! ', fg: LOW_HP }, { t: r.error, fg: LOW_HP }]);
}

// ─────────────────────────── 生命周期 ───────────────────────────

function teardown(code, farewell) {
  if (eventCtl) {
    try { eventCtl.abort(); } catch { /* ignore */ }
    eventCtl = null;
  }
  if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
  if (sweepTimer) { clearTimeout(sweepTimer); sweepTimer = null; }
  if (spinTimer) { clearInterval(spinTimer); spinTimer = null; }
  menuFxStop();
  if (escTimer) { clearTimeout(escTimer); escTimer = null; }
  if (process.stdin.isTTY) {
    try { process.stdin.setRawMode(false); } catch { /* ignore */ }
  }
  leaveScreen();
  if (farewell) process.stdout.write(farewell + '\n');
  process.exit(typeof code === 'number' ? code : 0);
}

async function quit() {
  if (stopping) return;
  stopping = true;
  running = false;
  try { await api('/api/away', { away: true }); } catch { /* 走了就算了 */ }
  teardown(0, paint('  走了，座位还给你留着。', CLAUDE ? null : paletteOf(ui.view).muted));
}

async function leave() {
  const r = await api('/api/leave', {});
  if (r.ok) forgetSession();
  stopping = true;
  running = false;
  teardown(0, paint('  已离开房间。', CLAUDE ? null : paletteOf(ui.view).muted));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function listenOnce() {
  const ctl = new AbortController();
  eventCtl = ctl;

  const res = await fetch(BASE + '/api/events', {
    headers: { accept: 'text/event-stream', cookie: 'pd_token=' + TOKEN },
    signal: ctl.signal,
  });

  if (!res.ok) {
    let msg = 'HTTP ' + res.status;
    try {
      const j = await res.json();
      if (j && j.error) msg = j.error;
    } catch { /* ignore */ }
    throw new Error(msg);
  }
  if (!res.body) throw new Error('没有事件流');

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;

    buf += decoder.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);

      if (!line || line[0] === ':') continue;
      if (!line.startsWith('data:')) continue;

      const payload = line.slice(5).trim();
      if (!payload) continue;

      let ev;
      try { ev = JSON.parse(payload); } catch { continue; }
      handleEvent(ev);

      if (!running) {
        try { await reader.cancel(); } catch { /* ignore */ }
        return;
      }
    }
  }
}

async function eventsLoop() {
  let told = false;

  while (running) {
    try {
      await listenOnce();
      if (!running) return;
      if (!told) {
        told = true;
        note('和服务器的连接断了，3 秒后重连…', LOW_HP);
      }
    } catch (e) {
      if (!running || (e && e.name === 'AbortError')) return;
      if (!told) {
        told = true;
        note('连不上：' + ((e && e.message) || '未知错误') + '，3 秒后重试…', LOW_HP);
      }
    }

    await sleep(RECONNECT_MS);
    told = false;
  }
}

function ping() {
  if (!running || !TOKEN) return;
  if (!ui.view || ui.view.phase !== 'fighting') return;
  api('/api/ping', {}).catch(() => { /* 下次再报 */ });
}

// ─────────────────────────── 启动 ───────────────────────────

let pend = '';
let escTimer = null;

function ask(question) {
  return new Promise((resolve) => {
    process.stdout.write(question);

    let buf = '';
    const onData = (s) => {
      buf += s;
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      process.stdin.off('data', onData);
      process.stdin.pause();
      process.stdout.write('\n');
      resolve(buf.slice(0, nl).replace(/\r$/, ''));
    };

    process.stdin.on('data', onData);
    process.stdin.resume();
  });
}

function fail(msg) {
  process.stderr.write(msg + '\n');
  process.exit(2);
}

async function main() {
  const opt = parseArgs(process.argv.slice(2));
  if (opt.help) {
    process.stdout.write(usage() + '\n');
    return;
  }

  COLOR = opt.color;
  CLAUDE = !!opt.claude;
  BASE = normalizeBase(opt.server);

  const interactive = !!(process.stdin.isTTY && process.stdout.isTTY);
  if (!interactive && (!opt.code || !opt.name)) {
    process.stderr.write('非交互模式要用 -c 邀请码 -n 昵称\n');
    process.exit(2);
  }

  process.stdin.setEncoding('utf8');
  process.stdout.on('error', () => { /* 管子断了就让它断 */ });

  let code = String(opt.code || '').trim().toUpperCase();
  let name = String(opt.name || '').trim();

  if (!code) code = (await ask('邀请码（2~12 位字母或数字）：')).trim().toUpperCase();
  if (!name) name = (await ask('你的昵称：')).trim();

  if (!/^[A-Z0-9]{2,12}$/.test(code)) fail('邀请码只能是 2~12 位字母或数字');
  if (!name) fail('总得有个名字');
  name = name.slice(0, 12);

  CODE = code;
  NAME = name;
  TOKEN = loadSession(BASE, code, name) || String(opt.token || '');

  try {
    await join(code, name);
  } catch (e) {
    fail('进不去：' + e.message);
  }

  if (interactive) {
    enterScreen();
  } else {
    process.stdout.write('房间「' + code + '」· ' + BASE + '\n\n');
  }

  process.stdin.on('data', onData);
  if (interactive) {
    process.stdin.setRawMode(true);
    process.stdin.resume();
  }

  process.stdout.on('resize', draw);

  // 伪装模式的转圈：裁判在写的时候每 110 毫秒往前挪一格
  if (CLAUDE && interactive) {
    spinTimer = setInterval(() => {
      if (!ui.screen || !spinnerOn(ui.view)) return;
      spin.frame += 1;
      draw();
    }, 110);
  }

  // 粘进来好几行时按顺序处理，别让两次出手抢在一起
  pingTimer = setInterval(ping, PING_MS);
  eventsLoop();
  draw();
}

main().catch((e) => {
  teardown(1, '起不来：' + (e && e.message ? e.message : e));
});
