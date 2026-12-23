// ─────────────────────────────────────────────────────────────────────────────
// The liquid look: MeshPhysicalMaterial patched through onBeforeCompile, plus
// depth / distance materials patched with the SAME vertex deformation so the
// shadow follows the wobbling, squashing surface.
//
// Hook points follow three r187's chunk names (see the verified liquid example).
// Every wrestler has its own material instances (uniforms are per material) but
// they all share one GL program through `customProgramCacheKey`.
// ─────────────────────────────────────────────────────────────────────────────

import * as THREE from "three";
import { PALETTE, type PlayerStyle } from "../../config";
import { KEY_DIRECTION } from "../backdrop/lighting";

export type LiquidUniforms = {
  /** Wobble clock, seconds. */
  uTime: THREE.IUniform<number>;
  /** Wobble amplitude, world units. */
  uAmp: THREE.IUniform<number>;
  /** Per-wrestler noise offset. */
  uSeed: THREE.IUniform<number>;
  /** Jelly sway of the top of the body (character-space XZ). */
  uSway: THREE.IUniform<THREE.Vector2>;
  /** Squash & stretch (character space). */
  uDeform: THREE.IUniform<THREE.Matrix3>;
  /** Vertical offset that keeps the foot planted. */
  uShift: THREE.IUniform<number>;
  /** Extra bounce of the belly (character space). */
  uBelly: THREE.IUniform<THREE.Vector3>;
  /** Shock ripple: where it started (unit, character space) and its amplitude. */
  uRipple: THREE.IUniform<THREE.Vector4>;
  /** Seconds since the shock ripple started. */
  uRippleAge: THREE.IUniform<number>;
  /** Sine and cosine of the visual heading. */
  uHeading: THREE.IUniform<THREE.Vector2>;
  /** Centre of the body in the world, and the island's radius: what shows through the liquid. */
  uCentre: THREE.IUniform<THREE.Vector3>;
  uArena: THREE.IUniform<number>;
  uKeyDirection: THREE.IUniform<THREE.Vector3>;
  /** 0 = clear water, 1 = milk. */
  uMilk: THREE.IUniform<number>;
  tRipple: THREE.IUniform<THREE.Texture | null>;
  tCloth: THREE.IUniform<THREE.Texture | null>;
  tClay: THREE.IUniform<THREE.Texture | null>;
  uBeltColor: THREE.IUniform<THREE.Color>;
  uAccentColor: THREE.IUniform<THREE.Color>;
  uInkColor: THREE.IUniform<THREE.Color>;
  uGlowColor: THREE.IUniform<THREE.Color>;
  /** Fresnel rim strength. */
  uRim: THREE.IUniform<number>;
  /** Belt emission while bracing. */
  uBeltGlow: THREE.IUniform<number>;
  /** White impact flash, 0..1. */
  uFlash: THREE.IUniform<number>;
};

/** Bump these whenever the injected GLSL changes (they key the shared programs). */
const LIT_PROGRAM_KEY = "liquid-sumo-lit-v4";
const DEPTH_PROGRAM_KEY = "liquid-sumo-depth-v2";
const DISTANCE_PROGRAM_KEY = "liquid-sumo-distance-v2";

// ── vertex ───────────────────────────────────────────────────────────────────

/**
 * Shared by the lit, depth and distance materials. `liquidDeform` is a smooth field
 * over character space (not per-vertex-normal displacement), so the belt, topknot
 * and eyes merged into the mesh move exactly with the body surface under them.
 */
