import { z } from "zod";

export const drawingStrokeSchema = z.object({
  type: z.enum(["freehand", "circle", "arrow", "rect"]),
  color: z.string().min(1).max(32),
  width: z.number().min(1).max(24).default(3),
  /** Normalized 0..1 coordinates relative to the video display area. */
  points: z.array(z.tuple([z.number().min(-0.2).max(1.2), z.number().min(-0.2).max(1.2)])).min(1).max(2000),
});
export type DrawingStroke = z.infer<typeof drawingStrokeSchema>;

export const commentTagSchema = z.enum(["fix", "rule", "note"]);
export type CommentTag = z.infer<typeof commentTagSchema>;

export const reviewStatusSchema = z.enum(["in_review", "changes_requested", "approved"]);
export type ReviewStatus = z.infer<typeof reviewStatusSchema>;

export const sourceKindSchema = z.enum(["file", "url", "hyperframes"]);
export type SourceKind = z.infer<typeof sourceKindSchema>;

export const reviewVersionSchema = z.object({
  id: z.string(),
  reviewId: z.string(),
  versionNumber: z.number().int().min(1),
  label: z.string(),
  sourceKind: sourceKindSchema,
  sourcePath: z.string(),
  hostId: z.string().nullable(),
  fps: z.number().positive(),
  durationSec: z.number().nonnegative().nullable(),
  notes: z.string().nullable(),
  mediaUrl: z.string(),
  createdAt: z.string(),
});
export type ReviewVersion = z.infer<typeof reviewVersionSchema>;

export const reviewCommentSchema = z.object({
  id: z.string(),
  reviewId: z.string(),
  versionId: z.string(),
  timestampSec: z.number().nonnegative(),
  endSec: z.number().nonnegative().nullable(),
  text: z.string(),
  tag: commentTagSchema,
  resolved: z.boolean(),
  sentToAgent: z.boolean(),
  drawings: z.array(drawingStrokeSchema),
  snapshotUrl: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ReviewComment = z.infer<typeof reviewCommentSchema>;

export const reviewSummarySchema = z.object({
  id: z.string(),
  title: z.string(),
  threadId: z.string().nullable(),
  projectId: z.string().nullable(),
  hostId: z.string().nullable(),
  status: reviewStatusSchema,
  versionCount: z.number().int().nonnegative(),
  latestVersionNumber: z.number().int().nonnegative(),
  latestSourceKind: sourceKindSchema.nullable(),
  openCommentCount: z.number().int().nonnegative(),
  unsentCommentCount: z.number().int().nonnegative(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ReviewSummary = z.infer<typeof reviewSummarySchema>;

export const reviewDetailSchema = z.object({
  id: z.string(),
  title: z.string(),
  threadId: z.string().nullable(),
  projectId: z.string().nullable(),
  hostId: z.string().nullable(),
  status: reviewStatusSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
  versions: z.array(reviewVersionSchema),
  comments: z.array(reviewCommentSchema),
});
export type ReviewDetail = z.infer<typeof reviewDetailSchema>;

export type TimeDisplayMode = "mmss" | "timecode" | "seconds";

export function formatMmSs(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "00:00";
  const whole = Math.floor(seconds + 1e-6);
  const secs = whole % 60;
  const mins = Math.floor(whole / 60) % 60;
  const hours = Math.floor(whole / 3600);
  const pad = (n: number) => String(n).padStart(2, "0");
  if (hours > 0) return `${hours}:${pad(mins)}:${pad(secs)}`;
  return `${pad(mins)}:${pad(secs)}`;
}

export function formatTimecode(seconds: number, fps = 30): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "00:00:00";
  const safeFps = fps > 0 && Number.isFinite(fps) ? fps : 30;
  const totalFrames = Math.floor(seconds * safeFps + 1e-6);
  const frames = totalFrames % Math.round(safeFps);
  const totalSec = Math.floor(totalFrames / Math.round(safeFps));
  const secs = totalSec % 60;
  const mins = Math.floor(totalSec / 60) % 60;
  const hours = Math.floor(totalSec / 3600);
  const pad = (n: number) => String(n).padStart(2, "0");
  if (hours > 0) return `${pad(hours)}:${pad(mins)}:${pad(secs)}:${pad(frames)}`;
  return `${pad(mins)}:${pad(secs)}:${pad(frames)}`;
}

export function formatShortTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "00:00.0";
  const mins = Math.floor(seconds / 60);
  const rem = seconds - mins * 60;
  const whole = Math.floor(rem);
  const tenths = Math.floor((rem - whole) * 10);
  return `${String(mins).padStart(2, "0")}:${String(whole).padStart(2, "0")}.${tenths}`;
}

export function formatDisplayTime(seconds: number, mode: TimeDisplayMode = "mmss", fps = 30): string {
  if (mode === "timecode") return formatTimecode(seconds, fps);
  if (mode === "seconds") return formatShortTime(seconds);
  return formatMmSs(seconds);
}

export function formatRange(
  startSec: number,
  endSec: number | null,
  mode: TimeDisplayMode = "seconds",
  fps = 30,
): string {
  if (endSec !== null && endSec > startSec + 0.05) {
    return `${formatDisplayTime(startSec, mode, fps)}–${formatDisplayTime(endSec, mode, fps)}`;
  }
  return formatDisplayTime(startSec, mode, fps);
}
