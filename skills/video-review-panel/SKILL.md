---
name: video-review-panel
description: Submit edited videos, proxies, or live HyperFrames previews into Cloudroom's built-in Video Review panel and receive timestamped comments with annotated frame screenshots.
---

# Video Review Panel

Use this plugin whenever an edited video, proxy cut, or live HyperFrames composition is ready for human review inside Cloudroom.

## Submitting a cut for review

Call the `video_review_submit` tool (or run `room-cli video-review submit <path-or-url>`) with:
- `sourcePath`: path to the `.mp4`/`.mov`/`.webm` file, a HyperFrames project folder / `index.html`, or a live preview URL.
- `title`: short descriptive name (e.g. `"Episode 12 — Full Cut"`).
- `reviewId`: pass the existing `rev_...` ID when uploading a revised version (`V2`, `V3`, ...) so versions stack for side-by-side comparison.
- `notes`: optional 1-line summary of what changed.

After submitting, print the returned directive on its own line in your message:

```markdown
::video-review{id="rev_xxxxxxxx"}
```

Cloudroom renders an inline review card that opens the Frame.io-style review panel right next to the thread.

## Handling feedback

When the reviewer clicks **Send Feedback**, you receive a structured message with:
- Exact timestamps or ranges (`[0:12.4]` or `[0:12.4–0:16.0]`)
- Attached PNG screenshots showing any circles, arrows, or boxes drawn on the frame
- Tags:
  - `[FIX]` — change this video only.
  - `[REMEMBER AS RULE]` — apply to this video and ask whether to save the preference into permanent editing instructions.
  - `[NOTE]` — context or praise.

Apply all `[FIX]` items together, submit the new version with the same `reviewId`, and print the `::video-review{id="..."}` directive again.

When the reviewer clicks **Approve**, proceed to final high-res rendering or delivery.
