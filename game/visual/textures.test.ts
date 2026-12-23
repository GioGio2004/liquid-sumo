import { existsSync } from "node:fs";
import * as THREE from "three";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TEXTURE_URLS, TiledTextureLoader, createFallbackTexture } from "./textures";

afterEach(() => vi.restoreAllMocks());

describe("surface textures", () => {
  it("all exist in public/", () => {
    for (const url of Object.values(TEXTURE_URLS)) expect(existsSync(`public${url}`), url).toBe(true);
  });

  it("repeat, and only the colour maps are sRGB", () => {
    vi.spyOn(THREE.TextureLoader.prototype, "load").mockImplementation((_url, onLoad) => {
      const texture = new THREE.Texture<HTMLImageElement>();
      onLoad?.(texture);
      return texture;
    });
    for (const url of Object.values(TEXTURE_URLS)) {
      const onLoad = vi.fn<(texture: THREE.Texture) => void>();
      new TiledTextureLoader().load(url, onLoad);
      const texture = onLoad.mock.calls[0][0];
      expect(texture.wrapS).toBe(THREE.RepeatWrapping);
      expect(texture.wrapT).toBe(THREE.RepeatWrapping);
      expect(texture.flipY).toBe(false);
      expect(texture.colorSpace).toBe(
        url.includes("-color") ? THREE.SRGBColorSpace : THREE.NoColorSpace,
      );
    }
  });

  it("fall back to a flat texture when one cannot be fetched, instead of failing", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(THREE.TextureLoader.prototype, "load").mockImplementation(
      (_url, _onLoad, _onProgress, onError) => {
        onError?.(new Error("offline"));
        return new THREE.Texture<HTMLImageElement>();
      },
    );
    const onLoad = vi.fn<(texture: THREE.Texture) => void>();
    new TiledTextureLoader().load(TEXTURE_URLS.clayDetail, onLoad);
    expect(onLoad).toHaveBeenCalledTimes(1);
    const texture = onLoad.mock.calls[0][0] as THREE.DataTexture;
    // RG = 0.5: a surface with no tilt.
    expect(Array.from(texture.image.data as Uint8Array).slice(0, 2)).toEqual([128, 128]);
    expect(texture.wrapS).toBe(THREE.RepeatWrapping);
    expect(createFallbackTexture(TEXTURE_URLS.clayColor).colorSpace).toBe(THREE.SRGBColorSpace);
  });
});
