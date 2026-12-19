// Local interop with the external FAF adapters. Set TFAF_JAVA_ICE_ADAPTER to the runtime folder (1 for the
// default folder), or TFAF_JUICE_ICE_ADAPTER to the Juice executable. No game, lobby or FAF account required.

import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { IceAdapter, IceAdapterEvents } from '../src/main/game/iceAdapter.ts';
import { JavaIceAdapter, RpcIceAdapter } from '../src/main/game/javaIceAdapter.ts';
import { ICE_ADAPTER, type JavaIceAdapterRuntime } from '../src/main/game/runtimeComponents.ts';
import { type CandidateType, parseCandidatesMessage } from '../src/main/ice/candidates.ts';
import { localIpv4Addresses } from '../src/main/ice/iceServers.ts';
import { TfafIceAdapter } from '../src/main/ice/tfafIceAdapter.ts';
import { systemUdp, type UdpSocket, type UdpTransport } from '../src/main/ice/udpTransport.ts';
import { type FakeGame, launchFakeGame } from './helpers/fakeGame.ts';
import { FakeTurnServer } from './helpers/fakeTurnServer.ts';

const LOOPBACK = '127.0.0.1';
// Longer than the echo timeout of both adapters.
const OUTAGE_MS = 13_000;

function findRuntime(setting: string | undefined): JavaIceAdapterRuntime | null {
  if (!setting) {
    return null;
  }
  const directory = setting === '1' ? path.join(process.env.ProgramData ?? 'C:\\ProgramData', 'TFAF', 'runtime') : setting;
  if (!existsSync(directory)) {
    return null;
  }
  const entries = readdirSync(directory);
  const jarPath = path.join(directory, ICE_ADAPTER.file);
  const jre = entries.find((name) => /^jdk-.*-jre$/.test(name));
  const home = jre ? path.join(directory, jre) : process.env.JAVA_HOME;
  const java = home ? path.join(home, 'bin', process.platform === 'win32' ? 'java.exe' : 'java') : null;
  if (!java || !existsSync(java) || !existsSync(jarPath)) {
    return null;
  }
  return { javaPath: java, jarPath };
}

const runtime = findRuntime(process.env.TFAF_JAVA_ICE_ADAPTER);
const juice = process.env.TFAF_JUICE_ICE_ADAPTER;

/** Real UDP that can be cut off, as our side of an outage. */
class SwitchableUdp implements UdpTransport {
  blocked = false;
  onlyAddress?: string;

  createSocket(): UdpSocket {
    const inner = systemUdp.createSocket();
    return {
      bind: (address, port) => inner.bind(address, port),
      send: (data, to) => {
        if (!this.blocked && (!this.onlyAddress || this.onlyAddress === to.address)) {
          inner.send(data, to);
        }
      },
      onMessage: (listener) =>
        inner.onMessage((data, from) => {
          if (!this.blocked && (!this.onlyAddress || this.onlyAddress === from.address)) {
            listener(data, from);
          }
        }),
      onError: (listener) => inner.onError(listener),
      address: () => inner.address(),
      close: () => inner.close(),
    };
  }
}

interface Side {
  id: number;
  login: string;
  adapter: IceAdapter;
  game: FakeGame | null;
  logs: string[];
}

/** The lobby server between the two adapters; a dead connection to it drops IceMsg. */
class Lobby {
  dead = false;
  turn?: FakeTurnServer;
  readonly sides = new Map<number, Side>();
  readonly offeredTypes = new Map<number, Set<CandidateType>>();

