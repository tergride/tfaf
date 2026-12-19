import { createHash } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { t } from '../i18n.ts';

// Only the original 32-bit FA build has version words at these offsets (ForgedAllianceExePatcher).
const VERSION_ADDRESSES = [0xd3d40, 0x47612d, 0x476666] as const;
const ORIGINAL_TIMESTAMP = 1246382367;
const PRODUCT_NAME = Buffer.from('ProductName\0', 'utf16le');

type Engine = { kind: 'original'; version: number } | { kind: 'rebuilt' } | { kind: 'unknown' };

/** Read the product string only from the PE version resource, never from arbitrary strings in the executable. */
function productName(image: Buffer, pe: number): string | null {
  const optional = pe + 24;
  const sectionStart = optional + image.readUInt16LE(pe + 20);
  const magic = image.readUInt16LE(optional);
  if (magic !== 0x10b && magic !== 0x20b) return null;
  const directories = optional + (magic === 0x10b ? 96 : 112);
  if (directories + 24 > sectionStart || sectionStart > image.length) return null;
  const rva = image.readUInt32LE(directories + 16);
  const size = image.readUInt32LE(directories + 20);
  const count = image.readUInt16LE(pe + 6);
  if (!rva || !size || sectionStart + count * 40 > image.length) return null;
  for (let i = 0; i < count; i++) {
    const section = sectionStart + i * 40;
    const offset = rva - image.readUInt32LE(section + 12);
    if (offset < 0 || offset + size > image.readUInt32LE(section + 16)) continue;
    const start = image.readUInt32LE(section + 20) + offset;
    if (start + size > image.length) return null;
    const resources = image.subarray(start, start + size);
    // RT_VERSION -> resource name -> language -> data entry. Offsets are relative to the resource directory.
    let directory = 0;
    for (let depth = 0; depth < 3; depth++) {
      if (directory + 16 > size) return null;
      const entries = resources.readUInt16LE(directory + 12) + resources.readUInt16LE(directory + 14);
      const end = directory + 16 + entries * 8;
      if (end > size) return null;
      let entry = directory + 16;
      if (depth === 0) {
        while (entry < end && resources.readUInt32LE(entry) !== 16) entry += 8;
      }
      if (entry === end) return null;
      const child = resources.readUInt32LE(entry + 4);
      if ((child >= 0x80000000) !== (depth < 2)) return null;
      directory = child & 0x7fffffff;
    }
    if (directory + 16 > size) return null;
    const data = resources.readUInt32LE(directory) - rva;
    const length = resources.readUInt32LE(directory + 4);
    if (data < 0 || data + length > size) return null;
    const version = resources.subarray(data, data + length);
    const key = version.indexOf(PRODUCT_NAME);
    if (key < 6 || (key - 6) % 4 !== 0 || version.readUInt16LE(key - 2) !== 1) return null;
    const value = key + PRODUCT_NAME.length + 2;
    const end = value + version.readUInt16LE(key - 4) * 2;
    const blockEnd = key - 6 + version.readUInt16LE(key - 6);
    if (end <= value || end > blockEnd || blockEnd > version.length) return null;
    return version.toString('utf16le', value, end).replace(/\0+$/, '');
  }
  return null;
}

export class UnverifiedExecutableError extends Error {}

function validVersion(value: number): boolean {
  return Number.isInteger(value) && value >= 1 && value <= 65535;
}

export function identifyEngine(image: Buffer): Engine {
  const unknown = { kind: 'unknown' } as const;
  if (image.length < 64 || image.readUInt16LE(0) !== 0x5a4d) return unknown;
  const pe = image.readUInt32LE(60);
  if (pe < 64 || pe + 26 > image.length || image.readUInt32LE(pe) !== 0x4550) return unknown;
  const product = productName(image, pe);
  if (product === 'faf-re') return { kind: 'rebuilt' };
  if (
    product !== 'Supreme Commander Forged Alliance' ||
    image.readUInt16LE(pe + 4) !== 0x14c ||
    image.readUInt32LE(pe + 8) !== ORIGINAL_TIMESTAMP ||
    image.length < VERSION_ADDRESSES[2] + 4
  ) return unknown;

  const version = image.readUInt32LE(VERSION_ADDRESSES[0]);
  if (!validVersion(version) || !VERSION_ADDRESSES.every((address) => image.readUInt32LE(address) === version)) {
    return unknown;
  }
  return { kind: 'original', version };
}

export interface PreparedExecutable {
  image: Buffer;
  md5: string;
  changed: boolean;
  sourceVersion?: number;
}

function setVersion(image: Buffer, version: number): void {
  for (const address of VERSION_ADDRESSES) image.writeUInt32LE(version, address);
}

/** Prepare bytes in memory. An invalid version or a failed integrity check must never touch the installed file. */
export async function prepareExecutable(
  file: string,
  expectedMd5: string | null,
  version?: number,
  previousSourceVersion?: number,
): Promise<PreparedExecutable> {
  const image = await readFile(file);
  const engine = identifyEngine(image);
  const md5 = createHash('md5').update(image).digest('hex');
  let sourceVersion = engine.kind === 'original' ? engine.version : undefined;
  if (expectedMd5 !== null && md5 !== expectedMd5) {
    // Undo only the three known edits for verification, never for a launch check or an unknown build.
    if (
      engine.kind !== 'original' || version === undefined ||
      previousSourceVersion === undefined || !validVersion(previousSourceVersion)
    ) {
      throw new UnverifiedExecutableError(t('main.game.exeChanged'));
    }
    setVersion(image, previousSourceVersion);
    if (createHash('md5').update(image).digest('hex') !== expectedMd5) {
      throw new UnverifiedExecutableError(t('main.game.exeChanged'));
    }
    sourceVersion = previousSourceVersion;
    setVersion(image, engine.version);
  }
  if (engine.kind === 'unknown' && expectedMd5 === null) {
    throw new UnverifiedExecutableError(t('main.game.exeUnverified'));
  }
  if (engine.kind === 'original' && version !== undefined && engine.version !== version) {
    if (!validVersion(version)) throw new Error(t('main.game.invalidExeVersion'));
    setVersion(image, version);
    return { image, md5: createHash('md5').update(image).digest('hex'), changed: true, sourceVersion };
  }
  return { image, md5, changed: false, sourceVersion };
}

export async function checkExecutable(file: string, expectedMd5: string | null, version?: number): Promise<string> {
  const prepared = await prepareExecutable(file, expectedMd5, version);
  if (prepared.changed) await installExecutable(file, prepared.image);
  return prepared.md5;
}

// Replacing the directory entry atomically also separates a replay still hard-linked to the main installation.
export async function installExecutable(destination: string, image: Buffer, signal?: AbortSignal): Promise<void> {
  const temp = `${destination}.tfaf-tmp`;
  try {
    await writeFile(temp, image, { flag: 'wx', signal });
    signal?.throwIfAborted();
    await rename(temp, destination);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'EEXIST') await rm(temp, { force: true });
    if (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') {
      throw new Error(t('main.game.files.busy', { file: 'ForgedAlliance.exe' }), { cause: error });
    }
    throw error;
  }
}
