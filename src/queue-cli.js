import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  clampDuration,
  discoverHtmlEntries,
  extractHtmlMetadata,
  extractZipSafely,
  isZipFile,
  resolveEntryPath
} from "./zip-handler.js";
import {
  formatInTimeZone,
  getNormalizedConfig,
  parseCustomScheduledAt,
  parseScheduleCaption,
  pickDueVideo
} from "./scheduler.js";
import {
  addZipVideos,
  mutateQueue,
  updateVideoStatus
} from "./queue-store.js";

const STALE_PROCESSING_MS = 45 * 60 * 1000;
const MAX_DISPATCH_ATTEMPTS = 3;

function getRepoParts() {
  const full = process.env.GITHUB_REPOSITORY || "";
  const [owner, repo] = full.split("/");
  if (owner && repo) return { owner, repo };
  return { owner: "hemrajfamda", repo: "autotube-flow" };
}

function setOutput(name, value) {
  const outPath = process.env.GITHUB_OUTPUT;
  if (!outPath) return;
  const safe = String(value ?? "").replace(/[\r\n]+/g, " ").trim();
  fs.appendFileSync(outPath, `${name}=${safe}\n`);
}

async function sendTelegramMessage(token, chatId, text) {
  if (!token || !chatId) return;
  try {
    const response = await fetch(
      `https://api.telegram.org/bot${token}/sendMessage`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: chatId,
          text: String(text).slice(0, 4000),
          disable_web_page_preview: true
        })
      }
    );
    const result = await response.json().catch(() => ({}));
    if (!result.ok) {
      console.warn("Telegram message warning:", result.description || response.status);
    }
  } catch (error) {
    console.warn("Telegram message failed:", error.message);
  }
}

function writeMetaFile(meta) {
  fs.mkdirSync("input", { recursive: true });
  fs.writeFileSync("input/video-meta.json", JSON.stringify(meta, null, 2));
}

function writeScheduleSummaryMessage(zipName, added, skipped, timezone) {
  const lines = [
    `📦 AutoTube Flow: ZIP Scheduled!`,
    `File: ${zipName || "archive.zip"}`,
    `✅ Scheduled: ${added.length} video(s)`
  ];

  if (skipped.length > 0) {
    lines.push(`⏭ Skipped duplicates: ${skipped.length}`);
  }

  lines.push("");

  const maxListed = 25;
  added.slice(0, maxListed).forEach((item, idx) => {
    const when = item.scheduled_at
      ? formatInTimeZone(item.scheduled_at, timezone)
      : "Pending slot";
    const label = (item.title || item.file_name || item.zip_entry || "Untitled").slice(0, 55);
    lines.push(`${idx + 1}. [${when}] ${label}`);
  });

  if (added.length > maxListed) {
    lines.push(`...aur ${added.length - maxListed} video(s)`);
  }

  lines.push("");
  lines.push("🕒 Har video apne scheduled time par automatically render aur upload hoga.");
  return lines.join("\n");
}

