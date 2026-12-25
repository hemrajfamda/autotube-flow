import crypto from "node:crypto";

const OWNER = "hemrajfamda";
const REPO = "autotube-flow";
const WORKFLOW = "render.yml";
const BRANCH = "main";

function safeEqual(a, b) {
  if (!a || !b) return false;
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function cleanCode(text) {
  let code = String(text || "").trim();

  // Remove Markdown code fences if present.
  code = code.replace(/^```(?:html|javascript|js)?\s*/i, "");
  code = code.replace(/\s*```$/, "");

  // Wrap raw JavaScript in a basic HTML document.
  if (
    !/<html[\s>]/i.test(code) &&
    !/<!doctype/i.test(code) &&
    !/<canvas[\s>]/i.test(code) &&
    !/<svg[\s>]/i.test(code)
  ) {
    code = `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
html,body { margin:0; width:100%; height:100%; overflow:hidden; background:#000; }
</style>
</head>
<body>
<script>
${code}
</script>
</body>
</html>`;
  }

  return code;
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).send("Method not allowed");
  }

  const secret = req.headers["x-telegram-bot-api-secret-token"];

  if (!safeEqual(secret, process.env.TELEGRAM_WEBHOOK_SECRET)) {
    return res.status(401).send("Unauthorized");
  }

  const token = process.env.GITHUB_TOKEN;

  if (!token) {
    return res.status(500).send("GitHub token is missing");
  }

  try {
    const message = req.body?.message || req.body?.edited_message;

    if (!message) {
      return res.status(200).json({ ok: true, ignored: "No message" });
    }

    let inputs = {
      job_id: crypto.randomUUID(),
      file_id: "",
      file_name: "",
      html_code: "",
      chat_id: message.chat?.id ? String(message.chat.id) : "",
      schedule_zip: "auto",
      caption: String(message.caption || "").slice(0, 500)
    };

    // Option 1: HTML or ZIP document sent to the bot.
    if (message.document) {
      const doc = message.document;
      const name = doc.file_name || "video.html";
      const mime = String(doc.mime_type || "").toLowerCase();

      const isHtml = /\.(html|htm)$/i.test(name) || mime === "text/html";
      const isZip =
        /\.zip$/i.test(name) ||
        mime === "application/zip" ||
        mime === "application/x-zip-compressed" ||
        mime === "multipart/x-zip";

      if (!isHtml && !isZip) {
        return res.status(200).json({
          ok: true,
          ignored: "Only HTML and ZIP documents are supported"
        });
      }

      if (doc.file_size && doc.file_size > 20 * 1024 * 1024) {
        return res.status(200).json({
          ok: true,
          error: "File exceeds Telegram's 20 MB download limit"
        });
      }

      inputs.file_id = doc.file_id;
      inputs.file_name = isZip && !/\.zip$/i.test(name) ? `${name}.zip` : name;
      inputs.schedule_zip = isZip ? "all" : "auto";
    }

    // Option 2: HTML/JavaScript code sent as a text message.
    else if (message.text) {
      const code = cleanCode(message.text);

      const looksLikeCode =
        /<!doctype|<html|<body|<canvas|<svg|<script|<video|<iframe|document\.|window\.|requestAnimationFrame|function\s*\(/i.test(code);

      if (!looksLikeCode) {
        return res.status(200).json({
          ok: true,
          ignored: "Message does not look like HTML/JavaScript code"
        });
      }

      if (Buffer.byteLength(code, "utf8") > 55000) {
        return res.status(200).json({
          ok: true,
          error: "Code is too large. Please send it as an HTML or ZIP document."
        });
      }

      inputs.html_code = code;
      inputs.file_name = "telegram-code.html";
    } else {
      return res.status(200).json({
        ok: true,
        ignored: "Unsupported message type"
      });
    }

    const response = await fetch(
      `https://api.github.com/repos/${OWNER}/${REPO}/actions/workflows/${WORKFLOW}/dispatches`,
      {
        method: "POST",
        headers: {
          "Accept": "application/vnd.github+json",
          "Authorization": `Bearer ${token}`,
          "X-GitHub-Api-Version": "2022-11-28",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          ref: BRANCH,
          inputs
        })
      }
    );

    if (!response.ok) {
      const details = await response.text();
      console.error("GitHub dispatch failed:", details);
      return res.status(502).json({
        ok: false,
        error: "GitHub could not start the workflow"
      });
    }

    return res.status(200).json({
      ok: true,
      message: inputs.schedule_zip === "all"
        ? "ZIP job sent to GitHub Actions for scheduling"
        : "Video job sent to GitHub Actions",
      job_id: inputs.job_id
    });

  } catch (error) {
    console.error("Telegram webhook error:", error);
    return res.status(500).json({ ok: false, error: "Internal error" });
  }
}

