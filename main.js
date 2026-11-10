// ll-cdp —— QQNT 开发桥（本地 HTTP RPC）
// --------------------------------------------------------------------------
// 背景：QQNT（Tencent 版 Electron 40）把 CDP 彻底封了——
//   · 外部 --remote-debugging-port 被忽略，端口不监听；
//   · webContents.debugger 能 attach，但 sendCommand 一律挂起不返回。
// 所以标准 CDP（DevTools / Playwright 直连）在这台 QQ 上走不通。
//
// 但 Electron 这几个 API 没被封，照常可用：
//   · webContents.executeJavaScript(code, true)  在渲染进程跑 JS 并拿返回值
//   · webContents.capturePage(rect?, opts?)      截真实像素
//   · webContents.insertCSS(css) / removeInsertedCSS(key)  注入/移除 CSS
//   · webContents.sendInputEvent(ev)             发真实（isTrusted=true）输入事件
//
// 本插件把这几样包成一个只听 127.0.0.1 的 HTTP JSON 接口，给开发用：
//   GET  /targets                       列出全部 webContents（id/type/url/title/visible/bounds/focused/zoom）
//   POST /eval    {target?, code, timeout?}        执行 JS 拿返回值（默认超时 15000ms，上限 120000ms）
//   POST /shot    {target?, name?, width?, rect?}  截图存盘返回路径（单次 capturePage 8s 超时，失败回退窗口级截图）
//   POST /click   {target?, selector?|js?|x?,y?, button?, double?, hover?, fx?, fy?, settle?}
//                                                  移动/点击，走 sendInputEvent（isTrusted=true）
//   POST /key     {target?, key, modifiers?}       keyDown + keyUp（keyCode 用 Electron accelerator 名）
//   POST /type    {target?, text}                  逐字符发 char 事件
//   POST /input   {target?, events}                直接转发事件数组（sendInputEvent 底层接口）
//   POST /css     {target?, css}                   注入 CSS，返回 key（可用 /uncss 移除）
//   POST /uncss   {target?, key}                   移除注入的 CSS
// target 省略时默认主消息窗口（#/main/message），也可传 webContents 数字 id 或 URL 片段。
//
// 任何可能挂住的调用都包了超时，超时回 HTTP 504 {ok:false, error:"timeout: ..."}，
// 不会把 HTTP 请求一直挂着（资料卡那类 about:blank 池化窗口 capturePage 会永不返回）。
//
// 端口默认 9333，可用环境变量 LL_CDP_PORT 覆盖；
// 截图超时可用环境变量 LL_CDP_SHOT_TIMEOUT 覆盖。零依赖，只听回环。
// --------------------------------------------------------------------------
"use strict";

if (globalThis.__llCdpSnowlora) return;
globalThis.__llCdpSnowlora = true;
const require = process.getBuiltinModule("module").createRequire(snowlora.script);

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { webContents, BrowserWindow, app } = require("electron");

const HOST = "127.0.0.1";
const PORT = Number(process.env.LL_CDP_PORT) || 9333;
const EVAL_TIMEOUT = 15000;                                  // /eval 默认超时
const MAX_TIMEOUT = 120000;                                  // body.timeout 上限
const SHOT_TIMEOUT = Math.max(1, Number(process.env.LL_CDP_SHOT_TIMEOUT) || 8000); // 每次 capturePage
const DATA = path.join(app.getPath("userData"), "snowlora", "ll-cdp");
const SHOTS = path.join(DATA, "shots");
try { fs.mkdirSync(SHOTS, { recursive: true }); } catch (_) {}

const log = (...a) => { console.log("[ll-cdp]", ...a); try { fs.appendFileSync(path.join(DATA, "bridge.log"), new Date().toISOString() + " " + a.join(" ") + "\n"); } catch (_) {} };
log("main loaded");
process.on("uncaughtException", e => log("uncaught", String(e && e.stack || e)));
process.on("unhandledRejection", e => log("unhandledRejection", String((e && e.stack) || e)));

// ---------------------------------------------------------------- 工具函数

// 安全取值：抛异常就返回兜底值
function guard(fn, fallback) {
    try { return fn(); } catch (_) { return fallback; }
}

