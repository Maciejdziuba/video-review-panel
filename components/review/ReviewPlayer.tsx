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
import {
  formatDisplayTime,
  formatMmSs,
  formatRange,
  type TimeDisplayMode,
} from "../../shared/types";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import {
  ANNOTATION_COLORS,
  captureAnnotatedVideoFrame,
  renderStrokes,
  type DrawTool,
} from "./drawing";

interface ReviewPlayerProps {
  reviewId: string;
  initialVersionId?: string | null;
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
const TIME_MODES: TimeDisplayMode[] = ["mmss", "seconds", "timecode"];

type FullscreenDocument = Document & {
  webkitFullscreenElement?: Element | null;
  webkitExitFullscreen?: () => Promise<void> | void;
};

type FullscreenElement = HTMLElement & {
  webkitRequestFullscreen?: () => Promise<void> | void;
};

type WebkitVideoElement = HTMLVideoElement & {
  webkitEnterFullscreen?: () => void;
  webkitExitFullscreen?: () => void;
  webkitDisplayingFullscreen?: boolean;
};

function getFullscreenElement(): Element | null {
  if (typeof document === "undefined") return null;
  const doc = document as FullscreenDocument;
  return doc.fullscreenElement ?? doc.webkitFullscreenElement ?? null;
}

export function ReviewPlayer({ reviewId, initialVersionId, onBack }: ReviewPlayerProps) {
  const rpc = useRpc<typeof rpcContract>();

  const [review, setReview] = useState<ReviewDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [selectedVersionId, setSelectedVersionId] = useState<string | null>(initialVersionId ?? null);
  const [compareVersionId, setCompareVersionId] = useState<string | null>(null);
  const [compareSplit, setCompareSplit] = useState(50);

  // Playback & DOM refs
  const playerShellRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const compareVideoRef = useRef<HTMLVideoElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const commentInputRef = useRef<HTMLInputElement | null>(null);
  const timelineRef = useRef<HTMLDivElement | null>(null);
  const pendingSeekRef = useRef<number | null>(null);
  const fsHideTimerRef = useRef<number | null>(null);
  const fsControlsHoverRef = useRef(false);

  const [nativeFullscreen, setNativeFullscreen] = useState(false);
  const [cssFullscreen, setCssFullscreen] = useState(false);
  const [fsControlsVisible, setFsControlsVisible] = useState(true);
  const isFullscreen = nativeFullscreen || cssFullscreen;

  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [speedIdx, setSpeedIdx] = useState(1);
  const [volume, setVolume] = useState<number>(() => {
    try {
      const saved = localStorage.getItem("vrp.volume");
      const n = saved !== null ? Number(saved) : 1;
      return Number.isFinite(n) && n >= 0 && n <= 1 ? n : 1;
    } catch {
      return 1;
    }
  });
  const [muted, setMuted] = useState(false);
  const [timeMode, setTimeMode] = useState<TimeDisplayMode>("mmss");
  const [loopRange, setLoopRange] = useState<{ start: number; end: number } | null>(null);
  const [videoRect, setVideoRect] = useState<BoxRect>({ left: 0, top: 0, width: 0, height: 0 });
  const [hoverTime, setHoverTime] = useState<{ sec: number; pct: number } | null>(null);

  // Comment & drawing state
  const [drawBarOpen, setDrawBarOpen] = useState(false);
  const [tool, setTool] = useState<DrawTool>("cursor");
  const [color, setColor] = useState<string>(ANNOTATION_COLORS[0].value);
  const [draftStrokes, setDraftStrokes] = useState<DrawingStroke[]>([]);
  const [drawnAtTime, setDrawnAtTime] = useState<number | null>(null);
  const [activeStroke, setActiveStroke] = useState<DrawingStroke | null>(null);
  const [draftText, setDraftText] = useState("");
  const [draftTag, setDraftTag] = useState<CommentTag>("fix");
  const [rangeStart, setRangeStart] = useState<number | null>(null);
  const [rangeEnd, setRangeEnd] = useState<number | null>(null);
  const [manualTimeInput, setManualTimeInput] = useState("00:00");
  const [selectedCommentId, setSelectedCommentId] = useState<string | null>(null);
  const [showResolved, setShowResolved] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  useEffect(() => {
    setSelectedVersionId(initialVersionId ?? null);
    setCompareVersionId(null);
  }, [reviewId, initialVersionId]);

  const loadReview = useCallback(async () => {
    try {
      const detail = await rpc.call("reviews_get", { reviewId });
      setReview(detail);
      setError(null);
      setSelectedVersionId((prev) => {
        if (prev && detail.versions.some((v) => v.id === prev)) return prev;
        if (initialVersionId && detail.versions.some((v) => v.id === initialVersionId)) {
          return initialVersionId;
        }
        return detail.versions[detail.versions.length - 1]?.id ?? null;
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [rpc, reviewId, initialVersionId]);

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

  // Show draft strokes only on the frame where they were drawn (just like Frame.io),
  // or show the selected comment's strokes when near its timestamp.
  const displayedStrokes = useMemo(() => {
    if (activeStroke) {
      return [...draftStrokes, activeStroke];
    }
    if (draftStrokes.length > 0) {
      if (isHyperframes || drawnAtTime === null || Math.abs(currentTime - drawnAtTime) <= 0.15) {
        return draftStrokes;
      }
      return [];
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
  }, [draftStrokes, activeStroke, drawnAtTime, selectedComment, currentTime, isHyperframes]);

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
      setManualTimeInput(formatMmSs(clamped));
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

  useEffect(() => {
    const rate = SPEEDS[speedIdx];
    if (videoRef.current) {
      videoRef.current.playbackRate = rate;
      videoRef.current.volume = volume;
      videoRef.current.muted = muted;
    }
    if (compareVideoRef.current) compareVideoRef.current.playbackRate = rate;
  }, [speedIdx, volume, muted, activeVersion?.id, compareVersion?.id]);

  const handleVolumeChange = useCallback((next: number) => {
    const clamped = Math.max(0, Math.min(1, next));
    setVolume(clamped);
    if (clamped > 0) setMuted(false);
    if (videoRef.current) {
      videoRef.current.volume = clamped;
      if (clamped > 0) videoRef.current.muted = false;
    }
    try {
      localStorage.setItem("vrp.volume", String(clamped));
    } catch {
      // Ignore storage failures
    }
  }, []);

  // Smooth RAF playhead sync while playing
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

  const openDrawBar = useCallback(
    (initialTool: DrawTool = "circle") => {
      pauseVideo();
      setDrawBarOpen(true);
      setTool(initialTool);
    },
    [pauseVideo],
  );

  const closeDrawBar = useCallback(() => {
    setDrawBarOpen(false);
    setTool("cursor");
  }, []);

  const clearFsHideTimer = useCallback(() => {
    if (fsHideTimerRef.current !== null) {
      window.clearTimeout(fsHideTimerRef.current);
      fsHideTimerRef.current = null;
    }
  }, []);

  const revealFsControls = useCallback(() => {
    setFsControlsVisible(true);
    clearFsHideTimer();
    if (isFullscreen && playing && !isHyperframes && !drawBarOpen && !fsControlsHoverRef.current) {
      fsHideTimerRef.current = window.setTimeout(() => {
        if (!fsControlsHoverRef.current) {
          setFsControlsVisible(false);
        }
      }, 2400);
    }
  }, [clearFsHideTimer, isFullscreen, playing, isHyperframes, drawBarOpen]);

  useEffect(() => {
    if (!isFullscreen || !playing || isHyperframes || drawBarOpen) {
      clearFsHideTimer();
      setFsControlsVisible(true);
      return;
    }
    if (!fsControlsHoverRef.current) {
      clearFsHideTimer();
      fsHideTimerRef.current = window.setTimeout(() => {
        if (!fsControlsHoverRef.current) {
          setFsControlsVisible(false);
        }
      }, 2400);
    }
    return clearFsHideTimer;
  }, [isFullscreen, playing, isHyperframes, drawBarOpen, clearFsHideTimer]);

  useEffect(() => {
    const onFsChange = () => {
      const shell = playerShellRef.current;
      const active = Boolean(shell && getFullscreenElement() === shell);
      setNativeFullscreen(active);
      if (active) setCssFullscreen(false);
      requestAnimationFrame(() => updateVideoRect());
      window.setTimeout(() => updateVideoRect(), 120);
    };
    document.addEventListener("fullscreenchange", onFsChange);
    document.addEventListener("webkitfullscreenchange", onFsChange);
    return () => {
      document.removeEventListener("fullscreenchange", onFsChange);
      document.removeEventListener("webkitfullscreenchange", onFsChange);
    };
  }, [updateVideoRect]);

  useEffect(() => {
    if (!cssFullscreen) return;
    requestAnimationFrame(() => updateVideoRect());
  }, [cssFullscreen, updateVideoRect]);

  useEffect(() => {
    return () => {
      const shell = playerShellRef.current;
      const doc = document as FullscreenDocument;
      if (shell && getFullscreenElement() === shell) {
        try {
          if (typeof doc.exitFullscreen === "function") {
            void doc.exitFullscreen();
          } else if (typeof doc.webkitExitFullscreen === "function") {
            void Promise.resolve(doc.webkitExitFullscreen());
          }
        } catch {
          // Ignore exit errors during unmount
        }
      }
    };
  }, []);

  useEffect(() => {
    const vid = videoRef.current as WebkitVideoElement | null;
    if (!vid) return;
    const onWebkitBegin = () => {
      setNativeFullscreen(true);
      setCssFullscreen(false);
    };
    const onWebkitEnd = () => {
      setNativeFullscreen(false);
      requestAnimationFrame(() => updateVideoRect());
    };
    vid.addEventListener("webkitbeginfullscreen", onWebkitBegin);
    vid.addEventListener("webkitendfullscreen", onWebkitEnd);
    return () => {
      vid.removeEventListener("webkitbeginfullscreen", onWebkitBegin);
      vid.removeEventListener("webkitendfullscreen", onWebkitEnd);
    };
  }, [activeVersion?.id, isHyperframes, updateVideoRect]);

  const toggleFullscreen = useCallback(async () => {
    const shell = playerShellRef.current as FullscreenElement | null;
    if (!shell) return;
    const doc = document as FullscreenDocument;
    const vid = videoRef.current as WebkitVideoElement | null;

    if (getFullscreenElement()) {
      setCssFullscreen(false);
      try {
        if (typeof doc.exitFullscreen === "function") {
          await doc.exitFullscreen();
        } else if (typeof doc.webkitExitFullscreen === "function") {
          await Promise.resolve(doc.webkitExitFullscreen());
        }
      } catch {
        // Ignore exit errors
      }
      return;
    }

    if (vid?.webkitDisplayingFullscreen && typeof vid.webkitExitFullscreen === "function") {
      try {
        vid.webkitExitFullscreen();
      } catch {
        // Ignore exit errors
      }
      return;
    }

    if (cssFullscreen) {
      setCssFullscreen(false);
      return;
    }

    const enterFallback = () => {
      if (!isHyperframes && vid && typeof vid.webkitEnterFullscreen === "function") {
        try {
          vid.webkitEnterFullscreen();
          return;
        } catch {
          // Fall through to in-viewport fullscreen
        }
      }
      setCssFullscreen(true);
    };

    try {
      if (typeof shell.requestFullscreen === "function") {
        await shell.requestFullscreen();
        return;
      }
      if (typeof shell.webkitRequestFullscreen === "function") {
        await Promise.resolve(shell.webkitRequestFullscreen());
        window.setTimeout(() => {
          if (getFullscreenElement() !== shell) {
            enterFallback();
          }
        }, 150);
        return;
      }
    } catch {
      // Fall back to iOS video fullscreen or in-viewport fullscreen if native Fullscreen API is unavailable or blocked.
    }
    enterFallback();
  }, [cssFullscreen, isHyperframes]);

  // Frame.io keyboard shortcuts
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
          setDraftStrokes((prev) => {
            const next = prev.slice(0, -1);
            if (next.length === 0) setDrawnAtTime(null);
            return next;
          });
        }
        return;
      }

      if (isEditable) {
        if (e.key === "Escape") target.blur();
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
      } else if (e.key.toLowerCase() === "c" && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        pauseVideo();
        if (isFullscreen) {
          void toggleFullscreen().then(() => {
            window.setTimeout(() => commentInputRef.current?.focus(), 60);
          });
        } else {
          commentInputRef.current?.focus();
        }
      } else if (e.key.toLowerCase() === "p" && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        if (isFullscreen) {
          void toggleFullscreen().then(() => openDrawBar("circle"));
        } else if (drawBarOpen) {
          closeDrawBar();
        } else {
          openDrawBar("circle");
        }
      } else if (e.key.toLowerCase() === "i") {
        e.preventDefault();
        const t = videoRef.current?.currentTime ?? currentTime;
        setRangeStart(t);
        if (rangeEnd !== null && rangeEnd < t) setRangeEnd(null);
      } else if (e.key.toLowerCase() === "o") {
        e.preventDefault();
        const t = videoRef.current?.currentTime ?? currentTime;
        const start = rangeStart ?? currentTime;
        if (t > start) {
          setRangeStart(start);
          setRangeEnd(t);
        } else {
          setRangeStart(t);
          setRangeEnd(start);
        }
      } else if (e.key.toLowerCase() === "m") {
        e.preventDefault();
        setMuted((m) => !m);
      } else if (e.key.toLowerCase() === "f" && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        void toggleFullscreen();
      } else if (e.key === "Escape") {
        if (cssFullscreen) {
          e.preventDefault();
          setCssFullscreen(false);
          return;
        }
        closeDrawBar();
        setRangeStart(null);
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
    rangeStart,
    rangeEnd,
    draftStrokes.length,
    drawBarOpen,
    openDrawBar,
    closeDrawBar,
    toggleFullscreen,
    isFullscreen,
    cssFullscreen,
  ]);

  // Canvas drawing handlers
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
    // If the user scrubbed to a different frame and starts drawing there, start fresh on the new frame.
    if (drawnAtTime !== null && Math.abs(t - drawnAtTime) > 0.15) {
      setDraftStrokes([]);
    }
    setDrawnAtTime(t);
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
    setTimeout(() => commentInputRef.current?.focus(), 0);
  };

  // Timeline scrubbing — ALWAYS updates currentTime in real time (just like Frame.io!).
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
    // If user scrubs away without drawings, keep range cleared unless explicitly set.
    if (draftStrokes.length === 0) {
      setRangeStart(null);
      setRangeEnd(null);
    }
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

  // Frame.io behavior: comment timestamp ALWAYS tracks live currentTime when scrubbing,
  // unless an explicit I/O range or on-frame drawing anchors it.
  const effectiveStartTime = isHyperframes
    ? parseManualTimecode(manualTimeInput) ?? currentTime
    : draftStrokes.length > 0 && drawnAtTime !== null
      ? drawnAtTime
      : rangeStart !== null && rangeEnd !== null
        ? rangeStart
        : currentTime;

  const effectiveEndTime =
    !isHyperframes && rangeStart !== null && rangeEnd !== null && rangeEnd > effectiveStartTime + 0.05
      ? rangeEnd
      : null;

  const handleAddComment = async (e: FormEvent) => {
    e.preventDefault();
    if (!review || !activeVersion || busyAction) return;
    const trimmed = draftText.trim();
    if (!trimmed && draftStrokes.length === 0) return;

    setBusyAction("comment");
    try {
      // If user drew on an earlier frame and scrubbed elsewhere, snap video back briefly for exact frame capture.
      if (!isHyperframes && draftStrokes.length > 0 && drawnAtTime !== null && videoRef.current) {
        if (Math.abs(videoRef.current.currentTime - drawnAtTime) > 0.05) {
          videoRef.current.currentTime = drawnAtTime;
          await new Promise((r) => setTimeout(r, 80));
        }
      }

      const snapshotDataUrl =
        !isHyperframes && (draftStrokes.length > 0 || trimmed.length > 0)
          ? captureAnnotatedVideoFrame(videoRef.current, draftStrokes)
          : null;

      const created = await rpc.call("comments_add", {
        reviewId: review.id,
        versionId: activeVersion.id,
        timestampSec: effectiveStartTime,
        endSec: effectiveEndTime,
        text: trimmed,
        tag: draftTag,
        drawings: draftStrokes,
        snapshotDataUrl,
      });

      setDraftText("");
      setDraftStrokes([]);
      setDrawnAtTime(null);
      setRangeStart(null);
      setRangeEnd(null);
      closeDrawBar();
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
    setDrawnAtTime(null);
    if (!isHyperframes) {
      seekTo(c.timestampSec);
      if (c.endSec !== null && c.endSec > c.timestampSec + 0.1) {
        setLoopRange({ start: c.timestampSec, end: c.endSec });
      } else {
        pauseVideo();
        setLoopRange(null);
      }
    } else {
      setManualTimeInput(formatMmSs(c.timestampSec));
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
                    pendingSeekRef.current = videoRef.current?.currentTime ?? currentTime;
                    setSelectedVersionId(v.id);
                    if (compareVersionId === v.id) setCompareVersionId(null);
                    setDraftStrokes([]);
                    setDrawnAtTime(null);
                    setSelectedCommentId(null);
                  }}
                  className={cn(
                    "rounded px-1.5 py-0.5 text-[11px] font-medium transition",
                    active ? "bg-sky-500/25 text-sky-200 ring-1 ring-sky-400/30" : "text-zinc-400 hover:text-zinc-200",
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
            variant="ghost"
            disabled={busyAction !== null || unsentOpenCount === 0}
            onClick={() => void handleSendFeedback()}
            className={cn(
              "h-7 border px-2.5 text-[11px] transition-all",
              unsentOpenCount > 0
                ? "border-sky-300/60 bg-sky-400 font-medium text-slate-950 shadow-[0_0_16px_rgba(56,189,248,0.5)] hover:bg-sky-300 hover:shadow-[0_0_22px_rgba(56,189,248,0.65)]"
                : "border-white/10 bg-white/[0.04] text-zinc-500 hover:bg-white/10 disabled:opacity-40",
            )}
          >
            <Icon name="Send" className="mr-1 size-3" />
            Send{unsentOpenCount > 0 ? ` (${unsentOpenCount})` : ""}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={busyAction !== null}
            onClick={() => void handleApprove()}
            className={cn(
              "h-7 border px-2.5 text-[11px] transition-all",
              unsentOpenCount > 0
                ? "border-white/10 bg-white/[0.05] text-zinc-400 hover:bg-white/10 hover:text-zinc-200"
                : "border-emerald-500/40 bg-emerald-600 text-white hover:bg-emerald-500",
            )}
          >
            <Icon name="CircleCheck" className="mr-1 size-3" />
            Approve
          </Button>
        </div>
      </div>

      {/* Fullscreen-capable Player Shell (Stage + Timeline & Transport) */}
      <div
        ref={playerShellRef}
        data-vrp-fullscreen-shell=""
        data-vrp-css-fullscreen={cssFullscreen ? "true" : undefined}
        onPointerMove={() => {
          if (isFullscreen && !isHyperframes) revealFsControls();
        }}
        className={cn(
          "relative flex min-h-0 flex-1 flex-col bg-black",
          cssFullscreen && "fixed inset-0 z-[9999]",
          isFullscreen && !isHyperframes && !fsControlsVisible && "cursor-none",
        )}
      >
        {/* Subtle auto-hiding top bar in fullscreen */}
        {isFullscreen && !isHyperframes ? (
          <div
            onPointerEnter={() => {
              fsControlsHoverRef.current = true;
              setFsControlsVisible(true);
            }}
            onPointerLeave={() => {
              fsControlsHoverRef.current = false;
              revealFsControls();
            }}
            className={cn(
              "absolute inset-x-0 top-0 z-30 flex items-center justify-between gap-2 bg-gradient-to-b from-black/80 via-black/40 to-transparent px-4 pb-6 pt-3 transition-opacity duration-200",
              fsControlsVisible ? "opacity-100" : "pointer-events-none opacity-0",
            )}
          >
            <div className="flex min-w-0 items-center gap-2">
              <span className="truncate text-sm font-medium text-white drop-shadow">{review.title}</span>
              <span className="rounded bg-white/15 px-1.5 py-0.5 font-mono text-[11px] text-zinc-100 backdrop-blur-sm">
                V{activeVersion.versionNumber}
              </span>
            </div>
            <button
              type="button"
              onClick={() => void toggleFullscreen()}
              className="flex items-center gap-1.5 rounded-md bg-black/50 px-2.5 py-1 text-xs text-zinc-200 backdrop-blur-sm transition hover:bg-white/20 hover:text-white"
              title="Exit fullscreen (Esc / F)"
              aria-label="Exit fullscreen"
            >
              <Icon name="Minimize2" className="size-3.5" />
              Exit
            </button>
          </div>
        ) : null}

        {/* Main Theater Stage — 100% clean, zero overlays blocking the frame */}
        <div
          ref={stageRef}
          className={cn(
            "relative flex min-h-[220px] flex-1 items-center justify-center overflow-hidden bg-black",
            isFullscreen && !isHyperframes && "h-full min-h-0 w-full",
          )}
        >
        {isHyperframes ? (
          <iframe
            key={activeVersion.id}
            src={activeVersion.mediaUrl}
            title={review.title}
            className="h-full w-full border-0 bg-black"
            allow="autoplay; fullscreen"
            allowFullScreen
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
                v.volume = volume;
                v.muted = muted;
                const dur = v.duration || 0;
                setDuration(dur);
                if (pendingSeekRef.current !== null && dur > 0) {
                  const target = Math.min(dur, pendingSeekRef.current);
                  v.currentTime = target;
                  setCurrentTime(target);
                  pendingSeekRef.current = null;
                }
                updateVideoRect();
                if (dur && (!activeVersion.durationSec || Math.abs(activeVersion.durationSec - dur) > 0.5)) {
                  void rpc.call("versions_update_meta", {
                    versionId: activeVersion.id,
                    durationSec: dur,
                  });
                }
              }}
              onPlay={() => setPlaying(true)}
              onPause={() => setPlaying(false)}
              onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
              onSeeked={(e) => setCurrentTime(e.currentTarget.currentTime)}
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
                  onLoadedMetadata={(e) => {
                    if (videoRef.current) e.currentTarget.currentTime = videoRef.current.currentTime;
                  }}
                />
                <span
                  className={cn(
                    "absolute left-3 rounded bg-black/75 px-1.5 py-0.5 text-[10px] font-medium text-sky-300",
                    isFullscreen ? "top-14" : "top-3",
                  )}
                >
                  V{compareVersion.versionNumber}
                </span>
              </div>
            ) : null}

            {compareVersion ? (
              <>
                <span
                  className={cn(
                    "pointer-events-none absolute right-3 rounded bg-black/75 px-1.5 py-0.5 text-[10px] font-medium text-zinc-200",
                    isFullscreen ? "top-14" : "top-3",
                  )}
                >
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
            pointerEvents: isHyperframes && !drawBarOpen ? "none" : "auto",
          }}
          className={cn(
            "absolute z-10 touch-none",
            tool === "cursor" ? "cursor-pointer" : "cursor-crosshair",
          )}
          onPointerDown={handleCanvasPointerDown}
          onPointerMove={handleCanvasPointerMove}
          onPointerUp={handleCanvasPointerUp}
          onDoubleClick={(e) => {
            if (tool === "cursor" && !isHyperframes) {
              e.preventDefault();
              void toggleFullscreen();
            }
          }}
        />
        </div>

        {/* Frame.io-Style Timeline & Transport Controls */}
        {!isHyperframes ? (
          <div
            onPointerEnter={() => {
              if (!isFullscreen) return;
              fsControlsHoverRef.current = true;
              setFsControlsVisible(true);
            }}
            onPointerLeave={() => {
              if (!isFullscreen) return;
              fsControlsHoverRef.current = false;
              revealFsControls();
            }}
            className={cn(
              isFullscreen
                ? "absolute inset-x-0 bottom-0 z-30 bg-gradient-to-t from-black/90 via-black/75 to-transparent px-4 pb-3 pt-8 transition-opacity duration-200"
                : "shrink-0 border-t border-white/10 bg-[#111318] px-3 pb-2 pt-2",
              isFullscreen && !fsControlsVisible && "pointer-events-none opacity-0",
            )}
          >
          {/* Interactive Scrubber with Comment Pins & Range Highlights */}
          <div
            ref={timelineRef}
            data-testid="review-timeline"
            className="group relative flex h-5 cursor-pointer items-center"
            onPointerDown={handleTimelinePointerDown}
            onPointerMove={handleTimelinePointerMove}
            onPointerLeave={() => setHoverTime(null)}
          >
            <div className="relative h-1 w-full rounded-full bg-white/15 transition-all group-hover:h-1.5">
              {/* Draft I/O range highlight */}
              {duration > 0 && effectiveEndTime !== null ? (
                <div
                  className="absolute inset-y-0 rounded-full bg-amber-400/45"
                  style={{
                    left: `${(effectiveStartTime / duration) * 100}%`,
                    width: `${((effectiveEndTime - effectiveStartTime) / duration) * 100}%`,
                  }}
                />
              ) : null}

              {/* Progress fill */}
              <div
                className="h-full rounded-full bg-sky-400 shadow-[0_0_8px_rgba(56,189,248,0.45)]"
                style={{ width: `${progressPct}%` }}
              />

              {/* Comment range bars & pins */}
              {duration > 0
                ? visibleComments.map((c) => {
                    const leftPct = Math.min(100, (c.timestampSec / duration) * 100);
                    const isSelected = c.id === selectedCommentId;
                    const pinColor =
                      c.tag === "rule"
                        ? "bg-cyan-300"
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
                          title={`${formatRange(c.timestampSec, c.endSec, timeMode, fps)} — ${c.text}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            handleSelectComment(c);
                          }}
                          style={{ left: `${leftPct}%` }}
                          className={cn(
                            "absolute top-1/2 z-10 -translate-x-1/2 -translate-y-1/2 rounded-full border border-black transition",
                            pinColor,
                            isSelected ? "size-3 ring-2 ring-white" : "size-2.5 hover:scale-125",
                          )}
                        />
                      </div>
                    );
                  })
                : null}
            </div>

            {/* Playhead */}
            <div
              className="pointer-events-none absolute top-1/2 z-20 h-3.5 w-0.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white shadow"
              style={{ left: `${progressPct}%` }}
            />

            {/* Hover time tooltip (same format as player!) */}
            {hoverTime ? (
              <div
                className="pointer-events-none absolute -top-6 z-30 -translate-x-1/2 rounded bg-zinc-900/95 px-1.5 py-0.5 font-mono text-[10px] text-zinc-100 shadow"
                style={{ left: `${hoverTime.pct}%` }}
              >
                {formatDisplayTime(hoverTime.sec, timeMode, fps)}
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
              <button
                type="button"
                onClick={() => setSpeedIdx((i) => (i + 1) % SPEEDS.length)}
                className="rounded px-1.5 py-0.5 font-mono text-[10px] hover:bg-white/10 hover:text-white"
                title="Playback speed"
              >
                {SPEEDS[speedIdx]}x
              </button>

              {/* Minimal speaker icon + volume slider */}
              <div className="ml-0.5 flex items-center gap-1.5 rounded-full bg-white/[0.06] px-2 py-0.5">
                <button
                  type="button"
                  onClick={() => {
                    if (muted || volume === 0) {
                      setMuted(false);
                      if (volume === 0) handleVolumeChange(0.7);
                    } else {
                      setMuted(true);
                    }
                  }}
                  className="flex items-center text-zinc-200 hover:text-white"
                  title={muted || volume === 0 ? "Unmute (M)" : "Mute (M)"}
                  aria-label={muted || volume === 0 ? "Unmute" : "Mute"}
                >
                  <svg viewBox="0 0 24 24" className="size-3.5" fill="currentColor" aria-hidden="true">
                    <path d="M3 9.5v5a1 1 0 0 0 1 1h3.2l4.1 3.4a.8.8 0 0 0 1.3-.6V5.7a.8.8 0 0 0-1.3-.6L7.2 8.5H4a1 1 0 0 0-1 1Z" />
                    {muted || volume === 0 ? (
                      <path
                        d="M16.5 9.5 21 14m0-4.5L16.5 14"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                      />
                    ) : volume < 0.55 ? (
                      <path
                        d="M16 9.5a3.5 3.5 0 0 1 0 5"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                      />
                    ) : (
                      <>
                        <path
                          d="M15.8 9.4a3.6 3.6 0 0 1 0 5.2"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.9"
                          strokeLinecap="round"
                        />
                        <path
                          d="M18.6 7a7 7 0 0 1 0 10"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.9"
                          strokeLinecap="round"
                        />
                      </>
                    )}
                  </svg>
                </button>
                <div
                  className="relative flex h-3.5 w-14 cursor-pointer items-center"
                  title={`Volume ${Math.round((muted ? 0 : volume) * 100)}%`}
                  onPointerDown={(e) => {
                    e.currentTarget.setPointerCapture(e.pointerId);
                    const r = e.currentTarget.getBoundingClientRect();
                    handleVolumeChange((e.clientX - r.left) / r.width);
                  }}
                  onPointerMove={(e) => {
                    if (e.buttons !== 1) return;
                    const r = e.currentTarget.getBoundingClientRect();
                    handleVolumeChange((e.clientX - r.left) / r.width);
                  }}
                >
                  <div className="relative h-1 w-full rounded-full bg-white/20">
                    <div
                      className="h-full rounded-full bg-sky-400"
                      style={{ width: `${(muted ? 0 : volume) * 100}%` }}
                    />
                  </div>
                  <div
                    className="pointer-events-none absolute top-1/2 size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white shadow"
                    style={{ left: `${(muted ? 0 : volume) * 100}%` }}
                  />
                </div>
              </div>
            </div>

            {/* Unified Clickable Time Format Readout (MM:SS default, click to cycle) */}
            <button
              type="button"
              onClick={() => setTimeMode((m) => TIME_MODES[(TIME_MODES.indexOf(m) + 1) % TIME_MODES.length])}
              className="whitespace-nowrap rounded px-1.5 py-0.5 font-mono text-[11px] text-zinc-200 hover:bg-white/10"
              title="Click to switch time format (MM:SS / Seconds / Timecode)"
            >
              {formatDisplayTime(currentTime, timeMode, fps)}
              <span className="text-zinc-500"> / {formatDisplayTime(duration, timeMode, fps)}</span>
            </button>

            <div className="flex shrink-0 items-center gap-1">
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
                data-testid="review-fullscreen-toggle"
                onClick={() => void toggleFullscreen()}
                className="shrink-0 rounded p-1 text-zinc-300 hover:bg-white/10 hover:text-white"
                title={isFullscreen ? "Exit fullscreen (F)" : "Fullscreen (F)"}
                aria-label={isFullscreen ? "Exit fullscreen" : "Fullscreen"}
              >
                <Icon name={isFullscreen ? "Minimize2" : "Maximize2"} className="size-3.5" />
              </button>
            </div>
          </div>
        </div>
      ) : (
        <div className="flex shrink-0 items-center justify-between gap-2 border-t border-white/10 bg-[#111318] px-3 py-1.5 text-[11px] text-zinc-400">
          <span>Live HyperFrames preview — no render needed</span>
          <div className="flex items-center gap-2">
            <span className="text-[10px] text-zinc-500">Use Draw below to annotate frames</span>
            <button
              type="button"
              data-testid="review-fullscreen-toggle"
              onClick={() => void toggleFullscreen()}
              className="rounded p-1 text-zinc-300 hover:bg-white/10 hover:text-white"
              title={isFullscreen ? "Exit fullscreen (F)" : "Fullscreen (F)"}
              aria-label={isFullscreen ? "Exit fullscreen" : "Fullscreen"}
            >
              <Icon name={isFullscreen ? "Minimize2" : "Maximize2"} className="size-3.5" />
            </button>
          </div>
        </div>
      )}
      </div>

      {/* Frame.io-Style 2-Row Minimal Comment Composer (no floating video overlays!) */}
      <form
        onSubmit={handleAddComment}
        className="shrink-0 border-t border-white/10 bg-[#14171f] px-3 py-2"
      >
        {/* Row 1: Live amber timestamp pill + clean borderless input */}
        <div className="flex items-center gap-2 rounded-md border border-white/10 bg-[#0d0f14] px-2 py-1.5 focus-within:border-sky-400/60">
          {isHyperframes ? (
            <input
              value={manualTimeInput}
              onChange={(e) => setManualTimeInput(e.target.value)}
              className="w-14 shrink-0 rounded bg-amber-500/15 px-1.5 py-0.5 text-center font-mono text-[11px] font-medium text-amber-300 outline-none"
              title="Timestamp (mm:ss)"
              aria-label="Timestamp"
            />
          ) : (
            <span
              data-testid="comment-timestamp-pill"
              className="inline-flex shrink-0 items-center gap-1 rounded bg-amber-500/15 px-1.5 py-0.5 font-mono text-[11px] font-medium text-amber-300"
              title={
                draftStrokes.length > 0
                  ? "Anchored to drawn frame"
                  : effectiveEndTime !== null
                    ? "Range comment (click × to clear)"
                    : "Live playhead timestamp (scrub timeline to move)"
              }
            >
              {formatRange(effectiveStartTime, effectiveEndTime, timeMode, fps)}
              {effectiveEndTime !== null ? (
                <button
                  type="button"
                  onClick={() => {
                    setRangeStart(null);
                    setRangeEnd(null);
                  }}
                  className="ml-0.5 text-amber-300/70 hover:text-amber-100"
                  title="Clear range"
                >
                  ×
                </button>
              ) : null}
            </span>
          )}

          <input
            ref={commentInputRef}
            value={draftText}
            onFocus={() => pauseVideo()}
            onChange={(e) => setDraftText(e.target.value)}
            placeholder="Leave your comment…"
            className="min-w-0 flex-1 border-0 bg-transparent text-xs text-zinc-100 placeholder:text-zinc-500 outline-none focus:outline-none focus:ring-0"
          />
        </div>

        {/* Row 2: Compact Frame.io toolbar — swaps cleanly to inline drawing tools when drawing */}
        <div className="mt-1.5 flex items-center justify-between gap-2">
          {drawBarOpen ? (
            <div className="flex flex-wrap items-center gap-1">
              <button
                type="button"
                onClick={closeDrawBar}
                className="rounded p-1 text-zinc-400 hover:bg-white/10 hover:text-white"
                title="Close drawing tools (Esc)"
              >
                <Icon name="ArrowLeft" className="size-3.5" />
              </button>
              {(
                [
                  { id: "circle", label: "Circle", icon: "Circle" },
                  { id: "arrow", label: "Arrow", icon: "ArrowUpRight" },
                  { id: "rect", label: "Box", icon: "Square" },
                  { id: "freehand", label: "Freehand", icon: "Edit" },
                ] as const
              ).map((item) => (
                <button
                  key={item.id}
                  type="button"
                  title={item.label}
                  onClick={() => setTool(item.id)}
                  className={cn(
                    "rounded p-1 transition",
                    tool === item.id
                      ? "bg-white/15 text-white"
                      : "text-zinc-400 hover:bg-white/10 hover:text-zinc-200",
                  )}
                >
                  <Icon name={item.icon} className="size-3.5" />
                </button>
              ))}

              <div className="mx-1 h-3.5 w-px bg-white/15" />

              {ANNOTATION_COLORS.map((c) => (
                <button
                  key={c.value}
                  type="button"
                  title={c.name}
                  onClick={() => setColor(c.value)}
                  className={cn(
                    "size-3.5 rounded-full border transition",
                    color === c.value ? "scale-110 border-white" : "border-transparent opacity-75 hover:opacity-100",
                  )}
                  style={{ backgroundColor: c.value }}
                />
              ))}

              {draftStrokes.length > 0 ? (
                <>
                  <div className="mx-1 h-3.5 w-px bg-white/15" />
                  <button
                    type="button"
                    title="Undo stroke (Cmd+Z)"
                    onClick={() =>
                      setDraftStrokes((prev) => {
                        const next = prev.slice(0, -1);
                        if (next.length === 0) setDrawnAtTime(null);
                        return next;
                      })
                    }
                    className="rounded p-1 text-zinc-400 hover:bg-white/10 hover:text-white"
                  >
                    <Icon name="RotateCcw" className="size-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setDraftStrokes([]);
                      setDrawnAtTime(null);
                    }}
                    className="rounded px-1.5 py-0.5 text-[10px] text-zinc-400 hover:bg-white/10 hover:text-white"
                  >
                    Clear ({draftStrokes.length})
                  </button>
                </>
              ) : null}
            </div>
          ) : (
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => openDrawBar("circle")}
                className={cn(
                  "inline-flex items-center gap-1 rounded px-2 py-1 text-[11px] transition",
                  draftStrokes.length > 0
                    ? "bg-amber-500/20 text-amber-300"
                    : "text-zinc-400 hover:bg-white/10 hover:text-zinc-100",
                )}
                title="Draw on frame (P)"
              >
                <Icon name="Edit" className="size-3.5" />
                {draftStrokes.length > 0 ? `Draw (${draftStrokes.length})` : "Draw"}
              </button>

              {!isHyperframes ? (
                <button
                  type="button"
                  onClick={() => {
                    if (rangeEnd !== null) {
                      setRangeStart(null);
                      setRangeEnd(null);
                    } else {
                      const start = currentTime;
                      setRangeStart(start);
                      setRangeEnd(Math.min(duration || start + 2, start + 2));
                    }
                  }}
                  className={cn(
                    "inline-flex items-center gap-1 rounded px-2 py-1 text-[11px] transition",
                    effectiveEndTime !== null
                      ? "bg-amber-500/20 text-amber-300"
                      : "text-zinc-400 hover:bg-white/10 hover:text-zinc-100",
                  )}
                  title="Toggle range comment (or press I / O)"
                >
                  <Icon name="Clock" className="size-3.5" />
                  Range
                </button>
              ) : null}

              <button
                type="button"
                onClick={() => setDraftTag((t) => (t === "fix" ? "rule" : "fix"))}
                className={cn(
                  "rounded border px-2 py-0.5 text-[10px] font-medium transition",
                  draftTag === "rule"
                    ? "border-cyan-400/40 bg-cyan-500/15 text-cyan-300"
                    : "border-white/10 bg-white/5 text-zinc-300 hover:bg-white/10",
                )}
                title={draftTag === "rule" ? "Remember for future videos" : "Fix this video only"}
              >
                {draftTag === "rule" ? "Rule" : "Fix"}
              </button>
            </div>
          )}

          <Button
            type="submit"
            size="sm"
            disabled={busyAction !== null || (draftText.trim() === "" && draftStrokes.length === 0)}
            className="h-6 bg-sky-500 px-2.5 text-[11px] font-medium text-slate-950 hover:bg-sky-400 disabled:opacity-40"
          >
            Add
          </Button>
        </div>
      </form>

      {/* Compact Chronological Comment Feed */}
      <div className="flex max-h-[34%] min-h-[100px] shrink-0 flex-col border-t border-white/10 bg-[#0e1015]">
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
              Scrub anywhere, click <strong>Draw</strong> (<kbd className="rounded bg-white/10 px-1">P</kbd>), or type a note.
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
                        ? "border-sky-400/50 bg-sky-500/10"
                        : "border-transparent bg-white/[0.03] hover:bg-white/[0.06]",
                      c.resolved && "opacity-55",
                    )}
                  >
                    <span className="mt-0.5 shrink-0 rounded bg-amber-500/15 px-1.5 py-0.5 font-mono text-[10px] text-amber-300">
                      {formatRange(c.timestampSec, c.endSec, timeMode, fps)}
                    </span>

                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        {c.tag === "rule" ? (
                          <span className="rounded bg-cyan-500/20 px-1 text-[9px] font-medium text-cyan-300">
                            RULE
                          </span>
                        ) : null}
                        {c.drawings.length > 0 ? (
                          <span className="rounded bg-amber-500/20 px-1 text-[9px] font-medium text-amber-300">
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
                        <Icon name="CircleCheck" className="size-3.5" />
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
