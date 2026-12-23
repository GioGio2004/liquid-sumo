// Tileable surface textures (made by art/build_textures.py) and their loader.
// `*-detail` maps hold a tangent-space normal in RG and the height in B.

import * as THREE from "three";

export const TEXTURE_URLS = {
  clayColor: "/textures/clay-color.webp",
  clayDetail: "/textures/clay-detail.webp",
  rockColor: "/textures/rock-color.webp",
  rockDetail: "/textures/rock-detail.webp",
  strawColor: "/textures/straw-color.webp",
  strawDetail: "/textures/straw-detail.webp",
  clothDetail: "/textures/cloth-detail.webp",
  rippleDetail: "/textures/ripple-detail.webp",
} as const;

export type TextureName = keyof typeof TEXTURE_URLS;

/** One flat texel: no relief, and about the average colour of the real textures. */
export function createFallbackTexture(url: string): THREE.DataTexture {
  const texel = url.includes("-color") ? [202, 194, 183, 255] : [128, 128, 128, 255];
  const texture = new THREE.DataTexture(new Uint8Array(texel), 1, 1);
  prepare(texture, url);
  texture.needsUpdate = true;
  return texture;
}

function prepare(texture: THREE.Texture, url: string): void {
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.flipY = false;
  texture.anisotropy = 4;
  texture.colorSpace = url.includes("-color") ? THREE.SRGBColorSpace : THREE.NoColorSpace;
}

/**
 * `useLoader(TiledTextureLoader, url)`: repeating, unflipped, colour space from the name.
 * A texture that cannot be fetched becomes a flat one: the match goes on, only plainer.
 */
export class TiledTextureLoader extends THREE.Loader<THREE.Texture> {
  override load(
    url: string,
    onLoad?: (texture: THREE.Texture) => void,
    onProgress?: (event: ProgressEvent) => void,
  ): void {
    new THREE.TextureLoader(this.manager).load(
      url,
      (texture) => {
        prepare(texture, url);
        onLoad?.(texture);
      },
      onProgress,
      () => {
        console.warn(`Texture ${url} did not load; using a flat one.`);
        onLoad?.(createFallbackTexture(url));
      },
    );
  }
}
