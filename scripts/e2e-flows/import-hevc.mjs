import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { pageWaitSource } from "./_shared.mjs";

export const name = "import-hevc";
export const description = "macOS HEVC MOV imports with a stored poster and plays decoded frames in the viewer";

const convert = promisify(execFile);

async function makeClip(ctx, output) {
  // Use the iPhone-style hvc1 sample entry. Stock macOS runners may have
  // no ffmpeg, so avconvert can transcode the colourful part of our MP4.
  try {
    await convert("ffmpeg", [
      "-nostdin", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=12:duration=3",
      "-an", "-c:v", "libx265", "-pix_fmt", "yuv420p", "-preset", "ultrafast",
      "-x265-params", "pools=1:frame-threads=1:log-level=error", "-crf", "33", "-tag:v", "hvc1", output,
    ], { timeout: 30000 });
    return "ffmpeg";
  } catch (ffmpegError) {
    try {
      await convert("/usr/bin/avconvert", [
        "--source", join(ctx.rootDir, "test", "fixtures", "video-poster", "black-intro.mp4"),
        "--preset", "PresetHEVCHighestQuality", "--start", "1.6", "--duration", "2", "--output", output, "--replace",
      ], { timeout: 30000 });
      return "avconvert";
    } catch (error) {
      throw new Error(`Cannot generate HEVC fixture: ${ffmpegError.message} / ${error.message}`);
    }
  }
}

export async function run(ctx) {
  if (process.platform !== "darwin") return { skipped: "Requires macOS HEVC decoding" };
  await ctx.prepare();
  const imagePath = join(ctx.fixturesDir, "hevc.mov");
  const encoder = await makeClip(ctx, imagePath);
  const clip = await readFile(imagePath);
  if (!clip.includes("hvc1") || !clip.includes("hvcC")) throw new Error(`${encoder} did not produce an hvc1 MOV`);

  const server = await ctx.startServer();
  try {
    const { asset } = await ctx.api(server.origin, "POST", "/api/assets/create", {
      projectId: "default", imagePath, prompt: "HEVC MOV",
    });
    const result = await ctx.runInPage(server, pageSource(asset.id));
    if (result?.played !== true) throw new Error(`HEVC playback failed: ${JSON.stringify(result)}`);
    const detail = await ctx.api(server.origin, "GET", `/api/assets/default/${encodeURIComponent(asset.id)}`);
    if (!detail.asset.thumbnail_ready || !detail.asset.thumbnail_url?.includes("/thumbnails/")) {
      throw new Error("HEVC poster was not persisted");
    }
    return { ok: true, encoder, ...result };
  } finally {
    await server.stop();
  }
}

function pageSource(id) {
  return `(async () => {
${pageWaitSource(30000)}
    const card = () => document.querySelector('.asset-card[data-asset-id="${id}"]');
    const poster = await waitFor(() => {
      const img = card()?.querySelector('img.black-image');
      return img?.src.includes('/thumbnails/') && img.complete && img.naturalWidth > 0 ? img : null;
    }, 'decoded HEVC card poster');
    const canvas = document.createElement('canvas');
    canvas.width = 32;
    canvas.height = 18;
    const context = canvas.getContext('2d');
    function checkFrame(source, label) {
      context.clearRect(0, 0, 32, 18);
      context.drawImage(source, 0, 0, 32, 18);
      const pixels = context.getImageData(0, 0, 32, 18).data;
      let low = 255, high = 0;
      for (let i = 1; i < pixels.length; i += 4) {
        low = Math.min(low, pixels[i]);
        high = Math.max(high, pixels[i]);
      }
      if (high - low < 50) throw new Error(label + ' is blank or flat');
    }
    checkFrame(poster, 'HEVC poster');
    card().dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    const video = await waitFor(() => document.querySelector('.image-viewer video.viewer-image'), 'HEVC viewer');
    video.muted = true;
    await video.play();
    await waitFor(() => video.readyState >= 2 && !video.paused && video.currentTime >= 0.4, 'HEVC playback advances');
    if (!video.currentSrc.includes('/images/') || !video.videoWidth || !video.videoHeight || video.error) {
      throw new Error('Viewer did not play the original HEVC video');
    }
    checkFrame(video, 'HEVC viewer frame');
    return { played: true, width: video.videoWidth, height: video.videoHeight, seconds: video.currentTime };
  })().catch(error => ({ error: String(error) }))`;
}