const DEFORM_PARS_VERTEX = /* glsl */ `
uniform float uTime;
uniform float uAmp;
uniform float uSeed;
uniform vec2 uSway;
uniform mat3 uDeform;
uniform float uShift;
uniform vec3 uBelly;
uniform vec4 uRipple;
uniform float uRippleAge;
attribute vec3 aBake;

// Integer-hashed lattice gradient, components in [-1, 1].
vec3 lqGradient( ivec3 cell ) {
	uvec3 q = uvec3( cell ) * uvec3( 1597334673u, 3812015801u, 2798796415u );
	uint h = ( q.x ^ q.y ^ q.z ) * 1597334673u;
	uvec3 r = uvec3( h, h * 16807u, h * 48271u );
	return vec3( r >> 8u ) * ( 2.0 / 16777216.0 ) - 1.0;
}

// 3D gradient noise with quintic fade, roughly in [-1, 1].
float lqNoise( vec3 p ) {
	vec3 cellF = floor( p );
	vec3 f = p - cellF;
	ivec3 c = ivec3( cellF );
	vec3 u = f * f * f * ( f * ( f * 6.0 - 15.0 ) + 10.0 );
	float n000 = dot( lqGradient( c ), f );
	float n100 = dot( lqGradient( c + ivec3( 1, 0, 0 ) ), f - vec3( 1.0, 0.0, 0.0 ) );
	float n010 = dot( lqGradient( c + ivec3( 0, 1, 0 ) ), f - vec3( 0.0, 1.0, 0.0 ) );
	float n110 = dot( lqGradient( c + ivec3( 1, 1, 0 ) ), f - vec3( 1.0, 1.0, 0.0 ) );
	float n001 = dot( lqGradient( c + ivec3( 0, 0, 1 ) ), f - vec3( 0.0, 0.0, 1.0 ) );
	float n101 = dot( lqGradient( c + ivec3( 1, 0, 1 ) ), f - vec3( 1.0, 0.0, 1.0 ) );
	float n011 = dot( lqGradient( c + ivec3( 0, 1, 1 ) ), f - vec3( 0.0, 1.0, 1.0 ) );
	float n111 = dot( lqGradient( c + ivec3( 1, 1, 1 ) ), f - vec3( 1.0, 1.0, 1.0 ) );
	float nx00 = mix( n000, n100, u.x );
	float nx10 = mix( n010, n110, u.x );
	float nx01 = mix( n001, n101, u.x );
	float nx11 = mix( n011, n111, u.x );
	return mix( mix( nx00, nx10, u.y ), mix( nx01, nx11, u.y ), u.z );
}

vec3 liquidDeform( vec3 p ) {
	vec3 lqOut = normalize( p );
	// 0. The belly swings and bounces after the rest of the body.
	p += uBelly * aBake.z;
	// 1. Wobble: slow lobes drifting over the drop, pushed along the radial direction.
	//    The foot stays planted so the body does not paddle on the floor.
	float lqGrip = smoothstep( - 0.62, - 0.2, p.y );
	vec3 lqFlow = vec3( uSeed + uTime * 0.21, - uTime * 0.5, uSeed * 1.7 + uTime * 0.13 );
	float lqWobble = lqNoise( p * 1.4 + lqFlow );
	p += lqOut * ( uAmp * lqWobble * lqGrip );
	// 1b. A shock ripple running over the body from the point of impact.
	float lqArc = acos( clamp( dot( lqOut, uRipple.xyz ), - 1.0, 1.0 ) );
	float lqFront = uRippleAge * 5.2;
	float lqRing = sin( ( lqArc - lqFront ) * 11.0 ) * exp( - 3.0 * ( lqArc - lqFront ) * ( lqArc - lqFront ) );
	p += lqOut * ( uRipple.w * lqRing * exp( - 3.4 * uRippleAge ) * lqGrip );
	// 2. Jelly sway: the top lags behind the base, more the higher it is.
	float lqHeight = max( p.y + 0.6, 0.0 ) / 1.2;
	p.xz += uSway * ( lqHeight * lqHeight );
	// 3. Squash & stretch, then re-seat the foot on the floor.
	p = uDeform * p;
	p.y += uShift;
	return p;
}
`;

const PARTS_PARS_VERTEX = /* glsl */ `
attribute float aPart;
varying float vLqPart;
varying vec3 vLqPos;
varying vec3 vLqWorld;
varying vec2 vLqBake;
`;

/** Normals of the deformed surface by finite differences in the tangent plane. */
const NORMAL_VERTEX = /* glsl */ `
#include <beginnormal_vertex>
{
	vec3 lqT = normalize( cross( objectNormal, abs( objectNormal.y ) < 0.99 ? vec3( 0.0, 1.0, 0.0 ) : vec3( 1.0, 0.0, 0.0 ) ) );
	vec3 lqB = cross( objectNormal, lqT );
	float lqE = 0.004;
	vec3 lqP0 = liquidDeform( position );
	vec3 lqP1 = liquidDeform( position + lqT * lqE );
	vec3 lqP2 = liquidDeform( position + lqB * lqE );
	objectNormal = normalize( cross( lqP1 - lqP0, lqP2 - lqP0 ) );
}
`;

