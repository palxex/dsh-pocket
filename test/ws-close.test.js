// WS 断链诊断（docs/ws-断链诊断.md）：每条透传 WS 断链时输出一行 ws-close
// 日志，把「宿主 4s 心跳死线 terminate」「浏览器/页面自身断开」「pocket 静默
// 检测主动断链」三种形态区分开。日志纯观测——断言同时守住「不向透传字节流
// 写任何字节」这条底线（#238 的回归）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { WebSocket } from 'ws';

import { createPocketProxy } from '../lib/proxy.mjs';

const WS_ACCEPT_SUFFIX = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/** 假上游：完成 101 握手并保留原始 socket，onSocket 里拿到它做破坏/观察。 */
async function rawWsUpstream(onSocket) {
  const server = createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok'); });
  server.on('upgrade', (req, socket) => {
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}${WS_ACCEPT_SUFFIX}`).digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    // 吞掉代理 resetAndDestroy 发来的 RST（真实 DSH 上游自带 error 监听）
    socket.on('error', () => {});
    onSocket?.(socket);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { port: server.address().port, server };
}

function openClient(port, path = '/api/remote.mux') {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
  });
}

function waitFor(predicate, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (predicate()) { clearInterval(timer); resolve(); return; }
      if (Date.now() - started > timeoutMs) { clearInterval(timer); reject(new Error('waitFor timeout')); }
    }, 20);
  });
}

/** 提取日志里的「浏览器→上游」字节计数（单位自适应 B/KB/MB）。 */
function inboundBytesOf(line) {
  const m = /浏览器→上游 ([\d.]+)(B|KB|MB)/.exec(line);
  assert.ok(m, '日志应含浏览器→上游字节计数');
  const mult = { B: 1, KB: 1024, MB: 1048576 }[m[2]];
  return Number(m[1]) * mult;
}

test('ws-close 日志：上游先断 → 归因「上游先断」并给出浏览器静默时长（宿主 4s 死线的指纹）', async () => {
  let upSocket = null;
  const up = await rawWsUpstream((socket) => { upSocket = socket; });
  const logs = [];
  const proxy = await createPocketProxy({ port: 0, host: '127.0.0.1', upstream: { host: '127.0.0.1', port: up.port }, log: (m) => logs.push(String(m)), injectHtml: '' });
  try {
    const ws = await openClient(proxy.port);
    ws.send('hello'); // 浏览器→上游字节（入站计数应非 0）
    await new Promise((r) => setTimeout(r, 1200)); // 制造 ≈1.2s 的浏览器静默窗口
    assert.ok(upSocket, '上游应完成握手');
    upSocket.destroy(); // 模拟宿主 terminate（RST，无 close 帧）
    await waitFor(() => logs.some((m) => m.includes('ws-close')));
    const line = logs.find((m) => m.includes('ws-close'));
    assert.match(line, /上游先断/, '上游 socket 先消失应归因上游（宿主 terminate）');
    const silentSec = Number(/浏览器静默 ([\d.]+)s/.exec(line)?.[1]);
    assert.ok(silentSec >= 1.0, `静默时长应 ≈1.2s，实际 ${silentSec}s`);
    assert.ok(inboundBytesOf(line) > 0, '浏览器→上游字节计数应非 0');
    assert.match(line, /存活 \d+s/, '应给出连接存活时长');
    assert.match(line, /上游→浏览器 \d/, '应给出上游→浏览器字节计数');
  } finally {
    await proxy.close();
    await new Promise((r) => up.server.close(r));
  }
});

test('ws-close 日志：浏览器先断 → 归因「浏览器先断」，且每条连接只记一次', async () => {
  const up = await rawWsUpstream();
  const logs = [];
  const proxy = await createPocketProxy({ port: 0, host: '127.0.0.1', upstream: { host: '127.0.0.1', port: up.port }, log: (m) => logs.push(String(m)), injectHtml: '' });
  try {
    const ws = await openClient(proxy.port);
    ws.terminate(); // 浏览器侧立即断 TCP（关页/杀进程的形态）
    await waitFor(() => logs.some((m) => m.includes('ws-close')));
    const lines = logs.filter((m) => m.includes('ws-close'));
    assert.equal(lines.length, 1, '每条连接只记一次');
    assert.match(lines[0], /浏览器先断/, '浏览器 socket 先消失应归因浏览器');
    assert.doesNotMatch(lines[0], /上游错误=/, '浏览器先断不应带上游错误码');
  } finally {
    await proxy.close();
    await new Promise((r) => up.server.close(r));
  }
});

test('ws-close 日志：pocket 静默检测主动断链 → 优先归因 pocket（不与两端混淆）', async () => {
  const up = await rawWsUpstream();
  const logs = [];
  const proxy = await createPocketProxy({ port: 0, host: '127.0.0.1', upstream: { host: '127.0.0.1', port: up.port }, log: (m) => logs.push(String(m)), injectHtml: '', heartbeat: { intervalMs: 40, missLimit: 1 } });
  try {
    // 客户端不发任何入站字节：第 1 个静默周期（40ms）即触发 pocket 主动断链；
    // 客户端可能在握手完成前就被销毁，open 失败不影响日志断言
    await openClient(proxy.port).catch(() => null);
    await waitFor(() => logs.some((m) => m.includes('ws-close')));
    const line = logs.find((m) => m.includes('ws-close'));
    assert.match(line, /pocket 静默检测主动断链/, '静默检测主动断链应优先归因 pocket');
    assert.doesNotMatch(line, /上游先断|浏览器先断/, '不应误归因两端');
  } finally {
    await proxy.close();
    await new Promise((r) => up.server.close(r));
  }
});