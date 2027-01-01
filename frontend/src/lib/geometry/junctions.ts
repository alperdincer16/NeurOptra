/**
 * Which triangles belong together where more than two meet at an edge, and which way they face.
 */
import { DisjointSets, isCollapsed, NONE, nextCorner, previousCorner, type EdgeTable } from './connectivity';
import { doubleArea } from './triangles';

export interface Seams {
  /** For each corner the corner on the other side of its edge, NONE where the surface ends */
  readonly partner: Uint32Array;
  /** 1 for triangles that must be turned over */
  readonly flip: Uint8Array;
  /** 1 for triangles of solids that share space with another one at an edge that they have in common */
  readonly sharing: Uint8Array;
}

/**
 * Pairs the triangles at every edge. Triangles are turned over so that neighbors face the same
 * way, as few as possible by area; with `mayFlip` false they are only paired.
 *
 * Where an even number of triangles meets and they alternately open and close solid wedges, as
 * where two solids touch, each wedge gets its two sides. Where solids share space at an edge that
 * they have in common, each of them stays closed by itself. Elsewhere, as where a membrane is
 * attached to a surface, those pairs are chosen that continue each other most smoothly along
 * the whole junction line, and the rest ends there with a rim. A one-sided surface such as a
 * Moebius strip is cut open somewhere, since its triangles cannot all face the same way.
 */
export function resolveSeams(positions: Float32Array, indices: Uint32Array, table: EdgeTable, mayFlip: boolean): Seams {
  const solver = new SeamSolver(positions, indices, table, mayFlip);
  return solver.solve();
}

/** An edge with more than two triangles */
interface Junction {
  length: number;
  corners: number[];
  /** Direction of each triangle's half-edge along the edge, +1 or -1, as given */
  direction: number[];
  /** Angle of each triangle around the edge */
  angle: number[];
  /** Patch of each corner */
  patches: number[];
  /** Junctions where the same patches meet are decided together */
  group: JunctionGroup | null;
}

interface JunctionGroup {
  members: Junction[];
  /** Pairs of patches to join, in the order of preference */
  pairs: [number, number][];
}

class SeamSolver {
  private readonly partner: Uint32Array;
  private readonly flip: Uint8Array;
  /** Triangles connected through edges with two triangles */
  private readonly patch: Uint32Array;
  /** Area of the triangles in each patch */
  private readonly patchArea: number[] = [];
  /** Sets of patches whose orientation depends on each other: parent and whether they face opposite ways */
  private readonly parent: number[] = [];
  private readonly opposite: number[] = [];
  /** Patches of one solid, as far as the places tell where solids share space */
  private solids = new DisjointSets(0);
  private readonly sharing = new Set<number>();

  constructor(
    private readonly positions: Float32Array,
    private readonly indices: Uint32Array,
    private readonly table: EdgeTable,
    private readonly mayFlip: boolean,
  ) {
    this.partner = new Uint32Array(indices.length).fill(NONE);
    this.flip = new Uint8Array(indices.length / 3);
    this.patch = new Uint32Array(indices.length / 3).fill(NONE);
  }

  solve(): Seams {
    this.pairOrdinaryEdges();
    // With no junction and nothing to turn, there is nothing to decide
    if (!this.mayFlip && !this.table.edgeUse.some((use) => use > 2)) return this.seams();
    this.findPatches();
    const junctions = this.findJunctions();
    if (junctions.length > 0) {
      for (const group of this.groupUnbalanced(junctions)) this.choosePairs(group);
      this.flipPatches();
      this.solids = new DisjointSets(this.patchArea.length);
      for (const junction of junctions) this.pairSharing(junction);
      for (const junction of junctions) this.pairAt(junction);
    }
    if (this.mayFlip) this.cutOneSided();
    return this.seams();
  }

  private seams(): Seams {
    const { partner, flip, patch, sharing } = this;
    return { partner, flip, sharing: Uint8Array.from(patch, (number) => Number(sharing.has(number))) };
  }

  private cutOneSided(): void {
    const { partner, indices, flip } = this;
    for (let c = 0; c < partner.length; c++) {
      const d = partner[c];
      if (d === NONE || d < c) continue;
      const alike = indices[c] === indices[d];
      if (alike !== (flip[Math.floor(c / 3)] !== flip[Math.floor(d / 3)])) partner[c] = partner[d] = NONE;
    }
  }

