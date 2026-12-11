/**
 * 真机联调：用系统 Chrome 跑两个页面，端到端验证
 *   落地页 → 建房 → 邀请 → 信令 → WebRTC → 聊天 → 文件 → 留言 → 二维码
 *
 * 前置：wrangler dev 已在 8787 运行
 *   node e2e/run.mjs
 */
import puppeteer from "puppeteer-core";
import { readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const BASE = "http://127.0.0.1:8787";
const CHROME = "/usr/bin/google-chrome";
const __dirname = dirname(fileURLToPath(import.meta.url));

let failures = 0;
function check(name, ok, extra = "") {
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${extra ? " — " + extra : ""}`);
  if (!ok) failures++;
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** 让一个分节里的异常变成一条 check 失败，而不是中断整个脚本 */
async function guard(label, fn) {
  try {
    await fn();
  } catch (e) {
    check(label, false, String(e));
  }
}

/**
 * 等待页面出现某段文本。
 * 必须显式 polling: 100 —— 默认的 rAF 轮询依赖渲染管线，
 * 本机 headless Chrome 的渲染不正常（IntersectionObserver 也不触发），会假超时。
 */
async function waitForText(page, text, timeout = 20000) {
  try {
    await page.waitForFunction(
      (t) => document.body.innerText.includes(t),
      { timeout, polling: 100 },
      text,
    );
    return true;
  } catch {
    return false;
  }
}

async function clickByText(page, selector, text) {
  const ok = await page.evaluate(
    ({ selector, text }) => {
      const norm = (s) => s.replace(/\s+/g, "");
      const target = norm(text);
      const el = [...document.querySelectorAll(selector)].find((e) =>
        norm(e.textContent).includes(target),
      );
      if (el) {
        el.click();
        return true;
      }
      return false;
    },
    { selector, text },
  );
  if (!ok) throw new Error(`找不到元素 ${selector} 含文本 "${text}"`);
}

/**
 * 真实鼠标点击。
 * 不能用 page.click()：它内部 scrollIntoViewIfNeeded 依赖 IntersectionObserver，
 * 而本机 headless Chrome 不触发该回调，会永久挂起（应用本身没问题）。
 */
async function realClick(page, selector) {
  const h = await page.$(selector);
  if (!h) throw new Error(`找不到 ${selector}`);
  // 先把元素滚进视口：本机 headless Chrome 的 IntersectionObserver 不触发，
  // puppeteer 内部的 scrollIntoViewIfNeeded 会挂死，而原生 scrollIntoView 是纯 DOM，可用。
  await h.evaluate((el) => el.scrollIntoView({ block: "center" }));
  const pt = await h.clickablePoint();
  await page.mouse.click(pt.x, pt.y);
}

/**
 * 给 input 赋值并触发 v-model 更新。
 * page.type() 只能追加，清空/替换必须走原生 setter，否则 Vue 收不到 input 事件。
 */
async function setInput(page, selector, value) {
  await page.$eval(
    selector,
    (el, v) => {
      const set = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
      set.call(el, v);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    },
    value,
  );
}

async function sendChat(page, msg) {
  await page.waitForFunction(
    () => {
      const i = document.querySelector('input[placeholder="输入消息…"]');
      return i && !i.disabled;
    },
    { timeout: 30000, polling: 100 },
  );
  await page.type('input[placeholder="输入消息…"]', msg);
  await realClick(page, 'form.composer button[type="submit"]');
}

async function roomParams(page) {
  const hash = await page.evaluate(() => location.hash);
  const p = new URLSearchParams(hash.replace(/^#/, ""));
  return { room: p.get("room"), key: p.get("key"), role: p.get("role") };
}

async function makeInvite(roomId) {
  const res = await fetch(`${BASE}/api/rooms/${roomId}/invites`, { method: "POST" });
  return res.json();
}

/** 找到包含指定文字的聊天行，返回它的 .meta 文本（时间 + 称呼） */
async function labelOf(page, text) {
  return page.evaluate((t) => {
    const row = [...document.querySelectorAll(".row")].find((r) =>
      r.querySelector(".bubble")?.textContent.includes(t),
    );
    return row ? (row.querySelector(".meta")?.textContent ?? "") : null;
  }, text);
}

/**
 * 读 localStorage 里当前房间、指定角色的称呼条目。
 * 键是 `${roomId}:${role}`——host/guest 两个页面同源，只按 roomId 存会互相覆盖。
 */
async function namesEntry(page, role) {
  return page.evaluate((r) => {
    const roomId = new URLSearchParams(location.hash.replace(/^#/, "")).get("room") ?? "";
    const raw = localStorage.getItem("p2p-chat:names");
    if (!raw) return null;
    return JSON.parse(raw)[`${roomId}:${r}`] ?? null;
  }, role);
}

let hostConsole = 0;
let guestConsole = 0;

async function main() {
  mkdirSync(join(__dirname, ".tmp"), { recursive: true });

  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: true,
    protocolTimeout: 20000,
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--window-size=1280,900",
    ],
  });

  try {
    // ── 0. 站点标题、图标与 ICE 配置 ──────────────────────────────
    console.log("\n0. 站点标题、图标与 ICE 配置");
    await guard("§0 站点标题、图标与 ICE 配置", async () => {
      const p0 = await browser.newPage();
      await p0.goto(`${BASE}/`, { waitUntil: "networkidle0" });
      const icon = await p0.evaluate(
        () => document.querySelector('link[rel="icon"]')?.href ?? "",
      );
      check("favicon 不再是空 data URI", icon !== "data:," && icon.endsWith("/favicon.svg"), icon);
      const manifest = await p0.evaluate(
        () => document.querySelector('link[rel="manifest"]')?.getAttribute("href") ?? "",
      );
      check("有 webmanifest", manifest.endsWith("site.webmanifest"), manifest);
      const apple = await p0.evaluate(
        () => document.querySelector('link[rel="apple-touch-icon"]')?.getAttribute("href") ?? "",
      );
      check("有 apple-touch-icon", apple.endsWith("apple-touch-icon.png"), apple);
      for (const f of ["favicon.svg", "favicon-32x32.png", "apple-touch-icon.png", "icon-192.png", "icon-512.png"]) {
        const r = await fetch(`${BASE}/${f}`);
        const buf = await r.arrayBuffer();
        check(`${f} 可取到且非空`, r.ok && buf.byteLength > 0, `${r.status} ${buf.byteLength}B`);
      }
      // 第二个 rel=icon 是 PNG 回退（不带 type/sizes 的话老浏览器会拿错图）
      const iconLinks = await p0.evaluate(() =>
        [...document.querySelectorAll('link[rel="icon"]')].map((l) => ({
          href: l.getAttribute("href") ?? "",
          type: l.getAttribute("type") ?? "",
          sizes: l.getAttribute("sizes") ?? "",
        })),
      );
      check(
        "有 PNG 回退 icon（type=image/png + sizes=32x32）",
        iconLinks.some(
          (i) => i.href.endsWith("/favicon-32x32.png") && i.type === "image/png" && i.sizes === "32x32",
        ),
        JSON.stringify(iconLinks),
      );
      // manifest 光「存在」不够，加到主屏幕时用的是里面的 name 和 icons
      const mfRes = await fetch(`${BASE}/site.webmanifest`);
      const mf = await mfRes.json();
      check(
        "manifest 名字是「启聊」且带 192/512 图标",
        mfRes.ok &&
          mf.name === "启聊" &&
          Array.isArray(mf.icons) &&
          [192, 512].every((n) => mf.icons.some((i) => String(i.sizes).includes(`${n}x${n}`))),
        JSON.stringify(mf),
      );
      check(
        "标签页标题是启聊",
        (await p0.title()) === "启聊",
        await p0.title(),
      );
      const h1 = await p0.evaluate(() => document.querySelector("h1")?.textContent ?? "");
      check("落地页大标题是启聊", h1.includes("启聊"), h1);
      // 全局 .badge 是红底白字的未读数红点；副标题要是撞了类名会拉成整条红横幅
      const tagline = await p0.evaluate(() => {
        const el = document.querySelector(".landing .card .tagline");
        if (!el) return { missing: true };
        const cs = getComputedStyle(el);
        return { bg: cs.backgroundColor, color: cs.color, text: el.textContent?.trim() };
      });
      check(
        "副标题是小字而非红底横幅",
        !tagline.missing && tagline.bg === "rgba(0, 0, 0, 0)" && tagline.text === "1 对 1 · 点对点加密聊天",
        JSON.stringify(tagline),
      );
      // /ice 形态：没配 key 时至少要有 Cloudflare STUN，且默认要尝试 metered + cloudflare
      const ice = await (await fetch(`${BASE}/api/rooms/demo1234/ice`)).json();
      check(
        "/ice 没配 key 也返回 Cloudflare STUN",
        Array.isArray(ice.iceServers) &&
          ice.iceServers.some((s) => String(s.urls).includes("stun.cloudflare.com")),
        JSON.stringify(ice.providers),
      );
      check(
        "默认 TURN_PROVIDERS 是 metered,cloudflare",
        JSON.stringify(ice.configured) === JSON.stringify(["metered", "cloudflare"]),
        JSON.stringify(ice.configured),
      );
      const srcA = await p0.$('a[href="https://github.com/oerk/QiChat"]');
      const srcInfo = srcA
        ? await srcA.evaluate((a) => {
            const cs = getComputedStyle(a);
            return {
              target: a.getAttribute("target"),
              rel: a.getAttribute("rel") || "",
              text: (a.textContent || "").trim(),
              deco: cs.textDecorationLine,
              color: cs.color,
            };
          })
        : null;
      check(
        "首页有源码链接（新标签、非默认样式）",
        !!srcInfo &&
          srcInfo.target === "_blank" &&
          srcInfo.rel.includes("noopener") &&
          srcInfo.text.includes("源码") &&
          srcInfo.deco !== "underline" &&
          srcInfo.color !== "rgb(0, 0, 255)",
        JSON.stringify(srcInfo),
      );
      await p0.close();
    });

    // ── 1. 落地页 → 创建房间 ────────────────────────────────────────
    console.log("\n1. 落地页创建房间");
    const host = await browser.newPage();
    host.on("pageerror", (e) => console.log("   [host pageerror]", e.message));
    host.on("console", (m) => {
      hostConsole++;
      if (m.type() === "error" || m.type() === "warning")
        console.log(`   [host ${m.type()}] ${m.text()}`);
    });
    await host.goto(`${BASE}/`, { waitUntil: "networkidle0" });
    await clickByText(host, "button", "创建房间");
    await host.waitForSelector(".top", { timeout: 20000 });
    const hp = await roomParams(host);
    check("进入房间且角色为 host", hp.role === "host" && !!hp.room, JSON.stringify(hp));
    const inRoomTitle = await host.title();
    check("进房后标签页标题仍是「启聊」", inRoomTitle === "启聊", inRoomTitle);

    // ── 2. 邀请 + 访客进入 ─────────────────────────────────────────
    console.log("\n2. 生成 5 分钟邀请，访客加入");
    const invite = await makeInvite(hp.room);
    check("邀请 5 分钟有效", invite.expiresAt - Date.now() > 4 * 60 * 1000);
    const guest = await browser.newPage();
    guest.on("pageerror", (e) => console.log("   [guest pageerror]", e.message));
    guest.on("console", (m) => {
      guestConsole++;
      if (m.type() === "error" || m.type() === "warning")
        console.log(`   [guest ${m.type()}] ${m.text()}`);
    });
    const guestUrl = `${BASE}/?invite=${invite.token}#room=${hp.room}&key=${hp.key}&role=guest`;
    await guest.goto(guestUrl, { waitUntil: "networkidle0" });

    // ── 3. WebRTC 建连 ─────────────────────────────────────────────
    console.log("\n3. WebRTC 建连");
    const hostUp = await waitForText(host, "已连接 · 端到端 P2P");
    const guestUp = await waitForText(guest, "已连接 · 端到端 P2P");
    check("房主显示已连接", hostUp);
    check("访客显示已连接", guestUp);

    // 两条 DataChannel 都 open 之后输入框才可用（发送按钮还要等有内容）
    for (const [name, p] of [["房主", host], ["访客", guest]]) {
      const ready = await p
        .waitForFunction(
          () => {
            const i = document.querySelector('input[placeholder="输入消息…"]');
            return i && !i.disabled;
          },
          { timeout: 30000, polling: 100 },
        )
        .then(() => true)
        .catch(() => false);
      check(`${name}的输入框已可用（通道就绪）`, ready);
    }

    // 「新开聊天室」与源码链接的边界（放 §3 之后：此时已建连，才能断言连接不掉）
    const srcInRoom = await host.$('a[href="https://github.com/oerk/QiChat"]');
    check("房间页不显示源码链接", !srcInRoom, srcInRoom ? "存在" : "");

    const newRoomBtn = await host.$(".new-room");
    check("聊天页有「新开聊天室」按钮", !!newRoomBtn);
    if (newRoomBtn) {
      const beforeUrl = host.url();
      // predicate 比 URL 而不是 opener()：按钮带 noopener，新标签没有 opener 引用
      const opened = await Promise.all([
        browser
          .waitForTarget(
            (t) => t.url().replace(/\/$/, "") === BASE.replace(/\/$/, ""),
            { timeout: 10000 },
          )
          .catch(() => null),
        realClick(host, ".new-room"),
      ]).then(([t]) => t);
      const landing = opened ? await opened.page().catch(() => null) : null;
      const landingTitle = landing ? await landing.title().catch(() => "") : "";
      check(
        "点「新开聊天室」新开标签页回到落地页",
        !!landing && landingTitle === "启聊",
        JSON.stringify({ opened: !!opened, landingTitle }),
      );
      if (landing) await landing.close().catch(() => {});
      const afterUrl = host.url();
      const stillUp = await waitForText(host, "已连接 · 端到端 P2P").catch(() => false);
      check(
        "当前房间不受影响（URL 未变、连接仍在）",
        afterUrl === beforeUrl && afterUrl.includes("#room=") && !!stillUp,
        JSON.stringify({ beforeUrl, afterUrl, stillUp: !!stillUp }),
      );
    }

    // ── 4. 文字聊天（双向）─────────────────────────────────────────
    console.log("\n4. 文字聊天");
    await sendChat(host, "你好，我是房主");
    check("访客收到房主消息", await waitForText(guest, "你好，我是房主", 15000));
    await sendChat(guest, "收到，我是访客");
    const gotReply = await waitForText(host, "收到，我是访客", 15000);
    check("房主收到访客回复", gotReply);
    if (!gotReply) {
      for (const [n, p] of [["host", host], ["guest", guest]]) {
        console.log(
          `   [diag] ${n}: ` +
            (await p.evaluate(() => document.body.innerText.replace(/\n/g, " | "))),
        );
      }
    }
    const stuck = await host.evaluate(() => document.body.innerText.includes("发送中…"));
    check("发送状态正确更新（不卡在“发送中”）", !stuck);

    // ── 5. 文件传输（2 MB，校验哈希）───────────────────────────────
    console.log("\n5. 文件传输");
    const filePath = join(__dirname, ".tmp", "payload.bin");
    const payload = Buffer.alloc(2 * 1024 * 1024);
    for (let i = 0; i < payload.length; i++) payload[i] = i % 251;
    writeFileSync(filePath, payload);
    const sha = createHash("sha256").update(payload).digest("hex");

    await clickByText(host, "nav.tabs button", "文件");
    const input = await host.$('input[type="file"]');
    await input.uploadFile(filePath);

    // 先切到访客的文件页，否则它还在聊天页，找不到传输条目
    await clickByText(guest, "nav.tabs button", "文件");
    const guestGot = await guest
      .waitForFunction(
        () => [...document.querySelectorAll(".item")].some((e) => e.innerText.includes("完成")),
        { timeout: 60000, polling: 100 },
      )
      .then(() => true)
      .catch(() => false);
    check("访客侧显示传输完成", guestGot);

    const got = await guest.evaluate(async () => {
      const a = document.querySelector('a[download]');
      if (!a) return null;
      const buf = new Uint8Array(await (await fetch(a.href)).arrayBuffer());
      const digest = await crypto.subtle.digest("SHA-256", buf);
      return {
        size: buf.length,
        sha: [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join(""),
        name: a.download,
      };
    });
    check(
      "文件字节完整且哈希一致",
      !!got && got.size === payload.length && got.sha === sha,
      got ? `${got.size}B ${got.sha.slice(0, 12)}…` : "拿不到下载链接",
    );

    // ── 6. 留言（对方离线写入 → 上线拉取 → 标已读）────────────────
    console.log("\n6. 留言生命周期");
    const room2 = (await makeInvite("e2e" + Date.now().toString(36))).token; // 占位
    void room2;
    const id2 = "e2e" + Math.random().toString(36).slice(2, 10).padEnd(8, "0");
    const key2 = "k" + "A".repeat(23);
    const host2 = await browser.newPage();
    host2.on("pageerror", (e) => console.log("   [host2 pageerror]", e.message));
    await host2.goto(`${BASE}/#room=${id2}&key=${key2}&role=host`, {
      waitUntil: "networkidle0",
    });
    await host2.waitForSelector(".top", { timeout: 20000 });

    // 访客还没进来，房主写留言
    await clickByText(host2, "nav.tabs button", "留言");
    await host2.type('input[placeholder="写一条留言（仅文字）…"]', "明天下午三点见");
    await realClick(host2, 'form.composer button[type="submit"]');
    const wrote = await waitForText(host2, "明天下午三点见", 15000);
    check("房主留言写入成功", wrote);
    const ownUnread = await host2.evaluate(() =>
      document.body.innerText.includes("未读 ·"),
    );
    check("房主自己的留言仍是未读（60 天）", ownUnread);

    // 访客上线拉取
    const inv2 = await makeInvite(id2);
    const guest2 = await browser.newPage();
    guest2.on("pageerror", (e) => console.log("   [guest2 pageerror]", e.message));
    await guest2.goto(`${BASE}/?invite=${inv2.token}#room=${id2}&key=${key2}&role=guest`, {
      waitUntil: "networkidle0",
    });
    await waitForText(guest2, "已连接 · 端到端 P2P");
    await clickByText(guest2, "nav.tabs button", "留言");
    await clickByText(guest2, "button", "拉取留言");
    check("访客拉到留言", await waitForText(guest2, "明天下午三点见", 20000));
    check(
      "访客侧标记为已读（3 天）",
      await waitForText(guest2, "已读 ·", 15000),
    );

    // 房主刷新，应看到“对方已读”
    await clickByText(host2, "button", "刷新");
    await wait(800);
    const hostSeesRead = await waitForText(host2, "对方已读 ·", 15000);
    check("房主看到对方已读", hostSeesRead);

    // ── 7. 二维码 ──────────────────────────────────────────────────
    console.log("\n7. 分享二维码");
    await clickByText(host, "button", "分享 / 二维码");
    const hasImg = await host
      .waitForSelector(".overlay img", { timeout: 10000 })
      .then(() => true)
      .catch(() => false);
    check("弹出二维码", hasImg);

    await host.addScriptTag({
      content: readFileSync(join(__dirname, "..", "node_modules", "jsqr", "dist", "jsQR.js"), "utf8"),
    });
    const qr = await host.evaluate(async () => {
      const img = document.querySelector(".overlay img");
      const link = document.querySelector(".overlay .linkbox")?.textContent.trim() ?? "";
      if (!img) return { decoded: null, link, why: "no img" };
      if (!window.jsQR) return { decoded: null, link, why: "no jsQR" };

      const guard = (p, ms, why) =>
        Promise.race([
          p,
          new Promise((r) => setTimeout(() => r(new Error(why)), ms)),
        ]);

      const im = new Image();
      im.src = img.src;
      try {
        await guard(im.decode(), 4000, "img.decode 超时");
      } catch (e) {
        return { decoded: null, link, why: String(e.message || e) };
      }

      const c = document.createElement("canvas");
      c.width = im.width;
      c.height = im.height;
      const ctx = c.getContext("2d");
      ctx.drawImage(im, 0, 0);
      const d = ctx.getImageData(0, 0, c.width, c.height);
      const r = window.jsQR(d.data, d.width, d.height);
      return { decoded: r ? r.data : null, link };
    });
    check(
      "二维码内容 == 分享链接",
      !!qr.decoded && qr.decoded === qr.link,
      qr.decoded ? qr.decoded.slice(0, 60) + "…" : (qr.why ?? "解码失败"),
    );
    check(
      "二维码里带邀请令牌",
      !!qr.decoded && /[?&]invite=[0-9a-f]{16,}/.test(qr.decoded),
      qr.decoded ? (qr.decoded.match(/[?&]invite=[^#&]*/) ?? [""])[0] : "",
    );
    check(
      "二维码指向同一个房间的访客链接",
      !!qr.decoded &&
        qr.decoded.includes(`#room=${hp.room}&key=${hp.key}&role=guest`),
    );

    // ── 8. 邀请过期后访客进不来 ────────────────────────────────────
    console.log("\n8. 邀请过期");
    // 必须用独立 context：同一 origin 的 localStorage 里已经存了该房间的访客通行证，
    // 而「存档通行证压过坏 invite」正是 Task 2 的实现行为，会让人误以为 invite 没失效。
    const deadCtx = await browser.createBrowserContext();
    const dead = await deadCtx.newPage();
    await dead.goto(
      `${BASE}/?invite=ffffffffffffffffffffffffffffffff#room=${hp.room}&key=${hp.key}&role=guest`,
      { waitUntil: "networkidle0" },
    );
    const rejected = await waitForText(dead, "邀请或访问凭证已过期", 15000);
    check("坏邀请提示“邀请或访问凭证已过期”", rejected);
    // 对照：带有效通行证时坏 invite 会被忽略，见 §15「过期邀请 + 存档 pass 仍能进」

    // ── 9. 白天 / 夜晚 主题切换 ────────────────────────────────────
    console.log("\n9. 主题切换");
    const t0 = await host.evaluate(() => document.documentElement.dataset.theme);
    await clickByText(host, "button", t0 === "dark" ? "夜晚" : "白天");
    const t1 = await host.evaluate(() => document.documentElement.dataset.theme);
    check("点击后主题翻转", t0 !== t1, `${t0} → ${t1}`);

    const bg1 = await host.evaluate(() => getComputedStyle(document.body).backgroundColor);
    const fg1 = await host.evaluate(() => getComputedStyle(document.body).color);
    check(
      "背景/文字颜色随之改变",
      bg1 !== "rgb(15, 23, 42)" || t1 === "dark",
      `bg=${bg1} fg=${fg1}`,
    );

    await host.reload({ waitUntil: "networkidle0" });
    await host.waitForSelector(".top", { timeout: 20000 });
    const t2 = await host.evaluate(() => document.documentElement.dataset.theme);
    check("刷新后主题保持", t2 === t1, `${t1} → ${t2}`);

    const ls = await host.evaluate(() => localStorage.getItem("p2p-chat-theme"));
    check("已写入 localStorage", ls === t1, String(ls));

    // ── 10. 消息行：时间在上、消息在下 ────────────────────────────
    console.log("\n10. 消息行时间在上");
    await clickByText(guest, "nav.tabs button", "聊天");
    const rowOrder = await guest.evaluate(() => {
      const row = document.querySelector(".row");
      if (!row) return null;
      const kids = [...row.children].map((el) => el.className);
      return {
        kids,
        metaFirst: kids[0]?.includes("meta") ?? false,
        bubbleSecond: kids[1]?.includes("bubble") ?? false,
        hasTime: /\d{2}:\d{2}/.test(row.querySelector(".meta")?.textContent ?? ""),
      };
    });
    check("第一个子元素是 .meta", !!rowOrder?.metaFirst, JSON.stringify(rowOrder?.kids));
    check("第二个子元素是 .bubble", !!rowOrder?.bubbleSecond);
    check("meta 里有时间", !!rowOrder?.hasTime);

    // ── 11. 房间名称：创建、显示、随分享链接传播 ──────────────────
    console.log("\n11. 房间名称");
    const NAME_SEL = 'input[placeholder^="房间名称"]';
    let p3, p4;
    try {
      const hostTitle0 = await host.evaluate(
        () => document.querySelector(".top strong")?.textContent ?? "",
      );
      check("没填名字时回落到房间 ID", /^房间 [0-9a-f]{8}/.test(hostTitle0), hostTitle0);

      p3 = await browser.newPage();
      p3.on("pageerror", (e) => console.log("   [p3 pageerror]", e.message));
      await p3.goto(`${BASE}/`, { waitUntil: "networkidle0" });
      const nameInput = await p3.$(NAME_SEL);
      check("落地页有房间名称输入框", !!nameInput);
      await setInput(p3, NAME_SEL, "A&B#C 测试房");
      await clickByText(p3, "button", "创建房间");
      await p3.waitForSelector(".top", { timeout: 20000 });

      const p3title = await p3.evaluate(
        () => document.querySelector(".top strong")?.textContent ?? "",
      );
      check("头部显示房间名（含 & #）", p3title.includes("A&B#C 测试房"), p3title);

      await clickByText(p3, "button", "分享 / 二维码");
      await p3.waitForSelector(".overlay .linkbox", { timeout: 10000 });
      // 邀请令牌是异步 fetch 回来的，没等到之前 linkbox 里是房主自己的长期链接
      await p3.waitForFunction(
        () =>
          (document.querySelector(".overlay .linkbox")?.textContent ?? "").includes(
            "?invite=",
          ),
        { timeout: 10000, polling: 100 },
      );
      const shareLink = await p3.evaluate(
        () => document.querySelector(".overlay .linkbox")?.textContent.trim() ?? "",
      );
      check("分享链接带 name=", /&name=/.test(shareLink), shareLink.slice(0, 90));
      check(
        "name 经过 encodeURIComponent",
        shareLink.includes("name=A%26B%23C"),
        shareLink.match(/name=[^#]*/)?.[0] ?? "",
      );

      p4 = await browser.newPage();
      p4.on("pageerror", (e) => console.log("   [p4 pageerror]", e.message));
      await p4.goto(shareLink, { waitUntil: "networkidle0" });
      await p4.waitForSelector(".top", { timeout: 20000 });
      const p4title = await p4.evaluate(
        () => document.querySelector(".top strong")?.textContent ?? "",
      );
      check("访客看到同一个房间名", p4title.includes("A&B#C 测试房"), p4title);
    } catch (e) {
      check("§11 房间名称流程跑完", false, String(e));
    }

    // ── 12. 称呼与备注 ────────────────────────────────────────────
    console.log("\n12. 称呼与备注");
    await guard("§12 通道就绪", async () => {
      for (const [n, p] of [
        ["host", host],
        ["guest", guest],
      ]) {
        const ok = await p
          .waitForFunction(
            () => {
              const i = document.querySelector('input[placeholder="输入消息…"]');
              return i && !i.disabled;
            },
            { timeout: 30000, polling: 100 },
          )
          .then(() => true)
          .catch(() => false);
        check(`${n} 通道重新就绪`, ok);
      }
    });

    await guard("§12 默认称呼", async () => {
      await sendChat(host, "默认称呼");
      await waitForText(guest, "默认称呼", 15000);
      const gMeta = await labelOf(guest, "默认称呼");
      check("访客侧默认显示「对方」", !!gMeta && gMeta.includes("对方"), gMeta);

      await sendChat(guest, "默认称呼回");
      await waitForText(host, "默认称呼回", 15000);
      const hOwn = await labelOf(host, "默认称呼");
      const hTheirs = await labelOf(host, "默认称呼回");
      check("房主自己的消息显示「自己」", !!hOwn && hOwn.includes("自己"), hOwn);
      check("房主侧对方默认显示「对方」", !!hTheirs && hTheirs.includes("对方"), hTheirs);
    });

    await guard("§12 名字同步", async () => {
      await realClick(host, ".whoami");
      await host.waitForSelector(".mine-input", { timeout: 5000 });
      await setInput(host, ".mine-input", "张三");
      await realClick(host, ".name-ok");
      await sendChat(host, "我叫张三");
      await waitForText(guest, "我叫张三", 15000);
      const gAfter = await labelOf(guest, "我叫张三");
      check("访客看到房主的名字", !!gAfter && gAfter.includes("张三"), gAfter);
    });

    await guard("§12 备注仅本地", async () => {
      await realClick(guest, ".whoami");
      await guest.waitForSelector(".remark-input", { timeout: 5000 });
      await setInput(guest, ".remark-input", "老板");
      await realClick(guest, ".name-ok");
      await sendChat(host, "备注测试");
      await waitForText(guest, "备注测试", 15000);
      const gRemark = await labelOf(guest, "备注测试");
      check("备注优先于对方同步来的名字", !!gRemark && gRemark.includes("老板"), gRemark);
      check(
        "备注没有外传给对方",
        !(await host.evaluate(() => document.body.innerText.includes("老板"))),
      );
    });

    await guard("§12 码点截断", async () => {
      await realClick(host, ".whoami");
      await host.waitForSelector(".mine-input", { timeout: 5000 });
      await setInput(host, ".mine-input", "😀".repeat(40));
      await realClick(host, ".name-ok");
      const entry = await namesEntry(host, "host");
      const truncated = entry?.mine ?? "";
      const stored = { len: [...truncated].length, bad: /\uFFFD/.test(truncated) };
      check("按码点截断到 32", !!entry && stored.len === 32, JSON.stringify(stored));
      check("没有截出替换字符", !!entry && !stored.bad);
    });

    await guard("§12 回车提交 / Esc 取消", async () => {
      await realClick(host, ".whoami");
      await host.waitForSelector(".mine-input", { timeout: 5000 });
      await setInput(host, ".mine-input", "李四");
      await host.focus(".mine-input");
      await host.keyboard.press("Enter");
      const afterEnter = (await namesEntry(host, "host"))?.mine ?? null;
      check("回车提交名字", afterEnter === "李四", String(afterEnter));

      await realClick(host, ".whoami");
      await host.waitForSelector(".mine-input", { timeout: 5000 });
      await setInput(host, ".mine-input", "王五");
      await host.focus(".mine-input");
      await host.keyboard.press("Escape");
      check("Esc 关闭编辑态", !(await host.$(".mine-input")));
      const afterEsc = (await namesEntry(host, "host"))?.mine ?? null;
      check("Esc 不改名字", afterEsc === "李四", String(afterEsc));
    });

    await guard("§12 失焦提交", async () => {
      // 放在访客侧测：房主的显示名 §13 还要断言（「李四」），不能在这里改掉
      await realClick(guest, ".whoami");
      await guest.waitForSelector(".mine-input", { timeout: 5000 });
      await setInput(guest, ".mine-input", "访客失焦名");
      // 失焦 = 用户点到别处。显式 focus 再 blur，不依赖「点别的元素会不会抢焦点」
      await guest.$eval(".mine-input", (el) => {
        el.focus();
        el.blur();
      });
      await guest.waitForFunction(() => !document.querySelector(".mine-input"), {
        timeout: 5000,
        polling: 100,
      });
      const gBlur = (await namesEntry(guest, "guest"))?.mine ?? null;
      check("失焦提交名字", gBlur === "访客失焦名", String(gBlur));
    });

    await guard("§12 两个角色的称呼互不覆盖", async () => {
      // localStorage 按 origin 共享：host 和 guest 两个页面同源同房间，
      // 只按 roomId 存的话访客设名字会吃掉房主的条目（刷新后张冠李戴）
      const h = (await namesEntry(host, "host"))?.mine ?? null;
      const g = (await namesEntry(guest, "guest"))?.mine ?? null;
      check(
        "房主与访客各存各的称呼",
        h === "李四" && g === "访客失焦名",
        JSON.stringify({ h, g }),
      );
    });

    await guard("§12 零宽字符不算名字", async () => {
      // 只有零宽字符的名字 trim 不掉，会变成一个「看着是空白」的标题
      await realClick(guest, ".whoami");
      await guest.waitForSelector(".mine-input", { timeout: 5000 });
      await setInput(guest, ".mine-input", "\u200b\u200d\u202e\ufeff");
      await realClick(guest, ".name-ok");
      const gZero = (await namesEntry(guest, "guest"))?.mine ?? null;
      check("零宽字符被清成空", gZero === "", JSON.stringify(gZero));
    });

    await guard("§12 编辑态自动聚焦", async () => {
      await realClick(guest, ".whoami");
      await guest.waitForSelector(".mine-input", { timeout: 5000 });
      const focused = await guest.evaluate(() => document.activeElement?.className ?? "");
      check("称呼编辑态自动聚焦", focused.includes("mine-input"), focused);
      await guest.focus(".mine-input");
      await guest.keyboard.press("Escape");
    });

    // ── 13. 房主改名 ──────────────────────────────────────────────
    console.log("\n13. 房主改名");
    const before = await roomParams(host);

    await guard("§13 改名写入 hash", async () => {
      // 先走一遍失焦提交，确认它真的写进 hash（规格：回车**或失焦**提交）
      await realClick(host, ".top strong");
      await host.waitForSelector("input.room-name-input", { timeout: 5000 });
      const tFocus = await host.evaluate(() => document.activeElement?.className ?? "");
      check("房间名编辑态自动聚焦", tFocus.includes("room-name-input"), tFocus);
      await setInput(host, "input.room-name-input", "失焦改的名");
      await host.$eval("input.room-name-input", (el) => {
        el.focus();
        el.blur();
      });
      await host.waitForFunction(() => !document.querySelector("input.room-name-input"), {
        timeout: 5000,
        polling: 100,
      });
      const tBlur = await host.evaluate(
        () => document.querySelector(".top strong")?.textContent ?? "",
      );
      check("失焦提交房间名", tBlur.includes("失焦改的名"), tBlur);
      const hBlur = await host.evaluate(() => location.hash);
      check("失焦改名也写进 hash", decodeURIComponent(hBlur).includes("失焦改的名"), hBlur);

      await realClick(host, ".top strong");
      await host.waitForSelector("input.room-name-input", { timeout: 5000 });
      await setInput(host, "input.room-name-input", "改名后的房间");
      await realClick(host, "button.name-ok");

      const t3 = await host.evaluate(
        () => document.querySelector(".top strong")?.textContent ?? "",
      );
      check("标题立即更新", t3.includes("改名后的房间"), t3);

      const h3 = await host.evaluate(() => location.hash);
      check("hash 写入新名字", decodeURIComponent(h3).includes("改名后的房间"), h3);
      check(
        "hash 保留 room/key/role",
        h3.includes(`room=${before.room}`) &&
          h3.includes(`key=${before.key}`) &&
          h3.includes("role=host"),
        h3,
      );
    });

    await guard("§13 刷新后保持", async () => {
      await host.reload({ waitUntil: "networkidle0" });
      await host.waitForSelector(".top", { timeout: 20000 });
      const t4 = await host.evaluate(
        () => document.querySelector(".top strong")?.textContent ?? "",
      );
      const after = await roomParams(host);
      check("刷新后仍是新名字", t4.includes("改名后的房间"), t4);
      check("刷新后仍是同一个房间", after.room === before.room, `${before.room} → ${after.room}`);
    });

    await guard("§13 分享链接跟随", async () => {
      await clickByText(host, "button", "分享 / 二维码");
      await host.waitForSelector(".overlay .linkbox", { timeout: 10000 });
      const share2 = await host.evaluate(
        () => document.querySelector(".overlay .linkbox")?.textContent.trim() ?? "",
      );
      check(
        "分享链接带新名字",
        decodeURIComponent(share2).includes("改名后的房间"),
        share2.slice(0, 90),
      );
      await clickByText(host, ".overlay button", "关闭");
    });

    await guard("§13 重连后 profile 补发", async () => {
      // 访客的备注必须先清掉，否则刷新后它的显示名会被本地备注顶掉，
      // 就分不清「看到的是同步来的名字」还是「本地备注」了。
      await realClick(guest, ".whoami");
      await guest.waitForSelector(".remark-input", { timeout: 5000 });
      await setInput(guest, ".remark-input", "");
      await realClick(guest, "button.name-ok");

      await guest.reload({ waitUntil: "networkidle0" });
      await guest.waitForSelector(".top", { timeout: 20000 });
      for (const [n, p] of [
        ["host", host],
        ["guest", guest],
      ]) {
        const ok = await p
          .waitForFunction(
            () => {
              const i = document.querySelector('input[placeholder="输入消息…"]');
              return i && !i.disabled;
            },
            { timeout: 30000, polling: 100 },
          )
          .then(() => true)
          .catch(() => false);
        check(`${n} 重连后通道就绪`, ok);
      }
      await wait(800); // 等 watch(enabled) 触发的 profile 发送排进队列

      await sendChat(host, "重连后的名字");
      await waitForText(guest, "重连后的名字", 15000);
      const gRe = await labelOf(guest, "重连后的名字");
      // §12 结束时房主的显示名是「李四」（最后一次回车提交）
      check("重连后 profile 有补发", !!gRe && gRe.includes("李四"), gRe);
    });

    // ── 14. 访客长期通行证（直接打信令协议，不经过 UI）──────────────
    console.log("\n14. 访客长期通行证");

    /** 用页面上下文里的原生 WebSocket 打一次信令，收齐 role+guest-pass 或 error，等 socket 真正关闭才返回 */
    async function wsProbe(page, path) {
      return page.evaluate(
        (p) =>
          new Promise((resolve) => {
            const url = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}${p}`;
            const frames = [];
            const ws = new WebSocket(url);
            let settled = false;
            const finish = () => {
              if (settled) return;
              settled = true;
              resolve(frames);
            };
            const timer = setTimeout(() => {
              try { ws.close(); } catch {}
              finish();
            }, 5000);
            const finished = () =>
              frames.some((f) => f.type === "error") ||
              (frames.some((f) => f.type === "role") && frames.some((f) => f.type === "guest-pass"));
            ws.onmessage = (e) => {
              try { frames.push(JSON.parse(String(e.data))); } catch {}
              if (finished()) {
                clearTimeout(timer);
                try { ws.close(); } catch {}
              }
            };
            ws.onclose = () => {
              clearTimeout(timer);
              finish();
            };
            ws.onerror = () => {
              clearTimeout(timer);
              finish();
            };
          }),
        path,
      );
    }

    const pid = "pass" + Math.random().toString(36).slice(2, 10);
    const pinv = await makeInvite(pid);

    await guard("§14 通行证下发", async () => {
      const f1 = await wsProbe(host, `/api/rooms/${pid}/ws?role=guest&invite=${pinv.token}`);
      const pass = f1.find((f) => f.type === "guest-pass")?.token ?? "";
      check("guest 收到 guest-pass", /^[0-9a-f]{32}$/.test(pass), pass);
      const role = f1.find((f) => f.type === "role");
      const gp = f1.find((f) => f.type === "guest-pass");
      check("role 帧在 guest-pass 之前", !!role && !!gp && f1.indexOf(role) < f1.indexOf(gp));
      await wait(300); // 等 DO 处理完 close，guest 槽位才会空出来

      const f2 = await wsProbe(host, `/api/rooms/${pid}/ws?role=guest&pass=${pass}`);
      check(
        "仅凭通行证即可重连",
        f2.some((f) => f.type === "role") && !f2.some((f) => f.type === "error"),
        JSON.stringify(f2),
      );
      await wait(300);

      const f3 = await wsProbe(host, `/api/rooms/${pid}/ws?role=guest&pass=deadbeef`);
      const e3 = f3.find((f) => f.type === "error");
      check("错误通行证被拒", !!e3 && e3.code === "INVITE_EXPIRED", JSON.stringify(e3));
      check("错误文案覆盖两种凭据", !!e3 && e3.message.includes("邀请或访问凭证已过期"), e3?.message);

      const f4 = await wsProbe(host, `/api/rooms/${pid}/ws?role=guest`);
      const e4 = f4.find((f) => f.type === "error");
      check("两者都缺要邀请或凭证", !!e4 && e4.code === "INVITE_REQUIRED", JSON.stringify(e4));
      check("缺凭据文案", !!e4 && e4.message.includes("需要邀请链接或访问凭证"), e4?.message);
    });

    // ── 15. 存档与重进（真实页面流程）────────────────────────────────
    console.log("\n15. 访客存档与重进");
    const rid3 = "re" + Math.random().toString(36).slice(2, 10);
    const rkey3 = "k" + "C".repeat(23);
    const inv3 = await makeInvite(rid3);

    let host3, guest3, guest3b;
    let savedGuestUrl = "";

    /** 等双方的 DataChannel 都 open（输入框可用即代表 enabled） */
    async function bothReady(pages) {
      for (const p of pages) {
        const ok = await p
          .waitForFunction(
            () => {
              const i = document.querySelector('input[placeholder="输入消息…"]');
              return i && !i.disabled;
            },
            { timeout: 30000, polling: 100 },
          )
          .then(() => true)
          .catch(() => false);
        if (!ok) return false;
      }
      return true;
    }
    await guard("§15 通行证写入存档", async () => {
      host3 = await browser.newPage();
      await host3.goto(`${BASE}/#room=${rid3}&key=${rkey3}&role=host`, { waitUntil: "networkidle0" });
      await host3.waitForSelector(".top", { timeout: 20000 });

      guest3 = await browser.newPage();
      await guest3.goto(`${BASE}/?invite=${inv3.token}#room=${rid3}&key=${rkey3}&role=guest`, {
        waitUntil: "networkidle0",
      });
      await guest3.waitForSelector(".top", { timeout: 20000 });

      const h = await guest3.waitForFunction(
        (k) => {
          const raw = localStorage.getItem("p2p-chat:rooms");
          if (!raw) return null;
          const r = JSON.parse(raw)[k];
          return r && r.pass ? r : null;
        },
        { timeout: 15000, polling: 100 },
        `${rid3}:guest`,
      );
      const saved = await h.jsonValue();
      savedGuestUrl = saved?.url ?? "";
      check("访客存档带通行证", /^[0-9a-f]{32}$/.test(saved?.pass ?? ""), saved?.pass);
      check("存档链接不含 ?invite=", !savedGuestUrl.includes("invite="), savedGuestUrl);
      check("通行证在 # 片段里", /#.*pass=/.test(savedGuestUrl), savedGuestUrl);
      const hostSaved = await host3.evaluate((rid) => {
        const raw = localStorage.getItem("p2p-chat:rooms");
        const r = raw ? JSON.parse(raw) : {};
        return r[`${rid}:host`] ?? null;
      }, rid3);
      check("房主也入档（无 pass）", !!hostSaved && !hostSaved.pass, JSON.stringify(hostSaved));

      // 旧会话还在时打开存档链接：DO 还没释放 guest 槽位 → 明确提示房间已满。
      // 断言服务端原文「房间已有人」而不是 peer.ts 兜底的「房间已满」：
      // error 帧与 close reason 都是这句，这条同时验证「帧文案没有被兜底覆盖」。
      const full = await browser.newPage();
      await full.goto(savedGuestUrl, { waitUntil: "networkidle0" });
      check("旧会话在时重进提示房间已满", await waitForText(full, "房间已有人", 15000));
      await full.close();
    });

    await guard("§15 关掉旧会话后凭存档重进", async () => {
      await guest3.close();
      guest3 = null;
      check("旧会话关闭后 host 看到离开", await waitForText(host3, "对方已离开", 20000));
      // 对方不在线时留一条：重进的访客拉取时应能看到并被标记已读
      await clickByText(host3, "nav.tabs button", "留言");
      await host3.type('input[placeholder="写一条留言（仅文字）…"]', "重进后收留言");
      await realClick(host3, 'form.composer button[type="submit"]');
      check("房主写下等待中的留言", await waitForText(host3, "重进后收留言", 15000));
      await clickByText(host3, "nav.tabs button", "聊天");

      guest3b = await browser.newPage();
      guest3b.on("pageerror", (e) => console.log("   [guest3b pageerror]", e.message));
      host3.on("pageerror", (e) => console.log("   [host3 pageerror]", e.message));
      await guest3b.goto(savedGuestUrl, { waitUntil: "networkidle0" });
      await guest3b.waitForSelector(".top", { timeout: 20000 });
      check("存档链接能重进", !(await guest3b.evaluate(() => document.body.innerText.includes("凭证已过期"))));
      check("重进后双方通道就绪", await bothReady([host3, guest3b]));
      await sendChat(host3, "欢迎回来");
      const got1 = await waitForText(guest3b, "欢迎回来", 20000);
      if (!got1) {
        console.log("   [diag guest3b]", (await guest3b.evaluate(() => document.body.innerText)).replace(/\n/g, " | "));
        console.log("   [diag host3]", (await host3.evaluate(() => document.body.innerText)).replace(/\n/g, " | "));
      }
      check("重进后能收到消息", got1);
    });

    await guard("§15 过期邀请 + 存档 pass 仍能进", async () => {
      await guest3b.close();
      guest3b = null;
      check("再次等 host 看到离开", await waitForText(host3, "对方已离开", 20000));
      const staleUrl = `${BASE}/?invite=00000000000000000000000000000000#room=${rid3}&key=${rkey3}&role=guest`;
      guest3b = await browser.newPage();
      await guest3b.goto(staleUrl, { waitUntil: "networkidle0" });
      await guest3b.waitForSelector(".top", { timeout: 20000 });
      check(
        "无效 ?invite 被存档 pass 覆盖",
        !(await guest3b.evaluate(() => document.body.innerText.includes("凭证已过期"))),
      );
      check("覆盖 ?invite 后双方通道就绪", await bothReady([host3, guest3b]));
      await sendChat(host3, "通行证有效");
      check("覆盖 ?invite 后也能收到消息", await waitForText(guest3b, "通行证有效", 20000));
      // 重进后还要能拉到对方离线时留下的留言（规格验收项 1）
      await clickByText(guest3b, "nav.tabs button", "留言");
      await clickByText(guest3b, "button", "拉取留言");
      check("重进的访客拉到等待中的留言", await waitForText(guest3b, "重进后收留言", 20000));
      check("重进的访客把留言标记为已读", await waitForText(guest3b, "已读 ·", 15000));
    });

    await guard("§15 错误文案跟随服务端", async () => {
      const badId = "bad" + Math.random().toString(36).slice(2, 10);
      const badKey = "k" + "D".repeat(23);
      await makeInvite(badId); // 造房间，但不给 guest 任何有效凭据
      const p = await browser.newPage();
      await p.goto(`${BASE}/?invite=00000000000000000000000000000000#room=${badId}&key=${badKey}&role=guest`, {
        waitUntil: "networkidle0",
      });
      const seen = await waitForText(p, "邀请或访问凭证已过期", 15000);
      check("过期提示来自服务端文案", seen);
      await p.close();
    });

    await guard("§15 改名同步存档", async () => {
      await realClick(host3, ".top strong");
      await host3.waitForSelector("input.room-name-input", { timeout: 5000 });
      await setInput(host3, "input.room-name-input", "重进后的新名");
      await realClick(host3, "button.name-ok");
      const url = await guest3b.evaluate((rid) => {
        const raw = localStorage.getItem("p2p-chat:rooms");
        const r = raw ? JSON.parse(raw) : {};
        return r[`${rid}:guest`]?.url ?? "";
      }, rid3);
      check("改名写回访客存档链接", decodeURIComponent(url).includes("重进后的新名"), url);
    });

    // ── 16. 落地页「继续上次的房间」──────────────────────────────────
    console.log("\n16. 落地页存档列表");
    let savedPage = null;
    await guard("§16 列表与一键返回", async () => {
      savedPage = await browser.newPage();
      await savedPage.goto(`${BASE}/`, { waitUntil: "networkidle0" });
      await savedPage.waitForSelector(".saved-rooms", { timeout: 10000 });
      const has = await savedPage.evaluate(
        (id) => !!document.querySelector(`.saved-row[data-room="${id}"]`),
        rid3,
      );
      check("落地页列出已存房间", has);
      const rows = await savedPage.evaluate(() => [...document.querySelectorAll(".saved-row")].map((e) => e.innerText));
      check(
        "列表区分角色",
        rows.some((t) => t.includes("房主")) && rows.some((t) => t.includes("访客")),
        JSON.stringify(rows.slice(0, 4)),
      );

      // 标题优先级：备注 > 房间名 > 房间ID 前 8 位
      const titleOf = (room, role) =>
        savedPage.evaluate(
          ({ room, role }) =>
            document
              .querySelector(`.saved-row[data-room="${room}"][data-role="${role}"]`)
              ?.firstElementChild?.textContent ?? "",
          { room, role },
        );
      const guestTitle = await titleOf(rid3, "guest");
      check(
        "无备注时显示房间名",
        guestTitle.includes("重进后的新名") && !guestTitle.startsWith(rid3.slice(0, 8)),
        guestTitle,
      );
      const anyId = await savedPage.evaluate(() =>
        [...document.querySelectorAll(".saved-row")].some((e) =>
          /^[0-9a-f]{8}…/.test(e.firstElementChild?.textContent ?? ""),
        ),
      );
      check("没有房间名和备注时回退到房间 ID", anyId);

      // 给房主那条设个备注，列表应当优先显示它
      await savedPage.evaluate((id) => {
        const all = JSON.parse(localStorage.getItem("p2p-chat:names") || "{}");
        all[`${id}:host`] = { mine: "", remark: "阿强" };
        localStorage.setItem("p2p-chat:names", JSON.stringify(all));
      }, rid3);
      await savedPage.reload({ waitUntil: "networkidle0" });
      await savedPage.waitForSelector(".saved-rooms", { timeout: 10000 });
      const hostTitle = await titleOf(rid3, "host");
      check(
        "有备注时优先显示备注",
        hostTitle.includes("阿强") && !hostTitle.startsWith(rid3.slice(0, 8)),
        hostTitle,
      );

      await realClick(savedPage, `.saved-row[data-room="${rid3}"][data-role="guest"]`);
      await savedPage.waitForSelector(".top", { timeout: 20000 });
      const again = await savedPage.evaluate(() => location.hash);
      check("点击回到同一个房间", again.includes(`room=${rid3}`), again);
    });

    await guard("§16 加入框接受存档链接（同文档导航）", async () => {
      await savedPage.goto(`${BASE}/`, { waitUntil: "networkidle0" });
      await setInput(savedPage, 'input[placeholder="粘贴访客邀请链接…"]', savedGuestUrl);
      await clickByText(savedPage, "button", "加入");
      await savedPage.waitForSelector(".top", { timeout: 20000 });
      const hash = await savedPage.evaluate(() => location.hash);
      check("粘贴存档链接能进房", hash.includes(`room=${rid3}`), hash);
    });

    await guard("§16 删除存档", async () => {
      await savedPage.goto(`${BASE}/`, { waitUntil: "networkidle0" });
      await savedPage.waitForSelector(".saved-rooms", { timeout: 10000 });
      await realClick(savedPage, `.saved-row[data-room="${rid3}"][data-role="guest"] .saved-del`);
      const gone = await savedPage.evaluate(
        (rid) => !document.querySelector(`.saved-row[data-room="${rid}"][data-role="guest"]`),
        rid3,
      );
      check("删除按钮移除存档", gone);
      const kept = await savedPage.evaluate(
        ([rid, role]) => {
          const raw = localStorage.getItem("p2p-chat:rooms");
          const r = raw ? JSON.parse(raw) : {};
          return !(`${rid}:${role}` in r);
        },
        [rid3, "guest"],
      );
      check("删除后 localStorage 里也没了", kept);
    });

    // ── 17. 文件应用层加密 ──────────────────────────────────────────
    console.log("\n17. 文件加密");

    const INSTRUMENT = () => {
      // 页面脚本先于应用 JS 运行：抓住每条 DataChannel 实例并记录发送
      window.__dc = {};
      window.__sent = { file: [], chat: [] };
      window.__dropAccept = false;
      const orig = RTCDataChannel.prototype.send;
      RTCDataChannel.prototype.send = function (data) {
        window.__dc[this.label] = this;
        // (b) 用：吞掉对端带 v:2 的自动 accept，让发送方停在 pending，等我们喂一个不带 v 的假 accept
        if (
          window.__dropAccept &&
          this.label === "chat" &&
          typeof data === "string" &&
          data.includes('"file-accept"') &&
          data.includes('"v":2')
        ) {
          return;
        }
        if (this.label === "file") window.__sent.file.push(data);
        else if (this.label === "chat" && typeof data === "string") window.__sent.chat.push(data);
        return orig.call(this, data);
      };
    };

    let encHost = null;
    let encGuest = null;
    const MARK = "PLAINTEXT_MARKER_0123456789ABCDEF";
    const encBytes = Buffer.concat([Buffer.from(MARK), Buffer.alloc(64 * 1024, 7)]);

    await guard("§17 加密字节布局", async () => {
      const rid4 = "enc" + Math.random().toString(36).slice(2, 10);
      const rkey4 = "k" + "E".repeat(23);
      const inv4 = await makeInvite(rid4);

      encHost = await browser.newPage();
      encHost.on("pageerror", (e) => console.log("   [encHost pageerror]", e.message));
      await encHost.evaluateOnNewDocument(INSTRUMENT);
      await encHost.goto(`${BASE}/#room=${rid4}&key=${rkey4}&role=host`, { waitUntil: "networkidle0" });
      await encHost.waitForSelector(".top", { timeout: 20000 });

      encGuest = await browser.newPage();
      encGuest.on("pageerror", (e) => console.log("   [encGuest pageerror]", e.message));
      await encGuest.evaluateOnNewDocument(INSTRUMENT);
      await encGuest.goto(`${BASE}/?invite=${inv4.token}#room=${rid4}&key=${rkey4}&role=guest`, {
        waitUntil: "networkidle0",
      });
      await encGuest.waitForSelector(".top", { timeout: 20000 });
      check("加密测试双方通道就绪", await bothReady([encHost, encGuest]));

      const small = join(__dirname, ".tmp", "enc.bin");
      writeFileSync(small, encBytes);
      writeFileSync(join(__dirname, ".tmp", "enc2.bin"), Buffer.alloc(32 * 1024, 9));
      writeFileSync(join(__dirname, ".tmp", "enc3.bin"), Buffer.alloc(24 * 1024, 3));
      writeFileSync(join(__dirname, ".tmp", "enc4.bin"), Buffer.alloc(24 * 1024, 4));

      await clickByText(encHost, "nav.tabs button", "文件");
      const f = await encHost.$('input[type="file"]');
      await f.uploadFile(small);
      await clickByText(encGuest, "nav.tabs button", "文件");
      await encGuest.waitForFunction(
        () => [...document.querySelectorAll(".item")].some((e) => e.innerText.includes("完成")),
        { timeout: 60000, polling: 100 },
      );
      const senderDone = await encHost
        .waitForFunction(
          () => [...document.querySelectorAll(".item")].some((e) => e.innerText.includes("完成")),
          { timeout: 20000, polling: 100 },
        )
        .then(() => true)
        .catch(() => false);
      check("发送端也标记完成（缓冲排空不挂死）", senderDone);

      const layout = await encHost.evaluate((mark) => {
        const s = window.__sent.file;
        const first = new Uint8Array(s[0]);
        const second = s.length > 1 ? new Uint8Array(s[1]) : null;
        const hex = (u) => [...u.slice(0, 4)].map((b) => b.toString(16).padStart(2, "0")).join("");
        // ASCII 标记串若明文出现，解码后一定还在（密文是随机字节，不会碰巧拼出整串）
        const asText = new TextDecoder().decode(first);
        return { count: s.length, c0: hex(first), c1: second ? hex(second) : null, hasMark: asText.includes(mark) };
      }, MARK);
      check("首块 counter 为 0", layout.c0 === "00000000", layout.c0);
      check("次块 counter 为 1", layout.c1 === "00000001", String(layout.c1));
      check("密文不含明文标记", !layout.hasMark);

      const g = await encGuest.evaluate(async (mark) => {
        const a = document.querySelector("a[download]");
        if (!a) return null;
        const buf = new Uint8Array(await (await fetch(a.href)).arrayBuffer());
        return { size: buf.length, head: new TextDecoder().decode(buf.slice(0, mark.length)) };
      }, MARK);
      check(
        "接收端解出完整明文",
        !!g && g.size === encBytes.length && g.head === MARK,
        JSON.stringify(g ?? null),
      );
    });

    await guard("§17 混版本：无 salt 的 file-meta 被拒", async () => {
      const beforeChat = await encHost.evaluate(() => window.__sent.chat.length);
      await encGuest.evaluate(() => {
        window.__dc.chat.send(
          JSON.stringify({ type: "file-meta", id: "old", name: "x", size: 1, mime: "text/plain" }),
        );
      });
      const rejected = await encHost
        .waitForFunction(
          (n) => {
            const tail = window.__sent.chat.slice(n).map((s) => String(s)).join("\n");
            return tail.includes('"file-reject"') && tail.includes("版本过旧");
          },
          { timeout: 10000, polling: 100 },
          beforeChat,
        )
        .then(() => true)
        .catch(() => false);
      check("旧发送方被 file-reject 挡下", rejected);
    });

    await guard("§17 混版本：无 v 的 file-accept 不发字节", async () => {
      // 让访客吞掉自己的自动 accept，房主的这次发送会停在 pending
      await encGuest.evaluate(() => {
        window.__dropAccept = true;
      });
      const before = await encHost.evaluate(() => window.__sent.file.length);
      const beforeChat = await encHost.evaluate(() => window.__sent.chat.length);
      const f2 = await encHost.$('input[type="file"]');
      await f2.uploadFile(join(__dirname, ".tmp", "enc2.bin"));
      const id = await encHost
        .waitForFunction(
          (n) => {
            const metas = window.__sent.chat
              .slice(n)
              .map((s) => JSON.parse(String(s)))
              .filter((m) => m.type === "file-meta");
            return metas.length > 0 ? metas[0].id : null;
          },
          { timeout: 10000, polling: 100 },
          beforeChat,
        )
        .then((h) => h.jsonValue());
      await encGuest.evaluate((id2) => {
        window.__dc.chat.send(JSON.stringify({ type: "file-accept", id: id2 })); // 故意不带 v
      }, id);
      check("旧接收方让发送方标错", await waitForText(encHost, "版本过旧", 10000));
      await wait(500);
      const after = await encHost.evaluate(() => window.__sent.file.length);
      check("一个文件字节都没发出去", after === before, `${before} → ${after}`);
      await encGuest.evaluate(() => {
        window.__dropAccept = false;
      });
    });

    await guard("§17 传输中拒绝第二个文件", async () => {
      // 让访客吞掉自动 accept，房主这一单停在 pending；此时再选一个文件必须被拒
      await encGuest.evaluate(() => {
        window.__dropAccept = true;
      });
      const f3 = await encHost.$('input[type="file"]');
      await f3.uploadFile(join(__dirname, ".tmp", "enc3.bin"));
      await encHost.waitForFunction(
        () => window.__sent.chat.some((s) => String(s).includes('"file-meta"')),
        { timeout: 10000, polling: 100 },
      );
      const before = await encHost.evaluate(
        () => window.__sent.chat.filter((s) => String(s).includes('"file-meta"')).length,
      );
      const f4 = await encHost.$('input[type="file"]');
      await f4.uploadFile(join(__dirname, ".tmp", "enc4.bin"));
      check("第二个文件被拒", await waitForText(encHost, "正在传输其他文件", 10000));
      const after = await encHost.evaluate(
        () => window.__sent.chat.filter((s) => String(s).includes('"file-meta"')).length,
      );
      check("被拒的文件没发出 file-meta", after === before, `${before} → ${after}`);
      await encGuest.evaluate(() => {
        window.__dropAccept = false;
      });
    });

    await guard("§16 存档脏数据不影响落地页", async () => {
      const ctx = await browser.createBrowserContext();
      const p = await ctx.newPage();
      await p.evaluateOnNewDocument(() => {
        localStorage.setItem(
          "p2p-chat:rooms",
          JSON.stringify({ bad: null, worse: "abc", partial: { roomId: 1 }, ok: { roomId: "x" } }),
        );
      });
      await p.goto(`${BASE}/`, { waitUntil: "networkidle0" });
      await p.waitForSelector(".card.box", { timeout: 10000 });
      const rows = await p.evaluate(() => document.querySelectorAll(".saved-row").length);
      check("脏存档被忽略而不是崩掉", rows === 0, String(rows));
      await ctx.close();
    });

    await host.close();
    await guest.close();
    if (host3) await host3.close();
    if (guest3) await guest3.close();
    if (guest3b) await guest3b.close();
    if (savedPage) await savedPage.close();
    if (encHost) await encHost.close();
    if (encGuest) await encGuest.close();
    await host2.close();
    await guest2.close();
    await deadCtx.close();
    if (p3) await p3.close();
    if (p4) await p4.close();
  } finally {
    await browser.close();
    rmSync(join(__dirname, ".tmp"), { recursive: true, force: true });
  }

  console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
  console.log(`(console 消息数: host=${hostConsole}, guest=${guestConsole})`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
