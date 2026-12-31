import { mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import nodePath from 'node:path';
import type { SandboxContext } from '@repo/ai';
import logger from '@/lib/logger';
import { mapConcurrent } from '@/lib/utils/concurrency';
import {
  RESERVED_SITE_NAMES,
  resolveWithin,
  siteRoot,
  sitesRoot,
  siteUrl,
} from './paths';

const COPIES_AT_ONCE = 4;

// Limits keep a single deploy from exhausting host disk or hanging on a huge
// build directory. Static sites are small; these are generous ceilings.
const MAX_FILES = 2000;
const MAX_TOTAL_BYTES = 200 * 1024 * 1024; // 200 MB
const MAX_FILE_BYTES = 50 * 1024 * 1024; // 50 MB

type Session = SandboxContext['session'];

export type DeployResult =
  | { ok: true; fileCount: number; totalBytes: number }
  | { ok: false; error: string };

/** A rejected-by-default check on each relative path from the sandbox. */
function isSafeRelative(relative: string): boolean {
  if (!relative || relative.includes('\0') || nodePath.isAbsolute(relative)) {
    return false;
  }
  return relative
    .split('/')
    .every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

async function listSandboxFiles(
  session: Session,
  sourceDir: string
): Promise<{ path: string; size: number }[]> {
  // -type f excludes symlinks, so we never copy a link that points outside the
  // build directory. Paths come back relative to sourceDir (find . -type f).
  const result = await session.run({
    command: 'find . -type f -printf "%s\\t%P\\n"',
    workingDirectory: sourceDir,
  });
  if (result.exitCode !== 0) {
    throw new Error(result.stderr || `Could not list files in ${sourceDir}`);
  }
  return result.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => {
      const [size = '', ...path] = line.split('\t');
      return { path: path.join('\t'), size: Number(size) };
    });
}

/**
 * Copy a built static site out of the E2B sandbox to the host, file by file,
 * validating every destination path stays within the site root. Builds into a
 * staging directory, then atomically swaps it into place so a half-finished or
 * malicious deploy never leaves a partial site live.
 *
 * When `page` is given (e.g. `home` or `docs/intro`), only that sub-path of the
 * site is swapped — the rest of the site is left untouched, so pages can be
 * published incrementally. Without `page`, the whole site is replaced.
 */
export async function deploySiteFromSandbox({
  name,
  page,
  session,
  sourceDir,
}: {
  name: string;
  page?: string;
  session: Session;
  sourceDir: string;
}): Promise<DeployResult> {
  const files = await listSandboxFiles(session, sourceDir);
  if (files.length === 0) {
    return { error: `No files found in ${sourceDir}.`, ok: false };
  }
  if (files.length > MAX_FILES) {
    return {
      error: `Too many files (${files.length} > ${MAX_FILES}).`,
      ok: false,
    };
  }

  // Judged by the listing, before a byte is read: a file over the limit used
  // to be pulled into kyto's own memory first, and the error was the sandbox's
  // "over 64 MB, too large to read whole" (#421).
  const megabytes = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  const oversized = files.filter(({ size }) => size > MAX_FILE_BYTES);
  if (oversized.length > 0) {
    return {
      error: `Too big for a site: ${oversized.map(({ path, size }) => `${path} is ${megabytes(size)}`).join(', ')}. A site serves files up to 50 MB each, 200 MB in all. To keep it on the page, make it smaller first (a video: ffmpeg with a lower bitrate or resolution). To hand someone the full file instead, send it with uploadFile, which splits anything over 1 GB itself.`,
      ok: false,
    };
  }
  const listedBytes = files.reduce((sum, { size }) => sum + size, 0);
  if (listedBytes > MAX_TOTAL_BYTES) {
    return {
      error: `This folder is ${megabytes(listedBytes)}, and a site holds 200 MB in all. The biggest: ${[
        ...files,
      ]
        .sort((a, b) => b.size - a.size)
        .slice(0, 5)
        .map(({ path, size }) => `${path} (${megabytes(size)})`)
        .join(', ')}.`,
      ok: false,
    };
  }

  const siteDir = siteRoot(name);
  // Destination is the whole site, or — for a single-page deploy — a contained
  // sub-path within it. resolveWithin rejects any traversal outside the site.
  let finalRoot = siteDir;
  if (page) {
    const resolved = resolveWithin(siteDir, page);
    if (!resolved || resolved === siteDir) {
      return { error: `Invalid page path: ${page}`, ok: false };
    }
    finalRoot = resolved;
  }
  const staging = nodePath.join(
    sitesRoot(),
    '.staging',
    `${name}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  );

  try {
    await mkdir(staging, { recursive: true });

    const targets: { dest: string; relative: string }[] = [];
    for (const { path: relative } of files) {
      if (!isSafeRelative(relative)) {
        return { error: `Unsafe path in build: ${relative}`, ok: false };
      }
      const dest = resolveWithin(staging, relative);
      if (!dest) {
        return { error: `Path escapes site root: ${relative}`, ok: false };
      }
      targets.push({ dest, relative });
    }
    let unread: string | undefined;
    const sizes = await mapConcurrent({
      items: targets,
      limit: COPIES_AT_ONCE,
      run: async ({ dest, relative }) => {
        // One missing file already fails the deploy; don't copy the rest.
        const bytes = unread
          ? undefined
          : await session.readBinaryFile({
              path: nodePath.posix.join(sourceDir, relative),
            });
        if (!bytes) {
          unread ??= relative;
          return 0;
        }
        await mkdir(nodePath.dirname(dest), { recursive: true });
        await writeFile(dest, bytes);
        return bytes.byteLength;
      },
    });
    if (unread) {
      return { error: `Could not read ${unread} from sandbox.`, ok: false };
    }
    const totalBytes = sizes.reduce((sum, size) => sum + size, 0);

    // Atomic swap: replace the existing site (or page sub-path) in one rename.
    // For a page deploy the parent dirs may not exist yet, and siblings must
    // survive — so only the page sub-path is removed, not the whole site.
    await mkdir(nodePath.dirname(finalRoot), { recursive: true });
    await rm(finalRoot, { force: true, recursive: true });
    await rename(staging, finalRoot);

    logger.info(
      { fileCount: files.length, name, totalBytes },
      '[sites] deployed site'
    );
    return { fileCount: files.length, ok: true, totalBytes };
  } finally {
    await rm(staging, { force: true, recursive: true }).catch(() => {
      // best-effort cleanup; the staging dir is unique per deploy
    });
  }
}

/** Remove a deployed site (or a single page within it) from the host. */
export async function removeSite(name: string, page?: string): Promise<void> {
  const siteDir = siteRoot(name);
  let target = siteDir;
  if (page) {
    const resolved = resolveWithin(siteDir, page);
    if (!resolved || resolved === siteDir) {
      throw new Error(`Invalid page path: ${page}`);
    }
    target = resolved;
  }
  await rm(target, { force: true, recursive: true });
  logger.info({ name, page }, '[sites] removed site');
}

export interface DeployedSite {
  name: string;
  url: string;
}

/** List the sites currently published on the host (top-level dirs under the
 * sites root, excluding reserved/internal names). */
export async function listSites(): Promise<DeployedSite[]> {
  const entries = await readdir(sitesRoot(), { withFileTypes: true }).catch(
    () => []
  );
  return entries
    .filter(
      (entry) =>
        entry.isDirectory() &&
        !entry.name.startsWith('.') &&
        !RESERVED_SITE_NAMES.has(entry.name)
    )
    .map((entry) => ({ name: entry.name, url: siteUrl(entry.name) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}
