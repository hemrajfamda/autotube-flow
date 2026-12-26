import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import test from "node:test";

import {
  discoverHtmlEntries,
  extractHtmlMetadata,
  extractZipSafely,
  isZipFile,
  resolveEntryPath
} from "../src/zip-handler.js";

import {
  computeNextSlots,
  formatInTimeZone,
  parseCustomScheduledAt,
  parseScheduleCaption,
  pickDueVideo,
  zonedDateTimeToUtc
} from "../src/scheduler.js";

import { addZipVideos, updateVideoStatus } from "../src/queue-store.js";

function makeTempZip(filesMap, dir) {
  const zipPath = path.join(dir, "pack.zip");
  const payload = JSON.stringify(filesMap);
  execFileSync(
    "python3",
    [
      "-c",
      `
import json, sys, zipfile
zip_path = sys.argv[1]
files = json.loads(sys.argv[2])
with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as zf:
    for name, content in files.items():
        zf.writestr(name, content)
`,
      zipPath,
      payload
    ],
    { encoding: "utf8" }
  );
  return zipPath;
}

test("isZipFile detects ZIP by magic bytes even without .zip extension", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "atf-test-"));
  try {
    const zipPath = makeTempZip({ "video.html": "<html><title>Hi</title></html>" }, tmp);
    const binPath = path.join(tmp, "download.bin");
    fs.copyFileSync(zipPath, binPath);

    assert.equal(isZipFile(binPath, "download.bin"), true);

    const htmlPath = path.join(tmp, "video.html");
    fs.writeFileSync(htmlPath, "<!DOCTYPE html><html><body>Hi</body></html>");
    assert.equal(isZipFile(htmlPath, "video.html"), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("extractZipSafely blocks path traversal and skips __MACOSX / hidden files", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "atf-sec-"));
  try {
    const badZip = makeTempZip({ "../evil.html": "<html>bad</html>" }, tmp);
    assert.throws(
      () => extractZipSafely(badZip, path.join(tmp, "out1")),
      /path traversal/i
    );

    const cleanZip = makeTempZip(
      {
        "__MACOSX/._01.html": "junk",
        ".DS_Store": "junk",
        "pack/01-intro.html": "<html><title>Intro</title></html>",
        "pack/style.css": "body { color: white; }",
        "pack/10-outro.html": "<html><title>Outro</title></html>",
        "pack/2-mid.html": "<html><title>Middle</title></html>"
      },
      tmp
    );
    const outDir = path.join(tmp, "out2");
    extractZipSafely(cleanZip, outDir);

    const { entries } = discoverHtmlEntries(outDir);
    assert.deepEqual(
      entries.map(e => e.file_name),
      ["01-intro.html", "2-mid.html", "10-outro.html"]
    );
    assert.equal(fs.existsSync(path.join(outDir, "pack/style.css")), true);
    assert.equal(fs.existsSync(path.join(outDir, "__MACOSX")), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("discoverHtmlEntries respects manifest.json ordering, titles, duration, and scheduled_at", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "atf-manifest-"));
  try {
    const zipPath = makeTempZip(
      {
        "manifest.json": JSON.stringify({
          duration: 45,
          videos: [
            {
              file: "b.html",
              title: "Second First",
              duration: 30,
              scheduled_at: "2026-12-26 09:00"
            },
            {
              file: "a.html",
              title: "First Second",
              hashtags: ["#shorts", "#test"]
            }
          ]
        }),
        "a.html": "<html><title>Original A</title></html>",
        "b.html": "<html><title>Original B</title></html>"
      },
      tmp
    );

    const outDir = path.join(tmp, "out");
    extractZipSafely(zipPath, outDir);
    const { entries } = discoverHtmlEntries(outDir);

    assert.equal(entries.length, 2);
    assert.equal(entries[0].file_name, "b.html");
    assert.equal(entries[0].title, "Second First");
    assert.equal(entries[0].duration, 30);
    assert.equal(entries[0].scheduled_at_raw, "2026-12-26 09:00");
    assert.equal(entries[1].file_name, "a.html");
    assert.equal(entries[1].duration, 45);
    assert.equal(entries[1].hashtags, "#shorts #test");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("extractHtmlMetadata reads SEO JSON and meta tags", () => {
  const html = `<!DOCTYPE html>
  <html><head>
  <title>Fallback Title</title>
  <meta name="video-duration" content="42">
  <meta name="scheduled-at" content="2026-12-27 15:00">
  <script id="youtube-seo-metadata" type="application/json">
    {"title":"SEO Title","hashtags":"#motivation #shorts"}
  </script>
  </head><body></body></html>`;

  const meta = extractHtmlMetadata(html, "clip-01.html");
  assert.equal(meta.title, "SEO Title");
  assert.equal(meta.hashtags, "#motivation #shorts");
  assert.equal(meta.duration, 42);
  assert.equal(meta.scheduled_at_raw, "2026-12-27 15:00");
});

test("resolveEntryPath rejects traversal attempts", () => {
  assert.throws(() => resolveEntryPath("/tmp/root", "../secret.txt"), /Invalid ZIP entry path/);
});

test("scheduler computes IST slots, respects daily_limit and occupied slots", () => {
  // 2026-12-25 10:00 IST == 2026-12-25 04:30 UTC
  const now = zonedDateTimeToUtc(2026, 12, 25, 10, 0, "Asia/Kolkata");
  assert.equal(now.toISOString(), "2026-12-25T04:30:00.000Z");

  const occupied15 = zonedDateTimeToUtc(2026, 12, 25, 15, 0, "Asia/Kolkata").toISOString();

  const queue = {
    timezone: "Asia/Kolkata",
    daily_limit: 2,
    upload_slots: ["09:00", "15:00", "19:00"],
    videos: [
      {
        job_id: "existing-1",
        status: "queued",
        scheduled_at: occupied15
      }
    ]
  };

  // Dec 25 already has 1/2 (15:00), 09:00 is past -> takes Dec 25 19:00 (2/2),
  // then rolls to Dec 26 09:00, Dec 26 15:00 (2/2), then Dec 27 09:00!
  const slots = computeNextSlots(queue, 4, { now });
  assert.deepEqual(
    slots.map(s => formatInTimeZone(s, "Asia/Kolkata")),
    [
      "2026-12-25 19:00 IST",
      "2026-12-26 09:00 IST",
      "2026-12-26 15:00 IST",
      "2026-12-27 09:00 IST"
    ]
  );
});

test("parseCustomScheduledAt and parseScheduleCaption parse IST and ISO timestamps", () => {
  assert.equal(
    parseCustomScheduledAt("2026-12-26 09:00", "Asia/Kolkata"),
    "2026-12-26T03:30:00.000Z"
  );
  assert.equal(
    parseScheduleCaption("Weekly pack /schedule 2026-12-28 19:00 please", "Asia/Kolkata"),
    "2026-12-28T13:30:00.000Z"
  );
  assert.equal(parseScheduleCaption("no schedule here", "Asia/Kolkata"), null);
});

test("pickDueVideo selects earliest due queued video and ignores future ones", () => {
  const now = new Date("2026-12-25T10:00:00.000Z");
  const queue = {
    videos: [
      { job_id: "future", status: "queued", scheduled_at: "2026-12-25T12:00:00.000Z" },
      { job_id: "done", status: "completed", scheduled_at: "2026-12-25T08:00:00.000Z" },
      { job_id: "due-late", status: "queued", scheduled_at: "2026-12-25T09:30:00.000Z" },
      { job_id: "due-first", status: "queued", scheduled_at: "2026-12-25T09:00:00.000Z" }
    ]
  };
  assert.equal(pickDueVideo(queue, now)?.job_id, "due-first");
});

test("pickDueVideo supports lookaheadMs for pre-slot YouTube publishAt uploads", () => {
  const now = new Date("2026-12-26T03:00:00.000Z"); // 08:30 IST
  const queue = {
    videos: [
      { job_id: "slot-0900", status: "queued", scheduled_at: "2026-12-26T03:30:00.000Z" }, // 09:00 IST
      { job_id: "slot-1500", status: "queued", scheduled_at: "2026-12-26T09:30:00.000Z" }  // 15:00 IST
    ]
  };
  assert.equal(pickDueVideo(queue, now), null);
  assert.equal(
    pickDueVideo(queue, now, { lookaheadMs: 45 * 60 * 1000 })?.job_id,
    "slot-0900"
  );
  assert.equal(
    pickDueVideo(queue, now, { lookaheadMs: 15 * 60 * 1000 }),
    null
  );
});

test("addZipVideos and updateVideoStatus handle same zip file_id with distinct zip_entry items", async () => {
  const originalFetch = global.fetch;
  const originalToken = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = "test-token";

  let storedQueue = {
    version: 1,
    timezone: "Asia/Kolkata",
    daily_limit: 3,
    upload_slots: ["09:00", "15:00", "19:00"],
    videos: []
  };
  let sha = "sha-1";

  global.fetch = async (url, init = {}) => {
    if (!init.method || init.method === "GET") {
      return {
        ok: true,
        json: async () => ({
          sha,
          content: Buffer.from(JSON.stringify(storedQueue)).toString("base64")
        })
      };
    }
    const body = JSON.parse(init.body);
    storedQueue = JSON.parse(Buffer.from(body.content, "base64").toString("utf8"));
    sha = `sha-${Date.now()}`;
    return {
      ok: true,
      json: async () => ({ content: { sha } })
    };
  };

  try {
    const now = new Date("2026-12-25T04:00:00.000Z"); // 09:30 IST
    const entries = [
      {
        job_id: "job-1",
        file_id: "zip-file-123",
        file_unique_id: "uniq-123",
        file_name: "01.html",
        title: "Video 1",
        type: "html_zip_entry",
        zip_entry: "01.html",
        source_zip: "pack.zip"
      },
      {
        job_id: "job-2",
        file_id: "zip-file-123",
        file_unique_id: "uniq-123",
        file_name: "02.html",
        title: "Video 2",
        type: "html_zip_entry",
        zip_entry: "02.html",
        source_zip: "pack.zip"
      }
    ];

    const first = await addZipVideos(entries, { now, sourceZip: "pack.zip" });
    assert.equal(first.added.length, 2);
    assert.equal(first.skipped.length, 0);
    assert.equal(formatInTimeZone(first.added[0].scheduled_at, "Asia/Kolkata"), "2026-12-25 15:00 IST");
    assert.equal(formatInTimeZone(first.added[1].scheduled_at, "Asia/Kolkata"), "2026-12-25 19:00 IST");

    // Re-adding the same zip skips both entries as duplicates.
    const dup = await addZipVideos(
      entries.map((e, i) => ({ ...e, job_id: `job-dup-${i}` })),
      { now, sourceZip: "pack.zip" }
    );
    assert.equal(dup.added.length, 0);
    assert.equal(dup.skipped.length, 2);

    // Updating status updates only the target entry.
    const updated = await updateVideoStatus("job-1", {
      status: "completed",
      youtube_url: "https://www.youtube.com/watch?v=abc123"
    });
    assert.equal(updated.status, "completed");
    assert.equal(storedQueue.videos.find(v => v.job_id === "job-2").status, "queued");
  } finally {
    global.fetch = originalFetch;
    if (originalToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = originalToken;
  }
});

test("prepare-zip CLI renders single-HTML zip immediately in auto mode", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "atf-cli-"));
  const ghOut = path.join(tmp, "github_output.txt");
  fs.writeFileSync(ghOut, "");
  try {
    const zipPath = makeTempZip(
      {
        "scene/index.html": '<html><head><title>Solo Clip</title><meta name="video-duration" content="25"></head></html>',
        "scene/style.css": "body{margin:0}"
      },
      tmp
    );

    execFileSync(process.execPath, [path.resolve("src/queue-cli.js"), "prepare-zip"], {
      cwd: tmp,
      env: {
        ...process.env,
        INPUT_FILE: zipPath,
        INPUT_FILE_NAME: "solo.zip",
        SCHEDULE_ZIP: "auto",
        GITHUB_OUTPUT: ghOut
      },
      encoding: "utf8"
    });

    const output = fs.readFileSync(ghOut, "utf8");
    assert.match(output, /^mode=zip_single_render$/m);
    assert.match(output, /^duration=25$/m);
    assert.match(output, /^title=Solo Clip$/m);
    assert.match(output, /^zip_entry=scene\/index\.html$/m);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
