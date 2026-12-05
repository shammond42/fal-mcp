// Tests for the local path allow-list. Run with `npm test` (builds first).
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const require = createRequire(import.meta.url);
const paths = require("../dist/paths.js");
const core = require("../dist/core.js");

let tmp; // canonical temp root for this run
let allowed; // an allowed folder
let outDir; // the auto-save folder
let outside; // a folder that is NOT allowed
let env;

before(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "fal-paths-")));
  allowed = path.join(tmp, "allowed");
  outDir = path.join(tmp, "out");
  outside = path.join(tmp, "outside");
  await fs.mkdir(path.join(allowed, "sub"), { recursive: true });
  await fs.mkdir(outDir);
  await fs.mkdir(outside);
  await fs.mkdir(path.join(tmp, "allowed-evil"));
  await fs.writeFile(path.join(allowed, "portrait.png"), "x");
  await fs.writeFile(path.join(outside, "secret.txt"), "secret");
  await fs.writeFile(path.join(tmp, "allowed-evil", "file.txt"), "x");
  // Symlinks inside the allowed folder that point out of it.
  await fs.symlink(path.join(outside, "secret.txt"), path.join(allowed, "link-to-secret"));
  await fs.symlink(outside, path.join(allowed, "link-to-outside-dir"));
  // A symlink that points at the allowed folder (a symlinked root).
  await fs.symlink(allowed, path.join(tmp, "allowed-link"));
  env = { FAL_ALLOWED_DIRS: allowed, FAL_OUTPUT_DIR: outDir };
});

after(async () => {
  paths.disablePathRestrictions();
  await fs.rm(tmp, { recursive: true, force: true });
});

beforeEach(() => {
  paths.enablePathRestrictions();
});

const refuses = (p, purpose = "read", e = env) =>
  assert.rejects(paths.assertPathAllowed(p, purpose, e), { name: "PathNotAllowedError" });

test("unrestricted mode allows anything (CLI behaviour)", async () => {
  paths.disablePathRestrictions();
  const p = path.join(outside, "secret.txt");
  assert.equal(await paths.assertPathAllowed(p, "read", env), p);
});

test("allows an existing file inside an allowed folder", async () => {
  const p = path.join(allowed, "portrait.png");
  assert.equal(await paths.assertPathAllowed(p, "read", env), p);
});

test("allows the allowed folder itself", async () => {
  assert.equal(await paths.assertPathAllowed(allowed, "read", env), allowed);
});

test("allows a new file in a not-yet-created subfolder", async () => {
  const p = path.join(allowed, "new", "deeper", "scene.png");
  assert.equal(await paths.assertPathAllowed(p, "write", env), p);
});

test("the auto-save folder is always allowed", async () => {
  const p = path.join(outDir, "clip.mp4");
  assert.equal(await paths.assertPathAllowed(p, "write", { FAL_OUTPUT_DIR: outDir }), p);
});

test("refuses a file outside the allowed folders", async () => {
  await refuses(path.join(outside, "secret.txt"));
  await refuses(path.join(outside, "new.png"), "write");
});

test("refuses .. traversal out of an allowed folder", async () => {
  await refuses(path.join(allowed, "..", "outside", "secret.txt"));
  await refuses(allowed + path.sep + ".." + path.sep + "outside" + path.sep + "new.png", "write");
});

test("refuses a sibling folder that shares the allowed folder's name prefix", async () => {
  await refuses(path.join(tmp, "allowed-evil", "file.txt"));
});

test("refuses a symlinked file that points outside", async () => {
  await refuses(path.join(allowed, "link-to-secret"));
});

test("refuses writing through a symlinked folder that points outside", async () => {
  await refuses(path.join(allowed, "link-to-outside-dir", "new.png"), "write");
});

test("accepts an allowed folder that is itself reached through a symlink", async () => {
  const viaLink = { FAL_ALLOWED_DIRS: path.join(tmp, "allowed-link"), FAL_OUTPUT_DIR: outDir };
  const p = path.join(tmp, "allowed-link", "portrait.png");
  assert.equal(
    await paths.assertPathAllowed(p, "read", viaLink),
    path.join(allowed, "portrait.png")
  );
});

test("refuses relative paths, empty paths and null bytes", async () => {
  await refuses("portrait.png");
  await refuses("");
  await refuses(path.join(allowed, "a\0b.png"));
});