// 超时包装：超时后 reject 一个 message 为 "timeout: <label>" 的错误（code=ETIMEDOUT）。
// 传函数也行（函数里的同步异常会变成 rejection）。原始 promise 迟到的 reject 被吞掉，
// 避免变成 unhandledRejection。
function withTimeout(promiseOrFn, ms, label) {
    const limit = Math.max(1, Number(ms) || 1);
    let timer = null;
    const p = Promise.resolve().then(() => (typeof promiseOrFn === "function" ? promiseOrFn() : promiseOrFn));
    p.catch(() => {});
    const to = new Promise((_resolve, reject) => {
        timer = setTimeout(() => {
            const e = new Error(`timeout: ${label} (${limit}ms)`);
            e.code = "ETIMEDOUT";
            e.timeout = true;
            reject(e);
        }, limit);
    });
    return Promise.race([p, to]).finally(() => { if (timer) clearTimeout(timer); });
}

const isTimeout = (e) => !!(e && (e.timeout === true || e.code === "ETIMEDOUT"));
const errText = (e) => String((e && e.message) || e);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const round2 = (v) => Math.round(Number(v) * 100) / 100;

function toNum(v) {
    if (v === undefined || v === null || v === "") return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
}

function clamp01(v, def) {
    const n = toNum(v);
    if (n === null) return def;
    return n < 0 ? 0 : (n > 1 ? 1 : n);
}

// 目标窗口：可能是 null，也可能已销毁
function windowFor(wc) {
    const win = guard(() => BrowserWindow.fromWebContents(wc), null);
    if (!win) return null;
    if (guard(() => win.isDestroyed(), true)) return null;
    return win;
}

function zoomOf(wc) {
    const z = guard(() => Number(wc.getZoomFactor()), 1);
    return Number.isFinite(z) && z > 0 ? z : 1;
}

function pickTarget(target) {
    const all = webContents.getAllWebContents().filter(w => !w.isDestroyed());
    if (target === undefined || target === null || target === "") {
        return all.find(w => w.getURL().includes("#/main/message"))
            || all.find(w => w.getURL().includes("#/main"))
            || all[0] || null;
    }
    if (typeof target === "number" || /^\d+$/.test(String(target))) {
        return webContents.fromId(Number(target)) || null;
    }
    return all.find(w => w.getURL().includes(String(target))) || null;
}

function targetsList() {
    return webContents.getAllWebContents().filter(w => !w.isDestroyed()).map(w => {
        const win = windowFor(w);
        return {
            id: w.id,
            type: guard(() => w.getType(), undefined),
            title: guard(() => w.getTitle(), ""),
            url: guard(() => w.getURL(), ""),
            visible: win ? guard(() => win.isVisible(), undefined) : undefined,
            bounds: win ? guard(() => win.getBounds(), null) : null,
            focused: win ? guard(() => win.isFocused(), false) : false,
            zoom: zoomOf(w),
        };
    });
}

function readBody(req) {
    return new Promise((resolve) => {
        let b = "";
        req.on("data", c => { b += c; if (b.length > 5e6) req.destroy(); });
        req.on("end", () => { try { resolve(b ? JSON.parse(b) : {}); } catch { resolve({}); } });
    });
}

// 在目标页里定位元素：selector 走 querySelector，js 是一段返回元素的表达式。
// 返回 {ok:true,x,y,element} 或 {ok:false,error:"element not found"|"zero size"|"offscreen"}。
function buildElementProbe(body) {
    const sel = (body.selector === undefined || body.selector === null || body.selector === "")
        ? "null" : JSON.stringify(String(body.selector));
    const js = (body.js === undefined || body.js === null || body.js === "") ? "null" : String(body.js);
    const fx = clamp01(body.fx, 0.5);
    const fy = clamp01(body.fy, 0.5);
    return [
        "(function () {",
        '    "use strict";',
        "    var sel = " + sel + ";",
        "    var expr = (" + js + ");",
        "    var el = null;",
        "    try { el = sel ? document.querySelector(sel) : expr; } catch (e) { return { ok: false, error: 'element not found', detail: String((e && e.message) || e) }; }",
        "    if (!el || typeof el.getBoundingClientRect !== 'function') return { ok: false, error: 'element not found' };",
        "    try { el.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch (_) {}",
        "    var r = el.getBoundingClientRect();",
        "    if (!r || !(r.width > 0) || !(r.height > 0)) return { ok: false, error: 'zero size' };",
        "    var cx = r.left + r.width * " + fx + ";",
        "    var cy = r.top + r.height * " + fy + ";",
        "    var vw = window.innerWidth || document.documentElement.clientWidth || 0;",
        "    var vh = window.innerHeight || document.documentElement.clientHeight || 0;",
        "    if (cx < 0 || cy < 0 || cx > vw || cy > vh) return { ok: false, error: 'offscreen', detail: { x: cx, y: cy, viewport: { width: vw, height: vh } } };",
        "    var cls = (typeof el.getAttribute === 'function') ? el.getAttribute('class') : el.className;",
        "    if (cls && typeof cls !== 'string') cls = String(cls.baseVal != null ? cls.baseVal : cls);",
        "    return { ok: true, x: cx, y: cy, element: { tagName: String(el.tagName || ''), id: String(el.id || ''), className: String(cls == null ? '' : cls).slice(0, 60) } };",
        "})()",
    ].join("\n");
}

