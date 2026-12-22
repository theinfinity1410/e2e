import { onTestFinished } from 'vitest';

export function onHost(platform: NodeJS.Platform, uid: number): void {
  const originals = { platform: Object.getOwnPropertyDescriptor(process, 'platform')!, getuid: Object.getOwnPropertyDescriptor(process, 'getuid') };
  onTestFinished(() => {
    Object.defineProperty(process, 'platform', originals.platform);
    if (originals.getuid === undefined) Reflect.deleteProperty(process, 'getuid');
    else Object.defineProperty(process, 'getuid', originals.getuid);
  });
  Object.defineProperty(process, 'platform', { ...originals.platform, value: platform });
  Object.defineProperty(process, 'getuid', { configurable: true, enumerable: true, writable: true, value: () => uid });
}
