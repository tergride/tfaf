import assert from 'node:assert/strict';
import { register } from 'node:module';
import { describe, it, type TestContext } from 'node:test';
import type { FafApi } from '../src/main/api/fafApi.ts';
import type { AuthService } from '../src/main/auth/authService.ts';
import type { FeaturedModCatalog } from '../src/main/game/featuredMods.ts';
import type { LobbyConnection } from '../src/main/lobby/lobbyConnection.ts';
import type { LobbyMessage } from '../src/main/lobby/lobbyProtocol.ts';
import type { LobbyNotice } from '../src/shared/contract.ts';

// The native UID executable depends on Electron. These tests start at the lobby transport boundary.
const electronUrl = `data:text/javascript,${encodeURIComponent('export const app = {};')}`;
// eslint-disable-next-line @typescript-eslint/no-deprecated -- the tests' Electron stand-in loads through module.register
register(`data:text/javascript,${encodeURIComponent(`
  export async function resolve(specifier, context, next) {
    return specifier === 'electron' ? { url: ${JSON.stringify(electronUrl)}, shortCircuit: true } : next(specifier, context);
  }
`)}`, import.meta.url);
const { LobbyService } = await import('../src/main/lobby/lobbyService.ts');

function harness(context: TestContext) {
  const sent: LobbyMessage[] = [];
  const notices: LobbyNotice[] = [];
  const lobby = new LobbyService(
    {} as FafApi,
    { getServer: () => ({ contentBaseUrl: 'https://content.faforever.com' }) } as AuthService,
    {} as FeaturedModCatalog,
    'test',
    { onState() {}, onGames() {}, onNotice: (notice) => notices.push(notice) },
    () => null,
  );
  lobby['connection'] = { send: (message: LobbyMessage) => sent.push(message), close() {} } as unknown as LobbyConnection;
  lobby['state'] = { status: 'connected', error: null };
  context.after(() => lobby.stop());
  return { lobby, sent, notices, receive: (message: LobbyMessage) => lobby['onMessage'](message) };
}

const welcome = { command: 'welcome', me: { id: 5, login: 'Player' } };
const game = { uid: 7, title: 'Room', state: 'open', game_type: 'custom', featured_mod: 'faf', host: 'Player' };

describe('LobbyService', () => {
  it('keeps early game and player updates and replaces only the previous session on reconnect', (context) => {
    const { lobby, receive } = harness(context);
    receive(welcome);
    receive({ command: 'game_info', games: [{ ...game, uid: 1 }] });
    assert.deepEqual(lobby.getGames().map((entry) => entry.id), [1]);

    lobby['closeConnection']();
    receive({ command: 'game_info', games: [game] });
    receive({ command: 'player_info', players: [welcome.me] });
    receive({ command: 'game_info', ...game, title: 'Updated' });
    receive(welcome);
    assert.deepEqual(lobby.getGames().map((entry) => [entry.id, entry.title]), [[7, 'Updated']]);
    assert.equal(lobby.getPlayer(5)?.login, 'Player');
  });

  it('rejects only the failed request and accepts a legacy launch with a broker-assigned id', async (context) => {
    const { lobby, receive, sent, notices } = harness(context);
    const join = lobby.requestJoinGame(7, null);
    const other = lobby.requestJoinGame(8, null);
    assert.equal(typeof sent[0]?.request_id, 'string');
    assert.notEqual(sent[0]?.request_id, sent[1]?.request_id);
    receive({ command: 'failed_message', request_id: sent[1]?.request_id, message_key: 'message.invalid' });
    receive({ command: 'game_launch', uid: 7, request_id: 'broker-id' });
    await assert.rejects(other, /Лобби-сервер отклонил запрос/);
    assert.equal((await join).uid, 7);
    assert.deepEqual(notices, []);
  });

  it('keeps concurrent requests for the same command separate when the server echoes their ids', async (context) => {
    const { lobby, receive, sent, notices } = harness(context);
    const first = lobby.requestJoinGame(7, null);
    const second = lobby.requestJoinGame(8, null);
    receive({ command: 'game_launch', request_id: sent[1]?.request_id, uid: 8 });
    receive({ command: 'failed_message', request_id: sent[0]?.request_id, message: 'Unavailable' });
    await assert.rejects(first, /Unavailable/);
    assert.equal((await second).uid, 8);
    assert.deepEqual(notices, []);
  });

  it('shows uncorrelated failures without consuming a pending request or changing game messages', async (context) => {
    const { lobby, receive, sent, notices } = harness(context);
    const join = lobby.requestJoinGame(7, null);
    lobby.sendGameMessage('GameState', ['Idle']);
    assert.deepEqual(sent[1], { command: 'GameState', target: 'game', args: ['Idle'] });
    receive({ command: 'failed_message', request_id: '', message: '<b>Rejected</b>' });
    assert.deepEqual(notices.map(({ style, text }) => [style, text]), [['error', 'Rejected']]);
    receive({ command: 'game_launch', uid: 7 });
    assert.equal((await join).uid, 7);
  });
});
