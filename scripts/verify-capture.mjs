// Records a local page as verification evidence: a screenshot, a short video and a JSON log of
// page errors, console errors and any request that left the page's origin. Same approach as
// scripts/capture-assets.mjs (headless Chrome through puppeteer-core, frames encoded by ffmpeg).
//
//   node scripts/verify-capture.mjs --url <local url> --out <dir> [--name <n>] [--wait-for <css>]
//     [--seconds <n>] [--fps <n>] [--width <px>] [--height <px>]
//
// Writes <out>/<name>.png, <out>/<name>.mp4 (unless --seconds 0) and <out>/<name>.json.
// Needs Chrome or Chromium (CHROME_PATH overrides the lookup) and ffmpeg with libx264.
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

const USAGE = 'usage: node scripts/verify-capture.mjs --url <local url> --out <dir> [--name <n>] [--wait-for <css>] [--seconds <n>] [--fps <n>] [--width <px>] [--height <px>]';

function fail(msg, code = 2) {
  console.error(`verify-capture: ${msg}`);
  process.exit(code);
}

function parse(argv) {
  const o = { name: 'capture', waitFor: '', seconds: 5, fps: 10, width: 1280, height: 720 };
  const num = (v, k) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : fail(`bad ${k}: ${v}`));
  for (let i = 0; i < argv.length; i++) {
    const [k, v] = [argv[i], argv[i + 1]];
    if (v === undefined) fail(USAGE);
    i++;
    if (k === '--url') o.url = v;
    else if (k === '--out') o.out = resolve(v);
    else if (k === '--name') o.name = /^[\w.-]+$/.test(v) ? v : fail(`bad --name: ${v}`);
    else if (k === '--wait-for') o.waitFor = v;
    else if (k === '--seconds') o.seconds = num(v, k);
    else if (k === '--fps') o.fps = Math.max(1, num(v, k));
    else if (k === '--width') o.width = num(v, k);
    else if (k === '--height') o.height = num(v, k);
    else fail(USAGE);
  }
  if (!o.url || !o.out) fail(USAGE);
  let host;
  try {
    host = new URL(o.url).hostname;
  } catch {
    fail(`bad --url: ${o.url}`);
  }
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(host)) fail(`only local pages are captured, not ${host}`);
  return o;
}

function findChrome() {
  if (process.env.CHROME_PATH) return existsSync(process.env.CHROME_PATH) ? process.env.CHROME_PATH : fail(`CHROME_PATH ${process.env.CHROME_PATH} does not exist`, 1);
  for (const c of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'])
    for (const dir of (process.env.PATH || '').split(delimiter)) if (dir && existsSync(join(dir, c))) return join(dir, c);
  fail('Chrome or Chromium not found; install one or set CHROME_PATH', 1);
}

async function main() {
  const o = parse(process.argv.slice(2));
  const chrome = findChrome();
  const { default: puppeteer } = await import('puppeteer-core');
  mkdirSync(o.out, { recursive: true });
  const origin = new URL(o.url).origin;
  const log = { url: o.url.replace(/([?&](key|ticket)=)[^&]+/g, '$1…'), pageErrors: [], consoleErrors: [], strayRequests: [] };
  const frames = mkdtempSync(join(o.out, `.${o.name}-frames-`));
  // The profile lives under --out, so the owner's Chrome profile is never read or written.
  const profile = join(o.out, '.chrome-profile');
  let browser;
  try {
    browser = await puppeteer.launch({ executablePath: chrome, headless: true, userDataDir: profile, args: ['--mute-audio', '--no-first-run'] });
    const page = await browser.newPage();
    page.on('pageerror', (e) => log.pageErrors.push(e.message));
    page.on('console', (m) => m.type() === 'error' && log.consoleErrors.push(m.text()));
    page.on('request', (r) => {
      const u = r.url();
      if (!u.startsWith(origin) && !u.startsWith('data:') && !u.startsWith('blob:')) log.strayRequests.push(u);
    });
    await page.setViewport({ width: o.width, height: o.height, deviceScaleFactor: 1 });
    await page.goto(o.url, { waitUntil: 'load', timeout: 30000 });
    if (o.waitFor) await page.waitForSelector(o.waitFor, { visible: true, timeout: 30000 });
    await page.evaluate(() => document.fonts.ready);
    await sleep(1000);
    const png = join(o.out, `${o.name}.png`);
    await page.screenshot({ path: png });
    console.log(png);
    if (o.seconds > 0) {
      const start = Date.now();
      let n = 0;
      while (Date.now() - start < o.seconds * 1000) {
        const next = start + (n * 1000) / o.fps;
        if (next > Date.now()) await sleep(next - Date.now());
        await page.screenshot({ path: join(frames, `f${String(n).padStart(4, '0')}.png`) });
        n++;
      }
      // The real rate, so the video lasts as long as the recording did.
      const rate = (n / ((Date.now() - start) / 1000)).toFixed(2);
      const mp4 = join(o.out, `${o.name}.mp4`);
      const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-framerate', rate, '-i', join(frames, 'f%04d.png'), '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', mp4], { encoding: 'utf8' });
      if (r.status !== 0) fail(`ffmpeg failed: ${r.stderr || r.error}`, 1);
      log.video = { frames: n, fps: Number(rate), seconds: o.seconds };
      console.log(mp4);
    }
  } finally {
    await browser?.close().catch(() => {});
    rmSync(frames, { recursive: true, force: true });
  }
  writeFileSync(join(o.out, `${o.name}.json`), `${JSON.stringify(log, null, 2)}\n`);
  console.log(join(o.out, `${o.name}.json`));
  if (log.pageErrors.length) console.error(`verify-capture: page errors: ${log.pageErrors.join('; ')}`);
}

main().catch((err) => fail(err.stack || String(err), 1));