// ---------------------------------------------------------------- HTTP 服务

const server = http.createServer(async (req, res) => {
    const json = (obj, code = 200) => {
        try {
            res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify(obj, null, 2));
        } catch (_) {}
    };
    try {
        const url = (req.url || "").split("?")[0];

        if (req.method === "GET" && (url === "/targets" || url === "/")) {
            return json({ ok: true, targets: targetsList() });
        }

        const body = req.method === "POST" ? await readBody(req) : {};
        const wc = pickTarget(body.target);
        if (!wc && url !== "/targets") return json({ ok: false, error: "target not found" }, 404);

        if (url === "/eval") {
            if (!body.code) return json({ ok: false, error: "missing code" }, 400);
            const ms = Math.min(Math.max(toNum(body.timeout) || EVAL_TIMEOUT, 1), MAX_TIMEOUT);
            try { wc.setBackgroundThrottling(false); } catch (_) {}
            let value;
            try {
                value = await withTimeout(() => wc.executeJavaScript(String(body.code), true), ms, "eval");
            } catch (e) {
                if (isTimeout(e)) return json({ ok: false, error: errText(e) }, 504);
                throw e;
            }
            return json({ ok: true, value });
        }

        if (url === "/shot") {
            const rect = (body.rect && typeof body.rect === "object") ? body.rect : undefined;
            // 窗口缩在托盘里也要能截：不节流、截图时不显示窗口
            try { wc.setBackgroundThrottling(false); } catch (_) {}
            try { wc.invalidate(); } catch (_) {}
            await sleep(300);

            let img = null;
            let via = null;
            let firstErr = null;
            let secondErr = null;

            // 第一选择：webContents 级截图（stayHidden，不显示窗口）
            try {
                img = await withTimeout(() => wc.capturePage(rect, { stayHidden: true }), SHOT_TIMEOUT, "capturePage(webContents)");
                via = "webContents";
            } catch (e) {
                firstErr = e;
                // 回退：窗口级截图（不带 stayHidden）。资料卡等 about:blank 池化窗口对前者会永不返回。
                const win = windowFor(wc);
                if (!win) {
                    secondErr = new Error("no BrowserWindow for target");
                } else {
                    try {
                        img = await withTimeout(() => win.capturePage(rect), SHOT_TIMEOUT, "capturePage(window)");
                        via = "window";
                    } catch (e2) {
                        secondErr = e2;
                    }
                }
            }

            if (!img) {
                const timeouted = isTimeout(firstErr) || isTimeout(secondErr);
                return json({
                    ok: false,
                    error: `shot failed: webContents: ${errText(firstErr)}; window: ${errText(secondErr)}`,
                }, timeouted ? 504 : 500);
            }
            if (typeof img.toPNG !== "function") {
                return json({ ok: false, error: "shot failed: capturePage returned no image" }, 500);
            }
            if (body.width) img = img.resize({ width: Number(body.width), quality: "best" });
            const name = (body.name || ("shot-" + Date.now())).replace(/[^\w.-]/g, "_");
            const file = path.join(SHOTS, name.endsWith(".png") ? name : name + ".png");
            fs.writeFileSync(file, img.toPNG());
            return json({ ok: true, file, size: img.getSize(), via });
        }

        if (url === "/click") {
            const px = toNum(body.x);
            const py = toNum(body.y);
            const hasXY = px !== null && py !== null;
            let cssX;
            let cssY;
            let element = null;

            if (hasXY) {
                cssX = px;
                cssY = py;
            } else {
                if (!body.selector && !body.js) {
                    return json({ ok: false, error: "missing x/y or selector/js" }, 400);
                }
                try { wc.setBackgroundThrottling(false); } catch (_) {}
                let probe;
                try {
                    probe = await withTimeout(() => wc.executeJavaScript(buildElementProbe(body), true), EVAL_TIMEOUT, "click probe");
                } catch (e) {
                    if (isTimeout(e)) return json({ ok: false, error: errText(e) }, 504);
                    throw e;
                }
                if (!probe || probe.ok !== true) {
                    const err = (probe && probe.error) || "element not found";
                    return json({ ok: false, error: err, detail: (probe && probe.detail) || undefined }, 404);
                }
                cssX = Number(probe.x);
                cssY = Number(probe.y);
                element = probe.element || null;
                if (!Number.isFinite(cssX) || !Number.isFinite(cssY)) {
                    return json({ ok: false, error: "element not found", detail: "probe returned no coordinates" }, 404);
                }
            }

            // CSS 像素 → DIP
            const zoom = zoomOf(wc);
            const x = round2(cssX * zoom);
            const y = round2(cssY * zoom);
            const button = ["left", "right", "middle"].includes(String(body.button)) ? String(body.button) : "left";
            const hover = !!body.hover;
            const dbl = !!body.double;
            const settle = Math.max(0, toNum(body.settle) || 0);

            wc.sendInputEvent({ type: "mouseMove", x, y });
            if (!hover) {
                await sleep(80);
                wc.sendInputEvent({ type: "mouseDown", x, y, button, clickCount: 1 });
                await sleep(40);
                wc.sendInputEvent({ type: "mouseUp", x, y, button, clickCount: 1 });
                if (dbl) {
                    await sleep(40);
                    wc.sendInputEvent({ type: "mouseDown", x, y, button, clickCount: 2 });
                    await sleep(40);
                    wc.sendInputEvent({ type: "mouseUp", x, y, button, clickCount: 2 });
                }
            }
            if (settle) await sleep(settle);

            log(`click ${hover ? "hover" : button} ${x},${y}${element ? " on <" + element.tagName + (element.id ? "#" + element.id : "") + ">" : ""}`);
            return json({ ok: true, x, y, element });
        }

        if (url === "/key") {
            if (!body.key) return json({ ok: false, error: "missing key" }, 400);
            const keyCode = String(body.key);
            const mods = Array.isArray(body.modifiers) ? body.modifiers.map(String) : [];
            const ev = { keyCode };
            if (mods.length) ev.modifiers = mods;
            wc.sendInputEvent(Object.assign({ type: "keyDown" }, ev));
            wc.sendInputEvent(Object.assign({ type: "keyUp" }, ev));
            return json({ ok: true, key: keyCode, modifiers: mods, n: 2 });
        }

        if (url === "/type") {
            if (body.text === undefined || body.text === null || body.text === "") {
                return json({ ok: false, error: "missing text" }, 400);
            }
            const chars = Array.from(String(body.text));
            for (const ch of chars) wc.sendInputEvent({ type: "char", keyCode: ch });
            return json({ ok: true, n: chars.length });
        }

        if (url === "/input") {
            // 发真实（isTrusted）输入事件，如 {type:"mouseWheel",x,y,deltaY}
            const evs = Array.isArray(body.events) ? body.events : [];
            for (const ev of evs) {
                if (ev.wait) { await sleep(Number(ev.wait)); continue; }
                wc.sendInputEvent(ev);
            }
            return json({ ok: true, n: evs.length });
        }

        if (url === "/css") {
            if (!body.css) return json({ ok: false, error: "missing css" }, 400);
            const key = await wc.insertCSS(String(body.css));
            return json({ ok: true, key });
        }

        if (url === "/uncss") {
            if (!body.key) return json({ ok: false, error: "missing key" }, 400);
            await wc.removeInsertedCSS(String(body.key));
            return json({ ok: true });
        }

        return json({ ok: false, error: "unknown route; try GET /targets, POST /eval|/shot|/click|/key|/type|/input|/css|/uncss" }, 404);
    } catch (e) {
        json({ ok: false, error: String((e && e.stack) || e) }, 500);
    }
});

server.on("error", (e) => {
    if (e && e.code === "EADDRINUSE") log(`端口 ${PORT} 被占用，开发桥未启动（可设 LL_CDP_PORT 换端口）`);
    else log("server error:", String(e));
});

server.listen(PORT, HOST, () => {
    log(`开发桥就绪: http://${HOST}:${PORT}/targets`);
    log("路由: GET /targets | POST /eval /shot /click /key /type /input /css /uncss");
});

app.on("before-quit", () => { try { server.close(); } catch (_) {} });
