
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";

const input = path.resolve(process.argv[2] || "");
const output = path.resolve(process.argv[3] || "output/video.mp4");
const duration = Number(process.argv[4] || 60);

if (!process.argv[2] || !fs.existsSync(input)) {
  console.error("Usage: node src/render.js input.html output.mp4 [duration]");
  process.exit(1);
}

if (!Number.isFinite(duration) || duration <= 0) {
  throw new Error("Duration must be a positive number.");
}

const tempDir = fs.mkdtempSync(
  path.join(os.tmpdir(), "autotube-")
);

let browser;

try {
  fs.mkdirSync(path.dirname(output), { recursive: true });

  browser = await chromium.launch({ headless: true });

  const context = await browser.newContext({
    viewport: { width: 1080, height: 1920 },
    deviceScaleFactor: 1,
    recordVideo: {
      dir: tempDir,
      size: { width: 1080, height: 1920 }
    }
  });

  const page = await context.newPage();

  await page.goto(pathToFileURL(input).href, {
    waitUntil: "load",
    timeout: 60000
  });

  await page.evaluate(async () => {
    if (document.fonts?.ready) {
      await document.fonts.ready;
    }
  });

  await page.waitForTimeout(1000);
  console.log(`Recording for ${duration} seconds...`);

  await page.waitForTimeout(duration * 1000);

  const video = page.video();

  await context.close();

  const webmPath = await video.path();

  await new Promise((resolve, reject) => {
    const ffmpeg = spawn("ffmpeg", [
      "-y",
      "-i", webmPath,
      "-an",
      "-c:v", "libx264",
      "-pix_fmt", "yuv420p",
      "-movflags", "+faststart",
      output
    ]);

    ffmpeg.on("error", reject);
    ffmpeg.on("close", code => {
      if (code === 0) resolve();
      else reject(new Error(`FFmpeg exited with code ${code}`));
    });
  });

  console.log(`Video created: ${output}`);
} catch (error) {
  console.error("Rendering failed:", error);
  process.exitCode = 1;
} finally {
  if (browser) await browser.close().catch(() => {});
  fs.rmSync(tempDir, { recursive: true, force: true });
}
