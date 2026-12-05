// Tests for saving every output of a result. Run with `npm test`.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import http from "node:http";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const require = createRequire(import.meta.url);
const core = require("../dist/core.js");
const paths = require("../dist/paths.js");

let tmp, out, server, base;

before(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "fal-save-")));
  server = http.createServer((req, res) => res.end(`bytes-for:${req.url}`));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  paths.disablePathRestrictions();
  delete process.env.FAL_OUTPUT_DIR;
  delete process.env.FAL_ALLOWED_DIRS;
  await new Promise((r) => server.close(r));
  await fs.rm(tmp, { recursive: true, force: true });
});
let n = 0;
beforeEach(async () => {
  out = path.join(tmp, `out-${++n}`);
  await fs.mkdir(out);
  process.env.FAL_OUTPUT_DIR = out;
  delete process.env.FAL_ALLOWED_DIRS;
  paths.enablePathRestrictions();
});

const images = (count) => ({ images: Array.from({ length: count }, (_, i) => ({ url: `${base}/img${i + 1}.png` })) });
const read = (p) => fs.readFile(p, "utf8");

test("collectOutputUrls finds every image and video, without duplicates", () => {
  const urls = core.collectOutputUrls({
    images: [{ url: "a" }, { url: "b" }, { url: "a" }],
    image: { url: "c" },
    video: { url: "v" },
    videos: [{ url: "w" }],
    seed: 1,
  });
  assert.deepEqual(urls.map((u) => u.url), ["a", "b", "c", "w", "v"]);
  assert.deepEqual(core.collectOutputUrls({ seed: 1 }), []);
});

test("numberedPath puts the number before the extension", () => {
  assert.equal(core.numberedPath("/x/scene.png", 1), "/x/scene.png");
  assert.equal(core.numberedPath("/x/scene.png", 3), "/x/scene-3.png");
  assert.equal(core.numberedPath("/x/noext", 2), "/x/noext-2");
});

test("a batch of four is saved as four files beside the named one", async () => {
  const target = path.join(out, "portrait.png");
  const saved = await core.saveAllOutputs(images(4), "vendor/model", target);
  assert.deepEqual(saved.map((f) => path.basename(f.path)), [
    "portrait.png", "portrait-2.png", "portrait-3.png", "portrait-4.png",
  ]);
  assert.equal(await read(path.join(out, "portrait.png")), "bytes-for:/img1.png");
  assert.equal(await read(path.join(out, "portrait-4.png")), "bytes-for:/img4.png");
});

test("auto-named batches land in the output folder with distinct names", async () => {
  const saved = await core.saveAllOutputs(images(3), "fal-ai/some/model");
  assert.equal(saved.length, 3);
  assert.equal(new Set(saved.map((f) => f.path)).size, 3);
  for (const f of saved) {
    assert.equal(path.dirname(f.path), out);
    assert.match(path.basename(f.path), /^some-model-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}(-\d+)?\.png$/);
  }
});

test("auto-naming never overwrites an existing file", async () => {
  const first = await core.saveAllOutputs(images(1), "m/x");
  await fs.writeFile(first[0].path, "keep me");
  // Same second, same model: the name would collide.
  const second = await core.saveAllOutputs(images(1), "m/x");
  if (second[0].path !== first[0].path) {
    assert.equal(await read(first[0].path), "keep me");
  } else {
    assert.fail("second save reused the first file's name");
  }
});

test("a single video is saved with an mp4 name", async () => {
  const saved = await core.saveAllOutputs({ video: { url: `${base}/clip.mp4` } }, "m/video");
  assert.equal(saved.length, 1);
  assert.match(saved[0].path, /\.mp4$/);
});

test("a result with no files saves nothing", async () => {
  assert.deepEqual(await core.saveAllOutputs({ text: "hello" }, "m/x"), []);
});

test("batch saving still respects the folder allow-list", async () => {
  const outside = path.join(tmp, "elsewhere", "x.png");
  await assert.rejects(core.saveAllOutputs(images(2), "m/x", outside), { name: "PathNotAllowedError" });
  await assert.rejects(fs.stat(path.join(tmp, "elsewhere")), { code: "ENOENT" });
});
