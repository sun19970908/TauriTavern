# Remote Host

Remote Host 让浏览器通过局域网使用原生 TauriTavern。它不模拟 SillyTavern HTTP 后端，也不修改 Web Host：远端页面直接运行完整前端和 `src/tauri/main` 路由，只把 `window.__TAURI__` 背后的原生命令转发给提供服务的原生应用。契约等级为 Project Contract。

## 结构

- `src-tauri/crates/tauritavern/src/app/host/remote_host.rs`：Rust 内置静态服务器与请求队列，随桌面或移动端原生应用启动，默认监听 `0.0.0.0:8787`。
  - 通过 Tauri `AssetResolver` 服务 `frontendDist` 资源：编译版读取嵌入二进制的资源，开发态直接读取 `src/`。
  - 返回 `index.html` 时按请求 User-Agent 注入冻结的访问端身份、`__TAURITAVERN_REMOTE__ = true`，并加载 `/tauri/remote-host/client.js`。
  - `POST /__remote/invoke`：接收远端命令调用并等待结果。
  - `GET /__remote/poll`：原生宿主桥接长轮询任务。
  - `POST /__remote/result`：原生宿主桥接回传任务结果。
  - `/thumbnail`、`/css/user.css`、`/scripts/extensions/third-party/`、`/characters/`、`/User Avatars/`、`/backgrounds/`、`/assets/`、`/user/images/`、`/user/files/` 转发给原生宿主桥接，由宿主现有的 `fetch` 走 Rust `HostResourceService`。
- `src/tauri/remote-host/client.js`：远端浏览器侧宿主安装器，提供 `window.__TAURI__`。它是 `NATIVE_GLOBAL_OWNERS` 中的唯一远程 owner。
  - `core.invoke` 走 `/__remote/invoke`，普通参数、原始二进制参数（base64）和二进制返回值都与原生调用保持同一形状。
  - 仅把远端浏览器自身负责的命令留在本地：窗口快照、通知能力、剪贴板、打开外部链接和窗口对象。
  - `Channel` 不提供；`event.listen` 返回空取消函数并警告一次，不假装转发原生事件。
- `src/tauri/main/services/remote-bridge/install.js`：原生应用（桌面端和移动端）启动时安装。
  - 长轮询 `/__remote/poll`；一个队列同时处理 `invoke` 与 `resource` 两类任务。
  - `invoke` 直接调用 `tauri-bridge.invoke`，保留 headers、原始字节和结构化 rejection；`resource` 使用宿主现有的 `window.fetch`。
  - 宿主桥接未连接时 Rust 服务器直接返回错误，不在远程宿主里做静默回退。

## 协议

手机到 Rust 服务器：

```json
{ "command": "read_bytes", "args": { "rid": 1 }, "body": "base64", "headers": {} }
```

Rust 服务器返回的结果：

```json
{ "ok": true, "value": {} }
{ "ok": true, "binary": "base64" }
{ "ok": false, "error": { "value": { "BadRequest": "integrity" } } }
{ "ok": false, "error": { "message": "..." } }
```

`value` 保留原生 rejection 的原始对象形状；`message` 用于 Error 实例。任务超时或 PC 桥接未连接都返回明确的 `ok: false`。

## 启动

1. 启动原生应用：PC 桌面端（`pnpm tauri:dev:pilot` 或打包后的桌面应用），或 Android/iOS 移动端应用。
2. 原生端自动启动内置 remote host（固定监听 `8787`）。
3. 同一局域网内的远端浏览器打开 `http://<宿主设备的局域网 IP>:8787/`。

宿主身份描述访问端设备；远端浏览器按 User-Agent 注入 Android/iOS 手机或桌面身份，与提供服务的宿主平台无关。原生端的宿主身份只区分 Android / iOS 手机与桌面 PC；依赖原生宿主资源或窗口能力的分支额外用 `isNativeTauri()` 判断，避免把远程浏览器当成原生客户端。`canSelectDataRoot()` 负责隐藏远程宿主上的数据根目录选择。

## 当前边界

- 静态资源通过 Tauri `AssetResolver` 读取 `frontendDist`（编译版为嵌入资源，开发态为 `src/` 文件），不单独提取打包资源到磁盘。
- 局域网内无认证；请只在可信网络使用。
- 移动端作为宿主时需要应用保持前台运行；锁屏或切到后台可能被系统挂起，尚未接入 Android 前台服务或 iOS 后台保活。
- 原生 Tauri 事件与 `Channel` 不转发；`in-app-agent` 在没有 Channel 能力的宿主上跳过页面工具注册，依赖 `Channel` 的 Agent live projection 与扩展工具 Channel 调用会明确报不可用。
- 通知权限固定为 `denied`；远端浏览器不触发宿主的系统通知。
- 宿主资源在原生宿主桥接侧整包 base64 回传，尚未做流式回传。