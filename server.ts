import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { defineRpcContract, type RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import { z } from "zod";
import {
  commentTagSchema,
  drawingStrokeSchema,
  formatRange,
  reviewCommentSchema,
  reviewDetailSchema,
  reviewStatusSchema,
  reviewSummarySchema,
  reviewVersionSchema,
  sourceKindSchema,
  type CommentTag,
  type DrawingStroke,
  type ReviewComment,
  type ReviewDetail,
  type ReviewStatus,
  type ReviewSummary,
  type ReviewVersion,
  type SourceKind,
} from "./shared/types";

export type {
  CommentTag,
  DrawingStroke,
  ReviewComment,
  ReviewDetail,
  ReviewStatus,
  ReviewSummary,
  ReviewVersion,
  SourceKind,
};

const CHANGED_TOPIC = "reviews-changed";
const MAX_SNAPSHOT_BYTES = 4 * 1024 * 1024; // 4 MiB safety cap per annotated frame PNG

export const rpcContract = defineRpcContract({
  reviews_list: {
    input: z
      .object({
        threadId: z.string().nullable().optional(),
      })
      .optional(),
    output: z.object({ reviews: z.array(reviewSummarySchema) }),
  },
  reviews_get: {
    input: z.object({ reviewId: z.string().min(1) }),
    output: reviewDetailSchema,
  },
  reviews_submit: {
    input: z.object({
      reviewId: z.string().optional(),
      title: z.string().trim().min(1).max(200).optional(),
      sourcePath: z.string().trim().min(1).max(2000),
      sourceKind: sourceKindSchema.optional(),
      threadId: z.string().nullable().optional(),
      projectId: z.string().nullable().optional(),
      hostId: z.string().nullable().optional(),
      versionLabel: z.string().trim().max(120).optional(),
      notes: z.string().trim().max(2000).optional(),
      fps: z.number().positive().max(240).optional(),
    }),
    output: z.object({
      reviewId: z.string(),
      versionId: z.string(),
      versionNumber: z.number().int().min(1),
      directive: z.string(),
    }),
  },
  reviews_resolve_file: {
    input: z.object({
      path: z.string().min(1),
      sourceKind: z.enum(["workspace", "host", "thread-storage"]),
      threadId: z.string().nullable().optional(),
      environmentId: z.string().nullable().optional(),
      projectId: z.string().nullable().optional(),
      hostId: z.string().nullable().optional(),
    }),
    output: z.object({
      reviewId: z.string(),
      versionId: z.string(),
    }),
  },
  versions_update_meta: {
    input: z.object({
      versionId: z.string().min(1),
      durationSec: z.number().nonnegative().optional(),
      fps: z.number().positive().max(240).optional(),
    }),
    output: z.object({ ok: z.literal(true) }),
  },
  comments_add: {
    input: z.object({
      reviewId: z.string().min(1),
      versionId: z.string().min(1),
      timestampSec: z.number().nonnegative(),
      endSec: z.number().nonnegative().nullable().optional(),
      text: z.string().trim().max(4000),
      tag: commentTagSchema.default("fix"),
      drawings: z.array(drawingStrokeSchema).max(200).default([]),
      snapshotDataUrl: z.string().max(MAX_SNAPSHOT_BYTES * 1.5).nullable().optional(),
    }),
    output: reviewCommentSchema,
  },
  comments_update: {
    input: z.object({
      commentId: z.string().min(1),
      text: z.string().trim().max(4000).optional(),
      tag: commentTagSchema.optional(),
      resolved: z.boolean().optional(),
    }),
    output: reviewCommentSchema,
  },
  comments_delete: {
    input: z.object({ commentId: z.string().min(1) }),
    output: z.object({ deleted: z.boolean() }),
  },
  reviews_send_feedback: {
    input: z.object({
      reviewId: z.string().min(1),
      versionId: z.string().min(1),
      includeAlreadySent: z.boolean().optional(),
      extraNote: z.string().trim().max(2000).optional(),
    }),
    output: z.object({
      sentCount: z.number().int().nonnegative(),
      notifiedThread: z.boolean(),
      promptPreview: z.string(),
    }),
  },
  reviews_approve: {
    input: z.object({
      reviewId: z.string().min(1),
      versionId: z.string().min(1),
      notifyAgent: z.boolean().default(true),
      note: z.string().trim().max(1000).optional(),
    }),
    output: z.object({
      status: reviewStatusSchema,
      notifiedThread: z.boolean(),
    }),
  },
  reviews_delete: {
    input: z.object({ reviewId: z.string().min(1) }),
    output: z.object({ deleted: z.boolean() }),
  },
});

interface ReviewRow {
  id: string;
  title: string;
  thread_id: string | null;
  project_id: string | null;
  host_id: string | null;
  status: string;
  created_at: string;
  updated_at: string;
}

interface VersionRow {
  id: string;
  review_id: string;
  version_number: number;
  label: string;
  source_kind: string;
  source_path: string;
  host_id: string | null;
  fps: number;
  duration_sec: number | null;
  notes: string | null;
  created_at: string;
}

interface CommentRow {
  id: string;
  review_id: string;
  version_id: string;
  timestamp_sec: number;
  end_sec: number | null;
  text: string;
  tag: string;
  resolved: number;
  sent_to_agent: number;
  drawings_json: string;
  snapshot_path: string | null;
  created_at: string;
  updated_at: string;
}

function guessSourceKind(sourcePath: string, explicit?: SourceKind): SourceKind {
  if (explicit) return explicit;
  const trimmed = sourcePath.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    if (/\.(mp4|mov|webm|m4v)(\?|$)/i.test(trimmed)) return "url";
    // Local dev servers / HyperFrames studio URLs or non-video web previews
    if (/localhost|127\.0\.0\.1|hyperframes|preview/i.test(trimmed)) return "hyperframes";
    return "url";
  }
  if (/\.html?$/i.test(trimmed)) return "hyperframes";
  try {
    if (fs.existsSync(trimmed) && fs.statSync(trimmed).isDirectory()) {
      return "hyperframes";
    }
  } catch {
    // Remote host path — assume file unless ending in slash
  }
  if (trimmed.endsWith("/")) return "hyperframes";
  return "file";
}