const BEGIN_VERTEX = /* glsl */ `
#include <begin_vertex>
transformed = liquidDeform( transformed );
`;

const BEGIN_VERTEX_LIT = /* glsl */ `
#include <begin_vertex>
vLqPart = aPart;
vLqPos = position;
vLqBake = aBake.xy;
transformed = liquidDeform( transformed );
vLqWorld = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;
`;

// ── fragment ─────────────────────────────────────────────────────────────────

const PARS_FRAGMENT = /* glsl */ `
uniform float uTime;
uniform float uSeed;
uniform vec3 uBeltColor;
uniform vec3 uAccentColor;
uniform vec3 uInkColor;
uniform vec3 uGlowColor;
uniform vec2 uHeading;
uniform vec3 uCentre;
uniform float uArena;
uniform vec3 uKeyDirection;
uniform float uMilk;
uniform float uRim;
uniform float uBeltGlow;
uniform float uFlash;
uniform sampler2D tRipple;
uniform sampler2D tCloth;
uniform sampler2D tClay;
varying float vLqPart;
varying vec3 vLqPos;
varying vec3 vLqWorld;
varying vec2 vLqBake;

// World <-> character space (a turn about Y).
vec3 lqToLocal( vec3 v ) {
	return vec3( v.x * uHeading.y - v.z * uHeading.x, v.y, v.x * uHeading.x + v.z * uHeading.y );
}
vec3 lqToWorld( vec3 v ) {
	return vec3( v.x * uHeading.y + v.z * uHeading.x, v.y, v.z * uHeading.y - v.x * uHeading.x );
}

/** A detail map wrapped onto the body from three sides: a tilt of the normal, plus its B channel. */
vec4 lqWrap( sampler2D map, vec3 p, vec3 n, vec2 drift ) {
	vec3 w = n * n;
	w *= w;
	w /= w.x + w.y + w.z;
	vec3 x = texture2D( map, p.zy + drift ).xyz;
	vec3 y = texture2D( map, p.xz + drift ).xyz;
	vec3 z = texture2D( map, p.xy + drift ).xyz;
	vec2 tx = ( x.xy * 2.0 - 1.0 ) * w.x;
	vec2 ty = ( y.xy * 2.0 - 1.0 ) * w.y;
	vec2 tz = ( z.xy * 2.0 - 1.0 ) * w.z;
	return vec4( ty.x + tz.x, tx.y + tz.y, tx.x + ty.y, x.z * w.x + y.z * w.y + z.z * w.z );
}

/** Air bubbles drifting up inside the liquid: one jittered sphere per cell, at three depths. */
float lqBubbles( vec3 p, vec3 ray, vec3 key, float reach ) {
	float glint = 0.0;
	for ( int i = 0; i < 3; i ++ ) {
		float depth = 0.05 + 0.10 * float( i );
		if ( depth > reach ) break;
		vec3 q = ( p + ray * depth ) * ( 8.5 - 1.5 * float( i ) );
		q.y -= uTime * ( 0.55 - 0.1 * float( i ) );
		vec3 cell = floor( q );
		vec4 h = fract( sin( vec4(
			dot( cell, vec3( 127.1, 311.7, 74.7 ) ),
			dot( cell, vec3( 269.5, 183.3, 246.1 ) ),
			dot( cell, vec3( 113.5, 271.9, 124.6 ) ),
			dot( cell, vec3( 71.7, 151.3, 301.1 ) )
		) + uSeed ) * 43758.5453 );
		if ( h.w < 0.55 ) continue;
		vec3 toCentre = cell + 0.5 + ( h.xyz - 0.5 ) * 0.5 - q;
		float across = length( toCentre - ray * dot( toCentre, ray ) );
		float r = 0.035 + 0.24 * ( h.w - 0.55 ) * ( h.w - 0.1 );
		vec3 side = toCentre - ray * dot( toCentre, ray );
		// A bubble is a thin bright rim with a pin of light on the side facing the key.
		float rim = smoothstep( r * 0.55, r * 0.92, across ) * smoothstep( r, r * 0.9, across );
		float pin = smoothstep( r * 0.45, r * 0.1, length( side + key * r * 0.5 ) );
		glint += ( rim * 0.30 + pin * 1.1 ) * ( 1.0 - 0.28 * float( i ) );
	}
	return glint;
}

/** What is behind the wrestler along a ray leaving the body: the clay floor, else the open air. */
vec3 lqBehind( vec3 origin, vec3 ray ) {
	vec3 air = vec3( 0.03, 0.10, 0.20 );
	#ifdef ENVMAP_TYPE_PMREM
		air = textureLod( envMap, envMapRotation * ray, roughnessToMip( 0.25 ) ).rgb * 0.7;
	#endif
	// Mostly its brightness: the blue sky would turn the gold green.
	air = mix( vec3( dot( air, vec3( 0.30, 0.45, 0.25 ) ) ), air, 0.3 ) * 1.25;
	if ( ray.y > - 0.02 ) return air;
	vec2 hit = origin.xz - ray.xz * ( max( origin.y, 0.0 ) / ray.y );
	vec3 clay = texture2D( tClay, hit * 0.21 ).rgb * vec3( 0.52, 0.34, 0.20 );
	// The body shades the ground it stands on.
	clay *= 0.45 + 0.9 * smoothstep( 0.25, 1.3, length( hit - uCentre.xz ) );
	return mix( clay, air, smoothstep( uArena - 0.3, uArena + 0.5, length( hit ) ) );
}
`;

