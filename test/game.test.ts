import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import streams from 'node:fs';
import fs, { link, mkdir, mkdtemp, readFile, readdir, rm, rmdir, writeFile } from 'node:fs/promises';
import { register, syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { before, describe, it, type TestContext } from 'node:test';
import { checkExecutable, identifyEngine } from '../src/main/game/exePatcher.ts';
import { t } from '../src/main/i18n.ts';
import { TaskReporter } from '../src/main/tasks.ts';
import { relayLobbyCommand } from '../src/main/game/gpgRelay.ts';
import type { IceAdapter } from '../src/main/game/iceAdapter.ts';
import { parseRpcMessage } from '../src/main/game/jsonRpc.ts';
import { buildLaunchArguments, buildSkirmishArguments, type LaunchParameters } from '../src/main/game/launchCommand.ts';
import { parseGameLaunch } from '../src/main/lobby/lobbyProtocol.ts';
import { buildZip } from './helpers/zipBuilder.ts';

const slots = [0xd3d40, 0x47612d, 0x476666] as const;

// Minimal PE fixture with a single RT_VERSION resource and the original build's three version words.
function executable(product: string, version: number): Buffer {
  const image = Buffer.alloc(0x476666 + 16);
  image.writeUInt16LE(0x5a4d, 0);
  image.writeUInt32LE(128, 60);
  image.writeUInt32LE(0x4550, 128);
  image.writeUInt16LE(0x14c, 132);
  image.writeUInt16LE(1, 134);
  image.writeUInt32LE(1246382367, 136);
  image.writeUInt16LE(224, 148);
  image.writeUInt16LE(0x10b, 152);
  image.writeUInt32LE(4096, 264);
  image.writeUInt32LE(512, 268);
  image.writeUInt32LE(4096, 388);
  image.writeUInt32LE(512, 392);
  image.writeUInt32LE(1024, 396);
  const resources = image.subarray(1024);
  for (const offset of [0, 24, 48]) {
    resources.writeUInt16LE(1, offset + 14);
    resources.writeUInt32LE(offset === 0 ? 16 : 1, offset + 16);
    resources.writeUInt32LE(offset === 48 ? 72 : 0x80000000 + offset + 24, offset + 20);
  }
  resources.writeUInt32LE(4096 + 88, 72);
  resources.writeUInt32LE(256, 76);
  resources.writeUInt16LE(32 + (product.length + 1) * 2, 88);
  resources.writeUInt16LE(product.length + 1, 90);
  resources.writeUInt16LE(1, 92);
  resources.write('ProductName\0', 94, 'utf16le');
  resources.write(product, 120, 'utf16le');
  for (const slot of slots) image.writeUInt32LE(version, slot);
  return image;
}

describe('ForgedAlliance.exe version patch', () => {
  it('updates all version words without changing a hard-linked main executable', async (context) => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'tfaf-exe-test-'));
    context.after(() => rm(directory, { recursive: true, force: true }));
    const main = path.join(directory, 'main.bin');
    const replay = path.join(directory, 'replay.bin');
    const original = executable('Supreme Commander Forged Alliance', 3841);
    await writeFile(main, original);
    await link(main, replay);
    await checkExecutable(replay, null, 3814);
    assert.deepEqual(await readFile(main), original);
    assert.deepEqual(await readFile(replay), executable('Supreme Commander Forged Alliance', 3814));
  });

  it('leaves the rebuilt engine unchanged and only accepts other builds with their manifest checksum', async (context) => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'tfaf-exe-test-'));
    context.after(() => rm(directory, { recursive: true, force: true }));
    const file = path.join(directory, 'engine.bin');
    const rebuilt = executable('faf-re', 3841);
    await writeFile(file, rebuilt);
    await checkExecutable(file, null, 3814);
    assert.deepEqual(await readFile(file), rebuilt);

    const other = executable('Unknown', 3841);
    const md5 = createHash('md5').update(other).digest('hex');
    await writeFile(file, other);
    await assert.rejects(checkExecutable(file, null, 3814), /ForgedAlliance/);
    await checkExecutable(file, md5, 3814);
    assert.deepEqual(await readFile(file), other);
    other.writeUInt32LE(1, 800);
    await writeFile(file, other);
    await assert.rejects(checkExecutable(file, md5), /ForgedAlliance/);
  });

  it('rejects invalid target versions before modifying the original and accepts the boundary versions', async (context) => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'tfaf-version-'));
    context.after(() => rm(directory, { recursive: true, force: true }));
    const file = path.join(directory, 'original.bin');
    const original = executable('Supreme Commander Forged Alliance', 3841);
    await writeFile(file, original);
    for (const version of [0, -1, 65536, 1.5, NaN, Infinity]) {
      await assert.rejects(checkExecutable(file, null, version), /ForgedAlliance/);
      assert.deepEqual(await readFile(file), original);
    }
    for (const version of [1, 65535]) {
      await checkExecutable(file, null, version);
      assert.deepEqual(identifyEngine(await readFile(file)), { kind: 'original', version });
    }
  });

  before(() => {
    // Keep the updater away from Electron and the installed client profile.
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- the Electron stand-in loads through module.register
    register(`data:text/javascript,${encodeURIComponent(`
      export function resolve(specifier, context, next) {
        if (specifier === 'electron') return { shortCircuit: true, url: 'data:text/javascript,export const app = {}' };
        if (specifier === './officialClient.ts') return {
          shortCircuit: true, url: 'data:text/javascript,export const findOfficialClientData=async()=>null,officialFileCandidates=()=>[]',
        };
        return next(specifier, context);
      }
    `)}`, import.meta.url);
  });

  async function updaterFixture(context: TestContext) {
    const { GameUpdater, FORGED_ALLIANCE_EXE } = await import('../src/main/game/gameUpdater.ts');
    const root = await mkdtemp(path.join(os.tmpdir(), 'tfaf-updater-'));
    context.after(() => rm(root, { recursive: true, force: true }));
    const settings = { gamePath: path.join(root, 'source'), dataPath: path.join(root, 'data'), vaultPath: root };
    const source = path.join(settings.gamePath, 'bin');
    await mkdir(source, { recursive: true });
    await writeFile(path.join(source, 'SupremeCommander.exe'), 'test');
    const init = '-- init';
    const attributes = {
      name: 'init_faf.lua', group: 'bin', version: '3841' as string | null,
      md5: createHash('md5').update(init).digest('hex'), url: 'https://content.faforever.com/faf/init_faf.lua',
    };
    const files: { type: string; id?: string; attributes: Record<string, unknown> }[] = [{ type: 'file', id: '1', attributes }];
    const overlay: typeof files = [];
    const api = { get: async (url: string) => ({ data: url.includes('/coop/') ? overlay : files }) };
    const dependencies = [
      api,
      { idOf: async (name: string) => name },
      { getServer: () => ({ contentBaseUrl: 'https://test.invalid' }) }, { get: () => settings },
      new TaskReporter(() => {}), 'test', 'test',
    ] as unknown as ConstructorParameters<typeof GameUpdater>;
    const restart = () => new GameUpdater(...dependencies);
    const updater = restart();
    const file = path.join(updater.binDirectory, FORGED_ALLIANCE_EXE);
    const damaged = executable('Supreme Commander Forged Alliance', 3841);
    damaged.writeUInt32LE(3830, slots[1]);
    await mkdir(updater.binDirectory, { recursive: true });
    await writeFile(path.join(updater.binDirectory, attributes.name), init);
    await writeFile(file, damaged);
    const download = {
      url: 'https://test.invalid/faf/updaterNew/updates_faf_files/ForgedAlliance.exe',
      body: executable('Supreme Commander Forged Alliance', 3608),
    };
    const request = context.mock.method(globalThis, 'fetch', async (url: string) => {
      assert.equal(url, download.url);
      return new Response(new Uint8Array(download.body));
    });
    const exe = {
      type: 'file', id: '2', attributes: {
        ...attributes, name: FORGED_ALLIANCE_EXE, md5: createHash('md5').update(damaged).digest('hex'),
        url: 'https://content.faforever.com/faf/ForgedAlliance.exe',
      },
    };
    return { updater, restart, api, file, damaged, attributes, files, overlay, exe, download, request };
  }

  it('repairs a standalone executable only after validating the replacement in a full check', async (context) => {
    const { updater, file, damaged, attributes, files, exe, download, request } = await updaterFixture(context);
    download.body = Buffer.from('not an executable');

    await assert.rejects(updater.update('faf'), /ForgedAlliance/);
    assert.equal(request.mock.callCount(), 0);
    await assert.rejects(updater.update('faf', { verify: true }), /ForgedAlliance/);
    assert.deepEqual(await readFile(file), damaged);
    assert.ok(!(await readdir(updater.binDirectory)).some((name) => name.startsWith('.tfaf-')));
    download.body = executable('Supreme Commander Forged Alliance', 3608);
    const report = await updater.update('faf', { verify: true });
    assert.deepEqual(report.repaired, ['bin/ForgedAlliance.exe']);
    const repaired = executable('Supreme Commander Forged Alliance', 3841);
    assert.deepEqual(await readFile(file), repaired);
    await updater.checkLaunchExecutable(updater.binDirectory);
    for (const invalid of [null, '', '0', '65536']) {
      attributes.version = invalid;
      await assert.rejects(updater.update('faf', { verify: true }));
      assert.deepEqual(await readFile(file), repaired);
    }
    attributes.version = '3841';
    await updater.update('faf', { verify: true });
    assert.equal(request.mock.callCount(), 2);

    await writeFile(file, damaged);
    files.push(exe);
    await updater.update('faf', { verify: true });
    assert.equal(request.mock.callCount(), 2, 'a matching manifest entry takes precedence over the standalone download');
    await updater.checkLaunchExecutable(updater.binDirectory);
    await writeFile(file, 'changed');
    await assert.rejects(updater.checkLaunchExecutable(updater.binDirectory), /ForgedAlliance/);
  });

  it('rejects incomplete executable entries before repairing or replacing any files', async (context) => {
    const { updater, file, damaged, files, exe, request, overlay } = await updaterFixture(context);
    files.push(exe);
    await updater.update('faf');
    for (const invalid of [{ url: undefined }, { md5: null }, { md5: 'invalid' }, { url: 'https://example.com/other' }]) {
      files[1] = { ...exe, attributes: { ...exe.attributes, ...invalid } };
      await assert.rejects(updater.update('faf', { verify: true }), { message: t('main.api.invalidResponse') });
      assert.equal(request.mock.callCount(), 0);
      assert.deepEqual(await readFile(file), damaged);
    }
    files[1] = { type: exe.type, attributes: { ...exe.attributes, md5: null } };
    await assert.rejects(updater.update('faf', { verify: true }), { message: t('main.api.invalidResponse') });
    assert.deepEqual(await readFile(file), damaged);
    files[1] = exe;
    files.push({ ...exe, id: '3', attributes: { ...exe.attributes, name: exe.attributes.name.toLowerCase() } });
    await assert.rejects(updater.update('faf'), { message: t('main.api.invalidResponse') });
    files.pop();
    // A bad overlay must fail before even the base mod can replace its files.
    const init = path.join(updater.binDirectory, 'init_faf.lua');
    await writeFile(init, 'previous init');
    overlay.push({ ...exe, attributes: { ...exe.attributes, url: null } });
    await assert.rejects(updater.update('coop', { verify: true }), { message: t('main.api.invalidResponse') });
    assert.equal(request.mock.callCount(), 0);
    assert.equal(await readFile(init, 'utf8'), 'previous init');
    await updater.checkLaunchExecutable(updater.binDirectory);
  });

  it('checks the executable from the next manifest page before accepting the installed build', async (context) => {
    const { updater, api, files, exe, file, damaged, request } = await updaterFixture(context);
    const pages: string[] = [];
    context.mock.method(api, 'get', async (url: string, params: Record<string, string>) => {
      assert.equal(url, '/featuredMods/faf/files/latest');
      const number = params['page[number]']!;
      pages.push(number);
      return { data: number === '1' ? files : [exe], meta: { page: { totalPages: 2, totalRecords: 2 } } };
    });
    const report = await updater.update('faf', { verify: true });
    assert.deepEqual(pages, ['1', '2']);
    assert.equal(report.checked, 2);
    assert.deepEqual(report.repaired, []);
    assert.deepEqual(await readFile(file), damaged);
    assert.equal(request.mock.callCount(), 0);
    await updater.checkLaunchExecutable(updater.binDirectory);
  });

  it('rejects incomplete or inconsistent manifest pages before changing the game files', async (context) => {
    const { updater, api, file, files, exe, request } = await updaterFixture(context);
    const previous = executable('Supreme Commander Forged Alliance', 3814);
    await writeFile(file, previous);
    const page = { totalPages: 2, totalRecords: 2 };
    for (const [first, second] of [
      [{ data: files, meta: { page: { totalRecords: 2 } } }, null],
      [{ data: files, links: { next: '/more' } }, null],
      [{ data: files, meta: { page: { totalPages: 1.5 } } }, null],
      [{ data: files, meta: { page: { totalPages: 101 } } }, null],
      [{ data: files, meta: { page } }, { data: [exe], meta: { page: { ...page, totalRecords: 3 } } }],
      [{ data: files, meta: { page } }, { data: [], meta: { page } }],
      [{ data: files, meta: { page } }, { data: [exe], meta: { page: { ...page, totalPages: 3 } } }],
      [{ data: files, meta: { page } }, { data: files, meta: { page } }],
    ]) {
      const get = context.mock.method(api, 'get', async (_url: string, params: Record<string, string>) =>
        params['page[number]'] === '1' ? first : second,
      );
      await assert.rejects(updater.update('faf', { verify: true }), { message: t('main.api.invalidResponse') });
      get.mock.restore();
      assert.deepEqual(await readFile(file), previous);
      assert.equal(request.mock.callCount(), 0);
    }
  });

  async function withLockedDestination(context: TestContext, file: string, run: () => Promise<void>): Promise<void> {
    const rename = fs.rename;
    const locked = context.mock.method(fs, 'rename', async (from: string, to: string) => {
      if (to === file) throw Object.assign(new Error('locked'), { code: 'EBUSY' });
      await rename(from, to);
    });
    syncBuiltinESMExports();
    try {
      await run();
    } finally {
      locked.mock.restore();
      syncBuiltinESMExports();
    }
  }

  it('blocks offline launch only after an archive is replaced and keeps the guard until a successful retry', async (context) => {
    const { updater, restart, file, files, request } = await updaterFixture(context);
    const directory = path.join(updater.binDirectory, '..', 'gamedata');
    await mkdir(directory, { recursive: true });
    await writeFile(file, executable('Supreme Commander Forged Alliance', 3841));
    const archives = ['lua.nx2', 'units.nx2'];
    for (const [index, name] of archives.entries()) {
      await writeFile(path.join(directory, name), '3841');
      files.push({
        type: 'file', id: String(index + 2),
        attributes: {
          name, group: 'gamedata', version: '3841', md5: createHash('md5').update('3841').digest('hex'),
          url: `https://content.faforever.com/faf/${name}`,
        },
      });
    }
    await updater.update('faf');
    for (const row of files.slice(1)) {
      row.attributes.version = '3842';
      row.attributes.md5 = createHash('md5').update('3842').digest('hex');
    }
    let missing = 'lua.nx2';
    request.mock.mockImplementation(async (url: string, options?: RequestInit) => {
      if (options?.method === 'HEAD') return new Response(null);
      return url.endsWith(`/${missing}`) ? new Response(null, { status: 404 }) : new Response('3842');
    });
    const versions = () => Promise.all(archives.map((name) => readFile(path.join(directory, name), 'utf8')));
    await assert.rejects(updater.update('faf'), /404/);
    assert.deepEqual(await versions(), ['3841', '3841']);
    await updater.checkLaunchExecutable(updater.binDirectory);

    missing = 'units.nx2';
    const start = context.mock.fn(async () => {});
    const interrupted = updater.update('faf');
    const launch = updater.checkLaunchExecutable(updater.binDirectory, start);
    await Promise.all([
      assert.rejects(interrupted, /404/),
      assert.rejects(launch, { message: t('main.game.updateIncomplete') }),
    ]);
    assert.equal(start.mock.callCount(), 0);
    assert.deepEqual(await versions(), ['3842', '3841']);
    const next = restart();
    const incomplete = { message: t('main.game.updateIncomplete') };
    await assert.rejects(updater.checkLaunchExecutable(updater.binDirectory), incomplete);
    await assert.rejects(next.checkLaunchExecutable(next.binDirectory), incomplete);
    await assert.rejects(next.update('faf'), /404/);
    await assert.rejects(next.checkLaunchExecutable(next.binDirectory), incomplete);

    missing = '';
    await next.update('faf');
    assert.deepEqual(await versions(), ['3842', '3842']);
    assert.deepEqual(identifyEngine(await readFile(file)), { kind: 'original', version: 3842 });
    await next.checkLaunchExecutable(next.binDirectory);
  });

  it('keeps updates outside the launch check through process startup, including a failed start', async (context) => {
    const { updater, file, api, files } = await updaterFixture(context);
    const bin = updater.binDirectory;
    await writeFile(file, executable('Supreme Commander Forged Alliance', 3841));
    await updater.update('faf');
    const order: string[] = [];
    context.mock.method(api, 'get', async () => {
      order.push('update');
      return { data: files };
    });
    const launch = updater.checkLaunchExecutable(bin, async () => {
      order.push('launch');
      await readFile(path.join(bin, 'init.lua'));
      order.push('spawn');
    });
    await Promise.all([launch, updater.update('faf')]);
    assert.deepEqual(order, ['launch', 'spawn', 'update']);
    await assert.rejects(updater.checkLaunchExecutable(bin, async () => { throw new Error('spawn failed'); }), /spawn failed/);
    await updater.update('faf');
    assert.deepEqual(order, ['launch', 'spawn', 'update', 'update']);
  });

  it('finishes an interrupted full DLL repair on the next quick update after restart', async (context) => {
    const { updater, file, restart } = await updaterFixture(context);
    const bin = updater.binDirectory;
    const source = path.join(bin, '..', '..', 'source', 'bin');
    const names = ['BugSplat.dll', 'BugSplatRc.dll'];
    await writeFile(file, executable('Supreme Commander Forged Alliance', 3841));
    for (const name of names) await writeFile(path.join(source, name), 'original');
    await updater.update('faf', { verify: true });
    for (const name of names) await writeFile(path.join(source, name), 'updated');
    const target = path.join(bin, 'BugSplatRc.dll');
    await withLockedDestination(context, target, async () => {
      await assert.rejects(updater.update('faf', { verify: true }), { code: 'EBUSY' });
    });
    assert.equal(await readFile(path.join(bin, 'BugSplat.dll'), 'utf8'), 'updated');
    assert.equal(await readFile(target, 'utf8'), 'original');
    const next = restart();
    await assert.rejects(next.checkLaunchExecutable(bin), { message: t('main.game.updateIncomplete') });
    const report = await next.update('faf');
    assert.deepEqual(report.repaired, ['bin/BugSplatRc.dll']);
    assert.equal(await readFile(target, 'utf8'), 'updated');
    await next.checkLaunchExecutable(bin);
  });

  it('repairs same-size coop media after a download fails, even if FAF is updated before coop retries', async (context) => {
    const { updater, file, restart, attributes, overlay, request } = await updaterFixture(context);
    const bin = updater.binDirectory;
    const data = path.dirname(bin);
    const voice = path.join(data, 'sounds', 'mission.wav');
    const archive = path.join(data, 'gamedata', 'coop_VO.nx2');
    const zip = (content: string) => buildZip([{ name: 'sounds/mission.wav', content }]);
    const md5 = (bytes: Buffer | string) => createHash('md5').update(bytes).digest('hex');
    const original = zip('original');
    const replacement = zip('modified');
    await mkdir(path.dirname(archive), { recursive: true });
    await writeFile(file, executable('Supreme Commander Forged Alliance', 3841));
    await writeFile(archive, original);
    await writeFile(path.join(bin, 'init_coop.lua'), '-- init');
    await writeFile(path.join(bin, 'coop.env'), 'before');
    const media = { ...attributes, name: 'coop_VO.nx2', group: 'gamedata', md5: md5(original), url: 'https://content.faforever.com/coop/coop_VO.nx2' };
    const env = { ...attributes, name: 'coop.env', md5: md5('before'), url: 'https://content.faforever.com/coop/coop.env' };
    overlay.push(
      { type: 'file', id: '2', attributes: { ...attributes, name: 'init_coop.lua' } },
      { type: 'file', id: '3', attributes: media },
      { type: 'file', id: '4', attributes: env },
    );
    await updater.update('coop');
    assert.equal(await readFile(voice, 'utf8'), 'original');
    media.md5 = md5(replacement);
    env.md5 = md5('after');
    let missing = true;
    request.mock.mockImplementation(async (url: string, options?: RequestInit) => {
      if (options?.method === 'HEAD') return new Response(null);
      if (url === media.url) return new Response(new Uint8Array(replacement));
      assert.equal(url, env.url);
      return missing ? new Response(null, { status: 404 }) : new Response('after');
    });
    await assert.rejects(updater.update('coop'), /404/);
    assert.deepEqual(await readFile(archive), replacement);
    assert.equal(await readFile(voice, 'utf8'), 'original');
    missing = false;
    const next = restart();
    await next.update('faf');
    await next.update('coop');
    assert.equal(await readFile(voice, 'utf8'), 'modified');
    await writeFile(voice, 'damaged!');
    await next.update('coop', { verify: true });
    assert.equal(await readFile(voice, 'utf8'), 'modified');
  });

  it('restores same-size replay media when switching back to a previously verified archive', async (context) => {
    const { updater, restart, file, attributes, overlay } = await updaterFixture(context);
    const bin = updater.binDirectory;
    const directory = path.join(bin, '..', 'gamedata');
    const voice = path.join(updater.replayBinDirectory, '..', 'sounds', 'mission.wav');
    await mkdir(directory, { recursive: true });
    await writeFile(file, executable('Supreme Commander Forged Alliance', 3841));
    await writeFile(path.join(bin, 'init_coop.lua'), '-- init');
    overlay.push({ type: 'file', id: '2', attributes: { ...attributes, name: 'init_coop.lua' } });

    const versions = new Map<number, typeof attributes>();
    for (const [version, content] of [[11, 'original'], [12, 'modified']] as const) {
      const archive = buildZip([{ name: 'sounds/mission.wav', content }]);
      const name = `coop_VO_${version}.nx2`;
      await writeFile(path.join(directory, name), archive);
      versions.set(version, {
        name, group: 'gamedata', version: String(version), md5: createHash('md5').update(archive).digest('hex'),
        url: `https://content.faforever.com/coop/${name}`,
      });
    }
    for (const mod of [11, 12, 11]) {
      overlay[1] = { type: 'file', id: '3', attributes: versions.get(mod)! };
      const next = restart();
      await next.update('coop', { replay: { game: 3841, mod } });
      await next.checkLaunchExecutable(next.replayBinDirectory);
      assert.equal(await readFile(voice, 'utf8'), mod === 11 ? 'original' : 'modified');
    }
  });

  it('rejects a local copy changed after planning and verifies the replacement before publishing it', async (context) => {
    const { updater, restart, file, attributes, request } = await updaterFixture(context);
    const source = path.join(updater.binDirectory, attributes.name);
    const target = path.join(updater.replayBinDirectory, attributes.name);
    const replay = { game: 3841, mod: null };
    await writeFile(file, executable('Supreme Commander Forged Alliance', 3841));
    const originalLink = fs.link;
    const replaced = context.mock.method(fs, 'link', async (from: string, to: string) => {
      assert.equal(from, source);
      await writeFile(source, '-- bad!');
      await originalLink(from, to);
    });
    syncBuiltinESMExports();
    try {
      let body = '-- bad!';
      request.mock.mockImplementation(async (url: string, options?: RequestInit) => {
        assert.equal(url, attributes.url);
        return new Response(options?.method === 'HEAD' ? null : body);
      });
      await assert.rejects(updater.update('faf', { replay }), { message: t('main.download.checksumMismatch', { file: attributes.name }) });
      await assert.rejects(readFile(target), { code: 'ENOENT' });
      await assert.rejects(readFile(`${target}.tfaf-tmp`), { code: 'ENOENT' });
      assert.equal(replaced.mock.callCount(), 1);
      body = '-- init';
      await restart().update('faf', { replay });
      assert.equal(await readFile(target, 'utf8'), body);
      assert.equal(await readFile(path.join(updater.replayBinDirectory, 'init.lua'), 'utf8'), body);
      assert.equal(await readFile(source, 'utf8'), '-- bad!');
    } finally {
      replaced.mock.restore();
      syncBuiltinESMExports();
    }
  });

  it('repairs replay media from the local archive when the main archive cannot be read', async (context) => {
    const { updater, file, attributes, overlay, request } = await updaterFixture(context);
    const bin = updater.binDirectory;
    const name = 'coop_VO.nx2';
    const main = path.join(bin, '..', 'gamedata', name);
    const archive = buildZip([{ name: 'sounds/mission.wav', content: 'original' }]);
    await mkdir(path.dirname(main), { recursive: true });
    await writeFile(file, executable('Supreme Commander Forged Alliance', 3841));
    await writeFile(path.join(bin, 'init_coop.lua'), '-- init');
    await writeFile(main, archive);
    overlay.push(
      { type: 'file', id: '2', attributes: { ...attributes, name: 'init_coop.lua' } },
      { type: 'file', id: '3', attributes: {
        ...attributes, name, group: 'gamedata', md5: createHash('md5').update(archive).digest('hex'),
        url: `https://content.faforever.com/coop/${name}`,
      } },
    );
    const replay = { game: 3841, mod: 3841 };
    const voice = path.join(updater.replayBinDirectory, '..', 'sounds', 'mission.wav');
    await updater.update('coop', { replay });
    await rm(voice);
    await fs.utimes(main, new Date(0), new Date(0));
    const createStream = streams.createReadStream;
    const locked = context.mock.method(streams, 'createReadStream', (...args: Parameters<typeof createStream>) => {
      if (args[0] === main) throw Object.assign(new Error('locked'), { code: 'EACCES' });
      return createStream(...args);
    });
    syncBuiltinESMExports();
    try {
      await updater.update('coop', { replay });
      assert.equal(await readFile(voice, 'utf8'), 'original');
      await updater.checkLaunchExecutable(updater.replayBinDirectory);
      assert.equal(request.mock.callCount(), 0);
      await assert.rejects(updater.update('coop', { verify: true }), { code: 'EACCES' });
    } finally {
      locked.mock.restore();
      syncBuiltinESMExports();
    }
  });

  it('keeps both startup files and blocks launch across restarts if the final executable rename fails', async (context) => {
    const { updater, restart, file, attributes, request } = await updaterFixture(context);
    const { checkGameFilesForLaunch } = await import('../src/main/game/gameUpdater.ts');
    const previous = executable('Supreme Commander Forged Alliance', 3841);
    await writeFile(file, previous);
    await updater.update('faf');
    const init = path.join(updater.binDirectory, 'init.lua');
    const faPath = path.join(updater.binDirectory, '..', 'fa_path.lua');
    const oldPath = await readFile(faPath, 'utf8');
    const nextInit = '-- newer init';
    attributes.version = '3842';
    attributes.md5 = createHash('md5').update(nextInit).digest('hex');
    request.mock.mockImplementation(async () => new Response(nextInit));

    await withLockedDestination(context, file, async () => {
      await assert.rejects(updater.update('faf'), { message: t('main.game.files.busy', { file: path.basename(file) }) });
    });
    assert.deepEqual(await readFile(file), previous);
    assert.equal(await readFile(init, 'utf8'), '-- init');
    assert.equal(await readFile(faPath, 'utf8'), oldPath);
    await assert.rejects(checkGameFilesForLaunch(updater.binDirectory), { message: t('main.game.updateIncomplete') });
    const next = restart();
    for (const instance of [updater, next]) {
      await assert.rejects(instance.checkLaunchExecutable(instance.binDirectory), { message: t('main.game.updateIncomplete') });
    }
    await next.update('faf');
    assert.equal(await readFile(init, 'utf8'), nextInit);
    assert.match(await readFile(faPath, 'utf8'), /GameVersion = "3842"/);
    assert.deepEqual(identifyEngine(await readFile(file)), { kind: 'original', version: 3842 });
    await next.checkLaunchExecutable(next.binDirectory);
    await restart().checkLaunchExecutable(next.binDirectory);
    await checkGameFilesForLaunch(next.binDirectory);
  });

  it('blocks only the interrupted replay and reuses its verified executable after a failed fa_path.lua rename', async (context) => {
    const { updater, restart, file, files, exe, attributes, download, request } = await updaterFixture(context);
    await writeFile(file, download.body);
    exe.attributes.md5 = createHash('md5').update(download.body).digest('hex');
    exe.attributes.version = '3608';
    files.push(exe);
    await updater.update('faf');
    const replay = { game: 3814, mod: null };
    attributes.version = String(replay.game);
    const bin = updater.replayBinDirectory;
    const faPath = path.join(bin, '..', 'fa_path.lua');
    await mkdir(faPath, { recursive: true });
    await assert.rejects(updater.update('faf', { replay }));
    assert.deepEqual(identifyEngine(await readFile(path.join(bin, exe.attributes.name))), { kind: 'original', version: replay.game });
    const next = restart();
    await next.checkLaunchExecutable(next.binDirectory);
    await assert.rejects(next.checkLaunchExecutable(bin), { message: t('main.game.updateIncomplete') });
    await rmdir(faPath);
    const report = await next.update('faf', { replay });
    assert.deepEqual(report.repaired, []);
    assert.equal(request.mock.callCount(), 0);
    await next.checkLaunchExecutable(bin);
    assert.match(await readFile(faPath, 'utf8'), /GameVersion = "3814"/);
  });

  it('never treats an unnamed manifest row as permission to install a standalone executable', async (context) => {
    const { updater, file, damaged, files, exe, request } = await updaterFixture(context);
    files.push(exe);
    await updater.update('faf');
    for (const name of [undefined, null, '', '  ', 'ForgedAlliance.exe ']) {
      files[1] = { ...exe, attributes: { ...exe.attributes, name } };
      await assert.rejects(updater.update('faf', { verify: true }), { message: t('main.api.invalidResponse') });
      assert.equal(request.mock.callCount(), 0);
      assert.deepEqual(await readFile(file), damaged);
      await updater.checkLaunchExecutable(updater.binDirectory);
    }
  });

  it('keeps the working executable when a downloaded original cannot be patched to the target version', async (context) => {
    const { updater, file, files, exe, download, attributes } = await updaterFixture(context);
    const previous = executable('Supreme Commander Forged Alliance', 3841);
    await writeFile(file, previous);
    await updater.update('faf');
    exe.attributes.md5 = createHash('md5').update(download.body).digest('hex');
    download.url = exe.attributes.url;
    files.push(exe);
    for (const version of ['65536', '0']) {
      attributes.version = version;
      exe.attributes.version = version;
      await assert.rejects(updater.update('faf', { verify: true }), { message: t('main.game.invalidExeVersion') });
      assert.deepEqual(await readFile(file), previous);
      await updater.checkLaunchExecutable(updater.binDirectory);
      assert.ok(!(await readdir(updater.binDirectory)).some((name) => name.startsWith('.tfaf-') || name.endsWith('.tfaf-tmp')));
    }
  });

  it('rejects a missing base or overlay init before installing any files', async (context) => {
    const { updater, file, files, overlay, exe, request, download } = await updaterFixture(context);
    const previous = executable('Supreme Commander Forged Alliance', 3841);
    await writeFile(file, previous);
    await updater.update('faf');
    download.body = executable('faf-re', 3841);
    download.url = exe.attributes.url;
    exe.attributes.md5 = createHash('md5').update(download.body).digest('hex');
    overlay.push(exe);
    for (const name of ['coop', 'faf']) {
      if (name === 'faf') files.splice(0, files.length, exe);
      const message = t('main.game.files.missingInit', { name, file: `init_${name}.lua` });
      await assert.rejects(updater.update(name), { message });
      assert.equal(request.mock.callCount(), 0);
      assert.deepEqual(await readFile(file), previous);
      await updater.checkLaunchExecutable(updater.binDirectory);
    }
  });

  it('reuses the patched original after restart and repairs other byte changes against the manifest', async (context) => {
    const { updater, restart, file, files, exe, request, download, attributes } = await updaterFixture(context);
    const original = download.body;
    exe.attributes.md5 = createHash('md5').update(original).digest('hex');
    // The file revision on the server need not be the version embedded in the binary.
    exe.attributes.version = '3800';
    files.push(exe);
    download.url = exe.attributes.url;
    await writeFile(file, original);
    const first = await updater.update('faf');
    const next = restart();
    for (const verify of [false, true]) {
      const report = await next.update('faf', { verify });
      assert.equal(report.digest, first.digest);
      assert.deepEqual(report.repaired, []);
      await next.checkLaunchExecutable(next.binDirectory);
    }
    attributes.version = '3842';
    await next.update('faf');
    assert.equal(request.mock.callCount(), 0);
    const patched = await readFile(file);
    assert.deepEqual(identifyEngine(patched), { kind: 'original', version: 3842 });
    patched[800] = 1;
    await writeFile(file, patched);
    const report = await next.update('faf', { verify: true });
    assert.deepEqual(report.repaired, ['bin/ForgedAlliance.exe']);
    assert.ok(request.mock.callCount() > 0);
    assert.deepEqual(await readFile(file), executable('Supreme Commander Forged Alliance', 3842));
    await next.checkLaunchExecutable(next.binDirectory);
  });

  it('installs only the overlay executable and keeps the previous build if another file fails', async (context) => {
    const { updater, file, files, overlay, attributes, exe, request, download } = await updaterFixture(context);
    const previous = executable('Supreme Commander Forged Alliance', 3841);
    await writeFile(file, previous);
    await updater.update('faf');
    files.push(exe);
    const replacement = executable('faf-re', 3841);
    const url = 'https://content.faforever.com/coop/ForgedAlliance.exe';
    const init = { ...attributes, name: 'init_coop.lua', url: 'https://content.faforever.com/coop/init_coop.lua' };
    overlay.push(
      { type: 'file', id: '3', attributes: init },
      { ...exe, attributes: { ...exe.attributes, url, md5: createHash('md5').update(replacement).digest('hex') } },
    );
    const requests: string[] = [];
    request.mock.mockImplementation(async (address: string) => {
      requests.push(address);
      if (address === url) return new Response(new Uint8Array(download.body));
      assert.equal(address, init.url);
      return new Response(null, { status: 404 });
    });
    await assert.rejects(updater.update('coop'), { message: t('main.download.checksumMismatch', { file: exe.attributes.name }) });
    assert.deepEqual(await readFile(file), previous);
    download.body = replacement;
    await assert.rejects(updater.update('coop'), /404/);
    await updater.checkLaunchExecutable(updater.binDirectory);
    assert.deepEqual(await readFile(file), previous);
    await writeFile(path.join(updater.binDirectory, init.name), '-- init');
    await updater.update('coop');
    assert.deepEqual(await readFile(file), replacement);
    assert.ok(!requests.includes(exe.attributes.url));
    requests.length = 0;
    const report = await updater.update('coop', { verify: true });
    assert.equal(report.checked, 3, 'two init files and only the effective executable');
    assert.deepEqual(requests, []);
    await updater.checkLaunchExecutable(updater.binDirectory);
  });

  it('pins the exact prepared executable through launch, even for recognized replacements', async (context) => {
    const { updater, file, damaged, files, exe } = await updaterFixture(context);
    files.push(exe);
    await updater.update('faf');
    for (const replacement of [executable('Supreme Commander Forged Alliance', 3608), executable('faf-re', 3841)]) {
      await writeFile(file, replacement);
      await assert.rejects(updater.checkLaunchExecutable(updater.binDirectory), /ForgedAlliance/);
    }
    await writeFile(file, damaged);
    await updater.checkLaunchExecutable(updater.binDirectory);
    files.pop();
    await updater.update('faf', { verify: true });
    const patched = await readFile(file);
    assert.deepEqual(identifyEngine(patched), { kind: 'original', version: 3841 });
    await updater.checkLaunchExecutable(updater.binDirectory);
    patched[800] = 1;
    await writeFile(file, patched);
    await assert.rejects(updater.checkLaunchExecutable(updater.binDirectory), /ForgedAlliance/);
  });

  it('checks a manifest original before patching and pins its post-patch checksum for launch', async (context) => {
    const { updater, file, files, exe, request } = await updaterFixture(context);
    const original = executable('Supreme Commander Forged Alliance', 3608);
    await writeFile(file, original);
    exe.attributes.md5 = createHash('md5').update(original).digest('hex');
    exe.attributes.version = '3608';
    files.push(exe);
    await updater.update('faf', { verify: true });
    assert.equal(request.mock.callCount(), 0);
    assert.deepEqual(identifyEngine(await readFile(file)), { kind: 'original', version: 3841 });
    await updater.checkLaunchExecutable(updater.binDirectory);
    await writeFile(file, original);
    await assert.rejects(updater.checkLaunchExecutable(updater.binDirectory), { message: t('main.game.exeChanged') });
  });

  it('prepares an old replay without installing an unknown main build or losing the main checksum', async (context) => {
    const { updater, file, damaged, attributes, files, exe, request, download } = await updaterFixture(context);
    files.push(exe);
    await updater.update('faf');
    files.pop();
    attributes.version = '3814';
    const replay = { game: 3814, mod: null };
    const target = path.join(updater.replayBinDirectory, exe.attributes.name);
    const valid = download.body;
    download.body = Buffer.from('invalid download');
    await assert.rejects(updater.update('faf', { replay }), /ForgedAlliance/);
    assert.equal(request.mock.callCount(), 1);
    assert.ok(!(await readdir(updater.replayBinDirectory)).includes(exe.attributes.name));
    download.body = valid;
    await updater.update('faf', { replay });
    assert.equal(request.mock.callCount(), 2);
    assert.deepEqual(identifyEngine(await readFile(target)), { kind: 'original', version: 3814 });
    assert.deepEqual(await readFile(file), damaged);
    await updater.checkLaunchExecutable(updater.binDirectory);
    await updater.checkLaunchExecutable(updater.replayBinDirectory);
    await writeFile(target, executable('faf-re', 3814));
    await assert.rejects(updater.checkLaunchExecutable(updater.replayBinDirectory), /ForgedAlliance/);
    await updater.checkLaunchExecutable(updater.binDirectory);
  });

  it('repairs a stale replay executable from a compatible main file without patching the main file', async (context) => {
    const { updater, file, damaged, attributes, exe, request, download } = await updaterFixture(context);
    const replay = { game: 3814, mod: null };
    attributes.version = '3814';
    const target = path.join(updater.replayBinDirectory, exe.attributes.name);
    await mkdir(updater.replayBinDirectory, { recursive: true });
    await writeFile(target, damaged);
    download.body = Buffer.from('invalid download');
    await assert.rejects(updater.update('faf', { replay }), /ForgedAlliance/);
    assert.equal(request.mock.callCount(), 1);
    assert.deepEqual(await readFile(target), damaged);
    const main = executable('Supreme Commander Forged Alliance', 3841);
    await writeFile(file, main);
    await updater.update('faf', { replay });
    assert.equal(request.mock.callCount(), 1);
    assert.deepEqual(await readFile(file), main);
    assert.deepEqual(await readFile(target), executable('Supreme Commander Forged Alliance', 3814));
    await updater.checkLaunchExecutable(updater.replayBinDirectory);
  });

  it('does not trust truncated resources, other builds or inconsistent version words', () => {
    const image = executable('Supreme Commander Forged Alliance', 3841);
    for (const end of [0, 63, 130, 212, 1100, 2000]) {
      assert.equal(identifyEngine(image.subarray(0, end)).kind, 'unknown');
    }
    image.writeUInt32LE(0, 136);
    assert.equal(identifyEngine(image).kind, 'unknown');
    image.writeUInt32LE(1246382367, 136);
    image.writeUInt32LE(77, 0x476666);
    assert.equal(identifyEngine(image).kind, 'unknown');
    image.writeUInt32LE(3841, 0x476666);
    image.writeUInt32LE(0xffffffff, 1024 + 20);
    assert.equal(identifyEngine(image).kind, 'unknown');
  });
});

