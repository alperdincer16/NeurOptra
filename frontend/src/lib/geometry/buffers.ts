/** Typed arrays that grow, for results whose size is not known in advance. */

export class GrowingIndices {
  data: Uint32Array;
  length = 0;

  constructor(capacity = 1024) {
    this.data = new Uint32Array(Math.max(16, capacity));
  }
  push(value: number): number {
    if (this.length === this.data.length) this.grow(this.length + 1);
    this.data[this.length] = value;
    return this.length++;
  }
  push3(a: number, b: number, c: number): void {
    if (this.length + 3 > this.data.length) this.grow(this.length + 3);
    this.data[this.length++] = a;
    this.data[this.length++] = b;
    this.data[this.length++] = c;
  }
  private grow(needed: number): void {
    const next = new Uint32Array(Math.max(needed, 2 * this.data.length));
    next.set(this.data);
    this.data = next;
  }
  /** The contents in an array of their own */
  finish(): Uint32Array {
    return this.data.slice(0, this.length);
  }
}

/** Points in double precision */
export class GrowingPoints {
  data: Float64Array;
  /** Number of points */
  count = 0;

  constructor(capacity = 1024) {
    this.data = new Float64Array(3 * Math.max(16, capacity));
  }
  push(x: number, y: number, z: number): number {
    const at = 3 * this.count;
    if (at === this.data.length) {
      const next = new Float64Array(2 * this.data.length);
      next.set(this.data);
      this.data = next;
    }
    this.data[at] = x;
    this.data[at + 1] = y;
    this.data[at + 2] = z;
    return this.count++;
  }
  finish(): Float32Array {
    return Float32Array.from(this.data.subarray(0, 3 * this.count));
  }
}
