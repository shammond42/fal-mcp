import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";

// ── Local path allow-list ──
//
// The MCP server is driven by a model, so it must not be able to read or write
// arbitrary files. When restrictions are enabled, every local path the server
// touches has to sit inside an allowed root:
//
//   - each directory listed in FAL_ALLOWED_DIRS (separated by the platform's
//     path delimiter, ":" on macOS/Linux and ";" on Windows)
//   - the auto-save directory (FAL_OUTPUT_DIR, or ~/Downloads when unset)
//
// The CLI is run by a person in a terminal and stays unrestricted unless it
// opts in by calling enablePathRestrictions().

export class PathNotAllowedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PathNotAllowedError";
  }
}

let restricted = false;

export function enablePathRestrictions(): void {
  restricted = true;
}

export function disablePathRestrictions(): void {
  restricted = false;
}

export function pathRestrictionsEnabled(): boolean {
  return restricted;
}

export function getOutputDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.FAL_OUTPUT_DIR || path.join(os.homedir(), "Downloads");
}

/** Configured roots, as written by the user (absolute, not yet canonical). */
export function getAllowedRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  const listed = (env.FAL_ALLOWED_DIRS || "")
    .split(path.delimiter)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  const roots: string[] = [];
  for (const dir of [...listed, getOutputDir(env)]) {
    // Relative roots would depend on the server's working directory, which the
    // user does not control under an MCP client. Ignore them.
    if (!path.isAbsolute(dir)) continue;
    const normalized = path.resolve(dir);
    if (!roots.includes(normalized)) roots.push(normalized);
  }
  return roots;
}

/**
 * Resolve symlinks for a path that may not exist yet: canonicalize the nearest
 * existing ancestor, then re-attach the remaining segments. This is what lets a
 * not-yet-created output file be checked against its real location.
 */
async function canonicalize(target: string): Promise<string> {
  let current = path.resolve(target);
  const pending: string[] = [];

  for (;;) {
    try {
      const real = await fs.realpath(current);
      return pending.length ? path.join(real, ...pending.reverse()) : real;
    } catch (err: any) {
      if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") throw err;
      const parent = path.dirname(current);
      if (parent === current) {
        // Reached the filesystem root without finding anything that exists.
        return path.resolve(target);
      }
      pending.push(path.basename(current));
      current = parent;
    }
  }
}

function isInside(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  if (rel === "") return true;
  return !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * Check a local path against the allow-list and return its canonical form.
 * A no-op (returning the resolved path) when restrictions are not enabled.
 */
export async function assertPathAllowed(
  target: string,
  purpose: "read" | "write",
  env: NodeJS.ProcessEnv = process.env
): Promise<string> {
  if (!restricted) return path.resolve(target);

  if (typeof target !== "string" || target.length === 0) {
    throw new PathNotAllowedError("No file path was given.");
  }
  if (target.includes("\0")) {
    throw new PathNotAllowedError("File path contains a null byte.");
  }
  if (!path.isAbsolute(target)) {
    throw new PathNotAllowedError(
      `Refusing to ${purpose} "${target}": use an absolute path.`
    );
  }

  const candidate = await canonicalize(target);
  const roots = getAllowedRoots(env);

  for (const root of roots) {
    const realRoot = await canonicalize(root);
    if (isInside(realRoot, candidate)) return candidate;
  }

  const listing = roots.length
    ? roots.map((r) => `  - ${r}`).join("\n")
    : "  (none configured)";
  throw new PathNotAllowedError(
    `Refusing to ${purpose} "${target}": it is outside the allowed folders.\n` +
      `Allowed folders:\n${listing}\n` +
      `Add folders with the FAL_ALLOWED_DIRS environment variable ` +
      `(separate several with "${path.delimiter}").`
  );
}
