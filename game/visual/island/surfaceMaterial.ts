// The arena's surfaces: MeshStandardMaterial patched through onBeforeCompile to wrap a
// tileable colour + detail texture over geometry that has no uvs. One shader for the
// clay tiles, the straw rope and the rock; only the mapping differs.

import * as THREE from "three";

export type SurfaceTextures = {
  /** Albedo multiplier, sRGB. */
  color: THREE.Texture;
  /** Tangent-space normal in RG, height in B. */
  detail: THREE.Texture;
};

/**
 * How a point finds its place on the texture:
 * - "planar": flat faces, projected along whichever axis they face most (rock)
 * - "tiles": the same, but in the tile's RESTING place (instanced `aRestX/Y/Z`), so the
 *   clay sticks to a tile that shakes and falls; `aEdge` rounds and wears its rim
 * - "wrap": wound around the local X axis (straw bales); `aWrap` = 1 winds it the other way
 */
export type SurfaceMapping = "planar" | "tiles" | "wrap";

export type SurfaceOptions = {
  mapping: SurfaceMapping;
  /** Texture repeats per world unit. */
  repeat: number;
  /** One over the texture's average linear colour: keeps the palette where it was. */
  balance: readonly [number, number, number];
  /** How strongly the texture's colour shows, 0..1. */
  contrast: number;
  /** Strength of the fine relief. */
  relief: number;
  /** Roughness in the hollows and on the high spots. */
  roughness: readonly [number, number];
  /** "wrap" only: extra turns per world unit along the bale. */
  twist?: number;
};

const PROGRAM_KEY = "sumo-surface-v1";

const VERTEX_PARS: Record<SurfaceMapping, string> = {
  planar: /* glsl */ `
varying vec3 vSurface;`,
  tiles: /* glsl */ `
attribute vec4 aRestX;
attribute vec4 aRestY;
attribute vec4 aRestZ;
attribute vec4 aEdge;
varying vec3 vSurface;
varying vec4 vEdge;`,
  wrap: /* glsl */ `
attribute float aWrap;
varying vec3 vSurface;
varying float vWrap;`,
};

const VERTEX_MAIN: Record<SurfaceMapping, string> = {
  planar: /* glsl */ `
	vSurface = position;`,
  tiles: /* glsl */ `
	vec4 sfLocal = vec4( position, 1.0 );
	vSurface = vec3( dot( aRestX, sfLocal ), dot( aRestY, sfLocal ), dot( aRestZ, sfLocal ) );
	vEdge = aEdge;`,
  wrap: /* glsl */ `
	vSurface = position;
	vWrap = aWrap;`,
};

const FRAGMENT_PARS = /* glsl */ `
uniform sampler2D tSurfaceColor;
uniform sampler2D tSurfaceDetail;
uniform vec4 uSurface; // repeat, contrast, relief, twist
uniform vec2 uSurfaceRough;
uniform vec3 uSurfaceBalance;
varying vec3 vSurface;
#ifdef SURFACE_TILES
	varying vec4 vEdge;
#endif
#ifdef SURFACE_WRAP
	varying float vWrap;
#endif
`;

/** Texture coordinates, their screen derivatives, and both texture reads. */
const COLOR = /* glsl */ `
	vec3 sfDx = dFdx( vSurface );
	vec3 sfDy = dFdy( vSurface );
	vec2 sfUv, sfUvDx, sfUvDy;
#ifdef SURFACE_WRAP
	// The seam of atan() never shows: the derivatives are worked out by hand.
	float sfRing = 0.15915494 / max( dot( vSurface.yz, vSurface.yz ), 1e-5 );
	vec3 sfTurn = vec3( atan( vSurface.z, vSurface.y ) * 0.15915494,
		( vSurface.y * sfDx.z - vSurface.z * sfDx.y ) * sfRing,
		( vSurface.y * sfDy.z - vSurface.z * sfDy.y ) * sfRing );
	vec3 sfAlong = vec3( vSurface.x, sfDx.x, sfDy.x );
	vec3 sfU = mix( sfAlong * uSurface.x, sfTurn * 2.0, vWrap );
	vec3 sfV = mix( sfTurn + sfAlong * uSurface.w, sfAlong * uSurface.x * 1.6, vWrap );
	sfUv = vec2( sfU.x, sfV.x );
	sfUvDx = vec2( sfU.y, sfV.y );
	sfUvDy = vec2( sfU.z, sfV.z );
#else
	vec3 sfFace = abs( cross( sfDx, sfDy ) );
	bool sfFlat = sfFace.y >= max( sfFace.x, sfFace.z );
	if ( sfFlat ) {
		sfUv = vSurface.xz; sfUvDx = sfDx.xz; sfUvDy = sfDy.xz;
	} else if ( sfFace.x > sfFace.z ) {
		sfUv = vSurface.zy; sfUvDx = sfDx.zy; sfUvDy = sfDy.zy;
	} else {
		sfUv = vSurface.xy; sfUvDx = sfDx.xy; sfUvDy = sfDy.xy;
	}
	sfUv *= uSurface.x; sfUvDx *= uSurface.x; sfUvDy *= uSurface.x;
#endif
	vec3 sfDetail = textureGrad( tSurfaceDetail, sfUv, sfUvDx, sfUvDy ).xyz;
	vec3 sfColor = textureGrad( tSurfaceColor, sfUv, sfUvDx, sfUvDy ).rgb * uSurfaceBalance;
	diffuseColor.rgb *= mix( vec3( 1.0 ), sfColor, uSurface.y );
	vec2 sfTilt = ( sfDetail.xy * 2.0 - 1.0 ) * uSurface.z;
#ifdef SURFACE_TILES
	if ( sfFlat ) {
		// How far this point is from the tile's own rim, and which way the rim lies.
		float sfR = max( length( vSurface.xz ), 1e-4 );
		vec2 sfOut = vSurface.xz / sfR;
		float sfAngle = atan( vSurface.x, vSurface.z ) - vEdge.z;
		sfAngle -= 6.2831853 * floor( sfAngle * 0.15915494 + 0.5 );
		float sfRadial = min( sfR - vEdge.x, vEdge.y - sfR );
		float sfSide = ( vEdge.w - abs( sfAngle ) ) * sfR;
		vec2 sfAway = sfRadial < sfSide
			? sfOut * ( vEdge.y - sfR < sfR - vEdge.x ? 1.0 : - 1.0 )
			: vec2( sfOut.y, - sfOut.x ) * sign( sfAngle );
		// The height map nibbles at the rim, so no two edges are equally straight.
		float sfRim = min( sfRadial, sfSide ) + ( sfDetail.z - 0.5 ) * 0.05;
		float sfRound = 1.0 - smoothstep( 0.0, 0.055, sfRim );
		sfTilt += sfAway * ( sfRound * 0.75 );
		diffuseColor.rgb *= 1.0 - 0.42 * smoothstep( 0.035, - 0.005, sfRim );
		diffuseColor.rgb *= 1.0 + 0.10 * smoothstep( 0.12, 0.05, sfRim ) * smoothstep( 0.02, 0.05, sfRim );
	}
#endif
`;

