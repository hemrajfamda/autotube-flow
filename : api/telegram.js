
const crypto = require("node:crypto");

module.exports = async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
  const githubToken = process.env.GITHUB_TOKEN;

  if (!secret || !githubToken) {
    return res.status(500).json({
      error: "Server environment variables missing"
    });
  }

  const receivedSecret = req.headers["x-telegram-bot-api-secret-token"];

  if (
    typeof receivedSecret !== "string" ||
    receivedSecret.length !== secret.length ||
    !crypto.timingSafeEqual(
      Buffer.from(receivedSecret),
      Buffer.from(secret)
    )
  ) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  const message = req.body?.message;
  const document = message?.document;

  if (!document || !document.file_name?.toLowerCase().endsWith(".html")) {
    return res.status(200).json({ ok: true, ignored: true });
  }

  if (document.file_size && document.file_size > 20 * 1024 * 1024) {
    return res.status(200).json({ ok: true, ignored: true, reason: "File too large" });
  }

  const jobId = crypto.randomUUID();

  try {
    const response = await fetch(
      "https://api.github.com/repos/hemrajfamda/autotube-flow/actions/workflows/render.yml/dispatches",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${githubToken}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          ref: "main",
          inputs: {
            job_id: jobId,
            file_id: document.file_id,
            file_name: document.file_name
          }
        })
      }
    );

    if (!response.ok) {
      const error = await response.text();
      console.error("GitHub dispatch failed:", error);
      return res.status(502).json({ error: "Could not start render job" });
    }

    return res.status(200).json({
      ok: true,
      job_id: jobId,
      message: "Video job queued"
    });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ error: "Internal server error" });
  }
};