  private pairOrdinaryEdges(): void {
    const { indices, partner, table: { cornerEdges, edgeUse } } = this;
    const first = new Uint32Array(edgeUse.length).fill(NONE);
    for (let start = 0; start < indices.length; start += 3) {
      if (isCollapsed(indices, start)) continue;
      for (let c = start; c < start + 3; c++) {
        const edge = cornerEdges[c];
        if (edgeUse[edge] !== 2) continue;
        const other = first[edge];
        if (other === NONE) {
          first[edge] = c;
        } else {
          partner[c] = other;
          partner[other] = c;
        }
      }
    }
  }

  /** Walks over the surface from triangle to triangle, turning neighbors the same way */
  private findPatches(): void {
    const { indices, positions, partner, flip, patch } = this;
    const members = new Uint32Array(patch.length);
    for (let seed = 0; seed < patch.length; seed++) {
      if (patch[seed] !== NONE) continue;
      const number = this.patchArea.length;
      patch[seed] = number;
      members[0] = seed;
      let count = 1;
      let area = 0;
      let turned = 0;
      for (let i = 0; i < count; i++) {
        const t = members[i];
        const size = doubleArea(positions, 3 * indices[3 * t], positions, 3 * indices[3 * t + 1], positions, 3 * indices[3 * t + 2]) / 2;
        area += size;
        if (flip[t]) turned += size;
        for (let c = 3 * t; c < 3 * t + 3; c++) {
          const d = partner[c];
          if (d === NONE) continue;
          const s = Math.floor(d / 3);
          if (patch[s] !== NONE) continue;
          patch[s] = number;
          members[count++] = s;
          if (this.mayFlip) flip[s] = indices[c] === indices[d] ? 1 - flip[t] : flip[t];
        }
      }
      if (turned > area / 2) for (let i = 0; i < count; i++) flip[members[i]] = 1 - flip[members[i]];
      this.patchArea.push(area);
      this.parent.push(number);
      this.opposite.push(0);
    }
  }

  private findJunctions(): Junction[] {
    const { indices, table } = this;
    const number = new Map<number, Junction>();
    const junctions: Junction[] = [];
    for (let c = 0; c < indices.length; c++) {
      const edge = table.cornerEdges[c];
      if (table.edgeUse[edge] <= 2 || isCollapsed(indices, c - (c % 3))) continue;
      let junction = number.get(edge);
      if (!junction) {
        junction = { length: 0, corners: [], direction: [], angle: [], patches: [], group: null };
        number.set(edge, junction);
        junctions.push(junction);
      }
      junction.corners.push(c);
    }
    for (const junction of junctions) this.measure(junction);
    return junctions;
  }

  private measure(junction: Junction): void {
    const { indices, positions: p, flip, patch } = this;
    const [a, b] = [indices[junction.corners[0]], indices[nextCorner(junction.corners[0])]];
    const axis = [0, 1, 2].map((k) => p[3 * b + k] - p[3 * a + k]);
    junction.length = Math.hypot(axis[0], axis[1], axis[2]);
    const scale = 1 / (junction.length || 1);
    const [x, y, z] = [axis[0] * scale, axis[1] * scale, axis[2] * scale];
    let reference: number[] | null = null;
    for (const c of junction.corners) {
      const apex = 3 * indices[previousCorner(c)];
      const v = [p[apex] - p[3 * a], p[apex + 1] - p[3 * a + 1], p[apex + 2] - p[3 * a + 2]];
      const along = v[0] * x + v[1] * y + v[2] * z;
      const across = [v[0] - along * x, v[1] - along * y, v[2] - along * z];
      reference ??= across;
      const side = [y * reference[2] - z * reference[1], z * reference[0] - x * reference[2], x * reference[1] - y * reference[0]];
      junction.angle.push(
        Math.atan2(across[0] * side[0] + across[1] * side[1] + across[2] * side[2], across[0] * reference[0] + across[1] * reference[1] + across[2] * reference[2]),
      );
      const t = Math.floor(c / 3);
      junction.direction.push((indices[c] === a ? 1 : -1) * (flip[t] ? -1 : 1));
      junction.patches.push(patch[t]);
    }
  }

  // ---- junctions that do not simply separate solid wedges ------------------------------

