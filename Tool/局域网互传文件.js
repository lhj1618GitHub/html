#!/usr/bin/env node
/**
 * 局域网互传 - 信令服务器 + 静态托管
 * 零依赖，仅用 Node.js 内置模块
 * 运行：node server.js [端口]
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

const PORT = parseInt(process.argv[2], 10) || 3000;
const HEARTBEAT_TIMEOUT = 90 * 1000;   // 90秒无心跳移除
const CLEANUP_INTERVAL = 15 * 1000;

const devices = new Map();   // id -> { id, name, ip, lastSeen }
const clients = new Map();   // id -> SSE response

function getLocalIPs() {
  const nets = os.networkInterfaces();
  const out = [];
  for (const name of Object.keys(nets)) {
    for (const net of nets[name]) {
      if (net.family === 'IPv4' && !net.internal) out.push({ iface: name, address: net.address });
    }
  }
  return out;
}

function deviceList(excludeId) {
  return [...devices.values()]
    .filter(d => d.id !== excludeId)
    .map(d => ({ id: d.id, name: d.name, ip: d.ip }));
}

function pushSSE(res, event, data) {
  try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); return true; }
  catch (e) { return false; }
}

function broadcastList() {
  for (const [id, res] of clients) {
    pushSSE(res, 'device-list', { devices: deviceList(id) });
  }
}

function readBody(req) {
  return new Promise(resolve => {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => { try { resolve(JSON.parse(body || '{}')); } catch { resolve({}); } });
  });
}

function getClientIP(req) {
  return (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
}

// 清理超时设备
setInterval(() => {
  const now = Date.now();
  let changed = false;
  for (const [id, d] of devices) {
    if (now - d.lastSeen > HEARTBEAT_TIMEOUT) {
      devices.delete(id);
      clients.delete(id);
      console.log(`[timeout] 移除 ${d.name}`);
      changed = true;
    }
  }
  if (changed) broadcastList();
}, CLEANUP_INTERVAL);

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const ip = getClientIP(req);

  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  // SSE 事件流
  if (url.pathname === '/events') {
    const id = url.searchParams.get('id');
    if (!id) { res.writeHead(400); res.end(); return; }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    if (clients.has(id)) { try { clients.get(id).end(); } catch (e) {} }
    clients.set(id, res);
    pushSSE(res, 'device-list', { devices: deviceList(id) });
    const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch (e) {} }, 20000);
    req.on('close', () => {
      clearInterval(ping);
      if (clients.get(id) === res) clients.delete(id);
    });
    return;
  }

  if (url.pathname === '/join' && req.method === 'POST') {
    const b = await readBody(req);
    if (!b.id) { res.writeHead(400); res.end('{"ok":false}'); return; }
    devices.set(b.id, { id: b.id, name: b.name || '设备', ip, lastSeen: Date.now() });
    console.log(`[join] ${b.name} (${b.id}) from ${ip}`);
    broadcastList();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, devices: deviceList(b.id) }));
    return;
  }

  if (url.pathname === '/leave' && req.method === 'POST') {
    const b = await readBody(req);
    if (b.id) {
      const d = devices.get(b.id);
      devices.delete(b.id);
      const c = clients.get(b.id);
      if (c) { try { c.end(); } catch (e) {} clients.delete(b.id); }
      console.log(`[leave] ${d ? d.name : b.id}`);
      broadcastList();
    }
    res.writeHead(200); res.end('{"ok":true}');
    return;
  }

  if (url.pathname === '/heartbeat' && req.method === 'POST') {
    const b = await readBody(req);
    if (b.id && devices.has(b.id)) devices.get(b.id).lastSeen = Date.now();
    res.writeHead(200); res.end('{"ok":true}');
    return;
  }

  if (url.pathname === '/signal' && req.method === 'POST') {
    const b = await readBody(req);
    if (!b.to || !b.type) { res.writeHead(400); res.end('{"ok":false}'); return; }
    const target = clients.get(b.to);
    let ok = false;
    if (target) ok = pushSSE(target, 'signal', { from: b.from, type: b.type, payload: b.payload });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok }));
    return;
  }

  // 静态托管
  let filePath = url.pathname === '/' ? '/index.html' : url.pathname;
  filePath = path.join(__dirname, filePath.replace(/\.\./g, ''));
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404); res.end('Not Found'); return; }
    const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' }[path.extname(filePath)] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': mime });
    res.end(data);
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('\n========================================');
  console.log('  局域网文件互传 已启动');
  console.log('========================================');
  console.log(`  端口：${PORT}`);
  console.log('  访问地址（用手机/其他电脑浏览器打开）：');
  const ips = getLocalIPs();
  if (ips.length === 0) console.log(`    http://localhost:${PORT}`);
  else for (const { iface, address } of ips) console.log(`    http://${address}:${PORT}  (${iface})`);
  console.log('========================================\n');
});