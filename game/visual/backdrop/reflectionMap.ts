// The world the liquid reflects: a tiny scene (sky, clay bounce, a warm key panel, roof
// lights and a ring of lanterns) rendered once into a prefiltered environment map.
// No asset, no per-frame cost.

import * as THREE from "three";
import { KEY_DIRECTION, RIM_POSITION } from "./lighting";

type Panel = {
  direction: readonly [number, number, number];
  size: readonly [number, number];
  color: string;
  intensity: number;
};

const PANELS: readonly Panel[] = [
  // The key light, as a big paper-screen softbox: the main window-like highlight.
  { direction: KEY_DIRECTION, size: [4.2, 3.4], color: "#FFE2B8", intensity: 15 },
  // The rim light, low and cool on the other side.
  { direction: RIM_POSITION, size: [6, 1.6], color: "#7FB4E0", intensity: 5 },
  // Two long strips overhead, like the lamps under a sumo hall's hanging roof.
  { direction: [-0.55, 1, 0.1], size: [0.7, 7], color: "#DCEBFA", intensity: 7 },
  { direction: [0.1, 1, -0.75], size: [6, 0.6], color: "#DCEBFA", intensity: 5 },
];
const LANTERNS = 9;

/** Sky to clay, by height: [y of a unit direction, colour, brightness]. */
const SKY_STOPS: readonly (readonly [number, string, number])[] = [
  [-1, "#6E4E33", 0.55],
  [-0.12, "#8A6645", 0.6],
  [0.0, "#7FA6C4", 0.85],
  [0.22, "#24557F", 0.7],
  [1, "#06203B", 0.8],
];

function skyDome(): THREE.Mesh {
  const geometry = new THREE.SphereGeometry(20, 24, 32);
  const position = geometry.getAttribute("position");
  const colors = new Float32Array(position.count * 3);
  const stops = SKY_STOPS.map(([y, hex, gain]) => ({ y, color: new THREE.Color(hex).multiplyScalar(gain) }));
  const color = new THREE.Color();
  for (let i = 0; i < position.count; i++) {
    const y = position.getY(i) / 20;
    let k = 1;
    while (k < stops.length - 1 && y > stops[k].y) k++;
    const a = stops[k - 1];
    const b = stops[k];
    color.copy(a.color).lerp(b.color, THREE.MathUtils.clamp((y - a.y) / (b.y - a.y), 0, 1));
    colors.set([color.r, color.g, color.b], i * 3);
  }
  geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  return new THREE.Mesh(
    geometry,
    new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.BackSide }),
  );
}

function glowing(color: string, intensity: number): THREE.MeshBasicMaterial {
  return new THREE.MeshBasicMaterial({
    color: new THREE.Color(color).multiplyScalar(intensity),
    side: THREE.DoubleSide,
  });
}

/** Build the scene, prefilter it, and throw the scene away. The caller disposes the target. */
export function createReflections(renderer: THREE.WebGLRenderer): THREE.WebGLRenderTarget {
  const scene = new THREE.Scene();
  scene.add(skyDome());
  for (const panel of PANELS) {
    const mesh = new THREE.Mesh(
      new THREE.PlaneGeometry(panel.size[0], panel.size[1]),
      glowing(panel.color, panel.intensity),
    );
    mesh.position.set(...panel.direction).normalize().multiplyScalar(8);
    mesh.lookAt(0, 0, 0);
    scene.add(mesh);
  }
  for (let i = 0; i < LANTERNS; i++) {
    const angle = (i / LANTERNS) * Math.PI * 2 + 0.3;
    const lantern = new THREE.Mesh(
      new THREE.SphereGeometry(0.34, 12, 8),
      glowing(i % 3 === 0 ? "#FF5A3C" : "#FFB347", 6),
    );
    lantern.position.set(Math.sin(angle) * 9, 1.6 + (i % 3) * 0.9, Math.cos(angle) * 9);
    scene.add(lantern);
  }

  const pmrem = new THREE.PMREMGenerator(renderer);
  const target = pmrem.fromScene(scene, 0.015);
  pmrem.dispose();
  scene.traverse((object) => {
    if (object instanceof THREE.Mesh) {
      (object.geometry as THREE.BufferGeometry).dispose();
      (object.material as THREE.Material).dispose();
    }
  });
  return target;
}
