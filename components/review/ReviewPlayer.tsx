import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { useRealtime, useRpc } from "@cloudroom-dev/plugin-sdk/app";
import { toast } from "sonner";
import type {
  CommentTag,
  DrawingStroke,
  ReviewComment,
  ReviewDetail,
  ReviewVersion,
  rpcContract,
} from "../../server";
import { formatRange, formatShortTime, formatTimecode } from "../../shared/types";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import {
  ANNOTATION_COLORS,
  captureAnnotatedVideoFrame,
  renderStrokes,
  type DrawTool,
} from "./drawing";

interface ReviewPlayerProps {
  reviewId: string;
  onBack?: () => void;
  compact?: boolean;
}

interface BoxRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

function computeFittedVideoRect(containerW: number, containerH: number, videoW: number, videoH: number): BoxRect {
  if (containerW <= 0 || containerH <= 0) return { left: 0, top: 0, width: 0, height: 0 };
  if (videoW <= 0 || videoH <= 0) {
    return { left: 0, top: 0, width: containerW, height: containerH };
  }
  const containerRatio = containerW / containerH;
  const videoRatio = videoW / videoH;
  if (videoRatio > containerRatio) {
    const w = containerW;
    const h = containerW / videoRatio;
    return { left: 0, top: (containerH - h) / 2, width: w, height: h };
  }
  const h = containerH;
  const w = containerH * videoRatio;
  return { left: (containerW - w) / 2, top: 0, width: w, height: h };
}

function parseManualTimecode(raw: string): number | null {
  const s = raw.trim();
  if (!s) return null;
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s);
  const parts = s.split(":").map((p) => Number(p));
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return null;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return null;
}

const SPEEDS = [0.5, 1, 1.5, 2] as const;