/** Part masks (see PART in characterGeometry.ts) and the base colours. */
const COLOR_FRAGMENT = /* glsl */ `
#include <color_fragment>
float lqBody = 1.0 - step( 0.5, vLqPart );
float lqBelt = step( 0.5, vLqPart ) - step( 1.5, vLqPart );
float lqAccent = step( 1.5, vLqPart ) - step( 2.5, vLqPart );
float lqHair = step( 2.5, vLqPart ) - step( 3.5, vLqPart );
float lqEye = step( 3.5, vLqPart );
float lqCloth = lqBelt + lqAccent;
float lqAo = vLqBake.x;
vec3 lqLiquid = diffuseColor.rgb;
// Combed, oiled hair: fine strands, some lighter than others.
float lqAlong = vLqPos.x * 0.5 + vLqPos.y * 0.9 - vLqPos.z * 0.7;
float lqComb = 0.55 * texture2D( tRipple, vec2( vLqBake.y, lqAlong * 0.25 ) ).b
	+ 0.45 * texture2D( tRipple, vec2( vLqBake.y * 3.0, lqAlong * 0.4 + 0.37 ) ).b;
// Only part of the light scatters inside the liquid; the rest passes through (see below).
diffuseColor.rgb = lqLiquid * ( lqBody * uMilk )
	+ uBeltColor * lqBelt * 1.25
	+ uBeltColor * ( lqHair * ( 0.12 + 1.25 * lqComb * lqComb ) )
	+ uAccentColor * lqAccent
	+ uInkColor * lqEye;
diffuseColor.rgb *= mix( 0.55, 1.0, lqAo );
`;

/** The mawashi is canvas: matte. The eyes and the liquid are wet, the hair is oiled. */
const ROUGHNESS_FRAGMENT = /* glsl */ `
#include <roughnessmap_fragment>
roughnessFactor = mix( roughnessFactor, 0.88, lqCloth );
roughnessFactor = mix( roughnessFactor, 0.5, lqHair );
roughnessFactor = mix( roughnessFactor, 0.06, lqEye );
`;

/** Ripples crawling over the skin, weave on the cloth, comb lines in the hair. */
const NORMAL_FRAGMENT = /* glsl */ `
#include <normal_fragment_maps>
{
	vec3 lqN = lqToLocal( normalize( ( vec4( normal, 0.0 ) * viewMatrix ).xyz ) );
	vec4 lqSkin = lqWrap( tRipple, vLqPos * 0.85, lqN, vec2( uTime * 0.018, - uTime * 0.03 ) + uSeed );
	vec4 lqWeave = lqWrap( tCloth, vLqPos * 2.6, lqN, vec2( 0.0 ) );
	diffuseColor.rgb *= mix( 1.0, 0.45 + 0.85 * lqWeave.w, lqCloth );
	vec3 lqTilt = lqSkin.xyz * ( lqBody * 0.34 ) + lqWeave.xyz * ( lqCloth * 0.9 );
	normal = normalize( ( viewMatrix * vec4( lqToWorld( normalize( lqN + lqTilt ) ), 0.0 ) ).xyz );
	// The outer film (clearcoat) is smoother than the jelly under it.
	nonPerturbedNormal = normalize( ( viewMatrix * vec4( lqToWorld( normalize( lqN + lqTilt * 0.4 ) ), 0.0 ) ).xyz );
}
`;