const BASE: LaunchParameters = {
  uid: 25000001,
  username: 'Tergride',
  gpgPort: 6112,
  replayPort: 15000,
  logFile: 'C:\\ProgramData\\TFAF\\logs\\game_25000001.log',
  mean: 1500,
  deviation: 500,
  division: null,
  subdivision: null,
  country: 'RU',
  clan: null,
  numberOfGames: 42,
  faction: null,
  team: null,
  expectedPlayers: null,
  mapPosition: null,
  gameOptions: null,
  additionalArgs: [],
};

describe('buildLaunchArguments', () => {
  it('builds the custom game command line like the official client', () => {
    assert.deepEqual(buildLaunchArguments(BASE), [
      '/init', 'init.lua', '/nobugreport',
      '/log', 'C:\\ProgramData\\TFAF\\logs\\game_25000001.log',
      '/gpgnet', '127.0.0.1:6112',
      '/mean', '1500',
      '/deviation', '500',
      '/savereplay', 'gpgnet://127.0.0.1:15000/25000001/Tergride.SCFAreplay',
      '/country', 'RU',
      '/numgames', '42',
    ]);
  });

  it('adds matchmaker parameters and server arguments', () => {
    const args = buildLaunchArguments({
      ...BASE,
      clan: 'TFAF',
      faction: 'Aeon',
      team: 2,
      expectedPlayers: 2,
      mapPosition: 1,
      division: 'gold',
      subdivision: 'II',
      gameOptions: { Share: 'ShareUntilDeath' },
      additionalArgs: ['/numgames 43'],
    });
    assert.deepEqual(args.slice(0, 4), ['/init', 'init.lua', '/nobugreport', '/aeon']);
    assert.ok(args.join(' ').includes('/clan TFAF'));
    // The league goes right after the rating, as in LaunchCommandBuilder.
    assert.ok(args.join(' ').includes('/deviation 500 /division gold /subdivision II /savereplay'));
    assert.ok(args.join(' ').includes('/team 2 /players 2 /startspot 1 /gameoptions Share:ShareUntilDeath'));
    assert.deepEqual(args.slice(-2), ['/numgames', '43']);
  });

  it('starts skirmish on the FAF files with no lobby connection', () => {
    assert.deepEqual(buildSkirmishArguments('C:\\logs\\skirmish.log'), [
      '/init', 'init.lua', '/nobugreport',
      '/log', 'C:\\logs\\skirmish.log',
    ]);
  });
});

