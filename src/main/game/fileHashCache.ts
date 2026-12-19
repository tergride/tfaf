import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, rename, stat, writeFile } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { asNumber, asObject, asString } from '../api/jsonApi.ts';

interface FileStamp {
  size: number;
  mtimeMs: number;
}

type Entry = FileStamp & ({ md5: string; sourceVersion?: number } | { crc32: number });

/**
 * Cache MD5 for game files and CRC32 for extracted media by size and modification time.
 * Reading the entire installation on every update would take seconds.
 */
export class FileHashCache {
  private readonly file: string;
  private readonly entries = new Map<string, Entry>();
  private dirty = false;

  private constructor(file: string) {
    this.file = file;
  }

  static async load(file: string): Promise<FileHashCache> {
    const cache = new FileHashCache(file);
    try {
      const stored = asObject(JSON.parse(await readFile(file, 'utf8')));
      for (const [key, value] of Object.entries(stored ?? {})) {
        const entry = asObject(value);
        const size = asNumber(entry?.size);
        const mtimeMs = asNumber(entry?.mtimeMs);
        if (size === null || mtimeMs === null) continue;
        const md5 = asString(entry?.md5);
        const crc32 = asNumber(entry?.crc32);
        if (md5) {
          const sourceVersion = asNumber(entry?.sourceVersion) ?? undefined;
          cache.entries.set(key, { size, mtimeMs, md5, sourceVersion });
        } else if (crc32 !== null && Number.isInteger(crc32) && crc32 >= 0 && crc32 <= 0xffffffff) {
          cache.entries.set(key, { size, mtimeMs, crc32 });
        }
      }
    } catch {
      // Missing or unreadable cache: every file is simply hashed again.
    }
    return cache;
  }

  /**
   * MD5 of the file, or null when it does not exist. `fresh` hashes the content even when size and time match, which
   * also catches a file damaged on disk.
   */
  async md5(file: string, fresh = false): Promise<string | null> {
    let info;
    try {
      info = await stat(file);
    } catch {
      return null;
    }
    const key = file.toLowerCase();
    const cached = this.entries.get(key);
    if (!fresh && cached && 'md5' in cached && cached.size === info.size && cached.mtimeMs === info.mtimeMs) {
      return cached.md5;
    }
    const hash = createHash('md5');
    await pipeline(createReadStream(file), hash);
    const md5 = hash.digest('hex');
    this.entries.set(key, { size: info.size, mtimeMs: info.mtimeMs, md5 });
    this.dirty = true;
    return md5;
  }

  /** Different archives may install different versions of the same voice bank at the same path. */
  mediaVerified(file: string, info: FileStamp, crc32: number): boolean {
    const entry = this.entries.get(file.toLowerCase());
    return !!entry && 'crc32' in entry && entry.crc32 === crc32 && entry.size === info.size && entry.mtimeMs === info.mtimeMs;
  }

  rememberMedia(file: string, { size, mtimeMs }: FileStamp, crc32: number): void {
    this.entries.set(file.toLowerCase(), { size, mtimeMs, crc32 });
    this.dirty = true;
  }

  /** A hint for reconstructing the original version words. The manifest still has to verify the whole file. */
  sourceVersion(file: string): number | undefined {
    const entry = this.entries.get(file.toLowerCase());
    return entry && 'md5' in entry ? entry.sourceVersion : undefined;
  }

  /** Records the MD5 of a file that was just written and verified. */
  async remember(file: string, md5: string, sourceVersion?: number): Promise<void> {
    const info = await stat(file);
    this.entries.set(file.toLowerCase(), { size: info.size, mtimeMs: info.mtimeMs, md5, sourceVersion });
    this.dirty = true;
  }

  async save(): Promise<void> {
    if (!this.dirty) {
      return;
    }
    const temp = `${this.file}.tmp`;
    await writeFile(temp, JSON.stringify(Object.fromEntries(this.entries)), 'utf8');
    await rename(temp, this.file);
    this.dirty = false;
  }
}
