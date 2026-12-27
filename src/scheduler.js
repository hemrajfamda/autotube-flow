const DEFAULT_TIMEZONE = "Asia/Kolkata";
const DEFAULT_SLOTS = ["09:00", "15:00", "19:00"];
const DEFAULT_DAILY_LIMIT = 3;

export function parseSlot(slotStr) {
  const match = String(slotStr || "").trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return { hour, minute, label: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}` };
}

export function getNormalizedConfig(queueData = {}) {
  const timezone = String(queueData.timezone || DEFAULT_TIMEZONE).trim() || DEFAULT_TIMEZONE;
  const rawSlots = Array.isArray(queueData.upload_slots) && queueData.upload_slots.length > 0
    ? queueData.upload_slots
    : DEFAULT_SLOTS;

  const parsedSlots = rawSlots
    .map(parseSlot)
    .filter(Boolean)
    .sort((a, b) => a.hour * 60 + a.minute - (b.hour * 60 + b.minute));

  const slots = parsedSlots.length > 0 ? parsedSlots : DEFAULT_SLOTS.map(parseSlot);
  const dailyLimit = Number.isFinite(Number(queueData.daily_limit)) && Number(queueData.daily_limit) > 0
    ? Math.floor(Number(queueData.daily_limit))
    : Math.max(DEFAULT_DAILY_LIMIT, slots.length);

  return { timezone, slots, dailyLimit };
}

function getZonedParts(date, timeZone) {
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false
  });

  const parts = {};
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== "literal") {
      parts[part.type] = Number(part.value);
    }
  }
  if (parts.hour === 24) parts.hour = 0;
  return parts;
}

/**
 * Converts a local wall-clock date/time in an IANA timezone into a UTC Date.
 */
export function zonedDateTimeToUtc(year, month, day, hour, minute, timeZone = DEFAULT_TIMEZONE) {
  const naiveUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  let guess = naiveUtc;

  // Iterate twice so DST transitions resolve accurately.
  for (let i = 0; i < 2; i++) {
    const p = getZonedParts(new Date(guess), timeZone);
    const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second || 0, 0);
    const diff = asUtc - guess;
    guess = naiveUtc - diff;
  }

  return new Date(guess);
}

export function getDateKeyInTimeZone(date, timeZone = DEFAULT_TIMEZONE) {
  const p = getZonedParts(date, timeZone);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

export function formatInTimeZone(isoString, timeZone = DEFAULT_TIMEZONE) {
  if (!isoString) return "";
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return String(isoString);

  const p = getZonedParts(date, timeZone);
  const shortZone = timeZone === "Asia/Kolkata" ? "IST" : timeZone;
  return (
    `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")} ` +
    `${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")} ${shortZone}`
  );
}

/**
 * Parses explicit schedule strings such as:
 * - "2026-12-26T09:00:00+05:30"
 * - "2026-12-26T03:30:00Z"
 * - "2026-12-26 09:00" (interpreted in queue timezone)
 * - "2026-12-26T09:00" (interpreted in queue timezone)
 */
export function parseCustomScheduledAt(rawValue, timeZone = DEFAULT_TIMEZONE) {
  const raw = String(rawValue || "").trim();
  if (!raw) return null;

  // Explicit timezone offset or UTC 'Z'.
  if (/(?:Z|[+-]\d{2}:\d{2})$/i.test(raw)) {
    const d = new Date(raw);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }

  const localMatch = raw.match(/^(\d{4})-(\d{2})-(\d{2})[T\s](\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (localMatch) {
    const year = Number(localMatch[1]);
    const month = Number(localMatch[2]);
    const day = Number(localMatch[3]);
    const hour = Number(localMatch[4]);
    const minute = Number(localMatch[5]);
    if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) {
      return null;
    }
    return zonedDateTimeToUtc(year, month, day, hour, minute, timeZone).toISOString();
  }

  return null;
}

/**
 * Extracts optional `/schedule YYYY-MM-DD HH:MM` override from a Telegram caption.
 */
export function parseScheduleCaption(caption, timeZone = DEFAULT_TIMEZONE) {
  const text = String(caption || "").trim();
  if (!text) return null;
  const match = text.match(
    /(?:\/schedule|schedule\s*[:=]?)\s*(\d{4}-\d{2}-\d{2}[T\s]\d{1,2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2})?)/i
  );
  if (!match) return null;
  return parseCustomScheduledAt(match[1], timeZone);
}

function addDays(year, month, day, delta) {
  const d = new Date(Date.UTC(year, month - 1, day + delta));
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate()
  };
}

