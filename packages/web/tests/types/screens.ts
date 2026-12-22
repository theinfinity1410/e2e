import { expect, type Locator } from 'e2e';
import { surfaceOf, test, type CdpLiveSurface, type CdpSession, type WebContext, type WebScreen } from '../../src/index.ts';

interface TargetQuery {
  readonly targetId: string;
}

interface FrameNavigated {
  readonly frame: { readonly url: string };
}

test('a web test reads its tabs as screens', async ({ app, context, screen }) => {
  screen satisfies WebScreen;
  context satisfies WebContext;
  context.screen satisfies WebScreen;
  await screen.url() satisfies string;
  await screen.navigate('/settings', { timeout: 5_000 });
  await screen.navigate('/settings', { waitUntil: 'domcontentloaded', timeout: 5_000 });
  // @ts-expect-error unsupported navigation event
  await screen.navigate('/settings', { waitUntil: 'commit' });
  // @ts-expect-error use screen.navigate
  screen.goto satisfies unknown;
  await screen.back();
  await screen.forward({ timeout: 1_000 });
  await screen.reload();
  await screen.keyboard.press('Enter');
  await screen.keyboard.down('Shift');
  await screen.keyboard.up('Shift');
  await screen.mouse.move(1, 2);
  await screen.screenshot('home') satisfies string;
  app.baseUrl satisfies string;
  context.app.baseUrl satisfies string;
  // @ts-expect-error the base URL is the app's
  context.baseUrl satisfies unknown;
  await context.storage.get() satisfies Blob;
  await app.close();
  await app.open({ timeout: 1_000 });
  await app.open({ restart: true });
  // @ts-expect-error a web app opens with no options of its own
  void app.open({ bogus: 1 });
  // @ts-expect-error the app is opened and closed on app
  void context.launch();
  // @ts-expect-error restart is app.open({ restart: true })
  void context.restart();
  await expect(screen).toHaveURL('/done');
  await expect(screen).not.toHaveTitle('Gone');
  const frame = screen.frameLocator('iframe');
  await expect(frame.locator('.card')).toHaveClass('card');
  // @ts-expect-error tree reads the entire screen
  void frame.tree();
  // @ts-expect-error toHaveClass moved to expect(locator)
  await expect(screen).toHaveClass(screen.locator('.card'), 'card');
  // @ts-expect-error URL assertions require a specific screen
  await expect(context).toHaveURL('/done');
  // @ts-expect-error reads are on the screen
  void context.url();
  // @ts-expect-error reads are on the screen
  void context.title();
  // @ts-expect-error evaluate is on the screen
  void context.evaluate('1');
  // @ts-expect-error waitForURL is on the screen
  void context.waitForURL('/');
  await screen.waitForURL('/done', { timeout: 1_000 });
  await screen.title() satisfies string;
  // @ts-expect-error navigation is on the screen
  void context.goto('/');
  // @ts-expect-error the keyboard is on the screen
  context.keyboard satisfies unknown;
  // @ts-expect-error the mouse is on the screen
  context.mouse satisfies unknown;
  void (screen.locator('#save', { within: screen.getByRole('form') }) satisfies Locator);
  await screen.evaluate(() => document.title) satisfies string;
  await screen.evaluate((suffix: string) => document.title + suffix, '!') satisfies string;

  const popup = await context.waitForScreen(() => screen.getByRole('link', 'Help').tap());
  popup satisfies WebScreen;
  void (surfaceOf(context) satisfies CdpLiveSurface | undefined);
  // @ts-expect-error a value that is not a web context has no surface
  surfaceOf(context).page();
  const live = surfaceOf(context)!;
  live.page() satisfies CdpSession;
  live.browser() satisfies CdpSession;
  live.contextId() satisfies string;
  live.targetId() satisfies string;
  (await live.page().send('Performance.getMetrics')) satisfies Record<string, unknown>;
  (await live.browser().send<{ product: string }>('Browser.getVersion', {})).product satisfies string;
  // @ts-expect-error an untyped result is unknown until the caller names its type
  (await live.browser().send('Browser.getVersion')).product satisfies string;
  live.page().on('Page.loadEventFired', (event) => event satisfies Record<string, unknown>) satisfies () => void;
  await live.page().once('Page.loadEventFired', ({ timestamp }) => timestamp !== undefined) satisfies Record<string, unknown>;
  const query: TargetQuery = { targetId: live.targetId() };
  await live.browser().send('Target.getTargetInfo', query);
  const navigated = (event: FrameNavigated): void => { event.frame.url satisfies string; };
  live.page().on('Page.frameNavigated', navigated);
  (await live.page().once('Page.frameNavigated', (event: FrameNavigated) => event.frame.url !== '')).frame.url satisfies string;
  await popup.webMcp.listTools();
  await context.waitForScreen({ title: 'Receipt', url: /\/receipt/ }) satisfies WebScreen;
  void (popup.isActive() satisfies Promise<boolean>);
  await popup.reload();
  await popup.title() satisfies string;
  await popup.close();
  const [first] = await context.screens({ title: /Help/ });
  first satisfies WebScreen | undefined;
  const blank = await context.newScreen();
  await blank.navigate('/');
  await context.newScreen('/help') satisfies WebScreen;
  await blank.activate();
});

test('a context a web test makes is a web context', { session: 'author', sessions: ['reviewer'] }, async ({ launch }) => {
  const reviewer = await launch({ name: 'reviewer', session: 'reviewer' });
  reviewer satisfies WebContext;
  void (surfaceOf(reviewer) satisfies CdpLiveSurface | undefined);
  reviewer.screen satisfies WebScreen;
  await reviewer.newScreen() satisfies WebScreen;
  // @ts-expect-error only the launch fixture can open another context
  await reviewer.create({ name: 'third' });
  await reviewer.dispose();
  // @ts-expect-error close belongs to apps and screens
  await reviewer.close();
  // @ts-expect-error each launch needs a name
  await launch({ session: 'reviewer' });
  // @ts-expect-error sessions lists session names.
  test('lists sessions', { sessions: 'reviewer' }, async () => undefined);
});