export function ReviewPlayer({ reviewId, onBack }: ReviewPlayerProps) {
  const rpc = useRpc<typeof rpcContract>();

  const [review, setReview] = useState<ReviewDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [selectedVersionId, setSelectedVersionId] = useState<string | null>(null);
  const [compareVersionId, setCompareVersionId] = useState<string | null>(null);
  const [compareSplit, setCompareSplit] = useState(50);

  // Playback state
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const compareVideoRef = useRef<HTMLVideoElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const commentInputRef = useRef<HTMLInputElement | null>(null);
  const timelineRef = useRef<HTMLDivElement | null>(null);

  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [speedIdx, setSpeedIdx] = useState(1);
  const [muted, setMuted] = useState(false);
  const [loopRange, setLoopRange] = useState<{ start: number; end: number } | null>(null);
  const [videoRect, setVideoRect] = useState<BoxRect>({ left: 0, top: 0, width: 0, height: 0 });
  const [hoverTime, setHoverTime] = useState<{ sec: number; pct: number } | null>(null);

  // Comment & drawing state
  const [tool, setTool] = useState<DrawTool>("cursor");
  const [color, setColor] = useState<string>(ANNOTATION_COLORS[0].value);
  const [draftStrokes, setDraftStrokes] = useState<DrawingStroke[]>([]);
  const [activeStroke, setActiveStroke] = useState<DrawingStroke | null>(null);
  const [draftText, setDraftText] = useState("");
  const [draftTag, setDraftTag] = useState<CommentTag>("fix");
  const [lockedTime, setLockedTime] = useState<number | null>(null);
  const [rangeEnd, setRangeEnd] = useState<number | null>(null);
  const [manualTimeInput, setManualTimeInput] = useState("0:00.0");
  const [selectedCommentId, setSelectedCommentId] = useState<string | null>(null);
  const [showResolved, setShowResolved] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [hyperframesDrawMode, setHyperframesDrawMode] = useState(false);

  const loadReview = useCallback(async () => {
    try {
      const detail = await rpc.call("reviews_get", { reviewId });
      setReview(detail);
      setError(null);
      setSelectedVersionId((prev) => {
        if (prev && detail.versions.some((v) => v.id === prev)) return prev;
        return detail.versions[detail.versions.length - 1]?.id ?? null;
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [rpc, reviewId]);

  useEffect(() => {
    setLoading(true);
    void loadReview();
  }, [loadReview]);

  useRealtime("reviews-changed", (payload) => {
    const p = payload as { reviewId?: string } | null;
    if (!p?.reviewId || p.reviewId === reviewId) {
      void loadReview();
    }
  });

  const activeVersion: ReviewVersion | null = useMemo(() => {
    if (!review || review.versions.length === 0) return null;
    return review.versions.find((v) => v.id === selectedVersionId) ?? review.versions[review.versions.length - 1];
  }, [review, selectedVersionId]);

  const compareVersion: ReviewVersion | null = useMemo(() => {
    if (!review || !compareVersionId) return null;
    return review.versions.find((v) => v.id === compareVersionId) ?? null;
  }, [review, compareVersionId]);

  const isHyperframes = activeVersion?.sourceKind === "hyperframes";
  const fps = activeVersion?.fps ?? 30;

  const versionComments = useMemo(() => {
    if (!review || !activeVersion) return [];
    return review.comments.filter((c) => c.versionId === activeVersion.id);
  }, [review, activeVersion]);

  const visibleComments = useMemo(
    () => (showResolved ? versionComments : versionComments.filter((c) => !c.resolved)),
    [versionComments, showResolved],
  );

  const unsentOpenCount = useMemo(
    () => versionComments.filter((c) => !c.resolved && !c.sentToAgent).length,
    [versionComments],
  );

  const selectedComment = useMemo(
    () => versionComments.find((c) => c.id === selectedCommentId) ?? null,
    [versionComments, selectedCommentId],
  );

  // Compute exact rendered video frame box inside the stage so canvas drawings align pixel-perfectly.
  const updateVideoRect = useCallback(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const cr = stage.getBoundingClientRect();
    const vid = videoRef.current;
    if (isHyperframes || !vid || vid.videoWidth === 0) {
      setVideoRect({ left: 0, top: 0, width: cr.width, height: cr.height });
      return;
    }
    setVideoRect(computeFittedVideoRect(cr.width, cr.height, vid.videoWidth, vid.videoHeight));
  }, [isHyperframes]);

  useEffect(() => {
    updateVideoRect();
    const stage = stageRef.current;
    if (!stage || typeof ResizeObserver === "undefined") return;
    const obs = new ResizeObserver(() => updateVideoRect());
    obs.observe(stage);
    return () => obs.disconnect();
  }, [updateVideoRect, activeVersion?.id, compareVersion?.id]);

  // Strokes visible on canvas: active draft strokes, OR selected comment's strokes when near its timestamp.
  const displayedStrokes = useMemo(() => {
    if (draftStrokes.length > 0 || activeStroke) {
      return activeStroke ? [...draftStrokes, activeStroke] : draftStrokes;
    }
    if (selectedComment && selectedComment.drawings.length > 0) {
      const withinPoint = Math.abs(currentTime - selectedComment.timestampSec) <= 0.4;
      const withinRange =
        selectedComment.endSec !== null &&
        currentTime >= selectedComment.timestampSec - 0.15 &&
        currentTime <= selectedComment.endSec + 0.15;
      if (isHyperframes || withinPoint || withinRange) {
        return selectedComment.drawings;
      }
    }
    return [];
  }, [draftStrokes, activeStroke, selectedComment, currentTime, isHyperframes]);

  // Repaint drawing overlay canvas whenever strokes or video box size change.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(videoRect.width));
    const h = Math.max(1, Math.round(videoRect.height));
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.save();
    ctx.scale(dpr, dpr);
    renderStrokes(ctx, displayedStrokes, w, h);
    ctx.restore();
  }, [displayedStrokes, videoRect]);

  const pauseVideo = useCallback(() => {
    const vid = videoRef.current;
    if (vid && !vid.paused) vid.pause();
    const cmp = compareVideoRef.current;
    if (cmp && !cmp.paused) cmp.pause();
    setPlaying(false);
  }, []);

  const togglePlay = useCallback(() => {
    if (isHyperframes) return;
    const vid = videoRef.current;
    if (!vid) return;
    if (vid.paused) {
      setLockedTime(null);
      setRangeEnd(null);
      void vid.play();
      if (compareVideoRef.current) {
        compareVideoRef.current.currentTime = vid.currentTime;
        void compareVideoRef.current.play();
      }
    } else {
      pauseVideo();
    }
  }, [isHyperframes, pauseVideo]);

  const seekTo = useCallback(
    (sec: number) => {
      const clamped = Math.max(0, duration > 0 ? Math.min(duration, sec) : sec);
      setCurrentTime(clamped);
      setManualTimeInput(formatShortTime(clamped));
      const vid = videoRef.current;
      if (vid) vid.currentTime = clamped;
      const cmp = compareVideoRef.current;
      if (cmp) cmp.currentTime = clamped;
    },
    [duration],
  );

  const stepFrames = useCallback(
    (deltaFrames: number) => {
      pauseVideo();
      const base = videoRef.current?.currentTime ?? currentTime;
      seekTo(base + deltaFrames / fps);
    },
    [pauseVideo, currentTime, seekTo, fps],
  );

  // Sync compare video rate & mute
  useEffect(() => {
    const rate = SPEEDS[speedIdx];
    if (videoRef.current) videoRef.current.playbackRate = rate;
    if (compareVideoRef.current) compareVideoRef.current.playbackRate = rate;
  }, [speedIdx, activeVersion?.id, compareVersion?.id]);

  // Smooth RAF playhead tracking while playing + range loop handling
  useEffect(() => {
    if (!playing) return;
    let rafId = 0;
    const tick = () => {
      const vid = videoRef.current;
      if (vid) {
        let t = vid.currentTime;
        if (loopRange && t >= loopRange.end) {
          vid.currentTime = loopRange.start;
          if (compareVideoRef.current) compareVideoRef.current.currentTime = loopRange.start;
          t = loopRange.start;
        }
        setCurrentTime(t);
      }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [playing, loopRange]);

  // Frame.io-inspired keyboard shortcuts (ignored when typing in inputs)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isEditable =
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable);

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z" && !isEditable) {
        if (draftStrokes.length > 0) {
          e.preventDefault();
          setDraftStrokes((prev) => prev.slice(0, -1));
        }
        return;
      }

      if (isEditable) {
        if (e.key === "Escape") {
          target.blur();
        }
        return;
      }

      if (e.key === " " || e.key.toLowerCase() === "k") {
        e.preventDefault();
        togglePlay();
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        stepFrames(e.shiftKey ? -10 : -1);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        stepFrames(e.shiftKey ? 10 : 1);
      } else if (e.key.toLowerCase() === "j") {
        e.preventDefault();
        pauseVideo();
        seekTo((videoRef.current?.currentTime ?? currentTime) - 1);
      } else if (e.key.toLowerCase() === "l") {
        e.preventDefault();
        pauseVideo();
        seekTo((videoRef.current?.currentTime ?? currentTime) + 1);
      } else if (e.key.toLowerCase() === "c") {
        e.preventDefault();
        pauseVideo();
        setLockedTime(videoRef.current?.currentTime ?? currentTime);
        commentInputRef.current?.focus();
      } else if (e.key.toLowerCase() === "p") {
        e.preventDefault();
        pauseVideo();
        setTool((prev) => (prev === "cursor" ? "circle" : "cursor"));
        if (isHyperframes) setHyperframesDrawMode((v) => !v);
      } else if (e.key.toLowerCase() === "i") {
        e.preventDefault();
        const t = videoRef.current?.currentTime ?? currentTime;
        setLockedTime(t);
        if (rangeEnd !== null && rangeEnd < t) setRangeEnd(null);
      } else if (e.key.toLowerCase() === "o") {
        e.preventDefault();
        const t = videoRef.current?.currentTime ?? currentTime;
        const start = lockedTime ?? currentTime;
        if (t > start) {
          setLockedTime(start);
          setRangeEnd(t);
        } else {
          setLockedTime(t);
          setRangeEnd(start);
        }
      } else if (e.key === "Escape") {
        setTool("cursor");
        setHyperframesDrawMode(false);
        setRangeEnd(null);
        setLoopRange(null);
        setSelectedCommentId(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    togglePlay,
    stepFrames,
    pauseVideo,
    seekTo,
    currentTime,
    lockedTime,
    rangeEnd,
    draftStrokes.length,
    isHyperframes,
  ]);

  // Canvas pointer drawing handlers (auto-pauses and locks exact timestamp!)
  const getNormalizedPoint = (e: ReactPointerEvent<HTMLCanvasElement>): [number, number] => {
    const rect = e.currentTarget.getBoundingClientRect();
    const nx = rect.width > 0 ? Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)) : 0;
    const ny = rect.height > 0 ? Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height)) : 0;
    return [Number(nx.toFixed(4)), Number(ny.toFixed(4))];
  };

  const handleCanvasPointerDown = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    if (tool === "cursor") {
      togglePlay();
      return;
    }
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    pauseVideo();
    const t = videoRef.current?.currentTime ?? currentTime;
    if (lockedTime === null) setLockedTime(t);
    setSelectedCommentId(null);
    const pt = getNormalizedPoint(e);
    setActiveStroke({
      type: tool,
      color,
      width: 3.5,
      points: [pt],
    });
  };

  const handleCanvasPointerMove = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!activeStroke) return;
    const pt = getNormalizedPoint(e);
    setActiveStroke((prev) => {
      if (!prev) return null;
      if (prev.type === "freehand") {
        return { ...prev, points: [...prev.points, pt] };
      }
      return { ...prev, points: [prev.points[0], pt] };
    });
  };

  const handleCanvasPointerUp = () => {
    if (!activeStroke) return;
    setDraftStrokes((prev) => [...prev, activeStroke]);
    setActiveStroke(null);
    // Focus comment input immediately after drawing so typing is effortless.
    setTimeout(() => commentInputRef.current?.focus(), 0);
  };

  // Timeline scrubbing
  const seekFromTimelinePointer = (clientX: number) => {
    const el = timelineRef.current;
    if (!el || duration <= 0) return;
    const r = el.getBoundingClientRect();
    const pct = Math.max(0, Math.min(1, (clientX - r.left) / r.width));
    seekTo(pct * duration);
  };

  const handleTimelinePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    setLoopRange(null);
    seekFromTimelinePointer(e.clientX);
  };

  const handleTimelinePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const el = timelineRef.current;
    if (!el || duration <= 0) return;
    const r = el.getBoundingClientRect();
    const pct = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
    setHoverTime({ sec: pct * duration, pct: pct * 100 });
    if (e.buttons === 1) {
      seekTo(pct * duration);
    }
  };

  const effectiveTimestamp = isHyperframes
    ? parseManualTimecode(manualTimeInput) ?? currentTime
    : lockedTime ?? currentTime;

  const handleCommentFocus = () => {
    pauseVideo();
    if (!isHyperframes && lockedTime === null) {
      setLockedTime(videoRef.current?.currentTime ?? currentTime);
    }
  };

  const handleAddComment = async (e: FormEvent) => {
    e.preventDefault();
    if (!review || !activeVersion || busyAction) return;
    const trimmed = draftText.trim();
    if (!trimmed && draftStrokes.length === 0) return;

    setBusyAction("comment");
    try {
      const snapshotDataUrl =
        !isHyperframes && (draftStrokes.length > 0 || trimmed.length > 0)
          ? captureAnnotatedVideoFrame(videoRef.current, draftStrokes)
          : null;

      const created = await rpc.call("comments_add", {
        reviewId: review.id,
        versionId: activeVersion.id,
        timestampSec: effectiveTimestamp,
        endSec: rangeEnd !== null && rangeEnd > effectiveTimestamp + 0.05 ? rangeEnd : null,
        text: trimmed,
        tag: draftTag,
        drawings: draftStrokes,
        snapshotDataUrl,
      });

      setDraftText("");
      setDraftStrokes([]);
      setLockedTime(null);
      setRangeEnd(null);
      setTool("cursor");
      setHyperframesDrawMode(false);
      setSelectedCommentId(created.id);
      await loadReview();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to save comment");
    } finally {
      setBusyAction(null);
    }
  };

  const handleSelectComment = (c: ReviewComment) => {
    setSelectedCommentId(c.id);
    setDraftStrokes([]);
    setLockedTime(null);
    if (!isHyperframes) {
      seekTo(c.timestampSec);
      if (c.endSec !== null && c.endSec > c.timestampSec + 0.1) {
        setLoopRange({ start: c.timestampSec, end: c.endSec });
      } else {
        pauseVideo();
        setLoopRange(null);
      }
    } else {
      setManualTimeInput(formatShortTime(c.timestampSec));
      setCurrentTime(c.timestampSec);
    }
  };

  const handleToggleResolved = async (c: ReviewComment) => {
    try {
      await rpc.call("comments_update", { commentId: c.id, resolved: !c.resolved });
      await loadReview();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to update comment");
    }
  };

  const handleDeleteComment = async (c: ReviewComment) => {
    try {
      await rpc.call("comments_delete", { commentId: c.id });
      if (selectedCommentId === c.id) setSelectedCommentId(null);
      await loadReview();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to delete comment");
    }
  };

  const handleSendFeedback = async () => {
    if (!review || !activeVersion || busyAction) return;
    setBusyAction("send");
    try {
      const res = await rpc.call("reviews_send_feedback", {
        reviewId: review.id,
        versionId: activeVersion.id,
      });
      if (res.notifiedThread) {
        toast.success(`Sent ${res.sentCount} comment${res.sentCount === 1 ? "" : "s"} to the agent`);
      } else {
        await navigator.clipboard?.writeText(res.promptPreview).catch(() => {});
        toast.success(`Copied ${res.sentCount} comment${res.sentCount === 1 ? "" : "s"} (no linked thread)`);
      }
      await loadReview();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to send feedback");
    } finally {
      setBusyAction(null);
    }
  };

  const handleApprove = async () => {
    if (!review || !activeVersion || busyAction) return;
    setBusyAction("approve");
    try {
      const res = await rpc.call("reviews_approve", {
        reviewId: review.id,
        versionId: activeVersion.id,
        notifyAgent: true,
      });
      toast.success(
        res.notifiedThread
          ? `Approved ${activeVersion.label} — notified agent`
          : `Approved ${activeVersion.label}`,
      );
      await loadReview();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to approve");
    } finally {
      setBusyAction(null);
    }
  };

  if (loading) {
    return (
      <div className="flex h-full items-center justify-center bg-[#0c0d10] text-xs text-zinc-400">
        Loading review…
      </div>
    );
  }

  if (error || !review || !activeVersion) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 bg-[#0c0d10] p-6 text-center">
        <p className="text-sm text-red-400">{error ?? "Review not found."}</p>
        {onBack ? (
          <Button variant="outline" size="sm" onClick={onBack}>
            Back
          </Button>
        ) : null}
      </div>
    );
  }

  const progressPct = duration > 0 ? Math.min(100, (currentTime / duration) * 100) : 0;
  const statusStyles =
    review.status === "approved"
      ? "bg-emerald-500/15 text-emerald-400 border-emerald-500/30"
      : review.status === "changes_requested"
        ? "bg-amber-500/15 text-amber-300 border-amber-500/30"
        : "bg-zinc-800 text-zinc-300 border-zinc-700";

  return (
    <div className="flex h-full min-h-0 w-full flex-col bg-[#0c0d10] text-zinc-100 select-none">
      {/* Slim Top Bar */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-white/10 bg-[#111318] px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          {onBack ? (
            <button
              type="button"
              onClick={onBack}
              className="rounded-md p-1 text-zinc-400 hover:bg-white/10 hover:text-white"
              title="All reviews"
            >
              <Icon name="ArrowLeft" className="size-4" />
            </button>
          ) : null}
          <span className="truncate text-xs font-medium text-zinc-100" title={review.title}>
            {review.title}
          </span>
          <span className={cn("shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-medium", statusStyles)}>
            {review.status === "approved"
              ? "Approved"
              : review.status === "changes_requested"
                ? "Revising"
                : "In Review"}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {/* Version Pills */}
          <div className="flex items-center rounded-md border border-white/10 bg-black/40 p-0.5">
            {review.versions.map((v) => {
              const active = v.id === activeVersion.id;
              return (
                <button
                  key={v.id}
                  type="button"
                  onClick={() => {
                    setSelectedVersionId(v.id);
                    if (compareVersionId === v.id) setCompareVersionId(null);
                    setDraftStrokes([]);
                    setSelectedCommentId(null);
                  }}
                  className={cn(
                    "rounded px-1.5 py-0.5 text-[11px] font-medium transition",
                    active ? "bg-white/15 text-white" : "text-zinc-400 hover:text-zinc-200",
                  )}
                  title={v.notes ?? v.label}
                >
                  V{v.versionNumber}
                </button>
              );
            })}
            {review.versions.length >= 2 && !isHyperframes ? (
              <button
                type="button"
                onClick={() => {
                  if (compareVersionId) {
                    setCompareVersionId(null);
                  } else {
                    const other =
                      review.versions.find((v) => v.id !== activeVersion.id && v.sourceKind !== "hyperframes") ??
                      review.versions[0];
                    setCompareVersionId(other.id);
                  }
                }}
                className={cn(
                  "ml-0.5 flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] transition",
                  compareVersionId ? "bg-sky-500/25 text-sky-300" : "text-zinc-400 hover:text-zinc-200",
                )}
                title="Compare versions"
              >
                <Icon name="Columns2" className="size-3" />
              </button>
            ) : null}
          </div>

          <Button
            size="sm"
            variant="outline"
            disabled={busyAction !== null || unsentOpenCount === 0}
            onClick={() => void handleSendFeedback()}
            className="h-7 border-white/15 bg-white/5 px-2.5 text-[11px] text-zinc-100 hover:bg-white/15 disabled:opacity-40"
          >
            <Icon name="Send" className="mr-1 size-3" />
            Send{unsentOpenCount > 0 ? ` (${unsentOpenCount})` : ""}
          </Button>
          <Button
            size="sm"
            disabled={busyAction !== null}
            onClick={() => void handleApprove()}
            className="h-7 bg-emerald-600 px-2.5 text-[11px] text-white hover:bg-emerald-500"
          >
            <Icon name="CheckCircle" className="mr-1 size-3" />
            Approve
          </Button>
        </div>
      </div>

      {/* Main Theater Stage */}
      <div
        ref={stageRef}
        className="relative flex min-h-[220px] flex-1 items-center justify-center overflow-hidden bg-black"
      >
        {isHyperframes ? (
          <iframe
            key={activeVersion.id}
            src={activeVersion.mediaUrl}
            title={review.title}
            className="h-full w-full border-0 bg-black"
            allow="autoplay; fullscreen"
          />
        ) : (
          <>
            <video
              key={activeVersion.id}
              ref={videoRef}
              src={activeVersion.mediaUrl}
              playsInline
              muted={muted}
              crossOrigin="anonymous"
              className="h-full w-full object-contain"
              onLoadedMetadata={(e) => {
                const v = e.currentTarget;
                setDuration(v.duration || 0);
                updateVideoRect();
                if (v.duration && (!activeVersion.durationSec || Math.abs(activeVersion.durationSec - v.duration) > 0.5)) {
                  void rpc.call("versions_update_meta", {
                    versionId: activeVersion.id,
                    durationSec: v.duration,
                  });
                }
              }}
              onPlay={() => setPlaying(true)}
              onPause={() => setPlaying(false)}
              onTimeUpdate={(e) => {
                if (!playing) setCurrentTime(e.currentTarget.currentTime);
              }}
            />

            {/* Split-screen wipe compare overlay */}
            {compareVersion ? (
              <div
                className="pointer-events-none absolute inset-0 overflow-hidden"
                style={{ clipPath: `inset(0 ${100 - compareSplit}% 0 0)` }}
              >
                <video
                  key={compareVersion.id}
                  ref={compareVideoRef}
                  src={compareVersion.mediaUrl}
                  playsInline
                  muted
                  crossOrigin="anonymous"
                  className="h-full w-full object-contain"
                />
                <span className="absolute left-3 top-3 rounded bg-black/75 px-1.5 py-0.5 text-[10px] font-medium text-sky-300">
                  V{compareVersion.versionNumber}
                </span>
              </div>
            ) : null}

            {compareVersion ? (
              <>
                <span className="pointer-events-none absolute right-3 top-3 rounded bg-black/75 px-1.5 py-0.5 text-[10px] font-medium text-zinc-200">
                  V{activeVersion.versionNumber}
                </span>
                <div
                  className="absolute inset-y-0 z-20 w-0.5 cursor-ew-resize bg-sky-400/90"
                  style={{ left: `${compareSplit}%` }}
                  onPointerDown={(e) => {
                    e.stopPropagation();
                    e.currentTarget.setPointerCapture(e.pointerId);
                  }}
                  onPointerMove={(e) => {
                    if (e.buttons !== 1 || !stageRef.current) return;
                    const r = stageRef.current.getBoundingClientRect();
                    setCompareSplit(Math.max(5, Math.min(95, ((e.clientX - r.left) / r.width) * 100)));
                  }}
                >
                  <div className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full border border-sky-300 bg-[#111318] px-1.5 py-0.5 text-[10px] text-sky-300 shadow">
                    ⇆
                  </div>
                </div>
              </>
            ) : null}
          </>
        )}

        {/* Pixel-aligned Transparent Annotation Canvas */}
        <canvas
          ref={canvasRef}
          style={{
            left: videoRect.left,
            top: videoRect.top,
            width: videoRect.width,
            height: videoRect.height,
            pointerEvents: isHyperframes && !hyperframesDrawMode && tool === "cursor" ? "none" : "auto",
          }}
          className={cn(
            "absolute z-10 touch-none",
            tool === "cursor" ? "cursor-pointer" : "cursor-crosshair",
          )}
          onPointerDown={handleCanvasPointerDown}
          onPointerMove={handleCanvasPointerMove}
          onPointerUp={handleCanvasPointerUp}
        />

        {/* Minimal Floating Drawing Pill */}
        <div className="absolute bottom-3 left-1/2 z-30 flex -translate-x-1/2 items-center gap-1 rounded-full border border-white/15 bg-[#12141a]/90 px-2 py-1 shadow-xl backdrop-blur">
          {(
            [
              { id: "cursor", label: "Play / Select", icon: "Cursor" },
              { id: "circle", label: "Circle (P)", icon: "Circle" },
              { id: "arrow", label: "Arrow", icon: "ArrowUpRight" },
              { id: "freehand", label: "Draw", icon: "Edit" },
              { id: "rect", label: "Box", icon: "Square" },
            ] as const
          ).map((item) => {
            const active = tool === item.id;
            return (
              <button
                key={item.id}
                type="button"
                title={item.label}
                onClick={() => {
                  setTool(item.id);
                  if (item.id !== "cursor") {
                    pauseVideo();
                    if (isHyperframes) setHyperframesDrawMode(true);
                  } else if (isHyperframes) {
                    setHyperframesDrawMode(false);
                  }
                }}
                className={cn(
                  "rounded-full p-1.5 text-xs transition",
                  active ? "bg-white text-black" : "text-zinc-300 hover:bg-white/10 hover:text-white",
                )}
              >
                <Icon name={item.icon} className="size-3.5" />
              </button>
            );
          })}

          {tool !== "cursor" || draftStrokes.length > 0 ? (
            <>
              <div className="mx-1 h-4 w-px bg-white/15" />
              {ANNOTATION_COLORS.map((c) => (
                <button
                  key={c.value}
                  type="button"
                  title={c.name}
                  onClick={() => setColor(c.value)}
                  className={cn(
                    "size-4 rounded-full border transition",
                    color === c.value ? "scale-110 border-white" : "border-transparent opacity-75 hover:opacity-100",
                  )}
                  style={{ backgroundColor: c.value }}
                />
              ))}
            </>
          ) : null}

          {draftStrokes.length > 0 ? (
            <>
              <div className="mx-1 h-4 w-px bg-white/15" />
              <button
                type="button"
                title="Undo stroke (Cmd+Z)"
                onClick={() => setDraftStrokes((prev) => prev.slice(0, -1))}
                className="rounded-full p-1 text-zinc-300 hover:bg-white/10 hover:text-white"
              >
                <Icon name="RotateCcw" className="size-3.5" />
              </button>
              <button
                type="button"
                title="Clear drawings"
                onClick={() => setDraftStrokes([])}
                className="rounded-full px-1.5 py-0.5 text-[10px] text-zinc-400 hover:bg-white/10 hover:text-white"
              >
                Clear
              </button>
            </>
          ) : null}
        </div>
      </div>

      {/* Frame.io-Style Timeline & Transport Controls */}
      {!isHyperframes ? (
        <div className="shrink-0 border-t border-white/10 bg-[#111318] px-3 pb-2 pt-2.5">
          {/* Interactive Scrubber with Comment Pins & Range Highlights */}
          <div
            ref={timelineRef}
            className="group relative flex h-6 cursor-pointer items-center"
            onPointerDown={handleTimelinePointerDown}
            onPointerMove={handleTimelinePointerMove}
            onPointerLeave={() => setHoverTime(null)}
          >
            {/* Track */}
            <div className="relative h-1.5 w-full rounded-full bg-white/15 transition-all group-hover:h-2">
              {/* Active range highlight (draft I/O) */}
              {duration > 0 && lockedTime !== null && rangeEnd !== null && rangeEnd > lockedTime ? (
                <div
                  className="absolute inset-y-0 rounded-full bg-amber-400/40"
                  style={{
                    left: `${(lockedTime / duration) * 100}%`,
                    width: `${((rangeEnd - lockedTime) / duration) * 100}%`,
                  }}
                />
              ) : null}

              {/* Progress fill */}
              <div
                className="h-full rounded-full bg-indigo-500"
                style={{ width: `${progressPct}%` }}
              />

              {/* Comment range bars & pins */}
              {duration > 0
                ? visibleComments.map((c) => {
                    const leftPct = Math.min(100, (c.timestampSec / duration) * 100);
                    const isSelected = c.id === selectedCommentId;
                    const pinColor =
                      c.tag === "rule"
                        ? "bg-violet-400"
                        : c.drawings.length > 0
                          ? "bg-amber-400"
                          : "bg-sky-400";
                    return (
                      <div key={c.id}>
                        {c.endSec !== null && c.endSec > c.timestampSec ? (
                          <div
                            className="pointer-events-none absolute inset-y-0 rounded-full bg-sky-400/30"
                            style={{
                              left: `${leftPct}%`,
                              width: `${Math.min(100 - leftPct, ((c.endSec - c.timestampSec) / duration) * 100)}%`,
                            }}
                          />
                        ) : null}
                        <button
                          type="button"
                          title={`${formatRange(c.timestampSec, c.endSec)} — ${c.text}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            handleSelectComment(c);
                          }}
                          style={{ left: `${leftPct}%` }}
                          className={cn(
                            "absolute top-1/2 z-10 -translate-x-1/2 -translate-y-1/2 rounded-full border border-black transition",
                            pinColor,
                            isSelected ? "size-3.5 ring-2 ring-white" : "size-2.5 hover:scale-125",
                          )}
                        />
                      </div>
                    );
                  })
                : null}
            </div>

            {/* Playhead */}
            <div
              className="pointer-events-none absolute top-1/2 z-20 h-4 w-0.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white shadow"
              style={{ left: `${progressPct}%` }}
            />

            {/* Hover timecode tooltip */}
            {hoverTime ? (
              <div
                className="pointer-events-none absolute -top-6 z-30 -translate-x-1/2 rounded bg-zinc-900 px-1.5 py-0.5 font-mono text-[10px] text-zinc-200 shadow"
                style={{ left: `${hoverTime.pct}%` }}
              >
                {formatTimecode(hoverTime.sec, fps)}
              </div>
            ) : null}
          </div>

          {/* Transport Row */}
          <div className="mt-1 flex items-center justify-between gap-2 text-xs text-zinc-400">
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={togglePlay}
                className="rounded p-1 text-zinc-200 hover:bg-white/10"
                title="Play / Pause (Space)"
              >
                <Icon name={playing ? "Pause" : "Play"} className="size-3.5" />
              </button>
              <button
                type="button"
                onClick={() => stepFrames(-1)}
                className="rounded px-1.5 py-0.5 font-mono text-[10px] hover:bg-white/10 hover:text-white"
                title="Previous frame (←)"
              >
                -1f
              </button>
              <button
                type="button"
                onClick={() => stepFrames(1)}
                className="rounded px-1.5 py-0.5 font-mono text-[10px] hover:bg-white/10 hover:text-white"
                title="Next frame (→)"
              >
                +1f
              </button>
              <span className="ml-1.5 font-mono text-[11px] text-zinc-200">
                {formatTimecode(currentTime, fps)}
                <span className="text-zinc-500"> / {formatTimecode(duration, fps)}</span>
              </span>
            </div>

            <div className="flex items-center gap-1.5">
              {loopRange ? (
                <button
                  type="button"
                  onClick={() => setLoopRange(null)}
                  className="flex items-center gap-1 rounded bg-sky-500/20 px-1.5 py-0.5 text-[10px] text-sky-300"
                  title="Clear range loop (Esc)"
                >
                  <Icon name="Repeat" className="size-3" />
                  Loop
                </button>
              ) : null}
              <button
                type="button"
                onClick={() => setSpeedIdx((i) => (i + 1) % SPEEDS.length)}
                className="rounded px-1.5 py-0.5 font-mono text-[10px] hover:bg-white/10 hover:text-white"
                title="Playback speed"
              >
                {SPEEDS[speedIdx]}x
              </button>
              <button
                type="button"
                onClick={() => setMuted((m) => !m)}
                className="rounded px-1.5 py-0.5 text-[10px] hover:bg-white/10 hover:text-white"
                title={muted ? "Unmute" : "Mute"}
              >
                {muted ? "Muted" : "Sound"}
              </button>
            </div>
          </div>
        </div>
      ) : (
        <div className="flex shrink-0 items-center justify-between border-t border-white/10 bg-[#111318] px-3 py-1.5 text-[11px] text-zinc-400">
          <span>Live HyperFrames preview — no render needed</span>
          <button
            type="button"
            onClick={() => {
              const next = !hyperframesDrawMode;
              setHyperframesDrawMode(next);
              setTool(next ? "circle" : "cursor");
            }}
            className={cn(
              "rounded px-2 py-0.5 text-[11px] font-medium",
              hyperframesDrawMode ? "bg-amber-500/20 text-amber-300" : "bg-white/5 text-zinc-300 hover:bg-white/10",
            )}
          >
            {hyperframesDrawMode ? "Drawing on overlay (Esc to interact)" : "Draw on frame"}
          </button>
        </div>
      )}

      {/* Minimalistic Comment Composer */}
      <form
        onSubmit={handleAddComment}
        className="shrink-0 border-t border-white/10 bg-[#14171f] px-3 py-2"
      >
        <div className="flex items-center gap-1.5">
          {isHyperframes ? (
            <input
              value={manualTimeInput}
              onChange={(e) => setManualTimeInput(e.target.value)}
              className="w-16 shrink-0 rounded border border-white/15 bg-black/50 px-1.5 py-1 text-center font-mono text-[11px] text-amber-300 outline-none focus:border-indigo-500"
              title="Timestamp (mm:ss.t)"
              aria-label="Timestamp"
            />
          ) : (
            <button
              type="button"
              onClick={() => {
                if (rangeEnd !== null) {
                  setRangeEnd(null);
                } else {
                  const start = lockedTime ?? currentTime;
                  setLockedTime(start);
                  setRangeEnd(Math.min(duration || start + 2, start + 2));
                }
              }}
              className="shrink-0 rounded border border-indigo-500/35 bg-indigo-500/15 px-2 py-1 font-mono text-[11px] text-indigo-300 hover:bg-indigo-500/25"
              title="Locked timestamp — click to toggle range (or press I / O)"
            >
              {formatRange(effectiveTimestamp, rangeEnd)}
            </button>
          )}

          <Input
            ref={commentInputRef}
            value={draftText}
            onFocus={handleCommentFocus}
            onChange={(e) => setDraftText(e.target.value)}
            placeholder={`Comment at ${formatShortTime(effectiveTimestamp)}…`}
            className="h-7 flex-1 border-white/10 bg-black/40 text-xs text-zinc-100 placeholder:text-zinc-500"
          />

          {/* Tag pill: Fix vs Rule */}
          <button
            type="button"
            onClick={() => setDraftTag((t) => (t === "fix" ? "rule" : "fix"))}
            className={cn(
              "shrink-0 rounded border px-2 py-1 text-[10px] font-medium transition",
              draftTag === "rule"
                ? "border-violet-500/40 bg-violet-500/20 text-violet-300"
                : "border-white/10 bg-white/5 text-zinc-300 hover:bg-white/10",
            )}
            title={draftTag === "rule" ? "Remember for future videos" : "Fix this video only"}
          >
            {draftTag === "rule" ? "Rule" : "Fix"}
          </button>

          <Button
            type="submit"
            size="sm"
            disabled={busyAction !== null || (draftText.trim() === "" && draftStrokes.length === 0)}
            className="h-7 bg-indigo-600 px-2.5 text-[11px] text-white hover:bg-indigo-500"
          >
            Add
          </Button>
        </div>

        {draftStrokes.length > 0 ? (
          <div className="mt-1.5 flex items-center justify-between text-[10px] text-amber-300">
            <span>
              {draftStrokes.length} drawing{draftStrokes.length === 1 ? "" : "s"} attached to{" "}
              {formatShortTime(effectiveTimestamp)} (frame snapshot will be sent to agent)
            </span>
            <button
              type="button"
              onClick={() => setDraftStrokes([])}
              className="text-zinc-400 hover:text-white"
            >
              Remove
            </button>
          </div>
        ) : null}
      </form>

      {/* Compact Chronological Comment Feed */}
      <div className="flex max-h-[34%] min-h-[110px] shrink-0 flex-col border-t border-white/10 bg-[#0e1015]">
        <div className="flex items-center justify-between px-3 py-1.5 text-[11px] text-zinc-400">
          <span>
            Comments ({visibleComments.length}
            {versionComments.length !== visibleComments.length ? ` of ${versionComments.length}` : ""})
          </span>
          {versionComments.some((c) => c.resolved) ? (
            <button
              type="button"
              onClick={() => setShowResolved((s) => !s)}
              className="text-[10px] text-zinc-400 hover:text-zinc-200"
            >
              {showResolved ? "Hide resolved" : "Show resolved"}
            </button>
          ) : null}
        </div>

        <div className="flex-1 overflow-y-auto px-2 pb-2">
          {visibleComments.length === 0 ? (
            <p className="px-2 py-4 text-center text-[11px] text-zinc-500">
              Pause anywhere, draw a circle (<kbd className="rounded bg-white/10 px-1">P</kbd>), or type a note (
              <kbd className="rounded bg-white/10 px-1">C</kbd>).
            </p>
          ) : (
            <div className="space-y-1">
              {visibleComments.map((c) => {
                const selected = c.id === selectedCommentId;
                return (
                  <div
                    key={c.id}
                    onClick={() => handleSelectComment(c)}
                    className={cn(
                      "group flex cursor-pointer items-start gap-2 rounded-md border px-2.5 py-2 text-xs transition",
                      selected
                        ? "border-indigo-500/50 bg-indigo-500/10"
                        : "border-transparent bg-white/[0.03] hover:bg-white/[0.06]",
                      c.resolved && "opacity-55",
                    )}
                  >
                    <span className="mt-0.5 shrink-0 rounded bg-white/10 px-1.5 py-0.5 font-mono text-[10px] text-indigo-300">
                      {formatRange(c.timestampSec, c.endSec)}
                    </span>

                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        {c.tag === "rule" ? (
                          <span className="rounded bg-violet-500/20 px-1 py-0.2 text-[9px] font-medium text-violet-300">
                            RULE
                          </span>
                        ) : null}
                        {c.drawings.length > 0 ? (
                          <span className="rounded bg-amber-500/20 px-1 py-0.2 text-[9px] font-medium text-amber-300">
                            DRAWING
                          </span>
                        ) : null}
                        {c.sentToAgent ? (
                          <span className="text-[9px] text-zinc-500">sent</span>
                        ) : null}
                      </div>
                      <p className={cn("mt-0.5 break-words text-zinc-200", c.resolved && "line-through")}>
                        {c.text}
                      </p>
                      {c.snapshotUrl && c.drawings.length > 0 ? (
                        <img
                          src={c.snapshotUrl}
                          alt="Annotated frame"
                          className="mt-1.5 max-h-20 rounded border border-white/10 object-cover"
                        />
                      ) : null}
                    </div>

                    <div className="flex shrink-0 items-center gap-0.5 opacity-60 group-hover:opacity-100">
                      <button
                        type="button"
                        title={c.resolved ? "Reopen" : "Mark resolved"}
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleToggleResolved(c);
                        }}
                        className="rounded p-1 text-zinc-400 hover:bg-white/10 hover:text-emerald-400"
                      >
                        <Icon name="CheckCircle" className="size-3.5" />
                      </button>
                      <button
                        type="button"
                        title="Delete comment"
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleDeleteComment(c);
                        }}
                        className="rounded p-1 text-zinc-400 hover:bg-white/10 hover:text-red-400"
                      >
                        <Icon name="Trash2" className="size-3.5" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
