import type { AvatarChoice } from '../../shared/contract.ts';
import type { FafApi } from '../api/fafApi.ts';
import { asObject, asString, resolveDocument } from '../api/jsonApi.ts';
import { rsqlEquals } from '../api/rsql.ts';
import { t } from '../i18n.ts';
import { type LobbyPlayer, parseAvatar } from '../lobby/lobbyProtocol.ts';

type Self = Pick<LobbyPlayer, 'id'> | null;

function avatarId(value: unknown): string | null {
  const avatar = asObject(value);
  const id = asString(avatar?.id);
  return avatar?.$type === 'avatar' && id && /^\d{1,18}$/.test(id) ? id : null;
}

async function currentAvatarId(api: Pick<FafApi, 'get'>, playerId: string): Promise<string | null> {
  const document = await api.get(`/data/player/${playerId}`, { include: 'currentAvatar' });
  const player = resolveDocument(document).items[0];
  const raw = asObject(asObject(document)?.data);
  const relationship = asObject(asObject(raw?.relationships)?.currentAvatar);
  if (player?.$type !== 'player' || player.id !== playerId || !relationship) {
    throw new Error(t('main.api.invalidResponse'));
  }
  // The generic resolver maps missing or malformed linkage to null as well. Only explicit null means no avatar.
  if (relationship.data === null) return null;
  const id = avatarId(player.currentAvatar);
  if (!id) throw new Error(t('main.api.invalidResponse'));
  return id;
}

export async function listAvatars(api: Pick<FafApi, 'getAll' | 'get'>, self: Self): Promise<AvatarChoice> {
  if (!self) {
    throw new Error(t('main.lobby.notConnected'));
  }
  const [document, currentId] = await Promise.all([
    api.getAll('/data/avatarAssignment', { filter: rsqlEquals('player.id', self.id), include: 'avatar' }),
    currentAvatarId(api, String(self.id)),
  ]);
  const available: AvatarChoice['available'] = [];
  const seen = new Set<string>();
  for (const assignment of resolveDocument(document).items) {
    const id = avatarId(assignment.avatar);
    const avatar = parseAvatar(assignment.avatar);
    if (assignment.$type === 'avatarAssignment' && id && avatar && !seen.has(id)) {
      available.push({ id, ...avatar });
      seen.add(id);
    }
  }
  return { available, currentId };
}

export async function selectAvatar(
  api: Pick<FafApi, 'get' | 'patch' | 'delete'>,
  self: Self,
  selection: { select: string } | { remove: string },
): Promise<void> {
  if (!self) {
    throw new Error(t('main.lobby.notConnected'));
  }
  const player = String(self.id);
  const path = `/data/player/${player}`;
  if ('select' in selection) {
    const id = selection.select;
    await api.patch(path, {
      data: { type: 'player', id: player, relationships: { currentAvatar: { data: { type: 'avatar', id } } } },
    });
    return;
  }

  const currentId = await currentAvatarId(api, player);
  if (currentId === null) return;
  if (currentId !== selection.remove) {
    throw new Error(t('main.profile.avatarChanged'));
  }
  await api.delete(`${path}/relationships/currentAvatar`, { data: { type: 'avatar', id: selection.remove } });
}