describe('parseGameLaunch', () => {
  it('reads the server launch command', () => {
    const launch = parseGameLaunch({
      command: 'game_launch',
      uid: 123,
      mod: 'faf',
      name: 'Friends 2v2',
      mapname: 'scmp_015',
      args: ['/numgames', 42],
      rating_type: 'global',
      game_type: 'custom',
      faction: 2,
      game_options: { Share: 'ShareUntilDeath' },
    });
    assert.equal(launch.uid, 123);
    assert.deepEqual(launch.args, ['/numgames', '42']);
    assert.equal(launch.faction, 'aeon');
    assert.equal(launch.team, null);
    assert.deepEqual(launch.gameOptions, { Share: 'ShareUntilDeath' });
  });

  it('rejects a launch without game id', () => {
    assert.throws(() => parseGameLaunch({ command: 'game_launch' }));
  });
});

describe('relayLobbyCommand', () => {
  function recordingAdapter(): { adapter: IceAdapter; calls: unknown[][] } {
    const calls: unknown[][] = [];
    const record =
      (name: string) =>
      (...args: unknown[]): void => {
        calls.push([name, ...args]);
      };
    const adapter: IceAdapter = {
      start: () => Promise.resolve(0),
      hostGame: record('hostGame'),
      joinGame: record('joinGame'),
      connectToPeer: record('connectToPeer'),
      disconnectFromPeer: record('disconnectFromPeer'),
      iceMessage: record('iceMessage'),
      signalingRestored: record('signalingRestored'),
      announceRehost: () => Promise.resolve(),
      kickPeer: () => Promise.resolve(),
      updateFingerprint: record('updateFingerprint'),
      stop: record('stop'),
    };
    return { adapter, calls };
  }

  it('maps lobby game commands to adapter calls', () => {
    const { adapter, calls } = recordingAdapter();
    assert.ok(relayLobbyCommand(adapter, 'HostGame', ['scmp_015']));
    assert.ok(relayLobbyCommand(adapter, 'JoinGame', ['Alice', 1]));
    assert.ok(relayLobbyCommand(adapter, 'ConnectToPeer', ['Bob', 2, true]));
    assert.ok(relayLobbyCommand(adapter, 'IceMsg', [2, { candidates: [] }]));
    assert.ok(relayLobbyCommand(adapter, 'DisconnectFromPeer', [2]));
    assert.deepEqual(calls, [
      ['hostGame', 'scmp_015'],
      ['joinGame', 'Alice', 1],
      ['connectToPeer', 'Bob', 2, true],
      ['iceMessage', 2, { candidates: [] }],
      ['disconnectFromPeer', 2],
    ]);
  });

  it('ignores unknown commands and malformed ids', () => {
    const { adapter, calls } = recordingAdapter();
    assert.equal(relayLobbyCommand(adapter, 'Rehost', []), false);
    assert.equal(relayLobbyCommand(adapter, 'JoinGame', ['Alice', 'not-a-number']), false);
    assert.equal(calls.length, 0);
  });
});

describe('parseRpcMessage', () => {
  it('distinguishes calls, results and errors', () => {
    assert.deepEqual(parseRpcMessage('{"jsonrpc":"2.0","method":"onGpgNetMessageReceived","params":["GameState",["Idle"]],"id":5}'), {
      kind: 'call',
      method: 'onGpgNetMessageReceived',
      params: ['GameState', ['Idle']],
      id: 5,
    });
    assert.deepEqual(parseRpcMessage('{"jsonrpc":"2.0","method":"onConnectionStateChanged","params":["Connected"]}'), {
      kind: 'call',
      method: 'onConnectionStateChanged',
      params: ['Connected'],
      id: null,
    });
    assert.deepEqual(parseRpcMessage('{"jsonrpc":"2.0","result":{"ok":true},"id":3}'), { kind: 'result', id: 3, result: { ok: true } });
    assert.deepEqual(parseRpcMessage('{"jsonrpc":"2.0","error":{"code":-32601,"message":"Method not found"},"id":4}'), {
      kind: 'error',
      id: 4,
      message: 'Method not found',
    });
    assert.deepEqual(parseRpcMessage('garbage'), { kind: 'invalid' });
  });
});