async function cmdPrepareZip() {
  const inputFile = path.resolve(process.env.INPUT_FILE || "input/video.html");
  const fileName = process.env.INPUT_FILE_NAME || path.basename(inputFile);
  const fileId = process.env.FILE_ID || "";
  const fileUniqueId = process.env.FILE_UNIQUE_ID || "";
  const zipEntry = (process.env.ZIP_ENTRY || "").trim();
  const explicitDuration = process.env.DURATION ? clampDuration(process.env.DURATION, 0) : 0;
  const scheduleZipMode = (process.env.SCHEDULE_ZIP || "auto").trim().toLowerCase();
  const caption = process.env.CAPTION || "";
  const queueMode = (process.env.QUEUE_MODE || "manual").trim() || "manual";
  const chatId = process.env.CHAT_ID || process.env.DEFAULT_CHAT_ID || "";
  const botToken = process.env.TELEGRAM_BOT_TOKEN || "";
  const requestedJobId = process.env.JOB_ID || crypto.randomUUID();
  const timezone = process.env.QUEUE_TIMEZONE || "Asia/Kolkata";

  if (!fs.existsSync(inputFile)) {
    throw new Error(`Input file not found: ${inputFile}`);
  }

  // Case 1: Regular single HTML file
  if (!isZipFile(inputFile, fileName)) {
    const html = fs.readFileSync(inputFile, "utf8");
    const meta = extractHtmlMetadata(html, fileName);
    const finalDuration = explicitDuration || meta.duration || 60;

    writeMetaFile({ ...meta, duration: finalDuration, source: "html" });
    setOutput("mode", "html");
    setOutput("html_path", inputFile);
    setOutput("duration", String(finalDuration));
    setOutput("title", meta.title);
    setOutput("zip_entry", "");
    console.log(`Prepared regular HTML input (${fileName}), duration=${finalDuration}s.`);
    return;
  }

  // Extract ZIP safely
  const extractDir = path.resolve("input/extracted");
  const extractedFiles = extractZipSafely(inputFile, extractDir);
  console.log(`Extracted ${extractedFiles.length} file(s) from ZIP: ${fileName}`);

  const { entries } = discoverHtmlEntries(extractDir);

  if (entries.length === 0) {
    const errMsg = `❌ AutoTube Flow: ZIP "${fileName}" ke andar koi HTML video file (.html/.htm) nahi mili.`;
    await sendTelegramMessage(botToken, chatId, errMsg);
    throw new Error("No HTML files found inside ZIP archive.");
  }

  // Case 2: Scheduler/caller requested a specific HTML entry inside the ZIP
  if (zipEntry) {
    const resolvedPath = resolveEntryPath(extractDir, zipEntry);
    if (!fs.existsSync(resolvedPath)) {
      throw new Error(`Requested ZIP entry not found: ${zipEntry}`);
    }

    const matched = entries.find(e => e.zip_entry.toLowerCase() === zipEntry.replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase());
    const html = fs.readFileSync(resolvedPath, "utf8");
    const meta = matched || extractHtmlMetadata(html, path.posix.basename(zipEntry));
    const finalDuration = explicitDuration || meta.duration || 60;

    writeMetaFile({
      title: meta.title,
      description: meta.description,
      hashtags: meta.hashtags,
      tags: meta.tags,
      duration: finalDuration,
      source: "zip_entry",
      zip_entry: matched?.zip_entry || zipEntry,
      source_zip: fileName
    });

    setOutput("mode", "zip_entry");
    setOutput("html_path", resolvedPath);
    setOutput("duration", String(finalDuration));
    setOutput("title", meta.title);
    setOutput("zip_entry", matched?.zip_entry || zipEntry);
    console.log(`Prepared ZIP entry "${zipEntry}", duration=${finalDuration}s.`);
    return;
  }

  // Parse optional /schedule YYYY-MM-DD HH:MM from Telegram caption
  const captionScheduleIso = parseScheduleCaption(caption, timezone);
  const nowMs = Date.now();

  const firstEntry = entries[0];
  const firstExplicitIso = firstEntry.scheduled_at_raw
    ? parseCustomScheduledAt(firstEntry.scheduled_at_raw, timezone)
    : null;
  const firstIsFuture = firstExplicitIso && new Date(firstExplicitIso).getTime() > nowMs + 60 * 1000;

  // Case 3a: Single HTML project inside ZIP with immediate intent
  const shouldRenderSingleNow =
    entries.length === 1 &&
    scheduleZipMode !== "all" &&
    !captionScheduleIso &&
    !firstIsFuture;

  if (shouldRenderSingleNow) {
    const finalDuration = explicitDuration || firstEntry.duration || 60;
    writeMetaFile({
      title: firstEntry.title,
      description: firstEntry.description,
      hashtags: firstEntry.hashtags,
      tags: firstEntry.tags,
      duration: finalDuration,
      source: "zip_single_render",
      zip_entry: firstEntry.zip_entry,
      source_zip: fileName
    });

    setOutput("mode", "zip_single_render");
    setOutput("html_path", firstEntry.full_path);
    setOutput("duration", String(finalDuration));
    setOutput("title", firstEntry.title);
    setOutput("zip_entry", firstEntry.zip_entry);
    console.log(`Single HTML ZIP "${fileName}" -> rendering immediately: ${firstEntry.zip_entry} (${finalDuration}s).`);
    return;
  }

  // Case 3b: Multi-HTML ZIP OR explicit schedule request -> schedule every HTML video one-by-one!
  if (!fileId) {
    throw new Error("Telegram file_id is required to schedule videos from a ZIP archive.");
  }

  const queueEntries = entries.map(entry => ({
    job_id: crypto.randomUUID(),
    file_id: fileId,
    file_unique_id: fileUniqueId,
    file_name: entry.file_name,
    title: entry.title,
    type: "html_zip_entry",
    zip_entry: entry.zip_entry,
    source_zip: fileName,
    duration: explicitDuration || entry.duration || 60,
    queue_mode: queueMode,
    chat_id: chatId,
    status: "queued",
    scheduled_at: entry.scheduled_at_raw
      ? parseCustomScheduledAt(entry.scheduled_at_raw, timezone) || ""
      : ""
  }));

  const result = await addZipVideos(queueEntries, {
    startAfter: captionScheduleIso || "",
    sourceZip: fileName
  });

  console.log(
    `ZIP scheduled: ${result.added.length} added, ${result.skipped.length} duplicate(s) skipped.`
  );

  for (const item of result.added) {
    console.log(
      `  - ${item.zip_entry} -> ${formatInTimeZone(item.scheduled_at, result.timezone)} (${item.job_id})`
    );
  }

  const telegramText = result.added.length > 0
    ? writeScheduleSummaryMessage(fileName, result.added, result.skipped, result.timezone)
    : `ℹ️ AutoTube Flow: ZIP "${fileName}" ke saare ${result.skipped.length} video pehle se schedule queue mein hain.`;

  await sendTelegramMessage(botToken, chatId, telegramText);

  setOutput("mode", "zip_scheduled");
  setOutput("html_path", "");
  setOutput("duration", "");
  setOutput("title", fileName);
  setOutput("job_id", requestedJobId);
  setOutput("scheduled_count", String(result.added.length));
  setOutput("skipped_count", String(result.skipped.length));
}

