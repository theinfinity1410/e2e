import { LOCATOR_ACTION_KINDS, POINTER_ACTION_KINDS, type EngineSessionHandle } from '@e2e-dev/core/engine';
import { electronExtension } from './electron.ts';
import type { ElectronExtension } from './fixtures.ts';
import { readWindow } from './page-reads.ts';
import type { ElectronSurface } from './surface.ts';

const ACTIONS = { kinds: [...LOCATOR_ACTION_KINDS, 'blur', 'multiTap', 'setInputFilePayloads'], modifiers: true, position: true } as const;

export function electronHandle(surface: ElectronSurface): EngineSessionHandle<ElectronExtension> {
  return {
    domClasses: true,
    observe: (observeOptions, call) => surface.observe(observeOptions, call),
    locate: (expression, call) => surface.locate(expression, call),
    perform: (ref, action, call) => surface.perform(ref, action, call),
    actions: ACTIONS,
    performAt: (point, action, call) => surface.performAt(point, action, call),
    pointerActions: { kinds: POINTER_ACTION_KINDS },
    logs: true,
    errors: true,
    measureViewportIntersection: (ref, call) => surface.measureViewportIntersection(ref, call),
    info: () => Promise.resolve(surface.info()),
    back: (call) => surface.back(call),
    openApp: (options, call) => surface.openApp(options, call),
    reset: (call) => surface.reset(call),
    closeApp: (call) => surface.closeApp(call),
    flush: (call) => surface.flush(call),
    keyboard: {
      type: ({ text, replace }, call) => surface.typeText(text, { replace: replace === true }, call),
      press: ({ key, modifiers }, call) => surface.pressKey(modifiers === undefined || modifiers.length === 0 ? key : [...modifiers, key].join('+'), call),
    },
    screens: {
      list: (call) => surface.screens(call),
      url: (call) => readWindow(surface, call, (window) => window.page.url()),
      title: (call) => readWindow(surface, call, (window) => surface.currentTitle(window, call)),
      focus: async ({ id }, call) => surface.activateWindow(surface.screenWindow(id), call),
      close: async ({ id }, call) => surface.closeWindow(surface.screenWindow(id, { allowFailedTouch: true }), call),
    },
    artifacts: {
      screenshot: (screenshotOptions, call) => surface.screenshot(screenshotOptions, call),
      startVideo: (call) => surface.startVideo(call),
      stopVideo: () => surface.stopVideo(),
    },
    extend: (step) => electronExtension(surface, step),
    dispose: (disposeOptions) => surface.dispose(disposeOptions),
  };
}
