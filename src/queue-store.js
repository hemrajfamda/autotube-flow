import { computeNextSlots, getNormalizedConfig, parseCustomScheduledAt } from "./scheduler.js";

const DEFAULT_OWNER = "hemrajfamda";
const DEFAULT_REPO = "autotube-flow";
const BRANCH = process.env.QUEUE_BRANCH || "main";
const FILE_PATH = "data/video-queue.json";

const VALID_TYPES = new Set(["mp4", "html", "html_code", "zip", "html_zip_entry"]);

function getRepoParts() {
  const full = process.env.GITHUB_REPOSITORY || "";
  const [owner, repo] = full.split("/");
  if (owner && repo) {
    return { owner, repo };
  }
  return { owner: DEFAULT_OWNER, repo: DEFAULT_REPO };
}

function headers() {
  if (!process.env.GITHUB_TOKEN) {
    throw new Error("GITHUB_TOKEN is missing");
  }

  return {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
    "X-GitHub-Api-Version": "2022-11-28"
  };
}

async function readFile() {
  const { owner, repo } = getRepoParts();
  const url = `https://api.github.com/repos/${owner}/${repo}/contents/${FILE_PATH}?ref=${encodeURIComponent(BRANCH)}`;
  const response = await fetch(url, { headers: headers() });

  if (!response.ok) {
    throw new Error(`Queue read failed: ${response.status}`);
  }

  const result = await response.json();
  const content = Buffer.from(
    result.content.replace(/\s/g, ""),
    "base64"
  ).toString("utf8");

  return { data: JSON.parse(content), sha: result.sha };
}

async function saveFile(data, sha, message = "Update AutoTube video queue") {
  const { owner, repo } = getRepoParts();
  const url = `https://api.github.com/repos/${owner}/${repo}/contents/${FILE_PATH}`;

  const response = await fetch(url, {
    method: "PUT",
    headers: {
      ...headers(),
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      message,
      content: Buffer.from(
        JSON.stringify(data, null, 2) + "\n"
      ).toString("base64"),
      sha,
      branch: BRANCH
    })
  });

  if (!response.ok) {
    throw new Error(`Queue save failed: ${response.status} ${await response.text()}`);
  }

  return response.json();
}

function isDuplicateVideo(existing, candidate) {
  const existingEntry = String(existing.zip_entry || "");
  const candidateEntry = String(candidate.zip_entry || "");

  if (candidate.job_id && existing.job_id === candidate.job_id) {
    return true;
  }

  if (candidate.file_unique_id && existing.file_unique_id === candidate.file_unique_id) {
    return existingEntry === candidateEntry;
  }

  if (candidate.file_id && existing.file_id === candidate.file_id) {
    return existingEntry === candidateEntry;
  }

  return false;
}

function buildQueueRecord(video, scheduledAt = "") {
  return {
    job_id: video.job_id,
    file_id: video.file_id || "",
    file_unique_id: video.file_unique_id || "",
    html_code: video.html_code || "",
    file_name: video.file_name || "video",
    title: video.title || "",
    type: video.type,
    zip_entry: video.zip_entry || "",
    source_zip: video.source_zip || "",
    duration: Number.isFinite(Number(video.duration)) && Number(video.duration) > 0
      ? Math.round(Number(video.duration))
      : 60,
    queue_mode: video.queue_mode || "manual",
    chat_id: video.chat_id || "",
    status: video.status || "queued",
    scheduled_at: scheduledAt || video.scheduled_at || "",
    received_at: video.received_at || new Date().toISOString(),
    started_at: video.started_at || "",
    completed_at: video.completed_at || "",
    attempts: Number.isFinite(Number(video.attempts)) ? Number(video.attempts) : 0,
    hashtags: video.hashtags || "",
    youtube_url: video.youtube_url || "",
    error: video.error || ""
  };
}

export async function getQueue() {
  const { data } = await readFile();
  return data;
}

export async function addVideo(video) {
  if (!video?.job_id || !VALID_TYPES.has(video.type)) {
    throw new Error("Invalid video information");
  }

  if (video.type === "html_code" && !video.html_code) {
    throw new Error("HTML code is missing");
  }

  if (video.type !== "html_code" && !video.file_id) {
    throw new Error("Telegram file_id is missing");
  }

  for (let attempt = 1; attempt <= 3; attempt++) {
    const { data, sha } = await readFile();
    data.videos = Array.isArray(data.videos) ? data.videos : [];

    const duplicate = data.videos.find(item => isDuplicateVideo(item, video));

    if (duplicate) {
      return {
        added: false,
        duplicate: true,
        job_id: duplicate.job_id,
        scheduled_at: duplicate.scheduled_at || ""
      };
    }

    const { timezone } = getNormalizedConfig(data);
    const explicitTime = video.scheduled_at ? parseCustomScheduledAt(video.scheduled_at, timezone) : null;
    const assignedSlot = explicitTime || (video.auto_schedule === false ? "" : computeNextSlots(data, 1)[0] || "");

    const record = buildQueueRecord(video, assignedSlot);
    data.videos.push(record);

    try {
      await saveFile(data, sha, `Queue video: ${record.title || record.file_name}`);
      return {
        added: true,
        duplicate: false,
        job_id: record.job_id,
        scheduled_at: record.scheduled_at
      };
    } catch (error) {
      if (attempt === 3) throw error;
    }
  }

  throw new Error("Could not save video");
}

