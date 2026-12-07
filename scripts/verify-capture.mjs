// Records a local page as verification evidence: a screenshot, a short video and a JSON log of
// page errors, console errors and any request that left the page's origin. Same approach as
// scripts/capture-assets.mjs (headless Chrome through puppeteer-core, frames encoded by ffmpeg).
//
//   node scripts/verify-capture.mjs --url <local url> --out <dir> [--name <n>] [--wait-for <css>]
//     [--seconds <n>] [--fps <n>] [--width <px>] [--height <px>] [--timeout <s>] [--allow-errors]
//
// Writes <out>/<name>.png, <out>/<name>.mp4 (unless --seconds 0) and <out>/<name>.json.
// Any request to another origin is blocked. Exits 1 when the page threw, logged a console error
// or asked for another origin, unless --allow-errors; the JSON says which.
// Needs Chrome or Chromium (CHROME_PATH overrides the lookup) and ffmpeg with libx264.
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';

// The lounge's key and ticket never reach a file or the terminal.
const redact = (text) => String(text).replace(/([?&](?:key|ticket)=)[^&\s"'#]+/g, '$1…');
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

const USAGE = 'usage: node scripts/verify-capture.mjs --url <local url> --out <dir> [--name <n>] [--wait-for <css>] [--seconds <n>] [--fps <n>] [--width <px>] [--height <px>] [--timeout <s>] [--allow-errors]';

function fail(msg, code = 2) {
  console.error(redact(`verify-capture: ${msg}`));
  process.exit(code);
}

function parse(argv) {
  const o = { name: 'capture', waitFor: '', seconds: 5, fps: 10, width: 1280, height: 720, timeout: 30, allowErrors: false };
  const num = (v, k) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : fail(`bad ${k}: ${v}`));
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--allow-errors') {
      o.allowErrors = true;
      continue;
    }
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
    else if (k === '--timeout') o.timeout = Math.max(1, num(v, k));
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
  const log = { url: redact(o.url), pageErrors: [], consoleErrors: [], strayRequests: [] };
  const frames = mkdtempSync(join(o.out, `.${o.name}-frames-`));
  // A fresh profile per capture, so the owner's Chrome profile is never read or written.
  const profile = mkdtempSync(join(tmpdir(), 'maitre-capture-profile-'));
  let browser;
  try {
    browser = await puppeteer.launch({ executablePath: chrome, headless: true, userDataDir: profile, args: ['--mute-audio', '--no-first-run'] });
    const page = await browser.newPage();
    page.on('pageerror', (e) => log.pageErrors.push(e.message));
    page.on('console', (m) => m.type() === 'error' && log.consoleErrors.push(m.text()));
    await page.setRequestInterception(true);
    page.on('request', (r) => {
      const u = r.url();
      let local = u.startsWith('data:') || u.startsWith('blob:');
      try {
        local ||= new URL(u).origin === origin;
      } catch {
        // an unparsable URL is not local
      }
      if (local) return void r.continue();
      log.strayRequests.push(u);
      void r.abort('blockedbyclient');
    });
    await page.setViewport({ width: o.width, height: o.height, deviceScaleFactor: 1 });
    await page.goto(o.url, { waitUntil: 'load', timeout: o.timeout * 1000 });
    if (o.waitFor) await page.waitForSelector(o.waitFor, { timeout: o.timeout * 1000 });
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
      if (r.status !== 0) throw new Error(`ffmpeg failed: ${r.stderr || r.error}`);
      log.video = { frames: n, fps: Number(rate), seconds: o.seconds };
      console.log(mp4);
    }
  } catch (err) {
    log.error = String(err.message || err).split('\n')[0];
  } finally {
    await browser?.close().catch(() => {});
    rmSync(frames, { recursive: true, force: true });
    rmSync(profile, { recursive: true, force: true });
  }
  writeFileSync(join(o.out, `${o.name}.json`), `${redact(JSON.stringify(log, null, 2))}\n`);
  console.log(join(o.out, `${o.name}.json`));
  const problems = [
    ...(log.error !== undefined ? [`capture failed: ${log.error}`] : []),
    ...log.pageErrors.map((e) => `page error: ${e}`),
    ...log.consoleErrors.map((e) => `console error: ${e}`),
    ...log.strayRequests.map((u) => `request to another origin (blocked): ${u}`),
  ];
  for (const p of problems) console.error(redact(`verify-capture: ${p}`));
  if (log.error !== undefined || (problems.length > 0 && !o.allowErrors)) process.exitCode = 1;
}

main().catch((err) => fail(err.stack || String(err), 1));
