/**
 * 局域网文件共享 + 消息同步服务（零依赖，仅使用 Node.js 内置模块）
 * - 双击「启动文件共享.bat」运行，自动打开网页
 * - 手机连同一 Wi-Fi，用电脑 IP 访问：文件上传/下载/删除
 * - 消息同步：手机拍照/发文字，电脑网页实时收到，文字可复制、图片可复制/下载
 * - 共享文件保存在 shared/，消息图片与记录保存在 shared/_messages/
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { exec } = require('child_process');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const SHARE_DIR = path.join(ROOT, 'shared');
const MSG_DIR = path.join(SHARE_DIR, '_messages');      // 消息图片
const MSG_DB = path.join(MSG_DIR, 'messages.json');     // 消息记录
const PORT = Number(process.env.PORT) || 3000;
const OPEN_BROWSER = process.argv.includes('--open');
const MAX_MESSAGES = 100;       // 最多保留消息条数
const MAX_TEXT_LEN = 10000;     // 单条文本最大长度

for (const d of [SHARE_DIR, MSG_DIR]) {
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
}

// 启动时清理上次残留的 .part 临时文件
for (const dir of [SHARE_DIR, MSG_DIR]) {
  for (const f of fs.readdirSync(dir)) {
    if (f.endsWith('.part')) {
      try { fs.unlinkSync(path.join(dir, f)); } catch {}
    }
  }
}

// ---------- 通用工具 ----------

function getLocalIPs() {
  const result = [];
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const item of nets[name] || []) {
      if (item.family === 'IPv4' && !item.internal && !item.address.startsWith('169.254.')) {
        result.push(item.address);
      }
    }
  }
  return result;
}

// 清洗文件名：只保留纯文件名，去掉非法字符，杜绝路径穿越
// 注意：入参来自 url.searchParams.get('name')，已经做过一次 URL 解码，
// 这里不能再 decodeURIComponent，否则文件名含 % 会二次解码报错。
function sanitizeName(raw) {
  const name = path.basename(raw || '').replace(/[\\/:*?"<>|]/g, '_').trim();
  if (!name || name === '.' || name === '..' || name.startsWith('~')) return null;
  return name;
}

function safeJoin(baseDir, name) {
  const target = path.resolve(baseDir, name);
  if (target !== baseDir && !target.startsWith(baseDir + path.sep)) return null;
  return target;
}

// 同名自动加序号，dir 为目标目录
function uniqueName(dir, name) {
  let candidate = name;
  const ext = path.extname(name);
  const stem = path.basename(name, ext);
  let i = 1;
  while (fs.existsSync(safeJoin(dir, candidate))) {
    candidate = `${stem} (${i++})${ext}`;
  }
  return candidate;
}

function sendJSON(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}

function readBody(req, limitBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (limitBytes && size > limitBytes) {
        reject(new Error('too_large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.heic': 'image/heic',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon'
};

// ---------- 文件共享 ----------

function handleList(res) {
  const files = fs.readdirSync(SHARE_DIR, { withFileTypes: true })
    .filter(d => d.isFile() && !d.name.endsWith('.part'))
    .map(d => {
      const st = fs.statSync(path.join(SHARE_DIR, d.name));
      return { name: d.name, size: st.size, mtime: st.mtimeMs };
    })
    .sort((a, b) => b.mtime - a.mtime);
  sendJSON(res, 200, { files });
}

// 流式上传：先写 .part，完成后改名；出错/中断时清理 .part，避免残留
function streamUpload(req, destPath) {
  return new Promise((resolve, reject) => {
    const tmpPath = destPath + '.part';
    const ws = fs.createWriteStream(tmpPath);
    let size = 0;
    let settled = false;
    const cleanup = () => { try { fs.unlinkSync(tmpPath); } catch {} };
    const fail = err => {
      if (settled) return;
      settled = true;
      ws.destroy();
      cleanup();
      reject(err);
    };
    req.on('data', c => { size += c.length; });
    req.on('error', fail);
    req.on('aborted', () => fail(new Error('aborted')));
    ws.on('error', fail);
    req.pipe(ws);
    ws.on('finish', () => {
      if (settled) return;
      settled = true;
      fs.rename(tmpPath, destPath, err => {
        if (err) { cleanup(); reject(err); return; }
        resolve(size);
      });
    });
  });
}

async function handleFileUpload(req, res, url) {
  const name = sanitizeName(url.searchParams.get('name'));
  if (!name) return sendJSON(res, 400, { error: '文件名无效' });
  const finalName = uniqueName(SHARE_DIR, name);
  const size = await streamUpload(req, safeJoin(SHARE_DIR, finalName));
  sendJSON(res, 200, { ok: true, name: finalName, size });
}

function handleDownload(req, res, url) {
  const name = sanitizeName(url.searchParams.get('name'));
  if (!name) return sendJSON(res, 400, { error: '文件名无效' });
  const fp = safeJoin(SHARE_DIR, name);
  if (!fp || !fs.existsSync(fp) || !fs.statSync(fp).isFile()) {
    return sendJSON(res, 404, { error: '文件不存在' });
  }
  const stat = fs.statSync(fp);
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Length': stat.size,
    'Content-Disposition': `attachment; filename="download"; filename*=UTF-8''${encodeURIComponent(name)}`
  });
  fs.createReadStream(fp).pipe(res);
}

function handleFileDelete(res, url) {
  const name = sanitizeName(url.searchParams.get('name'));
  const fp = name && safeJoin(SHARE_DIR, name);
  if (!fp || !fs.existsSync(fp)) return sendJSON(res, 404, { error: '文件不存在' });
  fs.unlinkSync(fp);
  sendJSON(res, 200, { ok: true });
}

// ---------- 消息同步（SSE） ----------

let messages = [];
try {
  messages = JSON.parse(fs.readFileSync(MSG_DB, 'utf8'));
  if (!Array.isArray(messages)) messages = [];
  messages = messages.slice(-MAX_MESSAGES);
} catch { messages = []; }

function saveMessages() {
  // 异步写即可，失败不阻塞
  fs.writeFile(MSG_DB, JSON.stringify(messages), () => {});
}

const sseClients = new Set();

function sseBroadcast(msg) {
  const line = `data: ${JSON.stringify(msg)}\n\n`;
  for (const res of sseClients) {
    try { res.write(line); } catch {}
  }
}

function handleSSE(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  res.write('retry: 3000\n\n');
  sseClients.add(res);
  // 心跳，防止空闲断连
  const timer = setInterval(() => { try { res.write(': ping\n\n'); } catch {} }, 25000);
  req.on('close', () => { clearInterval(timer); sseClients.delete(res); });
}

function newId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

function pushMessage(msg) {
  messages.push(msg);
  if (messages.length > MAX_MESSAGES) messages = messages.slice(-MAX_MESSAGES);
  saveMessages();
  sseBroadcast(msg);
}

async function handleTextMessage(req, res) {
  const buf = await readBody(req, MAX_TEXT_LEN);
  const text = buf.toString('utf8').trim();
  if (!text) return sendJSON(res, 400, { error: '内容为空' });
  const msg = { id: newId(), kind: 'text', text: text.slice(0, MAX_TEXT_LEN), ts: Date.now() };
  pushMessage(msg);
  sendJSON(res, 200, { ok: true, id: msg.id });
}

async function handleImageMessage(req, res, url) {
  const name = sanitizeName(url.searchParams.get('name'));
  if (!name) return sendJSON(res, 400, { error: '文件名无效' });
  const finalName = uniqueName(MSG_DIR, name);
  const size = await streamUpload(req, safeJoin(MSG_DIR, finalName));
  const msg = { id: newId(), kind: 'image', name: finalName, size, ts: Date.now() };
  pushMessage(msg);
  sendJSON(res, 200, { ok: true, id: msg.id, name: finalName });
}

// 替换某条图片消息：上传新图、删旧图、更新记录并广播
async function handleImageReplace(req, res, url) {
  const id = url.searchParams.get('id') || '';
  const idx = messages.findIndex(m => m.id === id);
  if (idx === -1) return sendJSON(res, 404, { error: '消息不存在' });
  const name = sanitizeName(url.searchParams.get('name'));
  if (!name) return sendJSON(res, 400, { error: '文件名无效' });
  const finalName = uniqueName(MSG_DIR, name);
  const size = await streamUpload(req, safeJoin(MSG_DIR, finalName));
  const old = messages[idx];
  if (old.kind === 'image' && old.name && old.name !== finalName) {
    const ofp = safeJoin(MSG_DIR, old.name);
    if (ofp && fs.existsSync(ofp)) { try { fs.unlinkSync(ofp); } catch {} }
  }
  const updated = { id, kind: 'image', name: finalName, size, ts: Date.now() };
  messages[idx] = updated;
  saveMessages();
  sseBroadcast({ id, kind: '_replace', msg: updated });
  sendJSON(res, 200, { ok: true, name: finalName });
}

function handleMessageFile(req, res, url) {
  const name = sanitizeName(url.searchParams.get('name'));
  const fp = name && safeJoin(MSG_DIR, name);
  if (!fp || !fs.existsSync(fp) || !fs.statSync(fp).isFile()) {
    return sendJSON(res, 404, { error: '图片不存在' });
  }
  const stat = fs.statSync(fp);
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(fp).toLowerCase()] || 'application/octet-stream',
    'Content-Length': stat.size,
    'Cache-Control': 'private, max-age=31536000'
  });
  fs.createReadStream(fp).pipe(res);
}

function handleMessageDelete(res, url) {
  const id = url.searchParams.get('id') || '';
  const idx = messages.findIndex(m => m.id === id);
  if (idx === -1) return sendJSON(res, 404, { error: '消息不存在' });
  const [removed] = messages.splice(idx, 1);
  if (removed.kind === 'image') {
    const fp = safeJoin(MSG_DIR, removed.name);
    if (fp && fs.existsSync(fp)) { try { fs.unlinkSync(fp); } catch {} }
  }
  saveMessages();
  sseBroadcast({ id, kind: '_delete' });
  sendJSON(res, 200, { ok: true });
}

function handleMessagesClear(res) {
  messages = [];
  saveMessages();
  // 清掉消息图片
  for (const f of fs.readdirSync(MSG_DIR)) {
    if (f === 'messages.json') continue;
    try { fs.unlinkSync(path.join(MSG_DIR, f)); } catch {}
  }
  sseBroadcast({ kind: '_clear' });
  sendJSON(res, 200, { ok: true });
}

// ---------- 静态文件 ----------

function serveStatic(res, urlPath) {
  let rel = decodeURIComponent(urlPath.split('?')[0]);
  if (rel === '/') rel = '/index.html';
  const filePath = path.resolve(PUBLIC_DIR, '.' + rel.replace(/^\/+/, '/'));
  if (!filePath.startsWith(PUBLIC_DIR + path.sep) ||
      !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('404 Not Found');
  }
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
    'Cache-Control': 'no-cache'
  });
  fs.createReadStream(filePath).pipe(res);
}

// ---------- 路由 & 启动 ----------

const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    return sendJSON(res, 400, { error: 'Bad Request' });
  }
  const p = url.pathname;

  try {
    // 文件共享
    if (p === '/api/info' && req.method === 'GET')
      return sendJSON(res, 200, { ips: getLocalIPs(), port: PORT });
    if (p === '/api/files' && req.method === 'GET') return handleList(res);
    if (p === '/api/upload' && req.method === 'POST') return await handleFileUpload(req, res, url);
    if (p === '/api/download' && req.method === 'GET') return handleDownload(req, res, url);
    if (p === '/api/delete' && req.method === 'DELETE') return handleFileDelete(res, url);

    // 消息同步
    if (p === '/api/events' && req.method === 'GET') return handleSSE(req, res);
    if (p === '/api/messages' && req.method === 'GET') return sendJSON(res, 200, { messages });
    if (p === '/api/message/text' && req.method === 'POST') return await handleTextMessage(req, res);
    if (p === '/api/message/image' && req.method === 'POST') return await handleImageMessage(req, res, url);
    if (p === '/api/message/replace' && req.method === 'POST') return await handleImageReplace(req, res, url);
    if (p === '/api/message/file' && req.method === 'GET') return handleMessageFile(req, res, url);
    if (p === '/api/message/delete' && req.method === 'DELETE') return handleMessageDelete(res, url);
    if (p === '/api/messages/clear' && req.method === 'POST') return handleMessagesClear(res);

    if (req.method === 'GET') return serveStatic(res, p);
    sendJSON(res, 405, { error: 'Method Not Allowed' });
  } catch (err) {
    if (err && err.message === 'too_large') return sendJSON(res, 413, { error: '内容过大' });
    sendJSON(res, 500, { error: String(err && err.message || err) });
  }
});

server.on('error', err => {
  if (err.code === 'EADDRINUSE') {
    console.log(`\n[错误] 端口 ${PORT} 已被占用，可执行 set PORT=8080 ^&^& node server.js 换端口`);
  } else {
    console.log('[错误]', err);
  }
  process.exit(1);
});

server.listen(PORT, '0.0.0.0', () => {
  const ips = getLocalIPs();
  console.log('==================================================');
  console.log('  文件共享 / 消息同步服务已启动（关闭本窗口即停止）');
  console.log('--------------------------------------------------');
  console.log(`  本机访问：  http://localhost:${PORT}`);
  if (ips.length) {
    console.log('  手机访问（需连同一个 Wi-Fi）：');
    ips.forEach(ip => console.log(`              http://${ip}:${PORT}`));
  } else {
    console.log('  未检测到局域网 IP，请检查网络连接');
  }
  console.log(`  共享文件夹：${SHARE_DIR}`);
  console.log('==================================================\n');

  if (OPEN_BROWSER) {
    exec(`start "" "http://localhost:${PORT}"`, { shell: 'cmd.exe' });
  }
});