test("supports several allowed folders", async () => {
  const two = { FAL_ALLOWED_DIRS: [allowed, outside].join(path.delimiter), FAL_OUTPUT_DIR: outDir };
  const p = path.join(outside, "secret.txt");
  assert.equal(await paths.assertPathAllowed(p, "read", two), p);
});

test("ignores relative entries in FAL_ALLOWED_DIRS", () => {
  const roots = paths.getAllowedRoots({
    FAL_ALLOWED_DIRS: ["relative/dir", allowed].join(path.delimiter),
    FAL_OUTPUT_DIR: outDir,
  });
  assert.deepEqual(roots, [allowed, outDir]);
});

test("with nothing configured, only the default auto-save folder is allowed", () => {
  assert.deepEqual(paths.getAllowedRoots({}), [path.join(os.homedir(), "Downloads")]);
});

test("uploadFile refuses a disallowed file before reading or uploading it", async () => {
  process.env.FAL_ALLOWED_DIRS = allowed;
  process.env.FAL_OUTPUT_DIR = outDir;
  try {
    await assert.rejects(core.uploadFile(path.join(outside, "secret.txt")), {
      name: "PathNotAllowedError",
    });
  } finally {
    delete process.env.FAL_ALLOWED_DIRS;
    delete process.env.FAL_OUTPUT_DIR;
  }
});

test("downloadFile refuses a disallowed destination before fetching", async () => {
  process.env.FAL_ALLOWED_DIRS = allowed;
  process.env.FAL_OUTPUT_DIR = outDir;
  try {
    // The URL is never contacted: the path check comes first.
    await assert.rejects(
      core.downloadFile("http://127.0.0.1:9/never", path.join(outside, "x.png")),
      { name: "PathNotAllowedError" }
    );
    await assert.rejects(fs.stat(path.join(outside, "x.png")), { code: "ENOENT" });
  } finally {
    delete process.env.FAL_ALLOWED_DIRS;
    delete process.env.FAL_OUTPUT_DIR;
  }
});

// ── Client roots ──

import { pathToFileURL } from "node:url";

test("client roots are ignored unless FAL_ALLOW_CLIENT_ROOTS is on", async () => {
  paths.setClientRoots([pathToFileURL(outside).href]);
  try {
    await refuses(path.join(outside, "secret.txt"));
    const on = { ...env, FAL_ALLOW_CLIENT_ROOTS: "1" };
    const p = path.join(outside, "secret.txt");
    assert.equal(await paths.assertPathAllowed(p, "read", on), p);
    assert.equal(await paths.assertPathAllowed(path.join(outside, "texture.png"), "write", on), path.join(outside, "texture.png"));
    // Still confined: a client root does not open its siblings.
    await refuses(path.join(tmp, "allowed-evil", "file.txt"), "read", on);
  } finally {
    paths.setClientRoots([]);
  }
});

test("replacing the client roots drops the old ones", async () => {
  const on = { ...env, FAL_ALLOW_CLIENT_ROOTS: "true" };
  paths.setClientRoots([pathToFileURL(outside).href]);
  paths.setClientRoots([]);
  await refuses(path.join(outside, "secret.txt"), "read", on);
});

test("client roots that are not local folders, or are too broad, are rejected", () => {
  const fsRoot = path.parse(os.homedir()).root;
  const result = paths.sanitizeClientRoots([
    pathToFileURL(outside).href,
    pathToFileURL(outside).href, // duplicate
    "https://example.com/project",
    "relative/path",
    pathToFileURL(fsRoot).href,
    pathToFileURL(os.homedir()).href,
  ]);
  assert.deepEqual(result.accepted, [outside]);
  assert.equal(result.rejected.length, 4);
  assert.ok(result.rejected.includes(os.homedir()));
});

test("the refusal message mentions client roots only when they are off", async () => {
  const p = path.join(outside, "secret.txt");
  await assert.rejects(paths.assertPathAllowed(p, "read", env), /FAL_ALLOW_CLIENT_ROOTS=1/);
  await assert.rejects(
    paths.assertPathAllowed(path.join(tmp, "allowed-evil", "file.txt"), "read", { ...env, FAL_ALLOW_CLIENT_ROOTS: "1" }),
    (err) => !/FAL_ALLOW_CLIENT_ROOTS/.test(err.message)
  );
});
