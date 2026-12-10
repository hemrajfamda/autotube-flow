import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";

const input = path.resolve(process.argv[2] || "");
const output = path.resolve(process.argv[3] || "output/video.mp4");
const duration = Number(process.argv[4] || 60);
const musicDir = path.resolve("music");

if (!process.argv[2] || !fs.existsSync(input)) {
  console.error("Usage: node src/render.js input.html output.mp4 [duration]");
  process.exit(1);
}

if (!Number.isFinite(duration) || duration <= 0) {
  throw new Error("Duration must be positive.");
}

const tracks = fs.existsSync(musicDir)
  ? fs.readdirSync(musicDir).filter(f => /\.(mp3|wav|m4a)$/i.test(f))
  : [];

if (!tracks.length) {
  throw new Error("No music found in the music folder.");
}

const selectedTrack = tracks[Math.floor(Math.random() * tracks.length)];
const musicPath = path.join(musicDir, selectedTrack);
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "autotube-"));
const audioPath = path.join(tempDir, "original-audio.webm");

let browser;

function runFFmpeg(args) {
  return new Promise((resolve, reject) => {
    const proc = spawn("ffmpeg", args);
    proc.stderr.on("data", data => process.stdout.write(data));
    proc.on("error", reject);
    proc.on("close", code => {
      if (code === 0) resolve();
      else reject(new Error(`FFmpeg exited with code ${code}`));
    });
  });
}

try {
  fs.mkdirSync(path.dirname(output), { recursive: true });

  console.log("Selected music:", selectedTrack);

  browser = await chromium.launch({
    headless: true,
    args: ["--autoplay-policy=no-user-gesture-required"]
  });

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
    if (document.fonts?.ready) await document.fonts.ready;

    // Hide common external editor and download controls.
    const unwanted = /\b(download|settings|editor|export|menu|share)\b/i;

    document.querySelectorAll(
      "button, a, input, select, [role='button']"
    ).forEach(el => {
      const text = [
        el.innerText,
        el.getAttribute("aria-label"),
        el.getAttribute("title"),
        el.getAttribute("download")
      ].filter(Boolean).join(" ");

      if (unwanted.test(text)) {
        el.style.setProperty("display", "none", "important");
      }
    });

    // Start HTML audio/video elements where possible.
    for (const media of document.querySelectorAll("audio, video")) {
      media.muted = false;
      media.volume = 1;
      try {
        await media.play();
      } catch {}
    }
  });

  // Capture audio tracks from HTML audio/video elements.
  const audioResult = await page.evaluate(() => {
    const elements = [...document.querySelectorAll("audio, video")];
    const tracks = [];

    for (const element of elements) {
      try {
        if (typeof element.captureStream !== "function") continue;

        const stream = element.captureStream();
        tracks.push(...stream.getAudioTracks());
      } catch (error) {
        console.warn("Audio capture unavailable:", error);
      }
    }

    if (!tracks.length) {
      return { started: false, reason: "No capturable HTML audio/video tracks" };
    }

    const stream = new MediaStream(tracks);
    const mime = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
      ? "audio/webm;codecs=opus"
      : "audio/webm";

    const recorder = new MediaRecorder(stream, { mimeType: mime });
    const chunks = [];

    recorder.ondataavailable = event => {
      if (event.data.size) chunks.push(event.data);
    };

    window.__audioRecorder = recorder;
    window.__audioChunks = chunks;

    recorder.start(500);
    return { started: true };
  });

  console.log("Original audio capture:", audioResult.started);

  console.log(`Recording video for ${duration} seconds...`);
  await page.waitForTimeout(duration * 1000);

  const originalAudio = await page.evaluate(async () => {
    const recorder = window.__audioRecorder;

    if (!recorder || recorder.state === "inactive") return null;

    await new Promise(resolve => {
      recorder.onstop = resolve;
      recorder.stop();
    });

    const blob = new Blob(window.__audioChunks, {
      type: recorder.mimeType || "audio/webm"
    });

    const buffer = await blob.arrayBuffer();
    const bytes = new Uint8Array(buffer);

    let binary = "";
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }

    return btoa(binary);
  });

  const video = page.video();
  await context.close();

  const webmPath = await video.path();
  const fadeOutStart = Math.max(0, duration - 2);

  if (originalAudio) {
    fs.writeFileSync(audioPath, Buffer.from(originalAudio, "base64"));

    await runFFmpeg([
      "-y",
      "-i", webmPath,
      "-i", audioPath,
      "-stream_loop", "-1",
      "-i", musicPath,
      "-filter_complex",
      `[1:a]volume=0.70[voice];` +
      `[2:a]volume=0.25[music];` +
      `[voice][music]amix=inputs=2:duration=longest:dropout_transition=2,` +
      `afade=t=in:st=0:d=1,afade=t=out:st=${fadeOutStart}:d=2[aout]`,
      "-map", "0:v:0",
      "-map", "[aout]",
      "-t", String(duration),
      "-c:v", "libx264",
      "-pix_fmt", "yuv420p",
      "-c:a", "aac",
      "-b:a", "192k",
      "-movflags", "+faststart",
      output
    ]);
  } else {
    console.log("No original HTML audio captured. Using background music.");

    await runFFmpeg([
      "-y",
      "-i", webmPath,
      "-stream_loop", "-1",
      "-i", musicPath,
      "-map", "0:v:0",
      "-map", "1:a:0",
      "-t", String(duration),
      "-af",
      `volume=0.25,afade=t=in:st=0:d=1,afade=t=out:st=${fadeOutStart}:d=2`,
      "-c:v", "libx264",
      "-pix_fmt", "yuv420p",
      "-c:a", "aac",
      "-b:a", "192k",
      "-movflags", "+faststart",
      output
    ]);
  }

  console.log("Video created:", output);

} catch (error) {
  console.error("Rendering failed:", error);
  process.exitCode = 1;
} finally {
  if (browser) await browser.close().catch(() => {});
  fs.rmSync(tempDir, { recursive: true, force: true });
}

