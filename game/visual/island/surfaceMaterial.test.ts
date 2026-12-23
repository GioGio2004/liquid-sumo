import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { createFallbackTexture } from "../textures";
import {
  applySurface,
  surfaceHooks,
  type SurfaceMapping,
  type SurfaceOptions,
} from "./surfaceMaterial";

const MAPPINGS: SurfaceMapping[] = ["planar", "tiles", "wrap"];

const options = (mapping: SurfaceMapping): SurfaceOptions => ({
  mapping,
  repeat: 0.5,
  balance: [1, 1, 1],
  contrast: 1,
  relief: 1,
  roughness: [1, 0.5],
});

const textures = () => ({
  color: createFallbackTexture("a-color.webp"),
  detail: createFallbackTexture("a-detail.webp"),
});

function compile(material: THREE.MeshStandardMaterial, source = THREE.ShaderLib.standard) {
  const shader = {
    uniforms: {} as Record<string, THREE.IUniform>,
    vertexShader: source.vertexShader,
    fragmentShader: source.fragmentShader,
  };
  material.onBeforeCompile(
    shader as unknown as THREE.WebGLProgramParametersWithUniforms,
    null as unknown as THREE.WebGLRenderer,
  );
  return shader;
}

describe("applySurface (against the installed three.js shaders)", () => {
  it.each(MAPPINGS)("patches every hook for %s surfaces, with a value for each uniform", (mapping) => {
    const material = new THREE.MeshStandardMaterial();
    applySurface(material, textures(), options(mapping));
    const shader = compile(material);
    const hooks = surfaceHooks(mapping);
    for (const [, code] of hooks.vertex) expect(shader.vertexShader).toContain(code);
    let cursor = -1;
    for (const [, code] of hooks.fragment) {
      const at = shader.fragmentShader.indexOf(code);
      expect(at).toBeGreaterThan(cursor); // each hook can use what the one before declared
      cursor = at;
    }
    const declared = Array.from(
      shader.fragmentShader.matchAll(/^\s*uniform\s+\w+\s+((?:uSurface|tSurface)\w*)\s*;/gm),
      (m) => m[1],
    );
    expect(new Set(declared)).toEqual(new Set(Object.keys(shader.uniforms)));
    expect(declared).toHaveLength(5);
    expect(material.defines).toHaveProperty(`SURFACE_${mapping.toUpperCase()}`);
    material.dispose();
  });

  it("compiles one program per mapping, shared by every material that uses it", () => {
    const keys = MAPPINGS.map((mapping) => {
      const [a, b] = [new THREE.MeshStandardMaterial(), new THREE.MeshStandardMaterial()];
      applySurface(a, textures(), options(mapping));
      applySurface(b, textures(), { ...options(mapping), repeat: 2 });
      expect(a.customProgramCacheKey()).toBe(b.customProgramCacheKey());
      return a.customProgramCacheKey();
    });
    expect(new Set(keys).size).toBe(MAPPINGS.length);
  });

  it("leaves the plain material alone without textures, or if three renames a chunk", () => {
    const plain = new THREE.MeshStandardMaterial();
    const key = plain.customProgramCacheKey();
    applySurface(plain, undefined, options("planar"));
    expect(plain.customProgramCacheKey()).toBe(key);

    const material = new THREE.MeshStandardMaterial();
    applySurface(material, textures(), options("planar"));
    const renamed = {
      ...THREE.ShaderLib.standard,
      fragmentShader: THREE.ShaderLib.standard.fragmentShader.replace("<color_fragment>", "<other>"),
    };
    const shader = compile(material, renamed);
    expect(shader.vertexShader).toBe(renamed.vertexShader);
    expect(shader.fragmentShader).toBe(renamed.fragmentShader);
    expect(shader.uniforms).toEqual({});
  });
});