/**
 * The volume: light that crosses the liquid. A refracted ray leaves through the far side
 * and picks up the ground or sky behind, tinted by how much liquid it crossed
 * (Beer-Lambert, from the baked thickness): deep colour through the belly, clearer
 * towards the edges and the neck. Then bubbles, the bright crescent where the body focuses the
 * key light, a rim in the player's glow colour, the brace glow and the hit flash.
 * `normal` is view space; vViewPosition = -mvPosition.
 */
const EMISSIVE_FRAGMENT = /* glsl */ `
#include <emissivemap_fragment>
vec3 lqView = normalize( vViewPosition );
float lqNdV = saturate( dot( normal, lqView ) );
float lqFresnel = pow( 1.0 - lqNdV, 2.6 );
{
	vec3 lqRay = normalize( ( vec4( refract( - lqView, normal, 0.74 ), 0.0 ) * viewMatrix ).xyz );
	float lqDepth = vLqBake.y * lqBody;
	float lqPath = lqDepth * mix( 0.45, 1.0, lqNdV );
	vec3 lqTint = pow( max( lqLiquid, vec3( 0.012 ) ), vec3( 0.10 + 1.45 * lqPath ) );
	vec3 lqKey = normalize( ( viewMatrix * vec4( uKeyDirection, 0.0 ) ).xyz );

	// Bent again on the way out, like a glass ball: the world behind shows upside down.
	vec3 lqExit = vLqWorld + lqRay * lqPath;
	vec3 lqBack = normalize( lqExit - uCentre - vec3( 0.0, 0.55 * smoothstep( 0.3, 0.5, vLqPos.y ), 0.0 ) );
	vec3 lqLeave = refract( lqRay, - lqBack, 1.33 );
	if ( dot( lqLeave, lqLeave ) < 0.5 ) lqLeave = reflect( lqRay, lqBack );
	vec3 lqLight = lqBehind( lqExit, lqLeave ) * 1.35;
	// The body gathers the key light into a crescent on its far side.
	float lqFocus = saturate( dot( normal, normalize( lqView * 0.7 - lqKey ) ) );
	float lqFocus4 = lqFocus * lqFocus * lqFocus * lqFocus;
	lqLight += vec3( 1.0, 0.92, 0.78 ) * ( 0.28 * lqFocus + 1.25 * lqFocus4 * lqFocus4 + 0.35 * lqFocus4 );
	lqLight += vec3( 0.75, 0.88, 1.0 ) * ( 0.06 + 0.10 * lqNdV );
	lqLight += vec3( 1.1, 1.05, 0.95 ) * lqBubbles( vLqPos, lqToLocal( lqRay ), lqToLocal( uKeyDirection ), lqDepth );
	totalEmissiveRadiance += lqLight * lqTint * ( lqBody * ( 1.0 - uMilk ) * ( 0.35 + 0.65 * lqAo ) );

	// Hair shines in a band across the strands (Kajiya-Kay), broken up strand by strand.
	vec3 lqPx = dFdx( - vViewPosition );
	vec3 lqPy = dFdy( - vViewPosition );
	vec3 lqAcross = cross( lqPy, normal ) * dFdx( vLqBake.y ) + cross( normal, lqPx ) * dFdy( vLqBake.y );
	vec3 lqStrand = normalize( cross( normal, lqAcross + vec3( 1e-9 ) ) + normal * ( ( lqComb - 0.5 ) * 0.7 ) );
	float lqShine = dot( lqStrand, normalize( lqKey + lqView ) );
	lqShine = pow( max( 1.0 - lqShine * lqShine, 0.0 ), 28.0 ) * saturate( dot( normal, lqKey ) + 0.35 );
	totalEmissiveRadiance += ( uBeltColor * 1.6 + 0.06 ) * ( lqHair * lqShine * ( 0.3 + 1.1 * lqComb ) * lqAo );

	totalEmissiveRadiance += uGlowColor * ( lqFresnel * uRim * ( 0.62 + 0.38 * normal.y ) * ( lqBody + 0.25 * lqCloth ) * lqAo );
	totalEmissiveRadiance += uGlowColor * ( uBeltGlow * lqCloth );
	totalEmissiveRadiance += vec3( uFlash * ( 0.2 + 0.8 * lqFresnel ) );
}
`;

