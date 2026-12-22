export class RefIds {
  private counter = 0;

  next(): number {
    this.counter += 1;
    return this.counter;
  }

  reserve(count: number): number {
    const first = this.counter + 1;
    this.counter += count;
    return first;
  }
}
