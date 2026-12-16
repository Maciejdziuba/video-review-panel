import type { DrawingStroke } from "../../shared/types";

export type DrawTool = "cursor" | "circle" | "arrow" | "freehand" | "rect";

export const ANNOTATION_COLORS = [
  { name: "Red", value: "#ff453a" },
  { name: "Amber", value: "#ffd60a" },
  { name: "Cyan", value: "#32ade6" },
  { name: "Green", value: "#30d158" },
] as const;

function drawSingleStroke(
  ctx: CanvasRenderingContext2D,
  stroke: DrawingStroke,
  w: number,
  h: number,
  pass: "halo" | "main",
) {
  const pts = stroke.points;
  if (pts.length === 0) return;

  const scale = Math.max(0.75, Math.min(2.2, w / 960));
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.strokeStyle = pass === "halo" ? "rgba(0, 0, 0, 0.55)" : stroke.color;
  ctx.fillStyle = pass === "halo" ? "rgba(0, 0, 0, 0.55)" : stroke.color;
  ctx.lineWidth = (stroke.width + (pass === "halo" ? 2.5 : 0)) * scale;

  if (stroke.type === "freehand") {
    ctx.beginPath();
    ctx.moveTo(pts[0][0] * w, pts[0][1] * h);
    for (let i = 1; i < pts.length; i++) {
      ctx.lineTo(pts[i][0] * w, pts[i][1] * h);
    }
    if (pts.length === 1) {
      ctx.lineTo(pts[0][0] * w + 0.5, pts[0][1] * h + 0.5);
    }
    ctx.stroke();
    return;
  }

  const start = pts[0];
  const end = pts[pts.length - 1];
  const x1 = start[0] * w;
  const y1 = start[1] * h;
  const x2 = end[0] * w;
  const y2 = end[1] * h;

  if (stroke.type === "circle") {
    const cx = (x1 + x2) / 2;
    const cy = (y1 + y2) / 2;
    const rx = Math.max(2, Math.abs(x2 - x1) / 2);
    const ry = Math.max(2, Math.abs(y2 - y1) / 2);
    ctx.beginPath();
    ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
    ctx.stroke();
    return;
  }

  if (stroke.type === "rect") {
    const rx = Math.min(x1, x2);
    const ry = Math.min(y1, y2);
    const rw = Math.abs(x2 - x1);
    const rh = Math.abs(y2 - y1);
    ctx.beginPath();
    ctx.roundRect(rx, ry, rw, rh, 6 * scale);
    ctx.stroke();
    return;
  }

  if (stroke.type === "arrow") {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const len = Math.hypot(dx, dy);
    if (len < 2) return;
    const angle = Math.atan2(dy, dx);
    const headLen = Math.min(26 * scale, Math.max(12 * scale, len * 0.28));

    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(x2, y2);
    ctx.lineTo(x2 - headLen * Math.cos(angle - Math.PI / 6), y2 - headLen * Math.sin(angle - Math.PI / 6));
    ctx.moveTo(x2, y2);
    ctx.lineTo(x2 - headLen * Math.cos(angle + Math.PI / 6), y2 - headLen * Math.sin(angle + Math.PI / 6));
    ctx.stroke();
  }
}

export function renderStrokes(
  ctx: CanvasRenderingContext2D,
  strokes: readonly DrawingStroke[],
  width: number,
  height: number,
) {
  ctx.clearRect(0, 0, width, height);
  for (const stroke of strokes) {
    drawSingleStroke(ctx, stroke, width, height, "halo");
    drawSingleStroke(ctx, stroke, width, height, "main");
  }
}

/**
 * Captures the current video frame with drawn annotations composited on top.
 * Returns a JPEG data URL capped at 1280px wide for fast, high-clarity agent vision.
 */
export function captureAnnotatedVideoFrame(
  video: HTMLVideoElement | null,
  strokes: readonly DrawingStroke[],
): string | null {
  if (!video || video.videoWidth === 0 || video.videoHeight === 0) return null;
  try {
    const maxW = 1280;
    const scale = video.videoWidth > maxW ? maxW / video.videoWidth : 1;
    const cw = Math.max(1, Math.round(video.videoWidth * scale));
    const ch = Math.max(1, Math.round(video.videoHeight * scale));
    const canvas = document.createElement("canvas");
    canvas.width = cw;
    canvas.height = ch;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(video, 0, 0, cw, ch);
    if (strokes.length > 0) {
      for (const s of strokes) {
        drawSingleStroke(ctx, s, cw, ch, "halo");
        drawSingleStroke(ctx, s, cw, ch, "main");
      }
    }
    return canvas.toDataURL("image/jpeg", 0.9);
  } catch {
    // Cross-origin video without CORS headers cannot be read via canvas.
    return null;
  }
}