async function cmdUpdateStatus() {
  const jobId = (process.env.JOB_ID || "").trim();
  if (!jobId) {
    console.log("No JOB_ID provided; skipping queue status update.");
    return;
  }

  const status = (process.env.JOB_STATUS || "completed").trim();
  const patch = {
    status,
    youtube_url: process.env.YOUTUBE_URL || undefined,
    title: process.env.VIDEO_TITLE || undefined,
    hashtags: process.env.VIDEO_HASHTAGS || undefined,
    error: process.env.ERROR_TEXT || "",
    completed_at: ["completed", "failed"].includes(status) ? new Date().toISOString() : undefined
  };

  const createIfMissing = process.env.CREATE_IF_MISSING === "true";

  try {
    const updated = await updateVideoStatus(jobId, patch, {
      createIfMissing,
      type: process.env.JOB_TYPE || "html",
      file_name: process.env.FILE_NAME || "video.html",
      file_id: process.env.FILE_ID || "",
      file_unique_id: process.env.FILE_UNIQUE_ID || "",
      zip_entry: process.env.ZIP_ENTRY || "",
      source_zip: process.env.SOURCE_ZIP || "",
      duration: Number(process.env.DURATION || 60),
      queue_mode: process.env.QUEUE_MODE || "manual",
      chat_id: process.env.CHAT_ID || ""
    });

    if (updated) {
      console.log(`Queue updated for job ${jobId}: status=${updated.status}`);
    } else {
      console.log(`Job ${jobId} not present in queue; nothing updated.`);
    }
  } catch (error) {
    console.warn(`Queue status update warning for ${jobId}:`, error.message);
  }
}

async function dispatchRenderWorkflow(video) {
  const token = process.env.GITHUB_TOKEN;
  if (!token) throw new Error("GITHUB_TOKEN is missing");

  const { owner, repo } = getRepoParts();
  const branch = process.env.QUEUE_BRANCH || "main";
  const workflow = process.env.RENDER_WORKFLOW || "render.yml";

  const inputs = {
    job_id: video.job_id,
    file_id: video.file_id || "",
    file_name: video.file_name || video.source_zip || "video.html",
    html_code: video.html_code || "",
    chat_id: video.chat_id || "",
    queue_mode: video.queue_mode || "manual",
    zip_entry: video.zip_entry || "",
    duration: String(video.duration || 60),
    schedule_zip: "immediate",
    caption: ""
  };

  const response = await fetch(
    `https://api.github.com/repos/${owner}/${repo}/actions/workflows/${workflow}/dispatches`,
    {
      method: "POST",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        ref: branch,
        inputs
      })
    }
  );

  if (!response.ok) {
    throw new Error(`Workflow dispatch failed (${response.status}): ${await response.text()}`);
  }
}

