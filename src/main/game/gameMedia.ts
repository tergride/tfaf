// Voice-overs and videos of coop missions come as archives among the featured mod files. init_coop.lua mounts them
// from the movies and sounds folders next to bin, so they are unpacked there, as UpdaterUtil.extractMoviesAndSoundsIfPresent
// of the official client does.

import { link, mkdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileCrc32 } from '../vault/integrity.ts';
import { extractZip, readZipEntries, resolveEntryPath, type ZipEntry, ZipError } from '../vault/zip.ts';
import type { FileHashCache } from './fileHashCache.ts';

const MEDIA_FOLDERS = ['movies/', 'sounds/'];

/** Files of an archive that belong in movies/ or sounds/; none when the file is not a zip archive. */
export async function readMediaEntries(archive: string): Promise<ZipEntry[]> {
  let entries: ZipEntry[];
  try {
    entries = await readZipEntries(archive);
  } catch (error) {
    // An I/O error must not be cached as an archive with no media.
    if (error instanceof ZipError) return [];
    throw error;
  }
  return entries.filter(
    (entry) => !entry.isDirectory && MEDIA_FOLDERS.some((folder) => entry.name.toLowerCase().startsWith(folder)),
  );
}

interface MediaCheck {
  hashes?: FileHashCache;
  verify?: boolean;
  signal?: AbortSignal;
}

async function matchesMedia(file: string, entry: ZipEntry, { hashes, verify, signal }: MediaCheck): Promise<boolean> {
  try {
    const info = await stat(file);
    if (info.size !== entry.uncompressedSize) return false;
    if (!verify && hashes?.mediaVerified(file, info, entry.crc32)) return true;
    if ((await fileCrc32(file, signal)) !== entry.crc32) return false;
    hashes?.rememberMedia(file, info, entry.crc32);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** A replaced archive needs extraction even when the previous media have the same size. */
export async function staleMediaEntries(
  entries: ZipEntry[],
  root: string,
  archiveChanged: boolean,
  check: MediaCheck = {},
): Promise<ZipEntry[]> {
  if (archiveChanged) {
    return entries;
  }
  const stale: ZipEntry[] = [];
  for (const entry of entries) {
    check.signal?.throwIfAborted();
    if (!(await matchesMedia(resolveEntryPath(root, entry.name), entry, check))) {
      stale.push(entry);
    }
  }
  return stale;
}

export interface UnpackMediaOptions {
  /** A folder where the same archive is already unpacked; its copies are shared with hard links instead. */
  linkFrom?: string | null;
  signal?: AbortSignal;
  onProgress?: (fraction: number) => void;
}

/**
 * Unpacks entries of an archive under `root`. An old copy is deleted rather than overwritten: it may be a hard link
 * that another folder shares.
 */
export async function unpackMedia(
  archive: string,
  root: string,
  entries: ZipEntry[],
  { linkFrom = null, signal, onProgress }: UnpackMediaOptions = {},
): Promise<void> {
  const toExtract = new Set<string>();
  for (const entry of entries) {
    signal?.throwIfAborted();
    const target = resolveEntryPath(root, entry.name);
    await rm(target, { force: true });
    if (linkFrom) {
      const source = resolveEntryPath(linkFrom, entry.name);
      try {
        if (await matchesMedia(source, entry, { signal })) {
          signal?.throwIfAborted();
          await mkdir(path.dirname(target), { recursive: true });
          await link(source, target);
          continue;
        }
      } catch (error) {
        // The main copy is optional. A locked source or unavailable hard links still allow extraction.
        signal?.throwIfAborted();
        if (!(error instanceof Error) || error.name === 'AbortError' || !('code' in error)) throw error;
      }
    }
    toExtract.add(entry.name);
  }
  if (toExtract.size === 0) {
    return;
  }
  try {
    await extractZip(archive, root, { filter: (entry) => toExtract.has(entry.name), signal, onProgress });
  } catch (error) {
    // A partly written file could have the right size by chance; without it the next update unpacks it again.
    await Promise.all([...toExtract].map((name) => rm(resolveEntryPath(root, name), { force: true })));
    throw error;
  }
}
