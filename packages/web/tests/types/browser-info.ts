import type { WebContext, BrowserName } from '../../src/index.ts';

declare const context: WebContext;
const name: BrowserName = context.metadata.browser;
const version: string = context.metadata.version;
name satisfies unknown;
version satisfies unknown;
if (context.metadata.browser === 'chromium') void context.metadata.version.split('.');
if (context.metadata.browser === 'firefox' || context.metadata.browser === 'webkit') void context.metadata.version.split('.');

// @ts-expect-error a brand is not an engine name.
if (context.metadata.browser === 'chrome') void 0;
// @ts-expect-error the identity is read-only.
context.metadata.browser = 'chromium';
// @ts-expect-error the identity is read-only.
context.metadata.version = '1.0';
// @ts-expect-error the version is a property, not a method.
void context.metadata.version();