function mimeForVideoPath(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".mp4" || ext === ".m4v") return "video/mp4";
  if (ext === ".mov") return "video/quicktime";
  if (ext === ".webm") return "video/webm";
  if (ext === ".mkv") return "video/x-matroska";
  return "application/octet-stream";
}

const GENERIC_FILE_TITLES = new Set([
  "animated",
  "clip",
  "cut",
  "draft",
  "export",
  "final",
  "index",
  "movie",
  "out",
  "output",
  "preview",
  "recording",
  "render",
  "scene",
  "video",
]);

const GENERIC_PARENT_DIRS = new Set([
  "",
  ".",
  "..",
  "/",
  "desktop",
  "documents",
  "downloads",
  "home",
  "tmp",
  "users",
  "var",
]);

function deriveTitleFromSource(sourcePath: string, includeParent = false): string {
  if (/^https?:\/\//i.test(sourcePath)) {
    try {
      const u = new URL(sourcePath);
      const seg = u.pathname.split("/").filter(Boolean).pop();
      if (seg) return decodeURIComponent(seg).replace(/\.[a-z0-9]{2,5}$/i, "");
      return u.hostname;
    } catch {
      return "Video Review";
    }
  }
  const cleaned = sourcePath.replace(/\/+$/, "");
  const base = path.basename(cleaned);
  const stem = base ? base.replace(/\.[a-z0-9]{2,5}$/i, "") : "";
  if (!stem) return "Video Review";

  const shouldQualify = includeParent || GENERIC_FILE_TITLES.has(stem.toLowerCase());
  if (shouldQualify) {
    const parent = path.basename(path.dirname(cleaned));
    if (parent && !GENERIC_PARENT_DIRS.has(parent.toLowerCase())) {
      return `${parent} / ${stem}`;
    }
  }
  return stem;
}

function parseDrawings(raw: string): DrawingStroke[] {
  try {
    const parsed = JSON.parse(raw);
    const result = z.array(drawingStrokeSchema).safeParse(parsed);
    return result.success ? result.data : [];
  } catch {
    return [];
  }
}

function safeStatus(raw: string): ReviewStatus {
  const res = reviewStatusSchema.safeParse(raw);
  return res.success ? res.data : "in_review";
}

function safeTag(raw: string): CommentTag {
  const res = commentTagSchema.safeParse(raw);
  return res.success ? res.data : "fix";
}

function safeSourceKind(raw: string): SourceKind {
  const res = sourceKindSchema.safeParse(raw);
  return res.success ? res.data : "file";
}