  relay(from: number, to: number, message: unknown): void {
    if (!this.dead) {
      if (this.turn) {
        const messageData = parseCandidatesMessage(message);
        if (messageData) {
          const types = this.offeredTypes.get(from) ?? new Set<CandidateType>();
          for (const candidate of messageData.parameters.candidates) types.add(candidate.type);
          this.offeredTypes.set(from, types);
        }
      }
      setTimeout(() => this.sides.get(to)?.adapter.iceMessage(from, message), 5);
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function until(check: () => boolean, what: string, timeoutMs: number): Promise<void> {
  const startedAt = Date.now();
  while (!check()) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error(`Timed out waiting for ${what}`);
    }
    await sleep(100);
  }
}

function events(lobby: Lobby, id: number): IceAdapterEvents {
  return {
    onGpgNetMessage: () => {},
    onIceMessage: (remotePlayerId, message) => lobby.relay(id, remotePlayerId, message),
    onConnectionStateChanged: () => {},
    onPeerStatus: () => {},
    onPeerFiles: () => {},
    onPeerRehost: () => {},
    onPeerLauncher: () => {},
    onPeerKick: () => {},
    onLobbyMessage: () => {},
    onPeerRemoved: () => {},
    onNetworkSuspect: () => {},
    onExit: () => {},
  };
}

/**
 * Sends from one game to the other until a packet arrives, the way the games keep sending while they wait for each
 * other. Each call sends its own payload, so a late packet of an earlier call does not count.
 */
async function carries(from: FakeGame, toPeerPort: number, to: FakeGame, timeoutMs: number): Promise<void> {
  const payload = `game packet ${Math.random()}`;
  const startedAt = Date.now();
  let arrived = false;
  const listener = (data: Buffer): void => {
    arrived ||= data.toString() === payload;
  };
  to.lobby.on('message', listener);
  try {
    // eslint-disable-next-line no-unmodified-loop-condition -- the message listener sets it while the loop sleeps
    while (!arrived) {
      if (Date.now() - startedAt > timeoutMs) {
        throw new Error(`No game traffic within ${timeoutMs} ms`);
      }
      from.lobby.send(payload, toPeerPort, LOOPBACK);
      await sleep(100);
    }
  } finally {
    to.lobby.off('message', listener);
  }
}

function loggedSince(side: Side, mark: number, pattern: RegExp): boolean {
  return side.logs.slice(mark).some((line) => pattern.test(line));
}

function interopSuite(name: string, create: () => IceAdapter): void {
  let logsDirectory = '';
  const sides: Side[] = [];

  before(async () => {
    logsDirectory = await mkdtemp(path.join(os.tmpdir(), 'tfaf-interop-'));
  });

  after(async () => {
    for (const side of sides) {
      side.adapter.stop();
      side.game?.close();
    }
    // The Java adapter gets a few seconds to quit before it is killed.
    await sleep(3_500);
    await rm(logsDirectory, { recursive: true, force: true });
  });

  async function start(lobby: Lobby, kind: 'tfaf' | 'external', id: number, login: string, gameId: number, transport?: UdpTransport): Promise<Side> {
    const logs: string[] = [];
    const adapter: IceAdapter =
      kind === 'tfaf'
        ? new TfafIceAdapter({ publicStunUrls: [], transport, onLog: (line) => logs.push(line) })
        : create();
    const side: Side = { id, login, adapter, game: null, logs };
    sides.push(side);
    lobby.sides.set(id, side);
    const gpgPort = await adapter.start(
      {
        gameId,
        playerId: id,
        login,
        forceRelay: !!lobby.turn,
        lobbyInitMode: 'normal',
        iceServers: lobby.turn ? [{
          urls: [`turn://${lobby.turn.address.address}:${lobby.turn.address.port}?transport=udp`],
          username: lobby.turn.username,
          credential: lobby.turn.credential,
        }] : [],
        logsDirectory,
        fingerprint: null,
        launcher: null,
      },
      events(lobby, id),
    );
    side.game = await launchFakeGame(gpgPort, 20_000, 500);
    return side;
  }

  /** The server's commands: the host offers to the guest; resolves with the game ports for each other. */
  async function connect(host: Side, guest: Side): Promise<{ hostToGuest: number; guestToHost: number }> {
    host.adapter.hostGame('scmp_009');
    await host.game!.next('HostGame');
    guest.adapter.joinGame(host.login, host.id);
    host.adapter.connectToPeer(guest.login, guest.id, true);
    const join = await guest.game!.next('JoinGame');
    const connectTo = await host.game!.next('ConnectToPeer');
    return { hostToGuest: Number(String(connectTo.args[0]).split(':')[1]), guestToHost: Number(String(join.args[0]).split(':')[1]) };
  }

  async function adapterLog(gameId: number): Promise<string> {
    return readFile(path.join(logsDirectory, `ice-adapter-${gameId}.log`), 'utf8').catch(() => '');
  }

  /** On failure both logs go to the output: the other adapter's view is what tells interop problems apart. */
  async function diagnosed(ours: Side, gameId: number, body: () => Promise<void>): Promise<void> {
    try {
      await body();
    } catch (error) {
      console.log(`--- TFAF adapter ${ours.login}\n${ours.logs.join('\n')}`);
      // The adapter's own lines, without ice4j's harvesting noise and the telemetry it cannot reach.
      const lines = (await adapterLog(gameId))
        .split(/\r?\n/)
        .filter((line) => (name === 'Juice' || / c\.f\.i\./.test(line)) && !/TelemetryDebugger|JJsonPeer|Sending (Notification|Response)/.test(line))
        .slice(-120)
        .join('\n');
      console.log(`--- ${name} adapter (game ${gameId})\n${lines}`);
      throw error;
    }
  }

  it('carries game packets both ways with forced TURN', async () => {
    const lobby = new Lobby();
    // The agents bind to real network interfaces. Keep the relay strictly on this machine.
    const transport = new SwitchableUdp();
    const [ip] = localIpv4Addresses();
    assert.ok(ip, 'The TURN test needs a local IPv4 interface');
    transport.onlyAddress = ip;
    const turn = await FakeTurnServer.start({ ip, transport });
    lobby.turn = turn;
    try {
      const ours = await start(lobby, 'tfaf', 701, 'host', 9003);
      const peer = await start(lobby, 'external', 702, 'guest', 9003);
      await diagnosed(ours, 9003, async () => {
        const ports = await connect(ours, peer);
        await carries(ours.game!, ports.hostToGuest, peer.game!, 20_000);
        await carries(peer.game!, ports.guestToHost, ours.game!, 5_000);
        assert.ok(turn.stats.allocations >= 2 && turn.stats.relayedToPeers > 0);
      });
      // One relay-only side is sufficient for traffic to pass even if the other ignores the flag.
      assert.deepEqual(lobby.offeredTypes.get(ours.id), new Set(['relay']), 'TFAF must advertise only relay candidates');
      assert.deepEqual(lobby.offeredTypes.get(peer.id), new Set(['relay']), `${name} must advertise only relay candidates`);
    } finally {
      turn.close();
    }
  });

  it('connects when we offer, and offers again once the lobby is back after an outage on our side', async () => {
    const lobby = new Lobby();
    const transport = new SwitchableUdp();
    const ours = await start(lobby, 'tfaf', 501, 'alpha', 9001, transport);
    const peer = await start(lobby, 'external', 502, 'beta', 9001);
    await diagnosed(ours, 9001, async () => {
      const ports = await connect(ours, peer);
      await carries(ours.game!, ports.hostToGuest, peer.game!, 20_000);
      await carries(peer.game!, ports.guestToHost, ours.game!, 5_000);

      // Our network and our lobby connection go away together for longer than the echo timeout.
      const mark = ours.logs.length;
      transport.blocked = true;
      lobby.dead = true;
      await sleep(OUTAGE_MS);
      transport.blocked = false;
      lobby.dead = false;
      ours.adapter.signalingRestored();
      await until(() => loggedSince(ours, mark, /beta\(502\): connected: /), 'the reconnect', 30_000);
      await carries(ours.game!, ports.hostToGuest, peer.game!, 10_000);
      await carries(peer.game!, ports.guestToHost, ours.game!, 10_000);
      assert.ok(loggedSince(ours, mark, /no echo answers/));
      assert.ok(loggedSince(ours, mark, /the lobby server is back, offering again/));
      assert.doesNotMatch(await adapterLog(9001), /Failed to parse the ICE message/);
    });
  });

  it('connects when the other adapter offers, and follows its new offer after an outage on our side', async () => {
    const lobby = new Lobby();
    const transport = new SwitchableUdp();
    const peer = await start(lobby, 'external', 601, 'gamma', 9002);
    const ours = await start(lobby, 'tfaf', 602, 'delta', 9002, transport);
    await diagnosed(ours, 9002, async () => {
      const ports = await connect(peer, ours);
      await carries(peer.game!, ports.hostToGuest, ours.game!, 20_000);
      await carries(ours.game!, ports.guestToHost, peer.game!, 5_000);
      // Without the TFAF handshake the peer is known as another adapter, and nothing TFAF goes to it.
      await until(() => loggedSince(ours, 0, /no answer to the TFAF handshake/), 'the end of the handshake', 10_000);

      const mark = ours.logs.length;
      transport.blocked = true;
      await sleep(OUTAGE_MS);
      transport.blocked = false;
      await until(() => loggedSince(ours, mark, /gamma\(601\): connected: /), 'the reconnect', 30_000);
      await carries(peer.game!, ports.hostToGuest, ours.game!, 10_000);
      await carries(ours.game!, ports.guestToHost, peer.game!, 10_000);
      assert.ok(loggedSince(ours, mark, /new offer received, restarting/));
      assert.doesNotMatch(await adapterLog(9002), /Failed to parse the ICE message/);
    });
  });
}

describe('TFAF adapter with the Java adapter', { skip: !process.env.TFAF_JAVA_ICE_ADAPTER, concurrency: 2 }, () => {
  interopSuite('Java', () => {
    assert.ok(runtime, 'Expected the Java adapter jar and a JRE in TFAF_JAVA_ICE_ADAPTER or JAVA_HOME');
    return new JavaIceAdapter({ ensureJavaIceAdapter: async () => runtime });
  });
});

describe('TFAF adapter with Juice', { skip: !juice, concurrency: 2 }, () => {
  interopSuite('Juice', () => new RpcIceAdapter(async ({ logsDirectory, gameId }) => ({
    executable: path.resolve(juice!),
    cwd: logsDirectory,
    args: ['--log-file', path.join(logsDirectory, `juice-${gameId}.log`)],
  })));
});

it('does not spawn an external adapter after stop while its command is being prepared', async () => {
  const logsDirectory = await mkdtemp(path.join(os.tmpdir(), 'tfaf-rpc-cancel-'));
  const adapter = new RpcIceAdapter(async () => ({
    executable: process.execPath, args: ['-e', 'process.exit(37)', '--'], cwd: logsDirectory,
  }));
  try {
    const starting = adapter.start({
      gameId: 1, playerId: 1, login: 'test', forceRelay: false, lobbyInitMode: 'normal',
      iceServers: [], logsDirectory, fingerprint: null, launcher: null,
    }, events(new Lobby(), 1));
    adapter.stop();
    await assert.rejects(starting, { name: 'CancelledError' });
    assert.deepEqual(readdirSync(logsDirectory), []);
  } finally {
    await rm(logsDirectory, { recursive: true, force: true, maxRetries: 3 });
  }
});

it('drains external adapter output even if its log cannot be written', { timeout: 5000 }, async () => {
  const logsDirectory = await mkdtemp(path.join(os.tmpdir(), 'tfaf-rpc-log-'));
  const adapter = new RpcIceAdapter(async () => ({
    executable: process.execPath,
    args: ['-e', 'setTimeout(() => process.exit(38), 2500); process.stdout.write(Buffer.alloc(2 ** 22), () => process.exit(37))', '--'],
    cwd: logsDirectory,
  }));
  try {
    await mkdir(path.join(logsDirectory, 'ice-adapter-1.log'));
    await assert.rejects(adapter.start({
      gameId: 1, playerId: 1, login: 'test', forceRelay: false, lobbyInitMode: 'normal',
      iceServers: [], logsDirectory, fingerprint: null, launcher: null,
    }, events(new Lobby(), 1)), /37/);
  } finally {
    adapter.stop();
    await rm(logsDirectory, { recursive: true, force: true, maxRetries: 3 });
  }
});

it('stops connecting as soon as the external adapter exits during startup', { timeout: 5000 }, async () => {
  const logsDirectory = await mkdtemp(path.join(os.tmpdir(), 'tfaf-rpc-start-'));
  const adapter = new RpcIceAdapter(async () => ({
    executable: process.execPath,
    args: ['-e', 'process.exit(process.argv.includes("--force-turn-relay") ? 37 : 38)', '--'],
    cwd: logsDirectory,
  }));
  try {
    await assert.rejects(adapter.start({
      gameId: 1, playerId: 1, login: 'test', forceRelay: true, lobbyInitMode: 'normal',
      iceServers: [], logsDirectory, fingerprint: null, launcher: null,
    }, events(new Lobby(), 1)), /37/);
  } finally {
    adapter.stop();
    await rm(logsDirectory, { recursive: true, force: true, maxRetries: 3 });
  }
});
