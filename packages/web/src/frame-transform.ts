import type { SemanticNode } from '@e2e-dev/core/engine';
import type { FrameChild, RawNodeData } from '@e2e-dev/dom';

interface FrameScale {
  readonly x: number;
  readonly y: number;
}

interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface FrameRead {
  readonly width: number;
  readonly height: number;
  readonly box: Rect | null;
  readonly inset: Rect;
  readonly scale: FrameScale | null;
}

export function readFrame(frame: Element): FrameRead {
  const components = (value: string): string[] => {
    const found: string[] = [];
    let current = '';
    let depth = 0;
    for (const char of value) {
      if (char === '(') depth += 1;
      else if (char === ')') depth -= 1;
      if (char === ' ' && depth === 0) {
        found.push(current);
        current = '';
      } else {
        current += char;
      }
    }
    return [...found, current];
  };
  const plain = (style: CSSStyleDeclaration): boolean => {
    const matrix = /^matrix\((.*)\)$/.exec(style.transform)?.[1]?.split(',').map(Number);
    const [a = 0, b = Number.NaN, c = Number.NaN, d = 0] = matrix ?? [];
    const scales = style.scale === 'none' ? [] : components(style.scale).map(Number);
    return (
      (style.transform === 'none' || (matrix !== undefined && a > 0 && d > 0 && Math.abs(b) < 1e-6 * a && Math.abs(c) < 1e-6 * d)) &&
      (style.rotate === 'none' || Number.parseFloat(components(style.rotate).at(-1) ?? '') === 0) &&
      scales.length <= 2 &&
      scales.every((each) => each > 0) &&
      (style.translate === 'none' || components(style.translate).length <= 2) &&
      ['', 'none'].includes(style.getPropertyValue('offset-path'))
    );
  };
  const recorded: unknown = Reflect.get(globalThis, Symbol.for('e2e.closedShadowRoots'));
  const closed = recorded instanceof WeakMap ? recorded : undefined;
  const drawnParent = (node: Element): Element | null => {
    const shadow: unknown = node.parentElement === null ? undefined : closed?.get(node.parentElement);
    const slot = node.assignedSlot ?? (shadow instanceof ShadowRoot ? ([...shadow.querySelectorAll('slot')].find((each) => each.assignedElements().includes(node)) ?? null) : null);
    return slot ?? node.parentElement ?? (node.parentNode instanceof ShadowRoot ? node.parentNode.host : null);
  };
  const drawsTransform = (node: Element, style: CSSStyleDeclaration): boolean =>
    style.display !== 'contents' && (style.display !== 'inline' || node === frame || node instanceof SVGElement);
  const topSelector = [':modal', ':popover-open', ':fullscreen'].filter((selector) => {
    try {
      Element.prototype.matches.call(frame, selector);
      return true;
    } catch {
      return false;
    }
  }).join(', ');
  let flat = true;
  for (let node: Element | null = frame, top = false; node !== null && !top && flat; node = drawnParent(node)) {
    top = topSelector !== '' && Element.prototype.matches.call(node, topSelector);
    const style = getComputedStyle(node);
    flat = !drawsTransform(node, style) || plain(style);
  }
  const style = getComputedStyle(frame);
  const sides = (...names: string[]): number => (style.boxSizing === 'border-box' ? 0 : names.reduce((sum, name) => sum + (Number.parseFloat(style.getPropertyValue(name)) || 0), 0));
  const width = (Number.parseFloat(style.width) || 0) + sides('padding-left', 'padding-right', 'border-left-width', 'border-right-width');
  const height = (Number.parseFloat(style.height) || 0) + sides('padding-top', 'padding-bottom', 'border-top-width', 'border-bottom-width');
  const ratio = (drawn: number, laid: number): number => (laid > 0 && Math.abs(drawn - laid) >= 0.01 ? drawn / laid : 1);
  const rect = frame.getBoundingClientRect();
  const left = Number.parseFloat(style.paddingLeft) || 0;
  const top = Number.parseFloat(style.paddingTop) || 0;
  const right = Number.parseFloat(style.paddingRight) || 0;
  const bottom = Number.parseFloat(style.paddingBottom) || 0;
  const inset = {
    x: frame.clientLeft + left,
    y: frame.clientTop + top,
    width: Math.max(0, frame.clientWidth - left - right),
    height: Math.max(0, frame.clientHeight - top - bottom),
  };
  const box = rect.width > 0 || rect.height > 0 || frame.getClientRects().length > 0 ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null;
  return { width, height, box, inset, scale: flat ? { x: ratio(rect.width, width), y: ratio(rect.height, height) } : null };
}

export function drawnRatio(drawn: number, laid: number): number {
  return laid > 0 && Math.abs(drawn - laid) >= 0.01 ? drawn / laid : 1;
}

export function withFrameBox<Node extends RawNodeData>(raw: Node, box: Rect | null): Node {
  if (raw.rect === null) return raw;
  const origin = box === null || raw.origin === null ? null : { x: raw.origin.x + box.x - raw.rect.x, y: raw.origin.y + box.y - raw.rect.y };
  return { ...raw, rect: box, origin };
}

function scaleRect(rect: Rect, scale: FrameScale): Rect {
  return { x: rect.x * scale.x, y: rect.y * scale.y, width: rect.width * scale.x, height: rect.height * scale.y };
}

export function scaledChild(child: FrameChild, scale: FrameScale): FrameChild {
  if (scale.x === 1 && scale.y === 1) return child;
  const place = (node: FrameChild['tree']): FrameChild['tree'] => {
    const { rect, origin, children, ...rest } = node;
    return {
      ...rest,
      ...(rect === undefined ? {} : { rect: scaleRect(rect, scale) }),
      ...(origin === undefined ? {} : { origin: { x: origin.x * scale.x, y: origin.y * scale.y } }),
      ...(children === undefined ? {} : { children: children.map(place) }),
    };
  };
  return { tree: place(child.tree), inset: scaleRect(child.inset, scale) };
}

export function withoutBoxes(node: SemanticNode): SemanticNode {
  const { rect: _rect, origin: _origin, children, ...rest } = node;
  return { ...rest, ...(children === undefined ? {} : { children: children.map(withoutBoxes) }) };
}
