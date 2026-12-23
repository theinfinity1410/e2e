import { ConfigurationError, rejectUnknownKeys, type AppPermissionState } from '@e2e-dev/core/engine';
import { BROWSER_TITLES, type BrowserName } from './browser-connection.ts';

const BROWSER_PERMISSIONS = {
  chromium: [
    'accelerometer', 'ambient-light-sensor', 'background-sync', 'camera', 'clipboard-read', 'clipboard-write',
    'geolocation', 'gyroscope', 'local-fonts', 'local-network-access', 'magnetometer', 'microphone', 'midi',
    'midi-sysex', 'notifications', 'payment-handler', 'screen-wake-lock', 'storage-access',
  ],
  firefox: ['camera', 'clipboard-read', 'clipboard-write', 'geolocation', 'microphone', 'notifications', 'persistent-storage'],
  webkit: ['camera', 'clipboard-read', 'clipboard-write', 'geolocation', 'microphone', 'notifications', 'screen-wake-lock'],
} as const satisfies Record<BrowserName, readonly string[]>;

function isPermissionState(state: unknown): state is AppPermissionState {
  return state === 'grant' || state === 'deny' || state === 'reset';
}

export function validatePermissions(browser: BrowserName, declared: unknown): void {
  const where = 'app.permissions';
  if (declared === undefined || declared === 'all') return;
  if (typeof declared !== 'object' || declared === null || Array.isArray(declared)) {
    throw new ConfigurationError('INVALID_CONFIG', `${where} must be 'all' or an object of permission name to grant, deny, or reset`);
  }
  const permissions = Object.fromEntries(Object.entries(declared).filter(([, state]) => state !== undefined));
  for (const [name, state] of Object.entries(permissions)) {
    if (!isPermissionState(state)) {
      throw new ConfigurationError('INVALID_CONFIG', `${where}.${name} must be grant, deny, or reset, got ${JSON.stringify(state)}`);
    }
  }
  rejectUnknownKeys(`${where} on ${browser}`, permissions, BROWSER_PERMISSIONS[browser]);
  for (const [name, state] of Object.entries(permissions)) {
    if (state !== 'grant') {
      throw new ConfigurationError(
        'INVALID_CONFIG',
        `${where}.${name} is ${String(state)}, but a web() target only grants; leave the permission out instead`,
      );
    }
  }
}

export function requireConnectedPermissions(browser: BrowserName, permissions: unknown): void {
  if (permissions === 'all') return;
  const supported: readonly string[] = BROWSER_PERMISSIONS[browser];
  const refused = grantedPermissions(browser, permissions).filter((name) => !supported.includes(name));
  if (refused.length === 0) return;
  throw new ConfigurationError(
    'UNSUPPORTED_CAPABILITY',
    `the connected browser is ${BROWSER_TITLES[browser]}, which cannot grant app.permissions ${refused.join(', ')}; it takes ${supported.join(', ')}`,
  );
}

export function grantedPermissions(browser: BrowserName, permissions: unknown): readonly string[] {
  if (permissions === 'all') return BROWSER_PERMISSIONS[browser];
  if (typeof permissions !== 'object' || permissions === null) return [];
  return Object.entries(permissions).filter(([, state]) => state === 'grant').map(([name]) => name);
}

export async function grantPermissions(
  context: { grantPermissions(permissions: string[]): Promise<void>; clearPermissions(): Promise<void> },
  names: readonly string[],
  skipUnknown: boolean,
  types: Readonly<Record<string, string>>,
): Promise<void> {
  let left = [...names];
  while (left.length > 0) {
    try {
      await context.grantPermissions(left);
      return;
    } catch (error) {
      const unknown = skipUnknown ? unknownPermission(error, left, types) : undefined;
      if (unknown === undefined) throw error;
      left = left.filter((name) => name !== unknown);
      await context.clearPermissions();
    }
  }
}

function unknownPermission(error: unknown, names: readonly string[], types: Readonly<Record<string, string>>): string | undefined {
  const type = /Unknown permission type: ([A-Za-z]+)/.exec(error instanceof Error ? error.message : '')?.[1];
  if (type === undefined) return undefined;
  return names.find((name) => types[name] === type || name === type || name.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase()) === type);
}
