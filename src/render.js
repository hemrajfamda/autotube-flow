
name: AutoTube Flow - Cloud Renderer

on:
  workflow_dispatch:
    inputs:
      job_id:
        description: "Video Job ID"
        required: false
        type: string
      file_id:
        description: "Telegram HTML File ID"
        required: false
        type: string
      file_name:
        description: "HTML File Name"
        required: false
        type: string
      html_code:
        description: "HTML Code sent through Telegram"
        required: false
        type: string

permissions:
  contents: read

jobs:
  render:
    runs-on: ubuntu-latest
    timeout-minutes: 20

    steps:
      - name: Checkout project
        uses: actions/checkout@v4

      - name: Setup Node
        uses: actions/setup-node@v4
        with:
          node-version: 22

      - name: Install FFmpeg
        run: |
          sudo apt-get update
          sudo apt-get install -y ffmpeg

      - name: Install packages
        run: npm install

      - name: Install Chromium
        run: npx playwright install --with-deps chromium

      - name: Prepare HTML input
        env:
          TELEGRAM_BOT_TOKEN: ${{ secrets.TELEGRAM_BOT_TOKEN }}
          FILE_ID: ${{ inputs.file_id }}
          HTML_CODE: ${{ inputs.html_code }}
        run: |
          mkdir -p input output

          if [ -n "$HTML_CODE" ]; then
            echo "Using HTML code received from Telegram"

            python3 - <<'PY'
          import os
          from pathlib import Path

          code = os.environ["HTML_CODE"]
          Path("input/video.html").write_text(code, encoding="utf-8")
          PY

          elif [ -n "$FILE_ID" ]; then
            echo "Downloading HTML document from Telegram"

            if [ -z "$TELEGRAM_BOT_TOKEN" ]; then
              echo "TELEGRAM_BOT_TOKEN secret is missing"
              exit 1
            fi

            FILE_INFO=$(curl -fsS \
              "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getFile?file_id=${FILE_ID}")

            FILE_PATH=$(echo "$FILE_INFO" | jq -r '.result.file_path // empty')

            if [ -z "$FILE_PATH" ]; then
              echo "Telegram file path not found"
              exit 1
            fi

            curl -fsS \
              "https://api.telegram.org/file/bot${TELEGRAM_BOT_TOKEN}/${FILE_PATH}" \
              -o input/video.html

          else
            echo "No Telegram input. Using test video."
            cp test-video.html input/video.html
          fi

          if [ ! -s input/video.html ]; then
            echo "HTML input is empty"
            exit 1
          fi

          if [ "$(wc -c < input/video.html)" -gt 20971520 ]; then
            echo "HTML input exceeds 20 MB"
            exit 1
          fi

      - name: Render MP4
        run: |
          node src/render.js input/video.html output/video.mp4 60

      - name: Upload video artifact
        uses: actions/upload-artifact@v4
        with:
          name: autotube-video-${{ inputs.job_id || 'manual-test' }}
          path: output/video.mp4
          retention-days: 3
