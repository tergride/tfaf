import type { FeaturedModInfo } from '../../shared/contract.ts';
import type { FafApi } from '../api/fafApi.ts';
import { asNumber, asObject, asString, resolveDocument, type Resource } from '../api/jsonApi.ts';
import { t } from '../i18n.ts';
import { isFafHttpsUrl } from '../servers.ts';

export const FORGED_ALLIANCE_EXE = 'ForgedAlliance.exe';

export interface FeaturedModFile {
  group: string;
  name: string;
  md5: string;
  version: number;
  url: string;
  hmacParameter: string | null;
  hmacToken: string | null;
}

interface FeaturedModEntry extends FeaturedModInfo {
  id: string;
  visible: boolean;
}

const CATALOG_TTL_MS = 30 * 60 * 1000;
const MAX_MANIFEST_PAGES = 100;

/**
 * The list of featured mods changes a few times a year, yet the lobby, the create-game dialog and every game update
 * need it; one cached copy serves them all.
 */
export class FeaturedModCatalog {
  private readonly api: Pick<FafApi, 'get'>;
  private readonly now: () => number;
  private entries: FeaturedModEntry[] | null = null;
  private loadedAt = 0;
  private loading: Promise<FeaturedModEntry[]> | null = null;

  constructor(api: Pick<FafApi, 'get'>, now = Date.now) {
    this.api = api;
    this.now = now;
  }

  /** Featured mods that can be hosted, in the order of the official client's "create game" dialog. */
  async hostable(): Promise<FeaturedModInfo[]> {
    return (await this.load())
      .filter((mod) => mod.visible)
      .map(({ technicalName, displayName, description }) => ({ technicalName, displayName, description }));
  }

  async displayNames(): Promise<Map<string, string>> {
    return new Map((await this.load()).map((mod) => [mod.technicalName, mod.displayName]));
  }

  async idOf(technicalName: string): Promise<string> {
    const id = (await this.load()).find((mod) => mod.technicalName === technicalName)?.id;
    if (!id) {
      throw new Error(t('main.game.unknownFeaturedMod', { name: technicalName }));
    }
    return id;
  }

  private load(): Promise<FeaturedModEntry[]> {
    if (this.entries && this.now() - this.loadedAt < CATALOG_TTL_MS) {
      return Promise.resolve(this.entries);
    }
    this.loading ??= this.fetch()
      .then((entries) => {
        this.entries = entries;
        this.loadedAt = this.now();
        return entries;
      })
      .finally(() => {
        this.loading = null;
      });
    return this.loading;
  }

  private async fetch(): Promise<FeaturedModEntry[]> {
    const document = resolveDocument(await this.api.get('/data/featuredMod', { sort: 'order', 'page[size]': '100' }));
    return document.items.flatMap((mod): FeaturedModEntry[] => {
      const technicalName = asString(mod.technicalName);
      if (!mod.id || !technicalName) {
        return [];
      }
      return [
        {
          id: mod.id,
          technicalName,
          displayName: asString(mod.displayName) ?? technicalName,
          description: asString(mod.description) ?? '',
          visible: mod.visible === true,
        },
      ];
    });
  }
}

/** Files of a featured mod at a version, or the latest; the input of SimpleHttpFeaturedModUpdaterTask. */
export async function fetchFeaturedModFiles(
  api: FafApi,
  featuredModId: string,
  version: number | null = null,
  signal?: AbortSignal,
): Promise<FeaturedModFile[]> {
  const url = `/featuredMods/${encodeURIComponent(featuredModId)}/files/${version ?? 'latest'}`;
  const items: Resource[] = [];
  let pages = 1;
  let records: number | null = null;
  for (let number = 1; number <= pages; number++) {
    signal?.throwIfAborted();
    const response = await api.get(url, {
      'page[size]': '10000',
      'page[number]': String(number),
      'page[totals]': '',
    });
    const document = resolveDocument(response);
    const root = asObject(response);
    const data = root?.data;
    const page = asObject(asObject(root?.meta)?.page);
    if (number === 1) pages = document.totalPages ?? 1;
    records ??= document.totalRecords;
    // A missing page or a row dropped by the generic resolver could hide the executable.
    if (
      !Array.isArray(data) || data.length !== document.items.length ||
      !Number.isSafeInteger(pages) || pages < 1 || pages > MAX_MANIFEST_PAGES ||
      (pages > 1 && data.length === 0) ||
      (page?.totalPages !== undefined && page.totalPages !== pages) ||
      (page?.totalRecords !== undefined && page.totalRecords !== records) ||
      (number === pages && asObject(root?.links)?.next != null)
    ) {
      throw new Error(t('main.api.invalidResponse'));
    }
    items.push(...document.items);
  }
  if (records !== null && records !== items.length) {
    throw new Error(t('main.api.invalidResponse'));
  }
  return items.map((file): FeaturedModFile => {
    const group = asString(file.group);
    const name = asString(file.name);
    const md5 = asString(file.md5);
    const url = asString(file.cacheableUrl) ?? asString(file.url);
    const rawVersion = asString(file.version);
    const version = asNumber(file.version) ?? (rawVersion && /^\d+$/.test(rawVersion) ? Number(rawVersion) : NaN);
    // Dropping even an unnamed row could turn a manifest build into a standalone install.
    if (
      !group || group.trim() !== group || !name || name.trim() !== name ||
      !md5 || !/^[a-f0-9]{32}$/i.test(md5) || !url || !isFafHttpsUrl(url) ||
      !Number.isSafeInteger(version) || version < 0 ||
      (name.toLowerCase() === FORGED_ALLIANCE_EXE.toLowerCase() && group !== 'bin')
    ) {
      throw new Error(t('main.api.invalidResponse'));
    }
    return {
      group,
      name,
      md5: md5.toLowerCase(),
      version,
      url,
      hmacParameter: asString(file.hmacParameter),
      hmacToken: asString(file.hmacToken),
    };
  });
}
