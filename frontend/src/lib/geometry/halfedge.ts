/**
 * A triangle mesh that can be edited locally: edges are split, collapsed and flipped in time
 * proportional to the number of triangles around them.
 *
 * Half-edge h belongs to triangle floor(h / 3) and runs from `from[h]` to `from[next(h)]`;
 * `twin[h]` is the same edge in the neighboring triangle, NONE at a rim. The surface must be
 * manifold and consistently oriented; `cutToManifold` prepares any other surface.
 */
import { nextCorner as next, NONE, previousCorner as previous } from './connectivity';

export class HalfedgeMesh {
  /** xyz per vertex, in double precision */
  positions: Float64Array;
  from: Uint32Array;
  twin: Uint32Array;
  /** An outgoing half-edge of every vertex, the one without a twin if the vertex lies on a rim; NONE for unused vertices */
  out: Uint32Array;
  /** Slots in use, removed ones included */
  vertexSlots: number;
  triangleSlots: number;
  /** Removed triangles, whose slots are used again */
  private readonly free: number[] = [];

  constructor(positions: ArrayLike<number>, indices: Uint32Array, twins: Uint32Array) {
    this.positions = Float64Array.from(positions);
    this.vertexSlots = positions.length / 3;
    this.triangleSlots = indices.length / 3;
    this.from = indices.slice();
    this.twin = twins.slice();
    this.out = new Uint32Array(this.vertexSlots).fill(NONE);
    for (let h = 0; h < indices.length; h++) if (this.out[indices[h]] === NONE || twins[h] === NONE) this.out[indices[h]] = h;
  }

  to(h: number): number {
    return this.from[next(h)];
  }
  /** Vertex of the triangle opposite the half-edge */
  apex(h: number): number {
    return this.from[previous(h)];
  }
  exists(triangle: number): boolean {
    return this.from[3 * triangle] !== NONE;
  }
  isRim(vertex: number): boolean {
    return this.twin[this.out[vertex]] === NONE;
  }
  /** The next outgoing half-edge around the origin of h, counter-clockwise; NONE after the last at a rim */
  turn(h: number): number {
    return this.twin[previous(h)];
  }

  /** Number of edges at a vertex */
  valence(vertex: number): number {
    const start = this.out[vertex];
    let count = 0;
    let h = start;
    do {
      count++;
      h = this.turn(h);
    } while (h !== NONE && h !== start);
    return h === NONE ? count + 1 : count;
  }

  /** The half-edge from a to b, or from b to a when only that exists; NONE when they are not connected */
  find(a: number, b: number): number {
    const start = this.out[a];
    let h = start;
    do {
      if (this.to(h) === b) return h;
      if (this.apex(h) === b && this.twin[previous(h)] === NONE) return previous(h);
      h = this.turn(h);
    } while (h !== NONE && h !== start);
    return NONE;
  }

  addVertex(x: number, y: number, z: number): number {
    const v = this.vertexSlots++;
    if (v === this.out.length) {
      const capacity = Math.max(64, 2 * v);
      const positions = new Float64Array(3 * capacity);
      positions.set(this.positions);
      this.positions = positions;
      const out = new Uint32Array(capacity).fill(NONE);
      out.set(this.out);
      this.out = out;
    }
    this.positions[3 * v] = x;
    this.positions[3 * v + 1] = y;
    this.positions[3 * v + 2] = z;
    this.out[v] = NONE;
    return v;
  }

  private newTriangle(a: number, b: number, c: number): number {
    let start: number;
    if (this.free.length > 0) {
      start = 3 * this.free.pop()!;
    } else {
      start = 3 * this.triangleSlots++;
      if (start === this.from.length) {
        const from = new Uint32Array(Math.max(192, 2 * start)).fill(NONE);
        from.set(this.from);
        this.from = from;
        const twin = new Uint32Array(from.length).fill(NONE);
        twin.set(this.twin);
        this.twin = twin;
      }
    }
    this.from[start] = a;
    this.from[start + 1] = b;
    this.from[start + 2] = c;
    this.twin[start] = this.twin[start + 1] = this.twin[start + 2] = NONE;
    return start;
  }

  /** Adds a triangle beside existing ones; `twins` are the half-edges it is attached to (NONE for a rim) */
  attachTriangle(a: number, b: number, c: number, twins: readonly [number, number, number]): number {
    const start = this.newTriangle(a, b, c);
    for (let k = 0; k < 3; k++) this.join(start + k, twins[k]);
    this.settle(a, start);
    this.settle(b, start + 1);
    this.settle(c, start + 2);
    return start;
  }