/**
 * Atomically schedules multiple HTML videos extracted from a ZIP archive.
 * Respects timezone, daily_limit, upload_slots, and existing queued/processing items.
 */
export async function addZipVideos(entries, options = {}) {
  if (!Array.isArray(entries) || entries.length === 0) {
    return { added: [], skipped: [], timezone: "Asia/Kolkata" };
  }

  const startAfter = options.startAfter || "";
  const now = options.now ? new Date(options.now) : new Date();

  for (let attempt = 1; attempt <= 3; attempt++) {
    const { data, sha } = await readFile();
    data.videos = Array.isArray(data.videos) ? data.videos : [];

    const { timezone } = getNormalizedConfig(data);
    const added = [];
    const skipped = [];

    // Split into entries that need auto-assigned slots vs explicit scheduled times.
    const toInsert = [];
    for (const entry of entries) {
      const duplicate = data.videos.find(item => isDuplicateVideo(item, entry));
      if (duplicate) {
        skipped.push({
          job_id: duplicate.job_id,
          file_name: entry.file_name,
          zip_entry: entry.zip_entry,
          reason: "duplicate"
        });
        continue;
      }
      toInsert.push(entry);
    }

    if (toInsert.length === 0) {
      return { added: [], skipped, timezone };
    }

    // Reserve explicit timestamps first so auto slots never collide with them.
    const pendingRecords = [];
    const workingQueue = {
      ...data,
      videos: [...data.videos]
    };

    const autoIndices = [];
    for (let i = 0; i < toInsert.length; i++) {
      const entry = toInsert[i];
      const explicitIso = entry.scheduled_at ? parseCustomScheduledAt(entry.scheduled_at, timezone) : null;
      if (explicitIso) {
        const record = buildQueueRecord(entry, explicitIso);
        pendingRecords.push(record);
        workingQueue.videos.push(record);
      } else {
        pendingRecords.push(null);
        autoIndices.push(i);
      }
    }

    if (autoIndices.length > 0) {
      const slots = computeNextSlots(workingQueue, autoIndices.length, {
        now,
        startAfter
      });

      autoIndices.forEach((entryIdx, slotIdx) => {
        const record = buildQueueRecord(toInsert[entryIdx], slots[slotIdx] || "");
        pendingRecords[entryIdx] = record;
        workingQueue.videos.push(record);
      });
    }

    for (const record of pendingRecords) {
      data.videos.push(record);
      added.push(record);
    }

    const zipName = options.sourceZip || entries[0]?.source_zip || "archive.zip";

    try {
      await saveFile(data, sha, `Schedule ${added.length} video(s) from ${zipName}`);
      return { added, skipped, timezone };
    } catch (error) {
      if (attempt === 3) throw error;
    }
  }

  throw new Error("Could not save ZIP schedule");
}

/**
 * Updates an existing video record by job_id. Returns null if not found.
 */
export async function updateVideoStatus(jobId, patch = {}, options = {}) {
  if (!jobId) throw new Error("jobId is required");

  for (let attempt = 1; attempt <= 3; attempt++) {
    const { data, sha } = await readFile();
    data.videos = Array.isArray(data.videos) ? data.videos : [];

    const idx = data.videos.findIndex(item => item.job_id === jobId);
    if (idx === -1) {
      if (options.createIfMissing) {
        const created = buildQueueRecord({
          job_id: jobId,
          type: options.type || "html",
          file_name: options.file_name || "video.html",
          file_id: options.file_id || "",
          file_unique_id: options.file_unique_id || "",
          zip_entry: options.zip_entry || "",
          source_zip: options.source_zip || "",
          duration: options.duration || 60,
          queue_mode: options.queue_mode || "manual",
          chat_id: options.chat_id || "",
          auto_schedule: false,
          ...patch
        });
        data.videos.push(created);
        try {
          await saveFile(data, sha, `Record job ${jobId} status: ${created.status}`);
          return created;
        } catch (error) {
          if (attempt === 3) throw error;
          continue;
        }
      }
      return null;
    }

    const current = data.videos[idx];
    const next = {
      ...current,
      ...Object.fromEntries(
        Object.entries(patch).filter(([, value]) => value !== undefined)
      )
    };
    data.videos[idx] = next;

    try {
      await saveFile(data, sha, `Update job ${jobId} status: ${next.status}`);
      return next;
    } catch (error) {
      if (attempt === 3) throw error;
    }
  }

  throw new Error("Could not update video status");
}

/**
 * Replaces queue videos inside a single atomic commit (used by scheduler cleanup).
 */
export async function mutateQueue(mutator, commitMessage = "Update AutoTube video queue") {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const { data, sha } = await readFile();
    data.videos = Array.isArray(data.videos) ? data.videos : [];

    const result = await mutator(data);
    if (result?.changed === false) {
      return result;
    }

    try {
      await saveFile(data, sha, commitMessage);
      return result;
    } catch (error) {
      if (attempt === 3) throw error;
    }
  }

  throw new Error("Could not update video queue");
}

