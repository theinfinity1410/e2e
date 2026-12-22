import { chmod, copyFile, mkdir, mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { invalidState } from '../support.ts';

async function copyDirectory(source: string, target: string): Promise<void> {
  await mkdir(target, { recursive: true, mode: 0o700 });
  const entries = await readdir(source, { withFileTypes: true });
  for (const entry of entries) {
    const childSource = path.join(source, entry.name);
    const childTarget = path.join(target, entry.name);
    if (entry.isDirectory()) {
      await copyDirectory(childSource, childTarget);
      continue;
    }
    if (entry.isFile()) {
      await copyFile(childSource, childTarget);
      await chmod(childTarget, 0o600).catch(() => undefined);
      continue;
    }
    if (entry.isSymbolicLink()) {
      const info = await stat(childSource).catch(() => undefined);
      if (info?.isFile()) {
        await copyFile(childSource, childTarget);
        await chmod(childTarget, 0o600).catch(() => undefined);
      }
    }
  }
}

async function stageEntry(source: string, target: string): Promise<void> {
  const info = await stat(source);
  if (info.isDirectory()) {
    await copyDirectory(source, target);
    return;
  }
  await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  await copyFile(source, target);
  await chmod(target, 0o600).catch(() => undefined);
}

export class UploadStaging {
  private root: Promise<string> | undefined;
  private disposed = false;
  private readonly active = new Set<Promise<unknown>>();

  constructor(private readonly shared: string) {}

  async stage(paths: readonly string[]): Promise<readonly string[]> {
    this.requireOpen();
    const batch = await this.track(this.openBatch());
    this.requireOpen();
    return Promise.all(paths.map(async (source, index) => {
      const target = path.join(batch, String(index), path.basename(source));
      await this.track(stageEntry(source, target));
      return target;
    }));
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await Promise.allSettled(this.active);
    const root = await this.root?.catch(() => undefined);
    if (root !== undefined) await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }

  private requireOpen(): void {
    if (this.disposed) throw invalidState('the browser context closed before its uploads were copied');
  }

  private async openBatch(): Promise<string> {
    const root = await (this.root ??= mkdtemp(path.join(this.shared, 'browser-uploads-')));
    return mkdtemp(path.join(root, 'upload-'));
  }

  private async track<T>(work: Promise<T>): Promise<T> {
    this.active.add(work);
    try {
      return await work;
    } finally {
      this.active.delete(work);
    }
  }
}