  private removeTriangle(triangle: number): void {
    this.from[3 * triangle] = this.from[3 * triangle + 1] = this.from[3 * triangle + 2] = NONE;
    this.twin[3 * triangle] = this.twin[3 * triangle + 1] = this.twin[3 * triangle + 2] = NONE;
    this.free.push(triangle);
  }

  private join(h: number, g: number): void {
    if (h !== NONE) this.twin[h] = g;
    if (g !== NONE) this.twin[g] = h;
  }

  /** Records `h` as an outgoing half-edge of its origin, turned clockwise to the rim if there is one */
  settle(vertex: number, h: number): void {
    const start = h;
    for (;;) {
      const across = this.twin[h];
      if (across === NONE) break;
      h = next(across);
      if (h === start) break;
    }
    this.out[vertex] = h;
  }

  /**
   * Whether the edge can be collapsed without changing the topology: the two ends may share only
   * the neighbors opposite the edge, and a wall between two rims must not vanish.
   */
  canCollapse(h: number): boolean {
    const a = this.from[h];
    const b = this.to(h);
    const g = this.twin[h];
    if (g === NONE) {
      // a triangle attached by one edge or less would disappear together with its rim
      if (this.twin[next(h)] === NONE || this.twin[previous(h)] === NONE) return false;
    } else if (this.isRim(a) && this.isRim(b)) {
      return false;
    }
    const c = this.apex(h);
    const d = g === NONE ? NONE : this.apex(g);
    let around = 0;
    const startA = this.out[a];
    let i = startA;
    do {
      around++;
      if (!this.isAllowedCommon(this.to(i), b, c, d)) return false;
      if (this.turn(i) === NONE && !this.isAllowedCommon(this.apex(i), b, c, d)) return false;
      i = this.turn(i);
    } while (i !== NONE && i !== startA);
    // three triangles around a and around b: a tetrahedron, or a corner of the rim
    return !(around === 3 && i !== NONE && this.valence(b) === 3 && !this.isRim(b));
  }

  private isAllowedCommon(neighbor: number, b: number, c: number, d: number): boolean {
    return neighbor === b || neighbor === c || neighbor === d || this.find(neighbor, b) === NONE;
  }

  /** Merges the origin of h into its end; check `canCollapse` first. The origin is no longer used. */
  collapse(h: number): void {
    const { twin, from } = this;
    const a = from[h];
    const b = this.to(h);
    const g = twin[h];
    const start = this.out[a];
    let i = start;
    do {
      const following = this.turn(i);
      from[i] = b;
      i = following;
    } while (i !== NONE && i !== start);
    this.out[a] = NONE;
    this.closeTriangle(h, b);
    if (g !== NONE) this.closeTriangle(g, b);
  }

  /** Removes the triangle of h, whose edge h has shrunk to the point b, and joins its two other neighbors */
  private closeTriangle(h: number, b: number): void {
    const c = this.apex(h);
    const p = this.twin[next(h)];
    const q = this.twin[previous(h)];
    this.join(p, q);
    if (p === NONE && q !== NONE) this.twin[q] = NONE;
    this.removeTriangle(Math.floor(h / 3));
    // the sides p and q run along b-c in either direction
    for (const side of [p, q]) {
      if (side === NONE) continue;
      const other = next(side);
      this.settle(this.from[side], side);
      this.settle(this.from[other], other);
    }
    if (p === NONE && q === NONE) {
      if (this.out[c] !== NONE && Math.floor(this.out[c] / 3) === Math.floor(h / 3)) this.out[c] = NONE;
      if (this.out[b] !== NONE && Math.floor(this.out[b] / 3) === Math.floor(h / 3)) this.out[b] = NONE;
    }
  }

  /** Whether the triangle can be taken away without tearing the surface apart at one of its vertices */
  canRemove(triangle: number): boolean {
    let rims = 0;
    let across = 0;
    for (let h = 3 * triangle; h < 3 * triangle + 3; h++) {
      if (this.twin[h] === NONE) rims++;
      else if (this.isRim(this.apex(h))) across++;
    }
    return rims >= 2 || (rims === 1 && across === 2 && !this.isRim(this.apex(this.rimOf(triangle))));
  }
  private rimOf(triangle: number): number {
    for (let h = 3 * triangle; h < 3 * triangle + 3; h++) if (this.twin[h] === NONE) return h;
    return NONE;
  }

