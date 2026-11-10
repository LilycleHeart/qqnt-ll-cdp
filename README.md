# ll-cdp · SnowLora 适配版

把 LiteLoader 开发桥 `ll-cdp` 移植到 SnowLora：在 QQ 主进程里起一个只监听 `127.0.0.1:9333` 的 HTTP JSON 接口，用 Electron 未被封的 `executeJavaScript` / `capturePage` / `sendInputEvent` 调试 QQ。

## 为什么不用原生 CDP

QQNT 把 CDP 封了：外部 `--remote-debugging-port` 不监听，`webContents.debugger.sendCommand` 会挂起。所以用 Electron API 包一层。

## 安装

推荐：在 QQ 设置 → SnowLora 页安装。

- 插件上架到 [SnowLuma/snowlora-plugins](https://github.com/SnowLuma/snowlora-plugins) 索引后，会出现在「可安装插件」里；
- 也可以在本仓库 Releases 下载 `ll-cdp-<版本>.zip`，用「从本地安装」安装。

规则来自 `snowlora-plugin.json`，**安装后默认禁用**：需要调试时在设置页打开开关，重启 QQ 后访问 `http://127.0.0.1:9333/targets`。

手动安装：把本仓库文件复制到 `%LOCALAPPDATA%\SnowLora\assets\ll-cdp\`，在 `snowlora.json` 里加一条规则（字段同 SnowLora 其他规则，`script` 为 `./assets/ll-cdp/main.js`），然后重启 QQ。

## 接口

- `GET /targets`：列出全部 webContents（id/url/title/visible/bounds）
- `POST /eval {target?, code, timeout?}`：执行 JS 并返回
- `POST /shot {target?, name?, width?, rect?}`：截图存盘
- `POST /click {target?, selector?|x?,y?, button?, double?, hover?, settle?}`：真实输入点击
- `POST /key {target?, key, modifiers?}`、`POST /type {target?, text}`
- `POST /input {target?, events}`：底层输入事件
- `POST /css {target?, css}` / `POST /uncss {target?, key}`

`target` 省略默认 `#/main/message`，也可传 webContents id 或 URL 片段。

## 数据

- 日志：`%APPDATA%\QQ\snowlora\ll-cdp\bridge.log`
- 截图：`%APPDATA%\QQ\snowlora\ll-cdp\shots`

## 注意

- 仅监听回环（127.0.0.1），只给开发者用；`/eval` 能在 QQ 里执行任意代码，不需要时请保持关闭。
- 与原版的唯一改动：数据目录从 `LiteLoader.path.data` 改为 `QQ userData\snowlora\ll-cdp`，以及加了单例 guard。

## 发布

```bash
node <snowlora-plugins>/tools/pack-plugin.mjs . --repo LilycleHeart/qqnt-ll-cdp
gh release create "v<版本>" --repo LilycleHeart/qqnt-ll-cdp --latest=false dist/ll-cdp-<版本>.zip
```
然后把 `dist/*.index-entry.json` 的内容提 PR 到 SnowLuma/snowlora-plugins 的 `plugins.json`。规范见该仓库的 `docs/`。

## 致谢

本插件基于加载器 [SnowLora](https://github.com/SnowLuma/SnowLora) 由 MliKiowa（手瓜一十雪）开发，SnowLuma 维护，MIT 许可。
