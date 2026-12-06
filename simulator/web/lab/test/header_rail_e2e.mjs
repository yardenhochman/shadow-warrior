// Headless e2e of the lab's sticky header (per-tab call-to-action buttons) and the left strip rail (Yarden 6.12). UI only: no bridge needed,
// the script serves the repo statically on a free port (404 for /live, /lab/state, /music and PUT 501 = "no bridge", expected noise).
// Per viewport (phone 400x850 at DPR 2, desktop 1300x800) and tab (SHOUT, FIGHT, whole punch):
//   (a) scrolled to the bottom, both strip canvases are inside the viewport, on the left, below the header, tall enough to read, and the
//       header's call-to-action buttons are visible (all of them on desktop, the first on the phone where the row scrolls sideways);
//   (b) a header button clicked while scrolled down reaches the tab's handler (SHOUT: the bar fills; punch: sim.punches grows) and the B strip's pixels change;
//   (c) the header is at most 25 % of the viewport height;  (d) no horizontal page overflow;  (e) no page errors;
//   (f) content scrolled to the top of the viewport (scrollIntoView) is not hidden under the header, the sticky param tabs stay under it,
//       and the pixel buffer of the canvases follows their CSS size at the device pixel ratio.
// Run: PLAYWRIGHT_CORE=~/dev/meat-watch/node_modules/playwright-core CHROMIUM=/usr/bin/chromium node simulator/web/lab/test/header_rail_e2e.mjs [shots-dir]
import { createRequire } from 'module';
import { createServer } from 'http';
import { readFile } from 'fs/promises';
import { mkdirSync } from 'fs';
import { join, dirname, extname, normalize } from 'path';
import { fileURLToPath } from 'url';
const require = createRequire(import.meta.url);
const { chromium } = require((process.env.PLAYWRIGHT_CORE || `${process.env.HOME}/dev/meat-watch/node_modules/playwright-core`).replace(/^~/, process.env.HOME));
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const SHOTS = process.argv[2] || '';
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const problems = [];
const check = (ok, msg) => { if (!ok) problems.push(msg); console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); return ok; };

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.wasm': 'application/wasm' };
const server = createServer(async (req, res) => {
  const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (req.method !== 'GET') { res.writeHead(501).end(); return; }
  const file = normalize(join(ROOT, path));
  if (!file.startsWith(ROOT) || !path.startsWith('/simulator/')) { res.writeHead(404).end(); return; }
  try { const b = await readFile(file); res.writeHead(200, { 'content-type': TYPES[extname(file)] || 'application/octet-stream' }).end(b); } catch { res.writeHead(404).end(); }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}/simulator/web/lab/index.html`;

const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || '/usr/bin/chromium', headless: true, env, args: ['--no-sandbox'] });
const VIEWS = [{ name: 'phone', viewport: { width: 400, height: 850 }, dpr: 2 }, { name: 'desk', viewport: { width: 1300, height: 800 }, dpr: 1 }];
// per tab: the header button to click, and how to tell the handler ran
const TABS = [
  { id: 'shout', click: '#cta-shout3', ran: () => window.lab.sim.shoutUntil > window.lab.sim.t - 0.01 || window.lab.sim.energy > 0 },
  { id: 'fight', click: '#cta-punch80', ran: () => window.lab.sim.punches.length > 0 },
  { id: 'punch', click: '#cta-punch80', ran: () => window.lab.sim.punches.length > 0 },
];
const bPixels = (page) => page.evaluate(() => { const c = document.getElementById('cvB'), d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let h = 0, lit = 0; for (let i = 0; i < d.length; i += 4) { h = (h * 31 + d[i] + d[i + 1] * 3 + d[i + 2] * 7) | 0; if (d[i] | d[i + 1] | d[i + 2]) lit++; } return { h, lit }; });

for (const v of VIEWS) {
  const ctx = await browser.newContext({ viewport: v.viewport, deviceScaleFactor: v.dpr });
  for (const tab of TABS) {
    const tag = `${v.name} ${tab.id}`;
    const page = await ctx.newPage(), errs = [];
    page.on('pageerror', (e) => errs.push(e.message));
    await page.goto(`${base}#${tab.id}`);
    await page.waitForFunction(() => document.getElementById('msg')?.textContent.includes('tunables') && window.lab?.sim, null, { timeout: 30000 });
    await page.waitForFunction(() => document.querySelectorAll('#cta button').length > 0, null, { timeout: 5000 });
    await sleep(400);
    const shot = (n) => SHOTS && page.screenshot({ path: join(SHOTS, `${v.name}-${tab.id}-${n}.png`) });
    await shot('top');
    const hdr = await page.evaluate(() => document.getElementById('top').getBoundingClientRect().height);
    check(hdr <= v.viewport.height * 0.25, `${tag}: header ${hdr.toFixed(0)}px <= 25% of ${v.viewport.height}`);
    // scroll to the very bottom
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await sleep(500);
    await shot('bottom');
    const geo = await page.evaluate(() => {
      const r = (e) => { const b = e.getBoundingClientRect(); return { l: b.left, t: b.top, r: b.right, b: b.bottom, w: b.width, h: b.height }; };
      const hb = document.getElementById('top').getBoundingClientRect().bottom;
      return { scrollY: window.scrollY, hb, iw: innerWidth, ih: innerHeight, A: r(document.getElementById('cvA')), B: r(document.getElementById('cvB')),
        cta: [...document.querySelectorAll('#cta button')].map((b) => ({ id: b.id, ...r(b), txt: b.textContent })), sw: document.documentElement.scrollWidth,
        buf: [...document.querySelectorAll('.rail canvas')].filter((c) => c.clientWidth).map((c) => [c.width, c.clientWidth * devicePixelRatio, c.height, c.clientHeight * devicePixelRatio]) };
    });
    check(geo.scrollY > 200, `${tag}: page scrolled down (${geo.scrollY.toFixed(0)}px)`);
    for (const k of ['A', 'B']) {
      const c = geo[k];
      check(c.t >= geo.hb - 1 && c.b <= geo.ih + 1 && c.l >= 0 && c.r <= geo.iw * 0.35 && c.w >= 20 && c.h >= geo.ih * 0.6, `${tag}: strip ${k} pinned left, below header, inside viewport (x ${c.l.toFixed(0)}-${c.r.toFixed(0)}, y ${c.t.toFixed(0)}-${c.b.toFixed(0)}, ${c.w.toFixed(0)}x${c.h.toFixed(0)})`);
    }
    check(geo.buf.every(([bw, cw, bh, ch]) => Math.abs(bw - cw) <= 1 && Math.abs(bh - ch) <= 1), `${tag}: canvas buffers match CSS size x DPR ${v.dpr} ${JSON.stringify(geo.buf)}`);
    const vis = geo.cta.filter((b) => b.t >= 0 && b.b <= geo.hb + 1);
    check(geo.cta.length >= 1 && vis.length === geo.cta.length, `${tag}: ${geo.cta.length} header buttons all inside the header (${geo.cta.map((b) => b.txt).join(' | ')})`);
    const inX = geo.cta.filter((b) => b.l >= 0 && b.r <= geo.iw);
    check(v.name === 'phone' ? inX.length >= 1 && geo.cta[0].l >= 0 : inX.length === geo.cta.length, `${tag}: header buttons horizontally visible (${inX.length}/${geo.cta.length}${v.name === 'phone' ? ', row scrolls' : ''})`);
    check(geo.sw <= geo.iw + 1, `${tag}: no horizontal overflow (${geo.sw} <= ${geo.iw})`);
    // (b) click a header button while scrolled down; the handler must run and the B strip must change
    const before = await bPixels(page);
    await page.click(tab.click);
    await sleep(tab.id === 'shout' ? 900 : 120);
    const after = await bPixels(page);
    check(await page.evaluate(tab.ran), `${tag}: header ${tab.click} reached its handler`);
    check(after.h !== before.h, `${tag}: B strip pixels changed after the click (lit ${before.lit} -> ${after.lit})`);
    check(await page.evaluate(() => window.scrollY) > 200, `${tag}: still scrolled after the click`);
    if (tab.id === 'shout') {   // the medium shout: 3 s at multiplier 1.5, in the header and next to the other shout buttons
      await page.click('#cta-shoutMid'); await sleep(100);
      const m = await page.evaluate(() => ({ mult: window.lab.sim.mult, hold: window.lab.sim.shoutUntil - window.lab.sim.t, body: [...document.querySelectorAll('#inputs button')].some((b) => b.textContent === 'צעקה בינונית') }));
      check(m.mult === 1.5 && m.hold > 2 && m.hold <= 3 && m.body, `${tag}: צעקה בינונית = 3 s at x1.5 (mult ${m.mult}, ${m.hold.toFixed(1)} s left), also in the page body`);
    }
    await shot('clicked');
    // (f) content is not left under the header: scroll a param to the top of the view
    const under = await page.evaluate(() => {
      const hb = document.getElementById('top').getBoundingClientRect().bottom, els = [...document.querySelectorAll('#params .slider')];
      const el = els[Math.floor(els.length / 2)]; if (!el) return { none: true };
      el.scrollIntoView({ block: 'start' });
      const tabs = document.querySelector('.ptabs');
      return { hb, top: el.getBoundingClientRect().top, tabsTop: tabs?.getBoundingClientRect().top ?? null, tabsBottom: tabs?.getBoundingClientRect().bottom ?? null, tabsH: tabs?.getBoundingClientRect().height ?? 0 };
    });
    check(under.none || under.top >= under.hb - 1, `${tag}: scrollIntoView leaves a param below the header (${under.top?.toFixed(0)} >= ${under.hb?.toFixed(0)})`);
    check(under.none || under.tabsBottom == null || under.top >= under.tabsBottom - 1, `${tag}: scrolled-to param is not hidden by the sticky param tabs (${under.top?.toFixed(0)} >= ${under.tabsBottom?.toFixed(0)})`);
    check(!under.tabsH || under.tabsH <= v.viewport.height * 0.12, `${tag}: sticky param tabs stay one slim row (${(under.tabsH || 0).toFixed(0)}px)`);   // FIGHT יחד has none (view only)
    check(under.tabsTop == null || under.tabsTop >= under.hb - 1, `${tag}: sticky param tabs stay under the header (${under.tabsTop?.toFixed(0)} >= ${under.hb?.toFixed(0)})`);
    await sleep(200); await shot('anchor');
    check(errs.length === 0, `${tag}: no page errors${errs.length ? ` (${errs[0]})` : ''}`);
    await page.close();
  }
  await ctx.close();
}
// every other tab: the header holds that tab's button(s) (none for tabs without one) and the page stays error free
const OTHER = { standby: 1, dance: 5, cooldown: 2 };   // the tabs of the regrouped layout (מכה, ריקוד, FIGHT יחד, SHOUT: above); a stored id of a removed tab falls back (tab_regroup_e2e.mjs)
{
  const ctx = await browser.newContext({ viewport: VIEWS[0].viewport, deviceScaleFactor: 2 });
  for (const [id, n] of Object.entries(OTHER)) {
    const page = await ctx.newPage(), errs = [];
    page.on('pageerror', (e) => errs.push(e.message));
    await page.goto(`${base}#${id}`);
    await page.waitForFunction(() => document.getElementById('msg')?.textContent.includes('tunables') && window.lab?.sim, null, { timeout: 30000 });
    await sleep(400);
    const got = await page.evaluate(() => [...document.querySelectorAll('#cta button')].map((b) => b.textContent));
    check(got.length === n && errs.length === 0, `phone ${id}: ${got.length} header buttons (want ${n}): ${got.join(' | ')}${errs.length ? ` ERR ${errs[0]}` : ''}`);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, `phone-${id}-top.png`) });
    await page.close();
  }
  await ctx.close();
}
await browser.close(); server.close();
console.log(problems.length ? `\n${problems.length} FAILED` : '\nall ok');
process.exit(problems.length ? 1 : 0);
