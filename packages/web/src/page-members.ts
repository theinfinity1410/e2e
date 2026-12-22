import {
  customLocator,
  rejectUnknownOptions,
  resolveNavigationUrl,
  scopeScreen,
  TestError,
  type CustomLocatorExpression,
  type NormalizedBaseUrl,
  type Locator,
  type LocatorExpression,
  type ScreenScope,
} from '@e2e-dev/core/engine';
import type { FrameScreen, WebScreenMembers } from './fixtures.ts';

/** The event a navigation waits for. */
export type NavigationEvent = 'load' | 'domcontentloaded' | 'networkidle';

export function urlResolver(app: { readonly base?: NormalizedBaseUrl }): (url: string) => string {
  return (url) => resolveNavigationUrl(url, app.base).url;
}

function requireSelector(method: string, selector: unknown): string {
  if (typeof selector !== 'string' || selector.length === 0) {
    throw new TestError('INVALID_LOCATOR', `${method}() requires a nonempty selector`);
  }
  return selector;
}

export function navigationEvent(options: unknown): NavigationEvent {
  if (options === undefined) return 'domcontentloaded';
  if (typeof options !== 'object' || options === null) throw new TestError('INVALID_ARGUMENT', 'screen.navigate options must be an object');
  rejectUnknownOptions('screen.navigate', options, ['timeout', 'waitUntil']);
  const wanted = 'waitUntil' in options ? options.waitUntil : undefined;
  if (wanted === undefined) return 'domcontentloaded';
  if (wanted === 'load' || wanted === 'domcontentloaded' || wanted === 'networkidle') return wanted;
  throw new TestError('INVALID_ARGUMENT', "screen.navigate({ waitUntil }) takes 'load', 'domcontentloaded', or 'networkidle'");
}

function selectorNode(selector: string): CustomLocatorExpression {
  return { kind: 'custom', type: 'selector', value: selector };
}

function frameNode(selector: string, source: LocatorExpression): CustomLocatorExpression {
  return { kind: 'custom', type: 'frame', value: selector, source };
}

export function selectorQueries(screen: ScreenScope): Pick<WebScreenMembers, 'locator' | 'frameLocator'> {
  return {
    locator(selector: string, options?: { within?: Locator }) {
      const valid = requireSelector('screen.locator', selector);
      rejectUnknownOptions('screen.locator', options, ['within'], 'INVALID_LOCATOR');
      return customLocator(screen, selectorNode(valid), { within: options?.within, api: 'screen.locator({ within })' });
    },
    frameLocator: (selector) => frameScreen(screen, [requireSelector('screen.frameLocator', selector)]),
  };
}

function frameScreen(screen: ScreenScope, frames: readonly [string, ...string[]]): FrameScreen {
  const [outermost, ...inner] = frames;
  const wrapInner = (expression: LocatorExpression): LocatorExpression => inner.reduceRight<LocatorExpression>((source, selector) => frameNode(selector, source), expression);
  const scoped = scopeScreen(screen, (expression) => frameNode(outermost, wrapInner(expression)));
  return Object.assign(scoped, {
    locator: (selector: string, options?: unknown) => {
      if (options !== undefined) {
        throw new TestError(
          'INVALID_LOCATOR',
          'locator() on a frameLocator takes no options; to run a selector inside a locator in the frame, use screen.locator(selector, { within })',
        );
      }
      return customLocator(scoped, selectorNode(requireSelector('locator', selector)));
    },
    frameLocator: (selector: string) => frameScreen(screen, [...frames, requireSelector('frameLocator', selector)]),
  });
}