const CLEARCOAT_FRAGMENT = /* glsl */ `
#include <lights_physical_fragment>
#ifdef USE_CLEARCOAT
	material.clearcoat *= lqBody + lqEye;
#endif
`;

/** Baked ambient occlusion: folds, armpits and the ground under the belly stay dark. */
const AO_FRAGMENT = /* glsl */ `
#include <aomap_fragment>
reflectedLight.indirectDiffuse *= lqAo;
reflectedLight.indirectSpecular *= mix( 0.3, 1.0, lqAo );
#ifdef USE_CLEARCOAT
	clearcoatSpecularIndirect *= mix( 0.25, 1.0, lqAo );
#endif
`;

/**
 * Translucent (invulnerable) drops keep a solid rim and solid markings, so the
 * silhouette, belt and topknot stay readable while the belly turns see-through.
 */
const OPAQUE_FRAGMENT = /* glsl */ `
if ( diffuseColor.a < 0.999 ) {
	diffuseColor.a = mix( diffuseColor.a, 1.0, saturate( lqFresnel * 0.9 + ( 1.0 - lqBody ) * 0.35 ) );
}
#include <opaque_fragment>
`;

// ── patching ─────────────────────────────────────────────────────────────────

/** The two shader sources `onBeforeCompile` edits. */
export type ShaderSource = { vertexShader: string; fragmentShader: string };

function replaceOrThrow(source: string, token: string, replacement: string): string {
  if (!source.includes(token)) {
    throw new Error(`liquid material: shader token not found: ${token}`);
  }
  return source.replace(token, replacement);
}

/** Inject the deformation (and nothing else) into a depth / distance vertex shader. */
export function patchDepthShader(shader: ShaderSource): void {
  let vs = shader.vertexShader;
  vs = replaceOrThrow(vs, "#include <common>", "#include <common>\n" + DEFORM_PARS_VERTEX);
  vs = replaceOrThrow(vs, "#include <begin_vertex>", BEGIN_VERTEX);
  shader.vertexShader = vs;
}

/** Inject deformation, corrected normals, part colours and the liquid glow. */
export function patchLitShader(shader: ShaderSource): void {
  let vs = shader.vertexShader;
  vs = replaceOrThrow(
    vs,
    "#include <common>",
    "#include <common>\n" + DEFORM_PARS_VERTEX + PARTS_PARS_VERTEX,
  );
  vs = replaceOrThrow(vs, "#include <beginnormal_vertex>", NORMAL_VERTEX);
  vs = replaceOrThrow(vs, "#include <begin_vertex>", BEGIN_VERTEX_LIT);
  shader.vertexShader = vs;

  let fs = shader.fragmentShader;
  // After the chunks that declare the environment map: the liquid looks it up itself.
  fs = replaceOrThrow(
    fs,
    "#include <clipping_planes_pars_fragment>",
    "#include <clipping_planes_pars_fragment>\n" + PARS_FRAGMENT,
  );
  fs = replaceOrThrow(fs, "#include <color_fragment>", COLOR_FRAGMENT);
  fs = replaceOrThrow(fs, "#include <roughnessmap_fragment>", ROUGHNESS_FRAGMENT);
  fs = replaceOrThrow(fs, "#include <normal_fragment_maps>", NORMAL_FRAGMENT);
  fs = replaceOrThrow(fs, "#include <emissivemap_fragment>", EMISSIVE_FRAGMENT);
  fs = replaceOrThrow(fs, "#include <lights_physical_fragment>", CLEARCOAT_FRAGMENT);
  fs = replaceOrThrow(fs, "#include <aomap_fragment>", AO_FRAGMENT);
  fs = replaceOrThrow(fs, "#include <opaque_fragment>", OPAQUE_FRAGMENT);
  shader.fragmentShader = fs;
}