const ROUGHNESS = /* glsl */ `
	roughnessFactor = mix( uSurfaceRough.x, uSurfaceRough.y, sfDetail.z );
`;

/** Same tangent frame three builds for a normal map, from the derivatives above. */
const NORMAL = /* glsl */ `
{
	vec3 sfPx = dFdx( - vViewPosition );
	vec3 sfPy = dFdy( - vViewPosition );
	vec3 sfNy = cross( sfPy, normal );
	vec3 sfNx = cross( normal, sfPx );
	vec3 sfT = sfNy * sfUvDx.x + sfNx * sfUvDy.x;
	vec3 sfB = sfNy * sfUvDx.y + sfNx * sfUvDy.y;
	float sfDet = max( dot( sfT, sfT ), dot( sfB, sfB ) );
	float sfScale = sfDet == 0.0 ? 0.0 : inversesqrt( sfDet ) * faceDirection;
	normal = normalize( normal + ( sfT * sfTilt.x + sfB * sfTilt.y ) * sfScale );
}
`;

/** [chunk, injected GLSL]: each goes right after the chunk. Exported for the tests. */
export function surfaceHooks(mapping: SurfaceMapping): {
  vertex: readonly (readonly [string, string])[];
  fragment: readonly (readonly [string, string])[];
} {
  return {
    vertex: [
      ["#include <common>", VERTEX_PARS[mapping]],
      ["#include <begin_vertex>", VERTEX_MAIN[mapping]],
    ],
    fragment: [
      ["#include <common>", FRAGMENT_PARS],
      ["#include <color_fragment>", COLOR],
      ["#include <roughnessmap_fragment>", ROUGHNESS],
      ["#include <normal_fragment_maps>", NORMAL],
    ],
  };
}

/**
 * Textures a material in place. Does nothing without textures (tests, headless), and
 * leaves the plain material alone if a future three.js renames one of the chunks.
 */
export function applySurface(
  material: THREE.MeshStandardMaterial,
  textures: SurfaceTextures | null | undefined,
  options: SurfaceOptions,
): void {
  if (!textures) return;
  const { mapping, repeat, contrast, relief, twist = 0 } = options;
  const uniforms = {
    tSurfaceColor: { value: textures.color },
    tSurfaceDetail: { value: textures.detail },
    uSurface: { value: new THREE.Vector4(repeat, contrast, relief, twist) },
    uSurfaceRough: { value: new THREE.Vector2(...options.roughness) },
    uSurfaceBalance: { value: new THREE.Vector3(...options.balance) },
  };
  const hooks = surfaceHooks(mapping);
  material.defines = { ...material.defines, [`SURFACE_${mapping.toUpperCase()}`]: "" };
  material.onBeforeCompile = (shader) => {
    if (
      !hooks.vertex.every(([chunk]) => shader.vertexShader.includes(chunk)) ||
      !hooks.fragment.every(([chunk]) => shader.fragmentShader.includes(chunk))
    ) {
      return;
    }
    Object.assign(shader.uniforms, uniforms);
    for (const [chunk, code] of hooks.vertex) {
      shader.vertexShader = shader.vertexShader.replace(chunk, `${chunk}\n${code}`);
    }
    for (const [chunk, code] of hooks.fragment) {
      shader.fragmentShader = shader.fragmentShader.replace(chunk, `${chunk}\n${code}`);
    }
  };
  material.customProgramCacheKey = () => `${PROGRAM_KEY}-${mapping}`;
}
