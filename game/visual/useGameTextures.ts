import { useMemo } from "react";
import type * as THREE from "three";
import { useLoader } from "@react-three/fiber";
import { TEXTURE_URLS, TiledTextureLoader, type TextureName } from "./textures";

const NAMES = Object.keys(TEXTURE_URLS) as TextureName[];
// Always the same list: `useLoader` caches per list, so every caller shares one GPU copy.
const URLS = NAMES.map((name) => TEXTURE_URLS[name]);

export type GameTextures = Record<TextureName, THREE.Texture>;

/** Every surface texture of the game. Suspends until they are loaded. */
export function useGameTextures(): GameTextures {
  const list = useLoader(TiledTextureLoader, URLS);
  return useMemo(
    () => Object.fromEntries(NAMES.map((name, i) => [name, list[i]])) as GameTextures,
    [list],
  );
}