  private groupUnbalanced(junctions: Junction[]): JunctionGroup[] {
    const unbalanced = junctions.filter(({ direction }) => direction.reduce((sum, d) => sum + d, 0) !== 0);
    const keys = new Map(unbalanced.map((junction) => [junction, junction.patches.slice().sort((s, t) => s - t)]));
    const compare = (s: Junction, t: Junction): number => {
      const [k, l] = [keys.get(s)!, keys.get(t)!];
      if (k.length !== l.length) return k.length - l.length;
      for (let i = 0; i < k.length; i++) if (k[i] !== l[i]) return k[i] - l[i];
      return 0;
    };
    unbalanced.sort(compare);
    const groups: JunctionGroup[] = [];
    unbalanced.forEach((junction, i) => {
      if (i === 0 || compare(unbalanced[i - 1], junction) !== 0) groups.push({ members: [], pairs: [] });
      junction.group = groups[groups.length - 1];
      junction.group.members.push(junction);
    });
    // the longest lines decide first how patches must face
    const lengthOf = (group: JunctionGroup): number => group.members.reduce((sum, { length }) => sum + length, 0);
    return groups.sort((s, t) => lengthOf(t) - lengthOf(s));
  }

  private choosePairs(group: JunctionGroup): void {
    const rest = group.members[0].patches.slice().sort((s, t) => s - t);
    let total = 0;
    for (const { length } of group.members) total += length;
    while (rest.length >= 2) {
      let best = -0.5 * total;
      let choice: { at: [number, number]; reverse: number } | null = null;
      for (let i = 0; i < rest.length; i++) {
        for (let j = i + 1; j < rest.length; j++) {
          if ((i > 0 && rest[i] === rest[i - 1] && rest[j] !== rest[i]) || (j > i + 1 && rest[j] === rest[j - 1])) continue; // same pair as before
          const { score, reverse } = this.rate(group, rest[i], rest[j]);
          if (score <= best || !this.canFace(rest[i], rest[j], reverse)) continue;
          best = score;
          choice = { at: [i, j], reverse };
        }
      }
      if (!choice) return;
      const [i, j] = choice.at;
      group.pairs.push([rest[i], rest[j]]);
      if (this.mayFlip) this.face(rest[i], rest[j], choice.reverse);
      rest.splice(j, 1);
      rest.splice(i, 1);
    }
  }

  /** How smoothly two patches continue each other along the group's junctions, and whether one of them must be turned over for it */
  private rate(group: JunctionGroup, first: number, second: number): { score: number; reverse: number } {
    let score = 0;
    let alike = 0;
    for (const junction of group.members) {
      const pair = this.smoothest(junction, first, second, null);
      if (!pair) continue;
      score += junction.length * pair.smoothness;
      alike += junction.length * junction.direction[pair.i] * junction.direction[pair.j];
    }
    return { score, reverse: alike > 0 ? 1 : 0 };
  }

  /** The corners of two patches at a junction that continue each other best: 1 without a bend, -1 folded back */
  private smoothest(
    junction: Junction,
    first: number,
    second: number,
    isFree: ((i: number, j: number) => boolean) | null,
  ): { i: number; j: number; smoothness: number } | null {
    let best: { i: number; j: number; smoothness: number } | null = null;
    const { patches, angle } = junction;
    for (let i = 0; i < patches.length; i++) {
      for (let j = 0; j < patches.length; j++) {
        if (i === j || patches[i] !== first || patches[j] !== second || (isFree && !isFree(i, j))) continue;
        const smoothness = -Math.cos(angle[i] - angle[j]);
        if (!best || smoothness > best.smoothness) best = { i, j, smoothness };
      }
    }
    return best;
  }

  private root(patch: number): { root: number; opposite: number } {
    let opposite = 0;
    while (this.parent[patch] !== patch) {
      opposite ^= this.opposite[patch];
      patch = this.parent[patch];
    }
    return { root: patch, opposite };
  }

  private canFace(first: number, second: number, reverse: number): boolean {
    if (!this.mayFlip) return true;
    const a = this.root(first);
    const b = this.root(second);
    return a.root !== b.root || (a.opposite ^ b.opposite) === reverse;
  }

  private face(first: number, second: number, reverse: number): void {
    const a = this.root(first);
    const b = this.root(second);
    if (a.root === b.root) return;
    this.parent[b.root] = a.root;
    this.opposite[b.root] = a.opposite ^ b.opposite ^ reverse;
  }

  /** Turns the smaller part of every set of patches that must face the same way */
  private flipPatches(): void {
    const area = new Map<number, [number, number]>();
    const facing = this.patchArea.map((size, patch) => {
      const { root, opposite } = this.root(patch);
      let sums = area.get(root);
      if (!sums) area.set(root, (sums = [0, 0]));
      sums[opposite] += size;
      return { root, opposite };
    });
    for (let t = 0; t < this.patch.length; t++) {
      const { root, opposite } = facing[this.patch[t]];
      const [straight, turned] = area.get(root)!;
      if (opposite === (turned > straight ? 0 : 1)) this.flip[t] ^= 1;
    }
  }

