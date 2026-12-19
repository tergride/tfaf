import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, mkdir, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { t } from '../i18n.ts';
import { oldVersionFile, type OldVersionFile } from '../oldVersions.ts';
import type { SettingsStore } from '../settings.ts';
import type { TaskReporter } from '../tasks.ts';
import { downloadToTempFile, progressFraction } from '../vault/download.ts';
import { pathExists } from '../vault/fsUtil.ts';
import { installArchive } from '../vault/installer.ts';

// The Java ICE adapter and Neroxis map generator share one Java 25 runtime downloaded on first use.
const JAVA_RUNTIME = {
  url: 'https://github.com/adoptium/temurin25-binaries/releases/download/jdk-25.0.4.1%2B1/OpenJDK25U-jre_x64_windows_hotspot_25.0.4.1_1.zip',
  sha256: '4c95451cea98556def2c54f7782933f52a26d4a36bd85e1d59f0364464828b07',
  directory: 'jdk-25.0.4.1+1-jre',
};

// Folders of Temurin JRE archives. Runtimes of earlier launcher versions are removed once the current one is in place.
const JAVA_RUNTIME_DIRECTORY = /^jdk-(.+)-jre$/;

export const ICE_ADAPTER = {
  url: 'https://github.com/FAForever/java-ice-adapter/releases/download/3.4.3/faf-ice-adapter-3.4.3.jar',
  sha256: '0d40775c3a4e452e27e29bccabce37d8a56b53923f5e3971b10763e549bc1892',
  file: 'faf-ice-adapter-3.4.3.jar',
} as const;
const ICE_ADAPTER_FILE = /^faf-ice-adapter-(.+)\.jar$/;

export interface JavaIceAdapterRuntime {
  javaPath: string;
  jarPath: string;
}

async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}

function isOldJavaRuntime(name: string): boolean {
  return JAVA_RUNTIME_DIRECTORY.test(name) && name !== JAVA_RUNTIME.directory;
}

export class RuntimeComponents {
  private readonly settings: SettingsStore;
  private readonly tasks: TaskReporter;
  private readonly userAgent: string;
  private pending: Promise<JavaIceAdapterRuntime> | null = null;
  private pendingJava: Promise<string> | null = null;

  constructor(settings: SettingsStore, tasks: TaskReporter, userAgent: string) {
    this.settings = settings;
    this.tasks = tasks;
    this.userAgent = userAgent;
  }

  ensureJavaIceAdapter(): Promise<JavaIceAdapterRuntime> {
    this.pending ??= this.installJavaIceAdapter().finally(() => {
      this.pending = null;
    });
    return this.pending;
  }

  /** Path of `java.exe`, downloading the runtime first if needed. */
  ensureJava(): Promise<string> {
    this.pendingJava ??= this.installJava().finally(() => {
      this.pendingJava = null;
    });
    return this.pendingJava;
  }

  get runtimeDirectory(): string {
    return path.join(this.settings.get().dataPath, 'runtime');
  }

  /** Java runtimes and Java ICE adapters that earlier launcher versions downloaded. */
  async oldVersions(): Promise<OldVersionFile[]> {
    const directory = this.runtimeDirectory;
    const old: OldVersionFile[] = [];
    for (const name of await readdir(directory).catch(() => [])) {
      const java = JAVA_RUNTIME_DIRECTORY.exec(name);
      const adapter = ICE_ADAPTER_FILE.exec(name);
      if (java && isOldJavaRuntime(name)) {
        old.push(await oldVersionFile(`Java ${java[1] ?? ''}`, path.join(directory, name)));
      } else if (adapter && name !== ICE_ADAPTER.file) {
        old.push(await oldVersionFile(t('main.ice.oldAdapter', { version: adapter[1] ?? '' }), path.join(directory, name)));
      }
    }
    return old;
  }

  private async installJava(): Promise<string> {
    if (process.platform !== 'win32') {
      throw new Error(t('main.ice.javaWindowsOnly'));
    }
    const runtimeDirectory = this.runtimeDirectory;
    await mkdir(runtimeDirectory, { recursive: true });
    const javaPath = path.join(runtimeDirectory, JAVA_RUNTIME.directory, 'bin', 'java.exe');
    if (!(await pathExists(javaPath))) {
      await this.tasks.run(
        t('main.ice.downloadJava'),
        async (task) => {
          const download = await downloadToTempFile(
            JAVA_RUNTIME.url,
            this.userAgent,
            (received, total) => {
              const fraction = progressFraction(received, total);
              task.progress(fraction === null ? null : fraction * 0.9);
            },
            { checksum: { algorithm: 'sha256', digest: JAVA_RUNTIME.sha256 }, signal: task.signal },
          );
          try {
            task.signal.throwIfAborted();
            await installArchive(download.path, runtimeDirectory, (fraction) => task.progress(0.9 + fraction * 0.1));
          } finally {
            await download.cleanup();
          }
        },
        { cancellable: true },
      );
      if (!(await pathExists(javaPath))) {
        throw new Error(t('main.ice.javaArchiveLayout'));
      }
      for (const directory of (await readdir(runtimeDirectory)).filter(isOldJavaRuntime)) {
        await rm(path.join(runtimeDirectory, directory), { recursive: true, force: true }).catch((error: unknown) =>
          console.warn(`Previous Java runtime ${directory} could not be removed`, error),
        );
      }
    }
    return javaPath;
  }

  private async installJavaIceAdapter(): Promise<JavaIceAdapterRuntime> {
    const javaPath = await this.ensureJava();
    const runtimeDirectory = this.runtimeDirectory;
    const jarPath = path.join(runtimeDirectory, ICE_ADAPTER.file);
    if (!(await pathExists(jarPath)) || (await sha256File(jarPath)) !== ICE_ADAPTER.sha256) {
      await this.tasks.run(
        t('main.ice.downloadAdapter'),
        async (task) => {
          const download = await downloadToTempFile(
            ICE_ADAPTER.url,
            this.userAgent,
            (received, total) => task.progress(progressFraction(received, total)),
            { checksum: { algorithm: 'sha256', digest: ICE_ADAPTER.sha256 }, signal: task.signal },
          );
          try {
            await copyFile(download.path, `${jarPath}.tmp`);
            await rename(`${jarPath}.tmp`, jarPath);
          } finally {
            await download.cleanup();
          }
        },
        { cancellable: true },
      );
    }
    return { javaPath, jarPath };
  }
}
