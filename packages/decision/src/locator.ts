import type { StepExecutorContext } from 'e2e';
import type { Decision } from './decide.ts';
import { CELL_TARGET, gridFor, pointOf, regionHash, withGrid, zoomAround, type Grid, type Point, type Screenshot } from './overlay.ts';
import { describe, gated, invalid, need, type Gates } from './picks.ts';
import { pointRequest, type DecisionRequest } from './questions.ts';
export type AskDecision = (request: DecisionRequest) => Promise<Record<string, Decision> | undefined>;
export type Aim = 'control' | 'field';
export type Located = Point | { readonly uncertain: string };
const ZOOM_BOXES = [400, 200] as const;
const LOOKS: Readonly<Record<Aim, readonly number[]>> = { control: ZOOM_BOXES, field: [] };
const ZOOM_FACTOR = 2;
const ZOOM_CELLS = 8;
export class PointLocator {
  private landed: Map<string, Point> | undefined;
  private pending: { readonly key: string; readonly point: Point; readonly before: string | undefined } | undefined;
  constructor(
    private readonly ctx: StepExecutorContext,
    private readonly ask: AskDecision,
    private readonly gates: Gates,
  ) {}
  known(path: string, wanted: string, aim: Aim): Point | undefined {
    return this.landed?.get(key(path, wanted, aim));
  }
  async tapped(path: string, wanted: string, aim: Aim, point: Point, screenshot: Screenshot): Promise<void> {
    if (!this.landed) return;
    this.pending = { key: key(path, wanted, aim), point, before: await regionHash(screenshot, point, ZOOM_BOXES[0]) };
  }
  discardPending(): void {
    if (!this.pending) return;
    this.landed?.delete(this.pending.key);
    this.pending = undefined;
  }
  async settle(screenshot: Screenshot | undefined, keyboardVisible: boolean): Promise<void> {
    if (keyboardVisible) {
      this.landed = undefined;
      this.pending = undefined;
      return;
    }
    this.landed ??= new Map();
    if (this.pending === undefined) return;
    const after = await regionHash(screenshot, this.pending.point, ZOOM_BOXES[0]);
    if (after !== undefined && after !== this.pending.before) this.landed.set(this.pending.key, this.pending.point);
    else this.landed.delete(this.pending.key);
    this.pending = undefined;
  }
  async locate(screenshot: Screenshot, path: string, wanted: string, aim: Aim): Promise<Located | undefined> {
    const grid = gridFor(screenshot.width / screenshot.scale, screenshot.height / screenshot.scale, CELL_TARGET);
    const coarse = await this.ask(pointRequest(this.ctx, path, screenshot, grid, 'This image is the full screenshot; no grid is drawn on it.', wanted));
    if (coarse === undefined) return undefined;
    const first = this.scored(coarse);
    if ('uncertain' in first) return first;
    let point = pointOf(grid, first.x, first.y);
    for (const box of LOOKS[aim]) {
      const closer = await this.closer(screenshot, path, wanted, aim, point, box);
      if (closer === undefined || 'uncertain' in closer) return closer;
      point = closer;
    }
    return point;
  }
  private async closer(screenshot: Screenshot, path: string, wanted: string, aim: Aim, point: Point, box: number): Promise<Located | undefined> {
    const zoom = await zoomAround(screenshot, point, box, ZOOM_FACTOR);
    if (zoom === undefined) return point;
    const side = zoom.screenshot.width;
    const fine: Grid = { columns: ZOOM_CELLS, rows: ZOOM_CELLS, cellWidth: side / ZOOM_CELLS, cellHeight: side / ZOOM_CELLS };
    const region = Math.round(side / ZOOM_FACTOR);
    const framing = `This image is a ${ZOOM_FACTOR}x zoom of a ${region} by ${region} pixel region of the screen.`;
    const answers = await this.ask(pointRequest(this.ctx, path, await withGrid(zoom.screenshot, fine), fine, framing, wanted));
    if (answers === undefined) return undefined;
    const scored = this.scored(answers);
    if ('uncertain' in scored) return scored;
    const inZoom = pointOf(fine, scored.x, scored.y);
    return { x: Math.round(zoom.origin.x + inZoom.x / zoom.factor), y: Math.round(zoom.origin.y + inZoom.y / zoom.factor) };
  }
  private scored(answers: Record<string, Decision>): Point | { uncertain: string } {
    const x = need(answers.x, 'x');
    const y = need(answers.y, 'y');
    if (x.score === undefined || y.score === undefined) throw invalid('The decision model answered a point question without a score.');
    if (!gated(x, this.gates) || !gated(y, this.gates)) return { uncertain: `x ${describe(x)}; y ${describe(y)}` };
    return { x: x.score, y: y.score };
  }
}
function key(path: string, wanted: string, aim: Aim): string {
  return `${path}\0${aim}\0${wanted}`;
}
