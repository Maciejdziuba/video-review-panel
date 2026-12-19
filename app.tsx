import "./styles.css";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import {
  definePluginApp,
  useRealtime,
  useRoomNavigate,
  useRpc,
  type PluginFileOpenerProps,
  type PluginMessageDirectiveProps,
  type PluginThreadPanelProps,
} from "@cloudroom-dev/plugin-sdk/app";
import { toast } from "sonner";
import type { ReviewDetail, ReviewSummary, SourceKind, rpcContract } from "./server";
import { ReviewPlayer } from "./components/review/ReviewPlayer";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

const THREAD_PANEL_ACTION_ID = "review";

function StatusBadge({ status }: { status: ReviewSummary["status"] }) {
  const cls =
    status === "approved"
      ? "bg-emerald-500/15 text-emerald-400 border-emerald-500/30"
      : status === "changes_requested"
        ? "bg-amber-500/15 text-amber-300 border-amber-500/30"
        : "bg-zinc-500/15 text-zinc-300 border-zinc-500/30";
  const label =
    status === "approved" ? "Approved" : status === "changes_requested" ? "Revising" : "In Review";
  return (
    <span className={cn("inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-medium", cls)}>
      {label}
    </span>
  );
}

function QuickSubmitForm({
  threadId,
  onCreated,
}: {
  threadId?: string | null;
  onCreated: (reviewId: string) => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [sourcePath, setSourcePath] = useState("");
  const [title, setTitle] = useState("");
  const [sourceKind, setSourceKind] = useState<"auto" | SourceKind>("auto");
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const cleaned = sourcePath.trim();
    if (!cleaned || busy) return;
    setBusy(true);
    try {
      const res = await rpc.call("reviews_submit", {
        sourcePath: cleaned,
        ...(title.trim() ? { title: title.trim() } : {}),
        ...(sourceKind !== "auto" ? { sourceKind } : {}),
        ...(threadId ? { threadId } : {}),
      });
      setSourcePath("");
      setTitle("");
      toast.success(`Opened review (V${res.versionNumber})`);
      onCreated(res.reviewId);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not open review");
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} className="space-y-2 rounded-lg border border-border bg-card p-3">
      <div className="flex flex-wrap items-center gap-2">
        <Input
          value={sourcePath}
          onChange={(e) => setSourcePath(e.target.value)}
          placeholder="Video file path (.mp4/.mov), URL, or HyperFrames folder / preview URL…"
          className="h-8 min-w-[200px] flex-1 text-xs"
        />
        <Input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="Title (optional)"
          className="h-8 w-40 text-xs"
        />
        <div className="flex items-center rounded-md border border-border bg-background p-0.5 text-[11px]">
          {(
            [
              { id: "auto", label: "Auto" },
              { id: "file", label: "Video" },
              { id: "hyperframes", label: "HyperFrames" },
            ] as const
          ).map((opt) => (
            <button
              key={opt.id}
              type="button"
              onClick={() => setSourceKind(opt.id)}
              className={cn(
                "rounded px-2 py-0.5 transition",
                sourceKind === opt.id
                  ? "bg-accent text-accent-foreground font-medium"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {opt.label}
            </button>
          ))}
        </div>
        <Button type="submit" size="sm" disabled={busy || sourcePath.trim() === ""} className="h-8 text-xs">
          <Icon name="Plus" className="mr-1 size-3.5" />
          Open
        </Button>
      </div>
    </form>
  );
}

/**
 * Side panel rendered inside any thread via `threadPanelAction` (layout: "flush").
 */
function ThreadReviewPanel({ threadId, params }: PluginThreadPanelProps) {
  const rpc = useRpc<typeof rpcContract>();
  const initialId =
    params && typeof params === "object" && !Array.isArray(params) && typeof params.reviewId === "string"
      ? params.reviewId
      : null;

  const [activeReviewId, setActiveReviewId] = useState<string | null>(initialId);
  const [threadReviews, setThreadReviews] = useState<ReviewSummary[] | null>(null);

  useEffect(() => {
    if (initialId) setActiveReviewId(initialId);
  }, [initialId]);

  const loadList = useCallback(async () => {
    try {
      const res = await rpc.call("reviews_list", { threadId });
      setThreadReviews(res.reviews);
      setActiveReviewId((prev) => prev ?? res.reviews[0]?.id ?? null);
    } catch {
      setThreadReviews([]);
    }
  }, [rpc, threadId]);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  useRealtime("reviews-changed", () => {
    void loadList();
  });

  if (activeReviewId) {
    return (
      <ReviewPlayer
        reviewId={activeReviewId}
        onBack={threadReviews && threadReviews.length > 1 ? () => setActiveReviewId(null) : undefined}
      />
    );
  }

  return (
    <div className="flex h-full flex-col gap-4 overflow-y-auto p-4">
      <div>
        <h3 className="text-sm font-medium">Video Review</h3>
        <p className="mt-0.5 text-xs text-muted-foreground">
          Open a rendered video or live HyperFrames preview to scrub, draw annotations, and send feedback straight to this thread.
        </p>
      </div>

      <QuickSubmitForm threadId={threadId} onCreated={(id) => setActiveReviewId(id)} />

      {threadReviews && threadReviews.length > 0 ? (
        <div className="space-y-1.5">
          <div className="text-[11px] font-medium text-muted-foreground">In this thread</div>
          {threadReviews.map((r) => (
            <button
              key={r.id}
              type="button"
              onClick={() => setActiveReviewId(r.id)}
              className="flex w-full items-center justify-between gap-2 rounded-lg border border-border bg-card px-3 py-2 text-left text-xs hover:bg-accent/50"
            >
              <div className="min-w-0">
                <div className="truncate font-medium">{r.title}</div>
                <div className="mt-0.5 text-[11px] text-muted-foreground">
                  V{r.latestVersionNumber} · {r.openCommentCount} open comment{r.openCommentCount === 1 ? "" : "s"}
                </div>
              </div>
              <StatusBadge status={r.status} />
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Inline chat card triggered when an agent prints `::video-review{id="rev_..."}`.
 */
function ReviewDirectiveCard({ attributes, source }: PluginMessageDirectiveProps) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useRoomNavigate();
  const reviewId = attributes.id?.trim();

  const [detail, setDetail] = useState<ReviewDetail | null>(null);
  const [failed, setFailed] = useState(false);

  const load = useCallback(async () => {
    if (!reviewId) return;
    try {
      const d = await rpc.call("reviews_get", { reviewId });
      setDetail(d);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, [rpc, reviewId]);

  useEffect(() => {
    void load();
  }, [load]);

  useRealtime("reviews-changed", (payload) => {
    const p = payload as { reviewId?: string } | null;
    if (!p?.reviewId || p.reviewId === reviewId) {
      void load();
    }
  });

  if (!reviewId || failed) {
    return <code className="text-xs text-muted-foreground">{source}</code>;
  }

  const latest = detail?.versions[detail.versions.length - 1];
  const openCount = detail ? detail.comments.filter((c) => !c.resolved).length : 0;

  const openPanel = () => {
    const opened = navigate.openThreadPanel({
      actionId: THREAD_PANEL_ACTION_ID,
      title: detail?.title ?? "Video Review",
      params: { reviewId },
    });
    if (!opened) {
      navigate.toPluginPanel("video-reviews", { subPath: reviewId });
    }
  };

  return (
    <div className="my-2 flex items-center justify-between gap-3 rounded-lg border border-border bg-card px-3.5 py-2.5 shadow-sm">
      <div className="flex min-w-0 items-center gap-2.5">
        <div className="flex size-8 shrink-0 items-center justify-center rounded-md bg-sky-500/15 text-sky-400">
          <Icon name="FileVideo" className="size-4" />
        </div>
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="truncate text-sm font-medium">{detail?.title ?? "Loading video review…"}</span>
            {latest ? (
              <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                {latest.label}
              </span>
            ) : null}
            {detail ? <StatusBadge status={detail.status} /> : null}
          </div>
          <div className="mt-0.5 text-xs text-muted-foreground">
            {latest?.sourceKind === "hyperframes" ? "Live HyperFrames preview" : "Video cut"}
            {detail ? ` · ${openCount} open comment${openCount === 1 ? "" : "s"}` : ""}
          </div>
        </div>
      </div>

      <Button
        size="sm"
        onClick={openPanel}
        className="h-8 shrink-0 bg-sky-500 text-xs font-medium text-slate-950 hover:bg-sky-400"
      >
        <Icon name="Play" className="mr-1.5 size-3.5" />
        Review
      </Button>
    </div>
  );
}

/**
 * File opener for .mp4 / .mov / .webm files clicked anywhere in Cloudroom.
 */
function VideoFileOpener({ path, source, Original }: PluginFileOpenerProps) {
  const rpc = useRpc<typeof rpcContract>();
  const [resolved, setResolved] = useState<{ reviewId: string; versionId: string } | null>(null);
  const [fallback, setFallback] = useState(false);

  const sourceKind = source.kind;
  const threadId = source.threadId ?? null;
  const environmentId = source.environmentId ?? null;
  const projectId = source.projectId ?? null;
  const hostId = source.experimental_hostId ?? null;

  useEffect(() => {
    let cancelled = false;
    setResolved(null);
    setFallback(false);
    rpc
      .call("reviews_resolve_file", {
        path,
        sourceKind,
        threadId,
        environmentId,
        projectId,
        hostId,
      })
      .then((res) => {
        if (!cancelled) setResolved({ reviewId: res.reviewId, versionId: res.versionId });
      })
      .catch(() => {
        if (!cancelled) setFallback(true);
      });
    return () => {
      cancelled = true;
    };
  }, [rpc, path, sourceKind, threadId, environmentId, projectId, hostId]);

  if (fallback) return <Original />;
  if (!resolved) {
    return (
      <div className="flex h-full items-center justify-center bg-[#0c0d10] text-xs text-zinc-400">
        Opening video review…
      </div>
    );
  }
  return <ReviewPlayer reviewId={resolved.reviewId} initialVersionId={resolved.versionId} />;
}

/**
 * Top-level sidebar page listing all video reviews across projects & threads.
 */
function ReviewsNavPage({ subPath }: { subPath: string }) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useRoomNavigate();
  const [reviews, setReviews] = useState<ReviewSummary[] | null>(null);

  const selectedId = subPath.trim().replace(/^\/+|\/+$/g, "") || null;

  const refresh = useCallback(async () => {
    try {
      const res = await rpc.call("reviews_list", {});
      setReviews(res.reviews);
    } catch {
      setReviews([]);
    }
  }, [rpc]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useRealtime("reviews-changed", () => {
    void refresh();
  });

  if (selectedId) {
    return (
      <div className="h-full min-h-0 w-full">
        <ReviewPlayer
          reviewId={selectedId}
          onBack={() => navigate.toPluginPanel("video-reviews", { subPath: "" })}
        />
      </div>
    );
  }

  return (
    <div className="h-full min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-4xl space-y-4 px-4 py-4 md:px-6">
        <QuickSubmitForm
          onCreated={(id) => navigate.toPluginPanel("video-reviews", { subPath: id })}
        />

        {reviews === null ? (
          <div className="rounded-lg border border-dashed border-border p-8 text-center text-sm text-muted-foreground">
            Loading reviews…
          </div>
        ) : reviews.length === 0 ? (
          <div className="rounded-lg border border-dashed border-border p-8 text-center text-sm text-muted-foreground">
            No reviews yet. Open a video file or HyperFrames preview above, or let an agent call{" "}
            <code>video_review_submit</code>.
          </div>
        ) : (
          <div className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
            {reviews.map((rev) => (
              <div
                key={rev.id}
                onClick={() => navigate.toPluginPanel("video-reviews", { subPath: rev.id })}
                className="flex cursor-pointer items-center justify-between gap-3 px-4 py-3 transition hover:bg-accent/40"
              >
                <div className="flex min-w-0 items-center gap-3">
                  <div className="flex size-8 shrink-0 items-center justify-center rounded-md bg-sky-500/15 text-sky-400">
                    <Icon name="FileVideo" className="size-4" />
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-sm font-medium">{rev.title}</span>
                      <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                        V{rev.latestVersionNumber}
                      </span>
                      {rev.latestSourceKind === "hyperframes" ? (
                        <span className="rounded bg-sky-500/15 px-1.5 py-0.5 text-[10px] text-sky-400">
                          Live Preview
                        </span>
                      ) : null}
                    </div>
                    <div className="mt-0.5 text-xs text-muted-foreground">
                      {rev.openCommentCount} open comment{rev.openCommentCount === 1 ? "" : "s"}
                      {rev.unsentCommentCount > 0 ? ` · ${rev.unsentCommentCount} unsent` : ""}
                    </div>
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-2">
                  <StatusBadge status={rev.status} />
                  {rev.threadId ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-7 px-2 text-xs text-muted-foreground"
                      onClick={(e) => {
                        e.stopPropagation();
                        navigate.toThread(rev.threadId!);
                      }}
                    >
                      Thread
                    </Button>
                  ) : null}
                  <Button
                    variant="ghost"
                    size="icon"
                    className="size-7 text-muted-foreground hover:text-destructive"
                    aria-label="Delete review"
                    onClick={(e) => {
                      e.stopPropagation();
                      void rpc.call("reviews_delete", { reviewId: rev.id }).then(() => refresh());
                    }}
                  >
                    <Icon name="Trash2" className="size-3.5" />
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.threadPanelAction({
    id: THREAD_PANEL_ACTION_ID,
    title: "Video Review",
    icon: "FileVideo",
    layout: "flush",
    component: ThreadReviewPanel,
  });

  app.slots.messageDirective({
    id: "video-review",
    component: ReviewDirectiveCard,
  });

  app.slots.fileOpener({
    id: "video-file",
    title: "Video Review",
    extensions: ["mp4", "mov", "webm", "m4v"],
    component: VideoFileOpener,
  });

  app.slots.navPanel({
    id: "video-reviews",
    title: "Video Reviews",
    icon: "FileVideo",
    path: "video-reviews",
    component: ReviewsNavPage,
  });
});
