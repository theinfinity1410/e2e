import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { secrets } from '@e2e-dev/core';
import { describe, expect, it } from 'vitest';
import { web, type WebAppOptions } from '../../src/index.ts';
import { startWorker } from '../helpers/harness.ts';
import { onHost } from '../helpers/host.ts';
import { grantedPermissions, grantPermissions } from '../../src/permissions.ts';

describe('web() and the target app', () => {
  it('needs a destination on the target, and refuses the fields of an installed device app', () => {
    expect(() => web({ app: { url: 'http://localhost:3000' } })).not.toThrow();
    // @ts-expect-error JavaScript callers can omit the options.
    expect(() => web()).toThrowError(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining('needs app.url') }),
    );
    for (const key of ['bundleId', 'appPath', 'launchArguments', 'linkBase'] as const) {
      expect(() => web({ app: { url: 'http://localhost:3000', [key]: key === 'launchArguments' ? ['-x'] : 'x' } as never })).toThrowError(
        expect.objectContaining({ message: `app.${key} is declared, which describes an installed device app; a web() target opens app.url` }),
      );
    }
    for (const key of ['identity', 'appIdentity']) {
      expect(() => web({ app: { url: 'http://localhost:3000', [key]: 'shop' } as never })).toThrowError(
        expect.objectContaining({ code: 'INVALID_CONFIG', message: `app.${key} belongs on the target: { engine: web({ app }), appIdentity }` }),
      );
    }
  });

  it('identifies an app by its normalized URL, its file relative to the project, or its service', () => {
    const projectRoot = path.resolve('/runner/repo');
    const identity = (app: WebAppOptions) => web({ app }).appIdentity({ projectRoot });
    expect(identity({ url: 'https://SHOP.test:443/a/../store', service: undefined })).toBe('https://shop.test/store');
    expect(identity({ url: pathToFileURL(path.join(projectRoot, 'my site', 'index.html')).href })).toBe('my site/index.html');
    const outside = pathToFileURL(path.resolve('/runner/my site/index.html')).href;
    expect(identity({ url: outside })).toBe(outside);
    expect(identity({ service: 'frontend', url: undefined })).toBe('service:frontend');
  });

  it.each([{}, { service: '' }, { service: '  ' }, { service: 7 }, { url: 'https://shop.test', service: 'frontend' }])('refuses an invalid destination %j', (app) => {
    expect(() => web({ app: app as WebAppOptions })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
  });

  it('resolves each service URL at startup and scopes credentials to its origin', async () => {
    const driver = web({ app: { service: 'frontend' }, dedicatedProcess: true });
    for (const port of [3000, 4000]) {
      const origin = `http://localhost:${port}`;
      const { worker } = await startWorker(driver, { services: { frontend: { url: `${origin}/store` } } });
      try {
        expect(worker.app).toMatchObject({ origin, site: 'localhost', file: false, base: { href: `${origin}/store` } });
        expect(worker.credentialScope).toEqual(new Set([origin]));
      } finally {
        await worker.dispose({ signal: AbortSignal.timeout(1_000) });
      }
    }
  });

  it.each([undefined, 'url', {}, { url: 12 }, { url: ' ' }, { url: 'ftp://shop.test' }, { url: 'file:///tmp/index.html' }])('rejects service result %j when the worker starts', async (frontend) => {
    const driver = web({ app: { service: 'frontend' } });
    const scope = { services: { frontend }, projectRoot: process.cwd(), headed: false, signal: AbortSignal.timeout(1_000), onEvent: () => {} };
    const invalid = { code: 'INVALID_CONFIG', message: expect.stringContaining('frontend') };
    await expect(driver.start!(scope)).rejects.toMatchObject(invalid);
  });

  it('requires a plain password with at least six code points', () => {
    const auth = (password: string) => web({ app: { service: 'frontend', basicAuth: { username: 'ada', password } } });
    expect(() => auth(secrets.get('preview') as never)).toThrow(/plain string.*secrets.get.*redacted automatically/);
    expect(() => auth('😀😀😀😀😀')).toThrow(/at least 6/);
    const password = '😀😀😀😀😀😀';
    const encoded = Buffer.from(`ada:${password}`).toString('base64');
    const engine = auth(password);
    expect(JSON.stringify(engine)).not.toContain('redactions');
    expect(JSON.stringify(engine)).not.toContain(password);
    expect(engine.redactions?.()).toEqual([{ name: 'basicAuth.password', values: [password, encoded, encoded.replace(/=+$/, '')] }]);
    expect({ ...engine }.redactions?.()).toEqual([{ name: 'basicAuth.password', values: [password, encoded, encoded.replace(/=+$/, '')] }]);
  });

  it.each([undefined, ''])('loads with Basic password %j and fails with INVALID_CONFIG when the worker starts', async (password) => {
    const engine = web({ app: { url: 'https://shop.test', basicAuth: { username: 'qa', password } } });
    expect(engine.redactions).toBeUndefined();
    const scope = { projectRoot: process.cwd(), headed: false, signal: AbortSignal.timeout(1_000), onEvent: () => {} };
    await expect(engine.start!(scope)).rejects.toMatchObject({ code: 'INVALID_CONFIG', message: expect.stringContaining('app.basicAuth.password is undefined or empty') });
  });

  it('takes credentials and permissions, and refuses any other', () => {
    const app = { url: 'http://localhost:3000', basicAuth: { username: 'user', password: '<withheld>' }, permissions: 'all' as const };
    expect(() => web({ app })).not.toThrow();
    expect(() => web({ app: { url: 'http://localhost:3000', permisions: 'all' } as WebAppOptions })).toThrowError(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(/^app has unknown key "permisions".*did you mean "permissions"/) }),
    );
  });

  it.each([
    { username: '', password: 'password' },
    { username: 'invalid:name', password: 'password' },
    { username: 'name', password: 'short' },
    { username: 'name', password: 7 },
    { username: 'name', password: { name: 'ref' } },
  ])('rejects invalid Basic credentials without echoing them', (basicAuth) => {
    expect(() => web({ app: { url: 'https://shop.test', basicAuth } as WebAppOptions })).toThrowError(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(/^app\.basicAuth\.(username|password) must/) }),
    );
  });

  it('opens a file app in a browser it launches itself and with no credentials to scope', () => {
    const url = 'file:///tmp/site/index.html';
    const refused = (message: string) => expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining(message) });
    onHost('darwin', 501);
    for (const browser of ['chromium', 'firefox', 'webkit'] as const) expect(() => web({ app: { url }, browser })).not.toThrow();
    onHost('linux', 501);
    for (const browser of ['chromium', 'firefox'] as const) expect(() => web({ app: { url }, browser })).not.toThrow();
    expect(() => web({ app: { url }, browser: 'webkit' })).toThrowError(
      expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringMatching(/Linux WebKit cannot read.*sandbox.*serve the app over http\(s\)/) }),
    );
    expect(() => web({ app: { url, basicAuth: { username: 'name', password: 'password' } } })).toThrow(/HTTP origin/);
    const hosted = { name: 'hosted', acquire: async () => ({ id: 's', cdpEndpoint: 'ws://localhost:9222' }), release: async () => undefined };
    expect(() => web({ app: { url }, browser: hosted })).toThrowError(
      refused('opens a file app.url, which browser provider "hosted" cannot read'),
    );
    expect(() => web({ app: { url }, connect: { cdpEndpoint: () => 'ws://localhost:9222' } })).toThrowError(
      refused('web({ connect }) attaches to a browser that may run on another machine'),
    );
    expect(() => web({ app: { url, headers: { 'x-preview': 'synthetic' } } })).toThrowError(
      refused("app.headers always goes to the app's origin, which a file does not have"),
    );
    expect(() => web({ app: { url: 'file:8443/report', headers: { 'x-preview': 'synthetic' } }, browser: hosted })).not.toThrow();
  });

  it('takes the permissions its browser grants, and grants only', () => {
    const url = 'http://localhost:3000';
    const refused = (message: string) => expect.objectContaining({ code: 'INVALID_CONFIG', message });
    expect(() => web({ app: { url, permissions: { 'clipboard-read': 'grant', 'clipboard-write': 'grant' } } })).not.toThrow();
    expect(() => web({ app: { url, permissions: { 'clipboard-read': 'grant' } }, browser: 'webkit' })).not.toThrow();
    expect(() => web({ app: { url, permissions: { midi: 'grant' } }, browser: 'firefox' })).toThrowError(
      refused(expect.stringContaining('app.permissions on firefox has unknown key "midi"')),
    );
    expect(() => web({ app: { url, permissions: { 'clipboard-wirte': 'grant' } } })).toThrowError(
      refused(expect.stringContaining('did you mean "clipboard-write"')),
    );
    for (const permissions of [['camera'], 'some', null]) {
      expect(() => web({ app: { url, permissions: permissions as WebAppOptions['permissions'] } })).toThrowError(
        refused("app.permissions must be 'all' or an object of permission name to grant, deny, or reset"),
      );
    }
    expect(() => web({ app: { url, permissions: { camera: 'allow' as never } } })).toThrowError(
      refused('app.permissions.camera must be grant, deny, or reset, got "allow"'),
    );
    expect(() => web({ app: { url, permissions: { camera: 'grant', microphone: undefined } } })).not.toThrow();
    expect(grantedPermissions('chromium', { camera: 'grant', microphone: undefined })).toEqual(['camera']);
    for (const state of ['deny', 'reset'] as const) {
      expect(() => web({ app: { url, permissions: { camera: state as never } } })).toThrowError(
        refused(`app.permissions.camera is ${state}, but a web() target only grants; leave the permission out instead`),
      );
    }
  });

  it('grants every permission its browser takes for \'all\', and none when the app declares none', () => {
    expect(() => web({ app: { url: 'http://localhost:3000', permissions: 'all' } })).not.toThrow();
    expect(grantedPermissions('firefox', 'all')).toEqual(['camera', 'clipboard-read', 'clipboard-write', 'geolocation', 'microphone', 'notifications', 'persistent-storage']);
    expect(grantedPermissions('chromium', 'all')).toEqual(expect.arrayContaining(['camera', 'clipboard-read', 'local-network-access']));
    expect(grantedPermissions('chromium', undefined)).toEqual([]);
  });

  it("leaves out, for 'all' only, a permission an older browser refuses as unknown, and grants the rest", async () => {
    const olderChrome = () => {
      let held: string[] = [];
      const sent: string[][] = [];
      return {
        sent,
        async grantPermissions(names: string[]) {
          held = [...new Set([...held, ...names])];
          if (held.includes('local-network-access')) throw new Error('Browser.grantPermissions: Unknown permission type: localNetworkAccess');
          sent.push(held);
        },
        async clearPermissions() {
          held = [];
        },
      };
    };
    const all = grantedPermissions('chromium', 'all');
    const context = olderChrome();
    await grantPermissions(context, all, true, {});
    expect(context.sent).toEqual([all.filter((name) => name !== 'local-network-access')]);
    await expect(grantPermissions(olderChrome(), ['geolocation', 'local-network-access'], false, {})).rejects.toThrow('Unknown permission type: localNetworkAccess');
    const broken = { grantPermissions: async () => { throw new Error('connection closed'); }, clearPermissions: async () => {} };
    await expect(grantPermissions(broken, all, true, {})).rejects.toThrow('connection closed');
  });

  it.each([
    ['firefox', 'persistent-storage', 'durableStorage'],
    ['chromium', 'camera', 'videoCapture'],
    ['webkit', 'screen-wake-lock', 'wakeLockScreen'],
  ] as const)("leaves out for 'all' on %s the %s permission a browser refuses under its CDP name", async (browser, name, type) => {
    const all = grantedPermissions(browser, 'all');
    const sent: string[][] = [];
    await grantPermissions({
      async grantPermissions(names) {
        if (names.includes(name)) throw new Error(`Browser.grantPermissions: Unknown permission type: ${type}`);
        sent.push(names);
      },
      async clearPermissions() {},
    }, all, true, { [name]: type });
    expect(sent).toEqual([all.filter((granted) => granted !== name)]);
  });
});