export default async function plugin(room: RoomPluginApi) {
  room.log.info("loaded video-review-panel");

  const db = room.storage.database();
  room.storage.migrate(db, [
    `CREATE TABLE IF NOT EXISTS reviews (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      thread_id TEXT,
      project_id TEXT,
      host_id TEXT,
      status TEXT NOT NULL DEFAULT 'in_review',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS versions (
      id TEXT PRIMARY KEY,
      review_id TEXT NOT NULL REFERENCES reviews(id) ON DELETE CASCADE,
      version_number INTEGER NOT NULL,
      label TEXT NOT NULL,
      source_kind TEXT NOT NULL,
      source_path TEXT NOT NULL,
      host_id TEXT,
      fps REAL NOT NULL DEFAULT 30,
      duration_sec REAL,
      notes TEXT,
      created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS comments (
      id TEXT PRIMARY KEY,
      review_id TEXT NOT NULL REFERENCES reviews(id) ON DELETE CASCADE,
      version_id TEXT NOT NULL REFERENCES versions(id) ON DELETE CASCADE,
      timestamp_sec REAL NOT NULL,
      end_sec REAL,
      text TEXT NOT NULL,
      tag TEXT NOT NULL DEFAULT 'fix',
      resolved INTEGER NOT NULL DEFAULT 0,
      sent_to_agent INTEGER NOT NULL DEFAULT 0,
      drawings_json TEXT NOT NULL DEFAULT '[]',
      snapshot_path TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_reviews_thread ON reviews(thread_id)`,
    `CREATE INDEX IF NOT EXISTS idx_versions_review ON versions(review_id, version_number)`,
    `CREATE INDEX IF NOT EXISTS idx_comments_version ON comments(version_id, timestamp_sec)`,
  ]);

  // Keep snapshot PNGs inside the plugin's own Cloudroom data folder beside data.db.
  const snapshotsDir = path.join(path.dirname(db.name), "snapshots");
  fs.mkdirSync(snapshotsDir, { recursive: true });

  const mediaBase = `/api/v1/plugins/${room.pluginId}/http`;
  const mediaAccessToken = randomBytes(24).toString("base64url");
  const mediaTokenBuf = Buffer.from(mediaAccessToken);
  const previewCache = new Map<string, { baseUrl: string; expiresAtMs: number }>();

  function hasValidMediaToken(token: string | undefined): boolean {
    if (!token) return false;
    const provided = Buffer.from(token);
    if (provided.length !== mediaTokenBuf.length) return false;
    return timingSafeEqual(provided, mediaTokenBuf);
  }

  async function resolvePreviewBaseUrl(hostId: string | undefined, rootPath: string): Promise<string> {
    const key = `${hostId ?? "primary"}::${rootPath}`;
    const cached = previewCache.get(key);
    if (cached && cached.expiresAtMs > Date.now() + 30_000) {
      return cached.baseUrl;
    }
    const created = await room.sdk.files.createPreview({
      ...(hostId ? { hostId } : {}),
      rootPath,
      ttlMs: 30 * 60 * 1000,
    });
    previewCache.set(key, created);
    return created.baseUrl;
  }

  async function resolveThreadHost(threadId: string | null | undefined): Promise<{
    hostId: string | null;
    projectId: string | null;
    envPath: string | null;
  }> {
    if (!threadId) return { hostId: null, projectId: null, envPath: null };
    try {
      const thread = await room.sdk.threads.get({ threadId });
      const projectId = thread.projectId ?? null;
      if (thread.environmentId) {
        const env = await room.sdk.environments.get({ environmentId: thread.environmentId });
        return {
          hostId: env.hostId ?? null,
          projectId,
          envPath: env.path ?? null,
        };
      }
      return { hostId: null, projectId, envPath: null };
    } catch (err) {
      room.log.warn(`Could not resolve host for thread ${threadId}: ${String(err)}`);
      return { hostId: null, projectId: null, envPath: null };
    }
  }

  function mapCommentRow(row: CommentRow): ReviewComment {
    return {
      id: row.id,
      reviewId: row.review_id,
      versionId: row.version_id,
      timestampSec: row.timestamp_sec,
      endSec: row.end_sec,
      text: row.text,
      tag: safeTag(row.tag),
      resolved: row.resolved === 1,
      sentToAgent: row.sent_to_agent === 1,
      drawings: parseDrawings(row.drawings_json),
      snapshotUrl: row.snapshot_path && fs.existsSync(row.snapshot_path)
        ? `${mediaBase}/snapshot?commentId=${encodeURIComponent(row.id)}&t=${encodeURIComponent(mediaAccessToken)}`
        : null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  async function buildMediaUrl(row: VersionRow): Promise<string> {
    const kind = safeSourceKind(row.source_kind);
    if (kind === "url") {
      return row.source_path;
    }
    if (kind === "hyperframes") {
      if (/^https?:\/\//i.test(row.source_path)) {
        return row.source_path;
      }
      // Directory or HTML file path on local or cloud host — serve live through Cloudroom file preview.
      const isHtml = /\.html?$/i.test(row.source_path);
      const rootDir = isHtml ? path.dirname(row.source_path) : row.source_path;
      const entry = isHtml ? path.basename(row.source_path) : "index.html";
      try {
        const baseUrl = await resolvePreviewBaseUrl(row.host_id ?? undefined, rootDir);
        return `${baseUrl.replace(/\/$/, "")}/${encodeURIComponent(entry)}`;
      } catch (err) {
        room.log.warn(`Preview resolution failed for hyperframes ${row.source_path}: ${String(err)}`);
        return `${mediaBase}/media?versionId=${encodeURIComponent(row.id)}&t=${encodeURIComponent(mediaAccessToken)}`;
      }
    }
    // Video file: use our HTTP Range endpoint (falls back to createPreview redirect for remote hosts).
    return `${mediaBase}/media?versionId=${encodeURIComponent(row.id)}&t=${encodeURIComponent(mediaAccessToken)}`;
  }

  async function getReviewDetail(reviewId: string): Promise<ReviewDetail> {
    const rev = db.prepare("SELECT * FROM reviews WHERE id = ?").get(reviewId) as ReviewRow | undefined;
    if (!rev) throw new Error(`Review not found: ${reviewId}`);

    const versionRows = db
      .prepare("SELECT * FROM versions WHERE review_id = ? ORDER BY version_number ASC")
      .all(reviewId) as VersionRow[];
    const commentRows = db
      .prepare("SELECT * FROM comments WHERE review_id = ? ORDER BY timestamp_sec ASC, created_at ASC")
      .all(reviewId) as CommentRow[];

    const versions: ReviewVersion[] = await Promise.all(
      versionRows.map(async (v) => ({
        id: v.id,
        reviewId: v.review_id,
        versionNumber: v.version_number,
        label: v.label,
        sourceKind: safeSourceKind(v.source_kind),
        sourcePath: v.source_path,
        hostId: v.host_id,
        fps: v.fps,
        durationSec: v.duration_sec,
        notes: v.notes,
        mediaUrl: await buildMediaUrl(v),
        createdAt: v.created_at,
      })),
    );

    return {
      id: rev.id,
      title: rev.title,
      threadId: rev.thread_id,
      projectId: rev.project_id,
      hostId: rev.host_id,
      status: safeStatus(rev.status),
      createdAt: rev.created_at,
      updatedAt: rev.updated_at,
      versions,
      comments: commentRows.map(mapCommentRow),
    };
  }

  function listReviews(threadId?: string | null): ReviewSummary[] {
    const rows = (
      threadId
        ? db.prepare("SELECT * FROM reviews WHERE thread_id = ? ORDER BY updated_at DESC").all(threadId)
        : db.prepare("SELECT * FROM reviews ORDER BY updated_at DESC LIMIT 100").all()
    ) as ReviewRow[];

    return rows.map((rev) => {
      const vStats = db
        .prepare(
          `SELECT COUNT(*) AS cnt, COALESCE(MAX(version_number), 0) AS max_ver
           FROM versions WHERE review_id = ?`,
        )
        .get(rev.id) as { cnt: number; max_ver: number };
      const latestVer = db
        .prepare("SELECT source_kind FROM versions WHERE review_id = ? ORDER BY version_number DESC LIMIT 1")
        .get(rev.id) as { source_kind: string } | undefined;
      const cStats = db
        .prepare(
          `SELECT
             SUM(CASE WHEN resolved = 0 THEN 1 ELSE 0 END) AS open_cnt,
             SUM(CASE WHEN resolved = 0 AND sent_to_agent = 0 THEN 1 ELSE 0 END) AS unsent_cnt
           FROM comments WHERE review_id = ?`,
        )
        .get(rev.id) as { open_cnt: number | null; unsent_cnt: number | null };

      return {
        id: rev.id,
        title: rev.title,
        threadId: rev.thread_id,
        projectId: rev.project_id,
        hostId: rev.host_id,
        status: safeStatus(rev.status),
        versionCount: vStats.cnt,
        latestVersionNumber: vStats.max_ver,
        latestSourceKind: latestVer ? safeSourceKind(latestVer.source_kind) : null,
        openCommentCount: cStats.open_cnt ?? 0,
        unsentCommentCount: cStats.unsent_cnt ?? 0,
        createdAt: rev.created_at,
        updatedAt: rev.updated_at,
      };
    });
  }

  async function submitVersion(params: {
    reviewId?: string;
    title?: string;
    sourcePath: string;
    sourceKind?: SourceKind;
    threadId?: string | null;
    projectId?: string | null;
    hostId?: string | null;
    versionLabel?: string;
    notes?: string;
    fps?: number;
    reuseByTitle?: boolean;
  }) {
    const now = new Date().toISOString();
    const resolvedHost =
      params.hostId === undefined && params.threadId
        ? await resolveThreadHost(params.threadId)
        : { hostId: params.hostId ?? null, projectId: params.projectId ?? null, envPath: null };

    const hostId = params.hostId ?? resolvedHost.hostId;
    const projectId = params.projectId ?? resolvedHost.projectId;
    let sourcePath = params.sourcePath.trim();

    // If agent passed a worktree-relative path and we know the thread's environment path, resolve it.
    if (
      !/^https?:\/\//i.test(sourcePath) &&
      !path.isAbsolute(sourcePath) &&
      resolvedHost.envPath
    ) {
      sourcePath = path.resolve(resolvedHost.envPath, sourcePath);
    }

    const sourceKind = guessSourceKind(sourcePath, params.sourceKind);
    const title = params.title?.trim() || deriveTitleFromSource(sourcePath);

    let reviewId = params.reviewId;
    if (reviewId) {
      const existing = db.prepare("SELECT id FROM reviews WHERE id = ?").get(reviewId);
      if (!existing) throw new Error(`Review not found: ${reviewId}`);
    } else if (params.reuseByTitle !== false && params.threadId) {
      // Reuse existing review on same thread with identical title so V2 stacks automatically.
      const match = db
        .prepare("SELECT id FROM reviews WHERE thread_id = ? AND lower(title) = lower(?) LIMIT 1")
        .get(params.threadId, title) as { id: string } | undefined;
      if (match) reviewId = match.id;
    }

    if (!reviewId) {
      reviewId = `rev_${randomUUID().slice(0, 8)}`;
      db.prepare(
        `INSERT INTO reviews (id, title, thread_id, project_id, host_id, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'in_review', ?, ?)`,
      ).run(reviewId, title, params.threadId ?? null, projectId ?? null, hostId ?? null, now, now);
    } else {
      db.prepare(
        `UPDATE reviews SET status = 'in_review', updated_at = ?, host_id = COALESCE(?, host_id) WHERE id = ?`,
      ).run(now, hostId ?? null, reviewId);
    }

    const nextRow = db
      .prepare("SELECT COALESCE(MAX(version_number), 0) + 1 AS next_num FROM versions WHERE review_id = ?")
      .get(reviewId) as { next_num: number };
    const versionNumber = nextRow.next_num;
    const versionId = `ver_${randomUUID().slice(0, 8)}`;
    const label = params.versionLabel?.trim() || `V${versionNumber}`;

    db.prepare(
      `INSERT INTO versions (id, review_id, version_number, label, source_kind, source_path, host_id, fps, notes, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      versionId,
      reviewId,
      versionNumber,
      label,
      sourceKind,
      sourcePath,
      hostId ?? null,
      params.fps ?? 30,
      params.notes ?? null,
      now,
    );

    room.realtime.publish(CHANGED_TOPIC, { reviewId, versionId, event: "version_added" });
    return {
      reviewId,
      versionId,
      versionNumber,
      directive: `::video-review{id="${reviewId}"}`,
    };
  }

  function saveSnapshotDataUrl(commentId: string, dataUrl: string): string | null {
    const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl.trim());
    if (!match) return null;
    const ext = match[1] === "jpeg" ? "jpg" : match[1];
    const buf = Buffer.from(match[2], "base64");
    if (buf.length === 0 || buf.length > MAX_SNAPSHOT_BYTES) return null;
    const filePath = path.join(snapshotsDir, `${commentId}.${ext}`);
    fs.writeFileSync(filePath, buf);
    return filePath;
  }

  // HTTP media streaming route with full HTTP Range support for frame-accurate scrubbing.
  // Verified via per-boot cryptographic query token (returned only over authenticated RPC)
  // so native <video> and <img> tags work across local, desktop, and remote Cloudroom Connect.
  const handleMediaRequest = async (c: Parameters<Parameters<typeof room.http.route>[2]>[0], headOnly: boolean) => {
    if (!hasValidMediaToken(c.req.query("t"))) return c.text("Unauthorized", 401);
    const versionId = c.req.query("versionId");
    if (!versionId) return c.text("Missing versionId", 400);

    const row = db.prepare("SELECT * FROM versions WHERE id = ?").get(versionId) as VersionRow | undefined;
    if (!row) return c.text("Version not found", 404);

    if (/^https?:\/\//i.test(row.source_path)) {
      return c.redirect(row.source_path, 302);
    }

    const filePath = row.source_path;
    let stat: fs.Stats | null = null;
    try {
      stat = fs.statSync(filePath);
    } catch {
      stat = null;
    }

    if (!stat || !stat.isFile()) {
      // File lives on a remote/cloud host — proxy via Cloudroom signed file preview.
      if (row.host_id) {
        try {
          const baseUrl = await resolvePreviewBaseUrl(row.host_id, path.dirname(filePath));
          return c.redirect(`${baseUrl.replace(/\/$/, "")}/${encodeURIComponent(path.basename(filePath))}`, 302);
        } catch (err) {
          room.log.error(`Remote preview failed for ${filePath}: ${String(err)}`);
        }
      }
      return c.text(`Media file not found on disk: ${filePath}`, 404);
    }

    const fileSize = stat.size;
    const contentType = mimeForVideoPath(filePath);
    const rangeHeader = c.req.header("range");

    if (rangeHeader) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
      if (!m) {
        return new Response("Invalid Range", {
          status: 416,
          headers: { "Content-Range": `bytes */${fileSize}` },
        });
      }
      const start = m[1] ? Number.parseInt(m[1], 10) : Math.max(0, fileSize - Number.parseInt(m[2] || "0", 10));
      const end = m[2] ? Math.min(Number.parseInt(m[2], 10), fileSize - 1) : fileSize - 1;
      if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= fileSize) {
        return new Response("Range Not Satisfiable", {
          status: 416,
          headers: { "Content-Range": `bytes */${fileSize}` },
        });
      }
      const chunkSize = end - start + 1;
      const body = headOnly
        ? null
        : (Readable.toWeb(fs.createReadStream(filePath, { start, end })) as ReadableStream);
      return new Response(body, {
        status: 206,
        headers: {
          "Content-Range": `bytes ${start}-${end}/${fileSize}`,
          "Accept-Ranges": "bytes",
          "Content-Length": String(chunkSize),
          "Content-Type": contentType,
          "Cache-Control": "private, no-cache",
        },
      });
    }

    const body = headOnly ? null : (Readable.toWeb(fs.createReadStream(filePath)) as ReadableStream);
    return new Response(body, {
      status: 200,
      headers: {
        "Accept-Ranges": "bytes",
        "Content-Length": String(fileSize),
        "Content-Type": contentType,
        "Cache-Control": "private, no-cache",
      },
    });
  };

  room.http.route("GET", "/media", (c) => handleMediaRequest(c, false), { auth: "none" });
  room.http.route("HEAD", "/media", (c) => handleMediaRequest(c, true), { auth: "none" });

  room.http.route(
    "GET",
    "/snapshot",
    async (c) => {
      if (!hasValidMediaToken(c.req.query("t"))) return c.text("Unauthorized", 401);
      const commentId = c.req.query("commentId");
      if (!commentId) return c.text("Missing commentId", 400);
      const row = db
        .prepare("SELECT snapshot_path FROM comments WHERE id = ?")
        .get(commentId) as { snapshot_path: string | null } | undefined;
      if (!row?.snapshot_path || !fs.existsSync(row.snapshot_path)) {
        return c.text("Snapshot not found", 404);
      }
      const ext = path.extname(row.snapshot_path).toLowerCase();
      const mime = ext === ".jpg" ? "image/jpeg" : ext === ".webp" ? "image/webp" : "image/png";
      const bytes = fs.readFileSync(row.snapshot_path);
      return new Response(bytes, {
        status: 200,
        headers: {
          "Content-Type": mime,
          "Cache-Control": "private, max-age=3600",
        },
      });
    },
    { auth: "none" },
  );

  // Typed RPC endpoints for the frontend.
  room.rpc.register(rpcContract, {
    reviews_list: (input) => ({
      reviews: listReviews(input?.threadId ?? null),
    }),

    reviews_get: ({ reviewId }) => getReviewDetail(reviewId),

    reviews_submit: (input) => submitVersion(input),

    reviews_resolve_file: async (input) => {
      let fullPath = input.path;
      let hostId = input.hostId ?? null;
      if (input.sourceKind === "workspace" && !path.isAbsolute(fullPath) && input.environmentId) {
        try {
          const env = await room.sdk.environments.get({ environmentId: input.environmentId });
          if (env.path) fullPath = path.resolve(env.path, fullPath);
          if (!hostId && env.hostId) hostId = env.hostId;
        } catch {
          // Keep original path
        }
      }
      const existing = db
        .prepare("SELECT id, review_id FROM versions WHERE source_path = ? ORDER BY created_at DESC LIMIT 1")
        .get(fullPath) as { id: string; review_id: string } | undefined;
      if (existing) {
        // If opened from a thread and review had no threadId yet, link it so Send Feedback works.
        if (input.threadId) {
          db.prepare("UPDATE reviews SET thread_id = COALESCE(thread_id, ?) WHERE id = ?").run(
            input.threadId,
            existing.review_id,
          );
        }
        return { reviewId: existing.review_id, versionId: existing.id };
      }
      let title = deriveTitleFromSource(fullPath);
      if (input.threadId) {
        const collision = db
          .prepare("SELECT id FROM reviews WHERE thread_id = ? AND lower(title) = lower(?) LIMIT 1")
          .get(input.threadId, title);
        if (collision) {
          title = deriveTitleFromSource(fullPath, true);
        }
      }
      const created = await submitVersion({
        sourcePath: fullPath,
        sourceKind: "file",
        title,
        threadId: input.threadId ?? null,
        projectId: input.projectId ?? null,
        hostId,
        reuseByTitle: false,
      });
      return { reviewId: created.reviewId, versionId: created.versionId };
    },

    versions_update_meta: ({ versionId, durationSec, fps }) => {
      db.prepare(
        `UPDATE versions
         SET duration_sec = COALESCE(?, duration_sec),
             fps = COALESCE(?, fps)
         WHERE id = ?`,
      ).run(durationSec ?? null, fps ?? null, versionId);
      return { ok: true as const };
    },

    comments_add: (input) => {
      const now = new Date().toISOString();
      const commentId = `cmt_${randomUUID().slice(0, 8)}`;
      const text = input.text.trim();
      if (!text && input.drawings.length === 0) {
        throw new Error("Add a comment or drawing before saving.");
      }

      const snapshotPath = input.snapshotDataUrl
        ? saveSnapshotDataUrl(commentId, input.snapshotDataUrl)
        : null;

      db.prepare(
        `INSERT INTO comments
         (id, review_id, version_id, timestamp_sec, end_sec, text, tag, resolved, sent_to_agent, drawings_json, snapshot_path, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?)`,
      ).run(
        commentId,
        input.reviewId,
        input.versionId,
        input.timestampSec,
        input.endSec ?? null,
        text || "(visual annotation)",
        input.tag,
        JSON.stringify(input.drawings),
        snapshotPath,
        now,
        now,
      );
      db.prepare("UPDATE reviews SET updated_at = ? WHERE id = ?").run(now, input.reviewId);

      const created = db.prepare("SELECT * FROM comments WHERE id = ?").get(commentId) as CommentRow;
      room.realtime.publish(CHANGED_TOPIC, { reviewId: input.reviewId, commentId, event: "comment_added" });
      return mapCommentRow(created);
    },

    comments_update: (input) => {
      const existing = db.prepare("SELECT * FROM comments WHERE id = ?").get(input.commentId) as CommentRow | undefined;
      if (!existing) throw new Error(`Comment not found: ${input.commentId}`);
      const now = new Date().toISOString();
      db.prepare(
        `UPDATE comments
         SET text = COALESCE(?, text),
             tag = COALESCE(?, tag),
             resolved = COALESCE(?, resolved),
             updated_at = ?
         WHERE id = ?`,
      ).run(
        input.text !== undefined ? input.text : null,
        input.tag ?? null,
        input.resolved !== undefined ? (input.resolved ? 1 : 0) : null,
        now,
        input.commentId,
      );
      db.prepare("UPDATE reviews SET updated_at = ? WHERE id = ?").run(now, existing.review_id);
      const updated = db.prepare("SELECT * FROM comments WHERE id = ?").get(input.commentId) as CommentRow;
      room.realtime.publish(CHANGED_TOPIC, { reviewId: existing.review_id, event: "comment_updated" });
      return mapCommentRow(updated);
    },

    comments_delete: ({ commentId }) => {
      const existing = db.prepare("SELECT * FROM comments WHERE id = ?").get(commentId) as CommentRow | undefined;
      if (!existing) return { deleted: false };
      if (existing.snapshot_path && fs.existsSync(existing.snapshot_path)) {
        try {
          fs.unlinkSync(existing.snapshot_path);
        } catch {
          // Ignore file cleanup errors
        }
      }
      db.prepare("DELETE FROM comments WHERE id = ?").run(commentId);
      room.realtime.publish(CHANGED_TOPIC, { reviewId: existing.review_id, event: "comment_deleted" });
      return { deleted: true };
    },

    reviews_send_feedback: async (input) => {
      const rev = db.prepare("SELECT * FROM reviews WHERE id = ?").get(input.reviewId) as ReviewRow | undefined;
      if (!rev) throw new Error(`Review not found: ${input.reviewId}`);
      const ver = db.prepare("SELECT * FROM versions WHERE id = ?").get(input.versionId) as VersionRow | undefined;
      if (!ver) throw new Error(`Version not found: ${input.versionId}`);

      const comments = (
        input.includeAlreadySent
          ? db
              .prepare("SELECT * FROM comments WHERE version_id = ? AND resolved = 0 ORDER BY timestamp_sec ASC")
              .all(input.versionId)
          : db
              .prepare(
                "SELECT * FROM comments WHERE version_id = ? AND resolved = 0 AND sent_to_agent = 0 ORDER BY timestamp_sec ASC",
              )
              .all(input.versionId)
      ) as CommentRow[];

      if (comments.length === 0) {
        throw new Error("No open unsent comments on this version.");
      }

      const lines: string[] = [
        `Video review feedback for "${rev.title}" (${ver.label})`,
        `Review ID: ${rev.id} | Source: ${ver.source_path}`,
        "",
      ];

      type SendBlock =
        | { type: "text"; text: string; mentions: [] }
        | { type: "localImage"; path: string };

      const imageBlocks: SendBlock[] = [];
      let hasRule = false;

      comments.forEach((c, idx) => {
        const range = formatRange(c.timestamp_sec, c.end_sec);
        const tag = safeTag(c.tag);
        if (tag === "rule") hasRule = true;
        const tagLabel = tag === "rule" ? "[REMEMBER AS RULE]" : tag === "note" ? "[NOTE]" : "[FIX]";
        const drawings = parseDrawings(c.drawings_json);
        const hasSnap = Boolean(c.snapshot_path && fs.existsSync(c.snapshot_path));
        const visualNote = hasSnap
          ? ` (frame #${imageBlocks.length + 1} attached: ${c.snapshot_path})`
          : drawings.length > 0
            ? ` (${drawings.length} drawing annotation(s) on frame)`
            : "";

        lines.push(`${idx + 1}. [${range}] ${tagLabel} ${c.text}${visualNote}`);

        if (hasSnap && c.snapshot_path) {
          imageBlocks.push({ type: "localImage", path: c.snapshot_path });
        }
      });

      if (input.extraNote?.trim()) {
        lines.push("", `Additional note: ${input.extraNote.trim()}`);
      }

      lines.push(
        "",
        `Apply the [FIX] items, submit the revised cut with \`video_review_submit\` (passing \`reviewId: "${rev.id}"\`), and include \`::video-review{id="${rev.id}"}\` in your reply.` +
          (hasRule ? " For [REMEMBER AS RULE] items, propose saving them to permanent editing instructions after confirmation." : ""),
      );

      const promptText = lines.join("\n");
      let notifiedThread = false;

      if (rev.thread_id) {
        await room.sdk.threads.send({
          threadId: rev.thread_id,
          mode: "auto",
          input: [{ type: "text", text: promptText, mentions: [] }, ...imageBlocks],
        });
        notifiedThread = true;
      }

      const now = new Date().toISOString();
      const markStmt = db.prepare("UPDATE comments SET sent_to_agent = 1, updated_at = ? WHERE id = ?");
      for (const c of comments) {
        markStmt.run(now, c.id);
      }
      db.prepare("UPDATE reviews SET status = 'changes_requested', updated_at = ? WHERE id = ?").run(now, rev.id);
      room.realtime.publish(CHANGED_TOPIC, { reviewId: rev.id, event: "feedback_sent" });

      return {
        sentCount: comments.length,
        notifiedThread,
        promptPreview: promptText,
      };
    },

    reviews_approve: async (input) => {
      const rev = db.prepare("SELECT * FROM reviews WHERE id = ?").get(input.reviewId) as ReviewRow | undefined;
      if (!rev) throw new Error(`Review not found: ${input.reviewId}`);
      const ver = db.prepare("SELECT * FROM versions WHERE id = ?").get(input.versionId) as VersionRow | undefined;
      if (!ver) throw new Error(`Version not found: ${input.versionId}`);

      const now = new Date().toISOString();
      db.prepare("UPDATE reviews SET status = 'approved', updated_at = ? WHERE id = ?").run(now, rev.id);
      room.realtime.publish(CHANGED_TOPIC, { reviewId: rev.id, event: "approved" });

      let notifiedThread = false;
      if (input.notifyAgent && rev.thread_id) {
        const extra = input.note?.trim() ? `\n\nNote: ${input.note.trim()}` : "";
        const text = `Approved "${rev.title}" (${ver.label}) in Video Review (Review ID: ${rev.id}). Proceed to final high-res render / delivery.${extra}`;
        await room.sdk.threads.send({
          threadId: rev.thread_id,
          mode: "auto",
          input: [{ type: "text", text, mentions: [] }],
        });
        notifiedThread = true;
      }

      return { status: "approved" as const, notifiedThread };
    },

    reviews_delete: ({ reviewId }) => {
      const snaps = db
        .prepare("SELECT snapshot_path FROM comments WHERE review_id = ? AND snapshot_path IS NOT NULL")
        .all(reviewId) as { snapshot_path: string }[];
      for (const s of snaps) {
        if (fs.existsSync(s.snapshot_path)) {
          try {
            fs.unlinkSync(s.snapshot_path);
          } catch {
            // Ignore cleanup errors
          }
        }
      }
      const res = db.prepare("DELETE FROM reviews WHERE id = ?").run(reviewId);
      room.realtime.publish(CHANGED_TOPIC, { reviewId, event: "deleted" });
      return { deleted: res.changes > 0 };
    },
  });

  // Native agent tools so any agent in Cloudroom can submit edits / read feedback directly.
  room.agents.registerTool({
    name: "video_review_submit",
    description:
      "Submit a rendered video (.mp4/.mov/.webm), video URL, or live pre-render HyperFrames preview (folder path or preview URL) to the Video Review panel in Cloudroom. Returns a ::video-review{id=\"...\"} directive to print in your reply.",
    instructions:
      "When you finish an edit or have a live HyperFrames preview ready for review, call video_review_submit and print the returned directive on its own line in your reply so the user can review, draw on frames, and send feedback back to you.",
    presentation: {
      label: {
        pending: "Submitting video for review",
        completed: "Submitted video for review",
      },
    },
    parameters: {
      type: "object",
      required: ["sourcePath"],
      properties: {
        sourcePath: {
          type: "string",
          description:
            "Absolute or workspace-relative path to a video file (.mp4/.mov/.webm), a HyperFrames project folder / index.html, or an HTTP(S) preview/video URL.",
        },
        title: { type: "string", description: "Short human-readable review title." },
        sourceKind: {
          type: "string",
          enum: ["file", "url", "hyperframes"],
          description: "Optional override. Auto-detected from sourcePath when omitted.",
        },
        reviewId: {
          type: "string",
          description: "Existing review ID (e.g. rev_1234abcd) to append a new version (V2, V3...) instead of creating a new review.",
        },
        versionLabel: { type: "string", description: "Optional version label (e.g. 'V2 — tighter hook')." },
        notes: { type: "string", description: "Short summary of what changed in this cut." },
        fps: { type: "number", description: "Frame rate for frame-accurate timecode (default 30)." },
      },
    },
    async execute(rawParams, ctx) {
      const schema = z.object({
        sourcePath: z.string().min(1),
        title: z.string().optional(),
        sourceKind: sourceKindSchema.optional(),
        reviewId: z.string().optional(),
        versionLabel: z.string().optional(),
        notes: z.string().optional(),
        fps: z.number().positive().max(240).optional(),
      });
      const parsed = schema.parse(rawParams);
      const res = await submitVersion({
        ...parsed,
        threadId: ctx.threadId,
        projectId: ctx.projectId,
      });
      return JSON.stringify(res, null, 2);
    },
  });

  room.agents.registerTool({
    name: "video_review_get_feedback",
    description: "Fetch all timestamped comments, tags, and status for a Video Review item.",
    presentation: {
      label: {
        pending: "Reading video review feedback",
        completed: "Read video review feedback",
      },
    },
    parameters: {
      type: "object",
      required: ["reviewId"],
      properties: {
        reviewId: { type: "string", description: "Review ID (e.g. rev_1234abcd)." },
      },
    },
    async execute(rawParams) {
      const { reviewId } = z.object({ reviewId: z.string().min(1) }).parse(rawParams);
      const detail = await getReviewDetail(reviewId);
      return JSON.stringify(
        {
          id: detail.id,
          title: detail.title,
          status: detail.status,
          versions: detail.versions.map((v) => ({
            id: v.id,
            versionNumber: v.versionNumber,
            label: v.label,
            sourceKind: v.sourceKind,
            sourcePath: v.sourcePath,
          })),
          comments: detail.comments.map((c) => ({
            id: c.id,
            versionId: c.versionId,
            time: formatRange(c.timestampSec, c.endSec),
            timestampSec: c.timestampSec,
            endSec: c.endSec,
            tag: c.tag,
            resolved: c.resolved,
            sentToAgent: c.sentToAgent,
            text: c.text,
            drawingCount: c.drawings.length,
          })),
        },
        null,
        2,
      );
    },
  });

  // CLI subcommand: `room-cli video-review <submit|list|feedback>`
  const help = [
    "Usage:",
    "  room-cli video-review submit <path-or-url> [--title <t>] [--kind file|url|hyperframes] [--review <id>] [--label <v>] [--notes <n>] [--fps <n>] [--json]",
    "  room-cli video-review list [--json]",
    "  room-cli video-review feedback <review-id> [--json]",
  ].join("\n");

  room.cli.register({
    name: "video-review",
    summary: "Submit videos or live HyperFrames previews for in-Cloudroom review and inspect feedback",
    commands: [
      {
        name: "submit",
        summary: "Submit a video file, URL, or live HyperFrames preview for review",
        usage: "room-cli video-review submit <path-or-url> [--title <t>] [--kind file|url|hyperframes] [--review <id>] [--json]",
      },
      {
        name: "list",
        summary: "List video reviews",
        usage: "room-cli video-review list [--json]",
      },
      {
        name: "feedback",
        summary: "Show timestamped comments for a review",
        usage: "room-cli video-review feedback <review-id> [--json]",
      },
    ],
    async run(argv, ctx) {
      const asJson = argv.includes("--json");
      const filtered = argv.filter((a) => a !== "--json");
      const [sub, ...rest] = filtered;
      if (!sub || sub === "help" || sub === "--help") {
        return { exitCode: 0, stdout: help };
      }

      if (sub === "list") {
        const items = listReviews(null);
        if (asJson) return { exitCode: 0, stdout: JSON.stringify(items, null, 2) };
        if (items.length === 0) return { exitCode: 0, stdout: "No video reviews yet." };
        const text = items
          .map((r) => `${r.id}  [V${r.latestVersionNumber}] [${r.status}] (${r.openCommentCount} open)  ${r.title}`)
          .join("\n");
        return { exitCode: 0, stdout: text };
      }

      if (sub === "submit") {
        let sourcePath = "";
        let title: string | undefined;
        let sourceKind: SourceKind | undefined;
        let reviewId: string | undefined;
        let versionLabel: string | undefined;
        let notes: string | undefined;
        let fps: number | undefined;

        for (let i = 0; i < rest.length; i++) {
          const arg = rest[i];
          if (arg === "--title" && rest[i + 1]) title = rest[++i];
          else if (arg === "--kind" && rest[i + 1]) sourceKind = sourceKindSchema.parse(rest[++i]);
          else if (arg === "--review" && rest[i + 1]) reviewId = rest[++i];
          else if (arg === "--label" && rest[i + 1]) versionLabel = rest[++i];
          else if (arg === "--notes" && rest[i + 1]) notes = rest[++i];
          else if (arg === "--fps" && rest[i + 1]) fps = Number(rest[++i]);
          else if (!arg.startsWith("-") && !sourcePath) sourcePath = arg;
        }
        if (!sourcePath) return { exitCode: 1, stderr: help };
        if (!/^https?:\/\//i.test(sourcePath) && !path.isAbsolute(sourcePath) && ctx.cwd) {
          sourcePath = path.resolve(ctx.cwd, sourcePath);
        }
        const res = await submitVersion({
          sourcePath,
          title,
          sourceKind,
          reviewId,
          versionLabel,
          notes,
          fps,
          threadId: ctx.threadId ?? null,
          projectId: ctx.projectId ?? null,
        });
        return {
          exitCode: 0,
          stdout: asJson ? JSON.stringify(res, null, 2) : `${res.reviewId} (V${res.versionNumber})\n${res.directive}`,
        };
      }

      if (sub === "feedback" && rest[0]) {
        const detail = await getReviewDetail(rest[0]);
        if (asJson) return { exitCode: 0, stdout: JSON.stringify(detail, null, 2) };
        if (detail.comments.length === 0) return { exitCode: 0, stdout: "No comments yet." };
        const text = detail.comments
          .map((c) => `[${formatRange(c.timestampSec, c.endSec)}] [${c.tag}] ${c.resolved ? "(resolved) " : ""}${c.text}`)
          .join("\n");
        return { exitCode: 0, stdout: text };
      }

      return { exitCode: 1, stderr: help };
    },
  });

  room.onDispose(() => {
    previewCache.clear();
    room.log.info("disposed video-review-panel");
  });
}
