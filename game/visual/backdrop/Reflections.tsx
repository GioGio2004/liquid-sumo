"use client";

import { useLayoutEffect } from "react";
import { useThree } from "@react-three/fiber";
import { createReflections } from "./reflectionMap";

/** How strongly the environment lights the scene, next to the three real lights. */
const ENVIRONMENT_INTENSITY = 0.55;

/**
 * Gives every standard material something to reflect. This is what makes the wrestlers
 * read as wet: highlights shaped like windows and lanterns instead of white dots.
 * Rendered once on mount. Place inside the <Canvas>.
 */
export function Reflections(): null {
  const get = useThree((state) => state.get);
  useLayoutEffect(() => {
    const { gl, scene } = get();
    const target = createReflections(gl);
    scene.environment = target.texture;
    scene.environmentIntensity = ENVIRONMENT_INTENSITY;
    return () => {
      scene.environment = null;
      target.dispose();
    };
  }, [get]);
  return null;
}
