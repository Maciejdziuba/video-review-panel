import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createFakePluginHost, makeThreadResponse } from "@cloudroom-dev/plugin-sdk/testing";
import plugin from "../dist/server.js";

test("video-review-panel: submit V1+V2, stream Range 206, add drawing comment, send feedback with image, approve", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vrp-test-"));
  const v1Path = path.join(tmpDir, "cut-v1.mp4");
  const v2Path = path.join(tmpDir, "cut-v2.mp4");
  // Dummy bytes for Range test
  fs.writeFileSync(v1Path, Buffer.alloc(4096, 0x41));
  fs.writeFileSync(v2Path, Buffer.alloc(4096, 0x42));

  const sentMessages = [];
  const { bb: room, harness } = createFakePluginHost({
    pluginId: "video-review-panel",
    sdk: {
      threads: {
        get: async ({ threadId }) => makeThreadResponse({ id: threadId, projectId: "proj_test" }),
        send: async (args) => {
          sentMessages.push(args);
          return { ok: true, delivery: "sent" };
        },
      },
      environments: {
        get: async () => ({ id: "env_1", hostId: "host_local", path: tmpDir }),
      },
    },
  });

  await plugin(room);

  try {
    // 1. Submit V1 via native agent tool
    const rawV1 = await harness.behavior.callAgentTool(
      "video_review_submit",
      { sourcePath: v1Path, title: "Podcast Ep 1", fps: 30 },
      { threadId: "thr_abc", projectId: "proj_test" },
    );
    const v1 = JSON.parse(typeof rawV1 === "string" ? rawV1 : rawV1.content[0].text);
    assert.equal(v1.versionNumber, 1);
    assert.match(v1.directive, /^::video-review\{id="rev_/);

    // 2. Submit V2 to same review
    const v2 = await harness.behavior.callRpc("reviews_submit", {
      reviewId: v1.reviewId,
      sourcePath: v2Path,
      versionLabel: "V2",
      notes: "Tighter hook",
    });
    assert.equal(v2.versionNumber, 2);

    // 3. Fetch review detail & verify secure Range streaming
    const detail = await harness.behavior.callRpc("reviews_get", { reviewId: v1.reviewId });
    assert.equal(detail.versions.length, 2);
    const mediaPath = detail.versions[0].mediaUrl.replace("/api/v1/plugins/video-review-panel/http", "");

    // Without token -> 401
    const unauth = await harness.behavior.fetchHttp("GET", `/media?versionId=${v1.versionId}`);
    assert.equal(unauth.status, 401);

    // With token + Range -> 206 Partial Content
    const ranged = await harness.behavior.fetchHttp("GET", mediaPath, {
      headers: { range: "bytes=0-1023" },
    });
    assert.equal(ranged.status, 206);
    assert.equal(ranged.headers.get("content-range"), "bytes 0-1023/4096");

    // 4. Add comment with circle drawing + 1x1 PNG snapshot
    const tinyPng =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2XcAAAAASUVORK5CYII=";
    const cmt = await harness.behavior.callRpc("comments_add", {
      reviewId: v1.reviewId,
      versionId: v2.versionId,
      timestampSec: 65.4,
      endSec: 70.0,
      text: "Move logo slightly left",
      tag: "fix",
      drawings: [{ type: "circle", color: "#ff453a", width: 3.5, points: [[0.2, 0.2], [0.5, 0.5]] }],
      snapshotDataUrl: tinyPng,
    });
    assert.equal(cmt.timestampSec, 65.4);
    assert.ok(cmt.snapshotUrl, "snapshotUrl should be created");

    // 5. Send feedback back to thread -> wakes agent with text + attached image block
    const sent = await harness.behavior.callRpc("reviews_send_feedback", {
      reviewId: v1.reviewId,
      versionId: v2.versionId,
    });
    assert.equal(sent.sentCount, 1);
    assert.equal(sent.notifiedThread, true);
    assert.equal(sentMessages.length, 1);
    assert.equal(sentMessages[0].threadId, "thr_abc");
    assert.equal(sentMessages[0].input[0].type, "text");
    assert.match(sentMessages[0].input[0].text, /Move logo slightly left/);
    assert.equal(sentMessages[0].input[1].type, "image");
    assert.match(sentMessages[0].input[1].url, /^data:image\/png;base64,/);

    // 6. Approve -> marks approved & notifies thread
    const approved = await harness.behavior.callRpc("reviews_approve", {
      reviewId: v1.reviewId,
      versionId: v2.versionId,
      notifyAgent: true,
    });
    assert.equal(approved.status, "approved");
    assert.equal(approved.notifiedThread, true);
    assert.equal(sentMessages.length, 2);
  } finally {
    await harness.lifecycle.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
