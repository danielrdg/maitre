// What the render scripts (capture-assets.mjs, promo-video.mjs) share: finding Chrome, ffmpeg and the built server.
import { existsSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const LOUNGE = join(ROOT, 'lounge');

export class CaptureError extends Error {}

function onPath(cmd) {
  if (cmd.includes('/')) return existsSync(cmd) ? cmd : null;
  for (const dir of (process.env.PATH || '').split(delimiter)) {
    const p = join(dir, cmd);
    if (dir && existsSync(p)) return p;
  }
  return null;
}

export function findChrome() {
  if (process.env.CHROME_PATH) {
    if (existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH;
    throw new CaptureError(`CHROME_PATH points to ${process.env.CHROME_PATH}, which does not exist.`);
  }
  for (const c of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']) {
    const p = onPath(c);
    if (p) return p;
  }
  throw new CaptureError('Chrome or Chromium not found. Install google-chrome or chromium, or set CHROME_PATH.');
}

export function checkFfmpeg() {
  const r = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' });
  if (r.error || r.status !== 0) throw new CaptureError('ffmpeg not found on PATH. Install it (for example `sudo apt install ffmpeg`).');
}

export async function loadServer() {
  const built = join(ROOT, 'dist', 'src', 'lounge-server.js');
  if (!existsSync(built)) throw new CaptureError('dist/ is missing. Run `npm run build` first.');
  return (await import(pathToFileURL(built).href)).startLoungeServer;
}

export async function fontsReady(page) {
  await page.evaluate(async () => {
    await Promise.all([document.fonts.load('700 16px "Pixelify Sans"'), document.fonts.load('8px Silkscreen')]);
    await document.fonts.ready;
  });
}

export async function loadPuppeteer() {
  try {
    return (await import('puppeteer-core')).default;
  } catch (err) {
    if (err.code !== 'ERR_MODULE_NOT_FOUND' || !err.message.includes("'puppeteer-core'")) throw err;
    throw new CaptureError('puppeteer-core is not installed. Run `npm install` first.');
  }
}