  /** Takes away a triangle at the rim; check `canRemove` first */
  remove(triangle: number): void {
    const start = 3 * triangle;
    const vertices = [this.from[start], this.from[start + 1], this.from[start + 2]];
    const twins = [this.twin[start], this.twin[start + 1], this.twin[start + 2]];
    this.removeTriangle(triangle);
    for (const v of vertices) this.out[v] = NONE;
    for (const g of twins) if (g !== NONE) this.twin[g] = NONE;
    for (const g of twins) {
      if (g === NONE) continue;
      this.settle(this.from[g], g);
      this.settle(this.to(g), next(g));
    }
  }

  /** Whether the edge can be replaced by the other diagonal of its two triangles */
  canFlip(h: number): boolean {
    const g = this.twin[h];
    if (g === NONE) return false;
    const c = this.apex(h);
    const d = this.apex(g);
    if (c === d || this.find(c, d) !== NONE) return false;
    const a = this.from[h];
    const b = this.to(h);
    return (this.isRim(a) || this.valence(a) > 3) && (this.isRim(b) || this.valence(b) > 3);
  }

  /** Replaces the edge a-b between triangles abc and bad by c-d; h and its twin become the new edge */
  flip(h: number): void {
    const { from, twin } = this;
    const g = twin[h];
    const hn = next(h);
    const hp = previous(h);
    const gn = next(g);
    const gp = previous(g);
    const a = from[h];
    const b = from[hn];
    const c = from[hp];
    const d = from[gp];
    const [bc, ca, ad, db] = [twin[hn], twin[hp], twin[gn], twin[gp]];
    // h: c-d-b in the first triangle, d-c-a in the second
    from[h] = c;
    from[hn] = d;
    from[hp] = b;
    from[g] = d;
    from[gn] = c;
    from[gp] = a;
    this.join(h, g);
    this.join(hn, db);
    this.join(hp, bc);
    this.join(gn, ca);
    this.join(gp, ad);
    if (db === NONE) twin[hn] = NONE;
    if (bc === NONE) twin[hp] = NONE;
    if (ca === NONE) twin[gn] = NONE;
    if (ad === NONE) twin[gp] = NONE;
    this.settle(c, h);
    this.settle(d, g);
    this.settle(b, hp);
    this.settle(a, gp);
  }

  /** Puts vertex v onto the edge a-b. h then runs from a to v; the half-edge from v to b is returned. */
  split(h: number, v: number): number {
    const a = this.from[h];
    const b = this.to(h);
    const g = this.twin[h];
    const c = this.apex(h);
    const hn = next(h);
    const bc = this.twin[hn];
    // triangle abc becomes avc and vbc
    const first = this.newTriangle(v, b, c);
    this.from[hn] = v;
    this.join(first + 1, bc);
    if (bc === NONE) this.twin[first + 1] = NONE;
    this.join(first + 2, hn);
    if (g !== NONE) {
      const gn = next(g);
      const d = this.apex(g);
      const ad = this.twin[gn];
      // triangle bad becomes bvd and vad
      const second = this.newTriangle(v, a, d);
      this.from[gn] = v;
      this.join(second + 1, ad);
      if (ad === NONE) this.twin[second + 1] = NONE;
      this.join(second + 2, gn);
      this.join(h, second);
      this.join(first, g);
      this.settle(d, second + 2);
      this.settle(b, g);
    } else {
      this.twin[h] = NONE;
      this.twin[first] = NONE;
      this.settle(b, first + 1);
    }
    this.settle(a, h);
    this.settle(v, first);
    this.settle(c, first + 2);
    return first;
  }

  /** The current triangles with the vertices they use, in single precision. `vertexMap` gives the new index of each slot, or NONE. */
  finish(): { positions: Float32Array; indices: Uint32Array; vertexMap: Uint32Array } {
    const vertexMap = new Uint32Array(this.vertexSlots).fill(NONE);
    let triangles = 0;
    for (let h = 0; h < 3 * this.triangleSlots; h++) {
      if (this.from[h] === NONE) continue;
      vertexMap[this.from[h]] = 0;
      triangles++;
    }
    let vertices = 0;
    for (let v = 0; v < this.vertexSlots; v++) if (vertexMap[v] === 0) vertexMap[v] = vertices++;
    const positions = new Float32Array(3 * vertices);
    for (let v = 0; v < this.vertexSlots; v++) {
      if (vertexMap[v] === NONE) continue;
      for (let k = 0; k < 3; k++) positions[3 * vertexMap[v] + k] = this.positions[3 * v + k];
    }
    const indices = new Uint32Array(triangles);
    let filled = 0;
    for (let h = 0; h < 3 * this.triangleSlots; h++) if (this.from[h] !== NONE) indices[filled++] = vertexMap[this.from[h]];
    return { positions, indices, vertexMap };
  }
}
