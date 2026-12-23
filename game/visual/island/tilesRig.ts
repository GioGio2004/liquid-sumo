// The packed-dirt floor: every tile of the dohyo in ONE InstancedMesh, plus the
// crack-and-fall animation of its rings. Plain three.js so the React component only
// ever calls methods on it.

import * as THREE from "three";
import { gameConfig } from "../../config";
import { CrumbleField, CrumbleState } from "./crumbleField";
import type { CrumbleItems } from "./crumbleItems";
import { computeIslandLayout, firstRingOutside, type IslandLayout } from "./layout";
import { ISLAND_COLORS, fillTileColors } from "./palette";
import { applySurface, type SurfaceOptions, type SurfaceTextures } from "./surfaceMaterial";
import { createTilePrismGeometry } from "./tileGeometry";
import { buildTileItems } from "./tileItems";

export type ArenaShape = {
  radius: number;
  ringWidth: number;
  slabThickness: number;
};

const CLAY: SurfaceOptions = {
  mapping: "tiles",
  repeat: 0.21,
  balance: [1.66, 1.82, 2.06],
  contrast: 0.8,
  relief: 0.9,
  roughness: [0.98, 0.8],
};

/**
 * Per-instance data for the clay: the resting matrix (three rows), and the tile's outline
 * as (inner radius, outer radius, middle angle, half its angular width).
 */
function addRestAttributes(
  geometry: THREE.BufferGeometry,
  resting: THREE.InstancedBufferAttribute,
  layout: IslandLayout,
  items: CrumbleItems,
): void {
  const count = items.pieceCount;
  const rows = [new Float32Array(count * 4), new Float32Array(count * 4), new Float32Array(count * 4)];
  for (let i = 0; i < count; i++) {
    for (let row = 0; row < 3; row++) {
      for (let column = 0; column < 4; column++) {
        rows[row][i * 4 + column] = resting.array[i * 16 + column * 4 + row];
      }
    }
  }
  const edge = new Float32Array(count * 4);
  for (const tile of layout.tiles) {
    // The centre pad is a whole disc: it has neither an inner rim nor sides.
    const isDisc = tile.innerRadius <= 0;
    for (let piece = items.pieceStart[tile.index]; piece < items.pieceStart[tile.index + 1]; piece++) {
      edge[piece * 4] = isDisc ? -100 : tile.innerRadius;
      edge[piece * 4 + 1] = tile.outerRadius;
      edge[piece * 4 + 2] = tile.angle;
      edge[piece * 4 + 3] = isDisc ? 1e4 : (tile.endAngle - tile.startAngle) / 2;
    }
  }
  geometry.setAttribute("aRestX", new THREE.InstancedBufferAttribute(rows[0], 4));
  geometry.setAttribute("aRestY", new THREE.InstancedBufferAttribute(rows[1], 4));
  geometry.setAttribute("aRestZ", new THREE.InstancedBufferAttribute(rows[2], 4));
  geometry.setAttribute("aEdge", new THREE.InstancedBufferAttribute(edge, 4));
}

export class DirtTilesRig {
  readonly mesh: THREE.InstancedMesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>;
  readonly layout: IslandLayout;
  private readonly geometry: THREE.BufferGeometry;
  private readonly material: THREE.MeshStandardMaterial;
  private readonly field: CrumbleField;

  /** `textures` are shared, not owned: the rig never disposes them. */
  constructor(arena: ArenaShape = gameConfig.arena, textures?: SurfaceTextures) {
    this.layout = computeIslandLayout({ radius: arena.radius, ringWidth: arena.ringWidth });
    const items = buildTileItems(this.layout, { thickness: arena.slabThickness });
    fillTileColors(this.layout, items.color);

    this.geometry = createTilePrismGeometry();
    // White base colour: the albedo is instance colour × the prism's vertex shading.
    this.material = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 0.92,
      metalness: 0,
      vertexColors: true,
    });
    applySurface(this.material, textures, CLAY);

    const mesh = new THREE.InstancedMesh(this.geometry, this.material, items.pieceCount);
    mesh.name = "island-dirt-tiles";
    mesh.frustumCulled = false; // falling tiles leave the (never refreshed) bounds
    mesh.receiveShadow = true;
    mesh.castShadow = false;
    mesh.matrixAutoUpdate = false; // stays at the identity
    this.mesh = mesh;

    this.field = new CrumbleField(mesh, items, {
      warnColor: ISLAND_COLORS.tileCracked,
      fadeColor: ISLAND_COLORS.dissolve,
      seed: 11,
    });
    // The field has just written every piece's resting pose.
    addRestAttributes(this.geometry, mesh.instanceMatrix, this.layout, items);
  }

  /** True while any ring is cracking or falling. */
  get active(): boolean {
    return this.field.active;
  }

  /** Rings outside `radius` start cracking and will fall in about `seconds`. */
  warn(radius: number, seconds: number): void {
    for (let ring = firstRingOutside(this.layout, radius); ring < this.field.groupCount; ring++) {
      this.field.warn(ring, seconds);
    }
  }

  /** The island is now `radius` wide: every ring outside it falls away. */
  crumble(radius: number): void {
    for (let ring = firstRingOutside(this.layout, radius); ring < this.field.groupCount; ring++) {
      this.field.drop(ring);
    }
  }

  /** A fresh match: every tile back in place, instantly. */
  reset(): void {
    this.field.reset();
  }

  /** Match the island to a walkable radius with no animation (mounting mid-match). */
  syncTo(radius: number): void {
    this.field.reset();
    for (let ring = firstRingOutside(this.layout, radius); ring < this.field.groupCount; ring++) {
      this.field.hide(ring);
    }
  }

  /** True when the ring has not started falling (it may be cracking). */
  ringStanding(ring: number): boolean {
    const state = this.field.stateOf(ring);
    return state === CrumbleState.Solid || state === CrumbleState.Warning;
  }

  update(dt: number, reduceMotion: boolean): void {
    this.field.update(dt, reduceMotion);
  }

  dispose(): void {
    this.geometry.dispose();
    this.material.dispose();
    this.mesh.dispose();
  }
}