  // ---- final pairing --------------------------------------------------------------------

  private directionsAt({ corners }: Junction): number[] {
    const { indices, flip } = this;
    return corners.map((c) => (indices[c] === indices[corners[0]] ? 1 : -1) * (flip[Math.floor(c / 3)] ? -1 : 1));
  }

  /**
   * With growing angle, -1 enters a solid wedge and +1 leaves it. Where faces coincide, the wedge before them ends first.
   * Of faces that coincide and face the same way, the first counts as the one farther in, at all edges alike.
   */
  private around({ corners, angle }: Junction, direction: number[]): number[] {
    return corners.map((_, i) => i).sort((i, j) => angle[i] - angle[j] || direction[j] - direction[i] || direction[i] * (i - j));
  }

  /**
   * Where wedges lie over each other, the angles do not tell which sides belong to one solid: the
   * surfaces can cross along the edge. Those of one patch do, and the triangles of a solid follow
   * each other in a file.
   */
  private pairSharing(junction: Junction): void {
    const { partner, solids } = this;
    const { corners, patches } = junction;
    const direction = this.directionsAt(junction);
    let depth = 0;
    const depths = this.around(junction, direction).map((i) => (depth -= direction[i]));
    if (depth !== 0 || Math.max(...depths) - Math.min(...depths) < 2) return;
    this.pairWithinSolids(junction);
    for (let i = 0; i < corners.length; i++) {
      if (partner[corners[i]] !== NONE) continue;
      const j = corners.findIndex((c, other) => partner[c] === NONE && direction[other] !== direction[i]);
      this.join(corners[i], corners[j]);
      solids.union(patches[i], patches[j]);
    }
    for (const patch of patches) this.sharing.add(patch);
  }

  /** Gives each wedge of each solid its two sides */
  private pairWithinSolids(junction: Junction): void {
    const direction = this.directionsAt(junction);
    const solid = junction.patches.map((patch) => this.solids.find(patch));
    const order = this.around(junction, direction);
    for (const one of new Set(solid)) {
      const own = order.filter((i) => solid[i] === one);
      if (own.reduce((sum, i) => sum + direction[i], 0) === 0) this.pairWedges(junction, direction, own);
    }
  }

  private pairWedges({ corners }: Junction, direction: number[], order: number[]): void {
    const open: number[] = [];
    for (let round = 0; round < 2; round++) {
      for (const i of order) {
        if (this.partner[corners[i]] !== NONE) continue;
        if (direction[i] > 0) {
          if (open.length > 0) this.join(corners[i], corners[open.pop()!]);
        } else if (round === 0) {
          open.push(i);
        }
      }
    }
  }

  private join(c: number, d: number): void {
    this.partner[c] = d;
    this.partner[d] = c;
  }

  private pairAt(junction: Junction): void {
    const { partner } = this;
    const { corners, angle, group } = junction;
    const direction = this.directionsAt(junction);
    const isFree = (i: number, j: number): boolean =>
      partner[corners[i]] === NONE && partner[corners[j]] === NONE && (!this.mayFlip || direction[i] !== direction[j]);
    const join = (i: number, j: number): void => this.join(corners[i], corners[j]);
    if (group) {
      for (const [first, second] of group.pairs) {
        const pair = this.smoothest(junction, first, second, isFree);
        if (pair) join(pair.i, pair.j);
      }
      return;
    }
    if (direction.reduce((sum, d) => sum + d, 0) !== 0) {
      // turned over for the sake of another junction: join what continues best
      for (;;) {
        let best: { i: number; j: number; smoothness: number } | null = null;
        for (let i = 0; i < corners.length; i++) {
          for (let j = i + 1; j < corners.length; j++) {
            const smoothness = -Math.cos(angle[i] - angle[j]);
            if (isFree(i, j) && smoothness > (best?.smoothness ?? -0.5)) best = { i, j, smoothness };
          }
        }
        if (!best) return;
        join(best.i, best.j);
      }
    }
    // Solids that share space elsewhere can go around the whole edge together, which looks as if they touched
    if (junction.patches.some((patch) => this.sharing.has(patch))) this.pairWithinSolids(junction);
    this.pairWedges(junction, direction, this.around(junction, direction));
  }
}
