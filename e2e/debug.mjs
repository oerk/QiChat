/**
 * 环境体检：解释为什么 e2e 里不能直接用 page.click()。
 *
 * 结论（本机 headless Chrome 138）：
 *   - IntersectionObserver 回调不触发
 *   - 而 puppeteer 的 scrollIntoViewIfNeeded → isIntersectingViewport 依赖它
 *   - 所以 page.click() / handle.click() 会永久挂起，直到 protocolTimeout
 *   - 绕开方式：clickablePoint() 拿坐标 + page.mouse.click()（e2e 里的 realClick）
 *
 * 跑法：npm run test:env   （需 wrangler dev 在 8787）
 */
import puppeteer from "puppeteer-core";

const BASE = "http://127.0.0.1:8787";
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await puppeteer.launch({
  executablePath: "/usr/bin/google-chrome",
  headless: true,
  protocolTimeout: 8000,
  args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"],
});

const host = await browser.newPage();
host.on("pageerror", (e) => console.log("  [host pageerror]", e.message));
const guest = await browser.newPage();
guest.on("pageerror", (e) => console.log("  [guest pageerror]", e.message));

const id = "env" + Math.random().toString(36).slice(2, 10).padEnd(8, "0");
const key = "k" + "B".repeat(23);

await host.goto(`${BASE}/#room=${id}&key=${key}&role=host`, { waitUntil: "networkidle0" });
await host.waitForSelector(".top", { timeout: 15000 });
const inv = await (await fetch(`${BASE}/api/rooms/${id}/invites`, { method: "POST" })).json();
await guest.goto(`${BASE}/?invite=${inv.token}#room=${id}&key=${key}&role=guest`, {
  waitUntil: "networkidle0",
});
await wait(6000);

async function probe(label, fn) {
  try {
    const v = await fn();
    console.log(`  ok   ${label}: ${JSON.stringify(v)}`);
  } catch (e) {
    console.log(`  FAIL ${label}: ${String(e.message).split("\n")[0]}`);
  }
}

/** 只报数值，不做通过/失败判断（结果本身就是要观察的现象） */
async function report(label, fn) {
  try {
    console.log(`  →    ${label}: ${JSON.stringify(await fn())}`);
  } catch (e) {
    console.log(`  !!   ${label}: ${String(e.message).split("\n")[0]}`);
  }
}

console.log("\n1. 渲染进程是否响应");
await probe("host evaluate", () => host.evaluate(() => 1 + 1));
await probe("guest evaluate", () => guest.evaluate(() => 1 + 1));

console.log("\n2. 连接状态");
await probe("host", () =>
  host.evaluate(() => document.body.innerText.includes("已连接 · 端到端 P2P")),
);
await probe("guest", () =>
  guest.evaluate(() => document.body.innerText.includes("已连接 · 端到端 P2P")),
);

console.log("\n3. 视口");
await probe("viewport", () =>
  host.evaluate(() => ({ w: innerWidth, h: innerHeight, dpr: devicePixelRatio })),
);

console.log("\n4. IntersectionObserver 是否触发（puppeteer 点击依赖它）");
await report("IO threshold=1", () =>
  host.evaluate(
    () =>
      new Promise((resolve) => {
        const el = document.querySelector('input[placeholder="输入消息…"]');
        if (!el) return resolve({ fired: false, why: "no element" });
        const t = setTimeout(() => resolve({ fired: false, why: "2s 内回调没来" }), 2000);
        const o = new IntersectionObserver(
          (entries) => {
            clearTimeout(t);
            o.disconnect();
            resolve({ fired: true, ratio: entries[0].intersectionRatio });
          },
          { threshold: 1 },
        );
        o.observe(el);
      }),
  ),
);

console.log("\n5. requestAnimationFrame 是否触发（waitForFunction 默认轮询）");
await report("rAF", () =>
  host.evaluate(
    () =>
      new Promise((resolve) => {
        const t = setTimeout(() => resolve({ fired: false, why: "1s 内没来" }), 1000);
        requestAnimationFrame(() => {
          clearTimeout(t);
          resolve({ fired: true });
        });
      }),
  ),
);

console.log("\n6. 两种点击方式对比（handle.click 挂起是预期的）");
await probe("clickablePoint() 拿坐标", async () => {
  const h = await host.$('form.composer button[type="submit"]');
  return h.clickablePoint();
});
await probe("handle.click() ← 会挂到 protocolTimeout", async () => {
  const h = await host.$('form.composer button[type="submit"]');
  await h.click();
  return "成功（说明环境好了）";
});
await probe("$eval(el => el.click()) 程序化点击", async () => {
  await host.$eval('form.composer button[type="submit"]', (el) => el.click());
  return "成功";
});

await browser.close();
console.log(`
结论：
  - rAF 和 IntersectionObserver 都不触发 → 渲染管线在本机 headless 下是停的
  - 所以 e2e 必须用 polling:100 轮询 + realClick(坐标 + mouse.click)
  - 应用本身不受影响，真实浏览器里两者都正常
`);