// ── factory ──────────────────────────────────────────────────────────────────

export type Liquid = {
  material: THREE.MeshPhysicalMaterial;
  /** Directional / spot light shadows. */
  depthMaterial: THREE.MeshDepthMaterial;
  /** Point light shadows. */
  distanceMaterial: THREE.MeshDistanceMaterial;
  uniforms: LiquidUniforms;
  dispose: () => void;
};

export type LiquidTextures = {
  ripple: THREE.Texture;
  cloth: THREE.Texture;
  clay: THREE.Texture;
};

/** Pale liquids need more scattering, or they would just look like clear water. */
function milkiness(color: THREE.Color): number {
  const luminance = 0.2126 * color.r + 0.7152 * color.g + 0.0722 * color.b;
  return 0.21 + 0.3 * luminance;
}

/**
 * Materials for one wrestler. `seed` de-synchronises the wobble between wrestlers.
 * Hex colours in the style are sRGB; THREE.Color converts them to the linear
 * working space the shader computes in.
 */
export function createLiquid(
  style: PlayerStyle,
  seed: number,
  textures: LiquidTextures | null = null,
): Liquid {
  const uniforms: LiquidUniforms = {
    uTime: { value: 0 },
    uAmp: { value: 0.05 },
    uSeed: { value: seed },
    uSway: { value: new THREE.Vector2() },
    uDeform: { value: new THREE.Matrix3() },
    uShift: { value: 0 },
    uBelly: { value: new THREE.Vector3() },
    uRipple: { value: new THREE.Vector4(0, 0, 1, 0) },
    uRippleAge: { value: 0 },
    uHeading: { value: new THREE.Vector2(0, 1) },
    uCentre: { value: new THREE.Vector3() },
    uArena: { value: 6 },
    uKeyDirection: { value: new THREE.Vector3(...KEY_DIRECTION) },
    uMilk: { value: milkiness(new THREE.Color(style.color)) },
    tRipple: { value: textures?.ripple ?? null },
    tCloth: { value: textures?.cloth ?? null },
    tClay: { value: textures?.clay ?? null },
    uBeltColor: { value: new THREE.Color(style.belt) },
    uAccentColor: { value: new THREE.Color(style.glow) },
    uInkColor: { value: new THREE.Color(PALETTE.ink) },
    uGlowColor: { value: new THREE.Color(style.glow) },
    uRim: { value: 0.55 },
    uBeltGlow: { value: 0 },
    uFlash: { value: 0 },
  };

  // Always in the transparent pass (with depth writes) so fading in and out of the
  // invulnerable state never switches program variants mid-match. At opacity 1 it
  // renders exactly like an opaque surface. No transmission: it would redraw the scene;
  // the shader finds what is behind the liquid (clay or sky) analytically instead.
  const material = new THREE.MeshPhysicalMaterial({
    color: style.color,
    roughness: 0.2,
    metalness: 0,
    ior: 1.38,
    clearcoat: 1,
    clearcoatRoughness: 0.03,
    transparent: true,
    opacity: 1,
    depthWrite: true,
  });
  material.onBeforeCompile = (shader) => {
    // The same uniform objects for every program variant three compiles.
    Object.assign(shader.uniforms, uniforms);
    patchLitShader(shader);
  };
  material.customProgramCacheKey = () => LIT_PROGRAM_KEY;

  const depthMaterial = new THREE.MeshDepthMaterial();
  depthMaterial.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    patchDepthShader(shader);
  };
  depthMaterial.customProgramCacheKey = () => DEPTH_PROGRAM_KEY;

  const distanceMaterial = new THREE.MeshDistanceMaterial();
  distanceMaterial.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    patchDepthShader(shader);
  };
  distanceMaterial.customProgramCacheKey = () => DISTANCE_PROGRAM_KEY;

  return {
    material,
    depthMaterial,
    distanceMaterial,
    uniforms,
    dispose: () => {
      material.dispose();
      depthMaterial.dispose();
      distanceMaterial.dispose();
    },
  };
}
