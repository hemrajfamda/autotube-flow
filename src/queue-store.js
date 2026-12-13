
const OWNER = "hemrajfamda";
const REPO = "autotube-flow";
const BRANCH = "main";
const FILE_PATH = "data/video-queue.json";

function getHeaders() {
  const token = process.env.GITHUB_TOKEN;

  if (!token) {
    throw new Error("GITHUB_TOKEN is missing");
  }

  return {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "X-GitHub-Api-Version": "2022-11-28"
  };
}

async function readFile() {
  const url =
    `https://api.github.com/repos/${OWNER}/${REPO}/contents/${FILE_PATH}?ref=${BRANCH}`;

  const response = await fetch(url, {
    headers: getHeaders()
  });

  if (!response.ok) {
    throw new Error(`Queue read failed: ${response.status}`);
  }

  const result = await response.json();

  const content = Buffer.from(
    result.content.replace(/\s/g, ""),
    "base64"
  ).toString("utf8");

  return {
    data: JSON.parse(content),
    sha: result.sha
  };
}

async function saveFile(data, sha) {
  const url =
    `https://api.github.com/repos/${OWNER}/${REPO}/contents/${FILE_PATH}`;

  const content = Buffer.from(
    JSON.stringify(data, null, 2),
    "utf8"
  ).toString("base64");

  const response = await fetch(url, {
    method: "PUT",
    headers: {
      ...getHeaders(),
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      message: "Update AutoTube video queue",
      content,
      sha,
      branch: BRANCH
    })
  });

  if (!response.ok) {
    const details = await response.text();
    throw new Error(`Queue save failed: ${response.status} ${details}`);
  }

  return await response.json();
}

export async function getQueue() {
  const { data } = await readFile();
  return data;
}

export async function addVideo(video) {
  if (!video || !video.type || !video.file_id) {
    throw new Error("Video type and Telegram file_id are required");
  }

  if (!["mp4", "html", "html_code"].includes(video.type)) {
    throw new Error("Unsupported video type");
  }

  // Retry if another process updates the queue at the same time.
  for (let attempt = 1; attempt <= 3; attempt++) {
    const { data, sha } = await readFile();

    if (!Array.isArray(data.videos)) {
      data.videos = [];
    }

    const duplicate = data.videos.find(
      item =>
        item.file_unique_id === (video.file_unique_id || "") ||
        item.file_id === video.file_id
    );

    if (duplicate) {
      return {
        added: false,
        duplicate: true,
        job_id: duplicate.job_id
      };
    }

    const item = {
      job_id: video.job_id,
      file_id: video.file_id,
      file_unique_id: video.file_unique_id || "",
      file_name: video.file_name || "video",
      type: video.type,
      chat_id: video.chat_id || "",
      status: "queued",
      received_at: new Date().toISOString(),
      youtube_url: "",
      error: ""
    };

    data.videos.push(item);

    try {
      await saveFile(data, sha);

      return {
        added: true,
        duplicate: false,
        job_id: item.job_id
      };
    } catch (error) {
      if (attempt === 3) throw error;
    }
  }

  throw new Error("Could not save video to queue");
}
