# Video Review Panel (`video-review-panel`)

A minimalistic, Frame.io-inspired video and live preview review panel built as a [Cloudroom](https://cloudroom.dev) plugin.

Review rendered videos (`.mp4`, `.mov`, `.webm`) or live pre-render **HyperFrames** previews right beside your editing agent thread — scrub frame-by-frame, draw circles/arrows on frames, leave timestamped or range comments, compare V1/V2 with a wipe slider, and send visual feedback straight back to the agent with one click.

## Features

- **In-thread side panel & inline cards** — Agents call `video_review_submit` and emit `::video-review{id="..."}` to render a clickable review card in chat.
- **Click any video file** — Registers as a `.mp4`/`.mov`/`.webm` opener inside Cloudroom.
- **Frame.io-style review UX** — Auto-pauses when typing or drawing, locks exact frame timecode, timeline comment pins, `I`/`O` range comments, and `Space`/`J`/`K`/`L`/`←`/`→`/`C`/`P` shortcuts.
- **Visual annotations sent to the agent** — Draw circles, arrows, boxes, or freehand strokes directly on the frame. Clicking **Send** captures annotated frame snapshots and attaches them directly to the thread message so vision models see exactly what you circled.
- **Fix vs Rule tags** — Tag feedback as a one-off **Fix** or a reusable **Rule** for future edits.
- **Version stacking & wipe compare** — Submit V2/V3 to the same `reviewId` and scrub with a synced split-screen comparison slider.
- **Live pre-render previews** — Load a HyperFrames project folder or preview URL to review and annotate before rendering.
- **Local & Cloud threads** — Streams local files with HTTP Range support and resolves remote/cloud host files through Cloudroom's preview API.

## Install

```bash
room-cli plugin install https://github.com/Maciejdziuba/video-review-panel
```

Or install locally for development:

```bash
git clone https://github.com/Maciejdziuba/video-review-panel
cd video-review-panel
npm install
room-cli plugin install .
```

## Agent Usage

Agents automatically get two native tools and a bundled skill:

- `video_review_submit` — Submit a video file, URL, or HyperFrames preview (pass `reviewId` to add V2/V3).
- `video_review_get_feedback` — Read timestamped comments, tags, and approval status.

CLI equivalents:

```bash
room-cli video-review submit ./out/cut-v1.mp4 --title "Episode 12"
room-cli video-review submit ./out/cut-v2.mp4 --review rev_xxxxxxxx --label "V2"
room-cli video-review list
room-cli video-review feedback rev_xxxxxxxx
```

## Keyboard Shortcuts

| Key | Action |
| --- | --- |
| `Space` / `K` | Play / Pause |
| `←` / `→` | Step 1 frame (`Shift` for 10 frames) |
| `J` / `L` | Jump ±1 second |
| `C` | Pause & focus comment box |
| `P` | Toggle draw tool (Circle) |
| `I` / `O` | Mark comment range In / Out |
| `Cmd/Ctrl + Z` | Undo last stroke |
| `Esc` | Clear tool / range / selection |

## License

MIT