function buildOccupancy(videos = [], timeZone = DEFAULT_TIMEZONE) {
  const usedTimestamps = new Set();
  const dailyCounts = new Map();

  for (const video of videos) {
    if (!video || !["queued", "processing"].includes(video.status)) continue;
    if (!video.scheduled_at) continue;
    const d = new Date(video.scheduled_at);
    if (Number.isNaN(d.getTime())) continue;

    // Key by minute precision to avoid double-booking the same slot.
    const minuteKey = Math.floor(d.getTime() / 60000);
    usedTimestamps.add(minuteKey);

    const dayKey = getDateKeyInTimeZone(d, timeZone);
    dailyCounts.set(dayKey, (dailyCounts.get(dayKey) || 0) + 1);
  }

  return { usedTimestamps, dailyCounts };
}

/**
 * Computes the next `count` available future upload slots respecting timezone,
 * daily_limit, and existing queued/processing videos.
 */
export function computeNextSlots(queueData = {}, count = 1, options = {}) {
  if (count <= 0) return [];

  const { timezone, slots, dailyLimit } = getNormalizedConfig(queueData);
  const now = options.now instanceof Date ? options.now : new Date(options.now || Date.now());
  const startAfterIso = options.startAfter ? parseCustomScheduledAt(options.startAfter, timezone) : null;
  const minTimeMs = Math.max(
    now.getTime() + 60 * 1000, // At least 1 minute in the future
    startAfterIso ? new Date(startAfterIso).getTime() : 0
  );

  const { usedTimestamps, dailyCounts } = buildOccupancy(queueData.videos || [], timezone);

  // If caller provided an explicit start timestamp that is free, honor it as the first slot.
  const results = [];
  if (startAfterIso && new Date(startAfterIso).getTime() >= now.getTime() - 60 * 1000) {
    const startDate = new Date(startAfterIso);
    const minuteKey = Math.floor(startDate.getTime() / 60000);
    const dayKey = getDateKeyInTimeZone(startDate, timezone);
    if (!usedTimestamps.has(minuteKey) && (dailyCounts.get(dayKey) || 0) < dailyLimit) {
      results.push(startDate.toISOString());
      usedTimestamps.add(minuteKey);
      dailyCounts.set(dayKey, (dailyCounts.get(dayKey) || 0) + 1);
    }
  }

  const startParts = getZonedParts(new Date(minTimeMs), timezone);
  const maxDaysToScan = 365 * 2;

  for (let dayOffset = 0; dayOffset < maxDaysToScan && results.length < count; dayOffset++) {
    const { year, month, day } = addDays(startParts.year, startParts.month, startParts.day, dayOffset);
    const dayKey = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;

    if ((dailyCounts.get(dayKey) || 0) >= dailyLimit) continue;

    for (const slot of slots) {
      if (results.length >= count) break;
      if ((dailyCounts.get(dayKey) || 0) >= dailyLimit) break;

      const candidate = zonedDateTimeToUtc(year, month, day, slot.hour, slot.minute, timezone);
      if (candidate.getTime() < minTimeMs) continue;

      const minuteKey = Math.floor(candidate.getTime() / 60000);
      if (usedTimestamps.has(minuteKey)) continue;

      results.push(candidate.toISOString());
      usedTimestamps.add(minuteKey);
      dailyCounts.set(dayKey, (dailyCounts.get(dayKey) || 0) + 1);
    }
  }

  return results;
}

/**
 * Picks the earliest due queued video (scheduled_at <= now + lookaheadMs),
 * or the oldest unscheduled queued video.
 */
export function pickDueVideo(queueData = {}, now = new Date(), options = {}) {
  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  const lookaheadMs = Math.max(0, Number(options.lookaheadMs) || 0);
  const cutoffMs = nowMs + lookaheadMs;
  const videos = Array.isArray(queueData.videos) ? queueData.videos : [];

  const due = videos
    .filter(v => {
      if (!v || v.status !== "queued") return false;
      if (!v.scheduled_at) return true;
      const t = new Date(v.scheduled_at).getTime();
      return !Number.isNaN(t) && t <= cutoffMs;
    })
    .sort((a, b) => {
      const aTime = a.scheduled_at ? new Date(a.scheduled_at).getTime() : new Date(a.received_at || 0).getTime();
      const bTime = b.scheduled_at ? new Date(b.scheduled_at).getTime() : new Date(b.received_at || 0).getTime();
      return aTime - bTime;
    });

  return due[0] || null;
}