async function cmdRunScheduler() {
  const now = new Date();
  const rawLookahead = Number(process.env.SCHEDULER_LOOKAHEAD_MINUTES ?? 0);
  const lookaheadMinutes = Number.isFinite(rawLookahead) && rawLookahead > 0
    ? Math.min(180, rawLookahead)
    : 0;
  const lookaheadMs = lookaheadMinutes * 60 * 1000;

  const outcome = await mutateQueue(data => {
    const videos = Array.isArray(data.videos) ? data.videos : [];
    const { timezone } = getNormalizedConfig(data);
    let changed = false;

    // Recover any stale processing jobs so the queue never stalls forever.
    for (const v of videos) {
      if (v.status === "processing") {
        const startedMs = new Date(v.started_at || v.received_at || 0).getTime();
        if (startedMs > 0 && now.getTime() - startedMs > STALE_PROCESSING_MS) {
          v.status = "failed";
          v.error = "Timed out while processing";
          v.completed_at = now.toISOString();
          changed = true;
          console.log(`Marked stale job ${v.job_id} as failed.`);
        }
      }
    }

    const activeJob = videos.find(v => v.status === "processing");
    if (activeJob) {
      return {
        changed,
        action: "busy",
        activeJobId: activeJob.job_id,
        timezone
      };
    }

    const due = pickDueVideo(data, now, { lookaheadMs });
    if (!due) {
      return {
        changed,
        action: "idle",
        timezone
      };
    }

    due.status = "processing";
    due.started_at = now.toISOString();
    due.attempts = (Number(due.attempts) || 0) + 1;
    due.error = "";
    changed = true;

    return {
      changed,
      action: "dispatch",
      video: { ...due },
      timezone
    };
  }, "AutoTube scheduler: claim due video");

  if (outcome.action === "busy") {
    console.log(`Scheduler skipped: job ${outcome.activeJobId} is already processing.`);
    return;
  }

  if (outcome.action === "idle") {
    console.log(
      lookaheadMinutes > 0
        ? `Scheduler check: no videos due within next ${lookaheadMinutes} min.`
        : "Scheduler check: no due videos right now."
    );
    return;
  }

  const video = outcome.video;
  const scheduledText = video.scheduled_at
    ? formatInTimeZone(video.scheduled_at, outcome.timezone)
    : "immediate";

  const isPreUpload = video.scheduled_at &&
    new Date(video.scheduled_at).getTime() > now.getTime() + 2 * 60 * 1000;

  console.log(
    `Dispatching ${isPreUpload ? "pre-scheduled" : "due"} video ${video.job_id} (${video.file_name}) [${scheduledText}]...`
  );

  try {
    await dispatchRenderWorkflow(video);
    console.log(`Dispatched render.yml for ${video.job_id}.`);
  } catch (error) {
    console.error(`Failed to dispatch ${video.job_id}:`, error.message);
    const shouldFail = (Number(video.attempts) || 1) >= MAX_DISPATCH_ATTEMPTS;
    await updateVideoStatus(video.job_id, {
      status: shouldFail ? "failed" : "queued",
      error: error.message,
      completed_at: shouldFail ? new Date().toISOString() : ""
    });
    throw error;
  }
}

const command = process.argv[2];

try {
  if (command === "prepare-zip") {
    await cmdPrepareZip();
  } else if (command === "update-status") {
    await cmdUpdateStatus();
  } else if (command === "run-scheduler") {
    await cmdRunScheduler();
  } else {
    console.error("Usage: node src/queue-cli.js <prepare-zip|update-status|run-scheduler>");
    process.exit(1);
  }
} catch (error) {
  console.error(`queue-cli (${command}) failed:`, error.message);
  process.exit(1);
}
