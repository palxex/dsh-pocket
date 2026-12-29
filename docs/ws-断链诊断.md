# WS 断链诊断（ws-close 日志）

## 这是什么

每条经代理透传的 WebSocket 连接（DSH 的 `/api/remote.mux` 等）断开时，
pocket 都会输出一行日志：

```
dsh-pocket: ws-close /api/remote.mux | 上游先断（宿主 terminate 或上游侧断链） 上游错误=ECONNRESET | 浏览器静默 4.1s | 存活 3220s | 浏览器→上游 218.4KB 上游→浏览器 9.7MB
```

字段含义：

| 字段 | 含义 |
| --- | --- |
| `ws-close <路径>` | 断开的连接及其升级路径 |
| `上游先断 / 浏览器先断 / pocket 静默检测主动断链` | 断链归因（见下） |
| `上游错误=<码>` | 上游 socket 的 TCP 错误码；宿主 `terminate()` 是 RST，通常表现为 `ECONNRESET` |
| `浏览器静默 <n>s` | 断链时浏览器侧（含经代理回来的 Pong/消息）已无任何入站字节的时长 |
| `存活 <n>s` | 该连接的 TCP 存活时长 |
| `浏览器→上游 / 上游→浏览器` | 双向累计字节量，大帧拥塞场景下用来对照流量形态 |

归因优先级：pocket 静默检测 > 上游先断 > 浏览器先断。谁先消失即记谁，
所以「上游先断」几乎总是宿主（或它前面的网络）先动手；「浏览器先断」
对应关页/刷新/切网/进程被杀。

## 为什么需要它

手机端报「周期性刷新」时的完整因果链：

1. DSH 宿主 `RemoteStreamMuxServer` 每 2s 向浏览器发 Ping，`MAX_MISSED_HEARTBEATS=2`
   ——客户端连续 2 个 Pong 不回（≈4s 无入站）就 `socket.terminate()`（探针实测
   见下）。这是 DSH 侧行为，pocket 只透传，无法代答 Pong：往透传字节流注帧会
   损坏被 TCP 切段的大帧（#238 / 上游 #249 的教训）。
2. 宿主 terminate 后，pocket 的 `proxySocket.on('close')` → teardown 销毁浏览器侧
   socket，浏览器 WS 以 1006 断开重连。
3. 浏览器侧 `ConnectionController` 递增 generation，`session-controller` 的
   `handleConnected()` 清空所有标题投影并 `refreshList()`——侧栏标题回落
   「未命名」、模型选择器回到「正在加载」，即用户看到的「刷新」。

问题在于：宿主 terminate **不打日志**，pocket 的被动静默检测又是 4 分钟量级
（8×30s，远晚于宿主的 4s），断链到底谁先动手、浏览器静默了多久，过去完全
不可见。这行 `ws-close` 日志就是补上这块观测面：一次手机复现即可判定
「宿主 4s 死线」与「浏览器/页面自身断开」两种形态，无需再猜。

## 探针实测（本地证据）

用 `ws` 库连到 pocket 的 `/api/remote.mux`（`autoPong: false`，手动控制回 Pong）：

- 每个 Pong 都回 → 长连接零断链（loopback 实测 55 分钟无 CLOSE/ERROR）。
- 连续丢 2 个 Pong（≈4s 无入站）→ `CLOSE code=1006`，与宿主
  `MAX_MISSED_HEARTBEATS=2 × 2s` 精确吻合。

即：**宿主侧死线就是 4s**；pocket 透传层自身（HTTP/WS、半关闭、RST 清理）
在同等压力下零断链，不是断链来源。

## 日志怎么用

- `上游先断 + 浏览器静默 ≈4s`：宿主 4s 心跳死线命中——手机链路（CGNAT/VPN/
  切网/大帧拥塞）出现了 >4s 的 Pong 静默。缓解手段在宿主/网络侧：DSH 的
  `websocketHeartbeatIntervalMs` 可配（周期翻倍则容忍窗口翻倍）；pocket 侧
  无法代答 Pong（见上）。
- `上游先断 + 浏览器静默 很大`：手机链路真断了（静默期间没有任何 Pong 回来），
  宿主 terminate 是第一个发现者。
- `浏览器先断`：页面侧断开（关页、刷新、切网、系统杀进程），属正常行为；
  配合 `浏览器→上游` 字节量可判断断前是否发生过异常大上行。
- `pocket 静默检测主动断链`：pocket 的 4 分钟规则命中（默认 8×30s），说明该
  连接长时间零入站且宿主心跳缺席——可据此考虑调 `heartbeat` 选项。