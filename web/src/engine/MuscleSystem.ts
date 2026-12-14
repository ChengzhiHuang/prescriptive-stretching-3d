import * as THREE from 'three';
import { FascicleSurface } from './FascicleSurface';
import type { HumanRig } from './HumanRig';
import type { FascicleSpec, PnfPhaseId } from './types';

interface FascicleRuntime {
  spec: FascicleSpec;
  mesh: THREE.Mesh<FascicleSurface, THREE.MeshStandardMaterial>;
  originPin: THREE.Mesh;
  insertionPin: THREE.Mesh;
  sockets: string[];
  curve: THREE.CatmullRomCurve3;
  dirty: boolean;
  restLength: number;
  maxLength: number;
  currentLength: number;
}

const CONTRACTION_COLOR = new THREE.Color().setRGB(0.96, 0.58, 0.18);
const IVORY_TENDON = new THREE.Color(0xf4efe6);
const SYNERGIST_TENDON = new THREE.Color(0xcec4ba);
const SYNERGIST_BELLY = new THREE.Color(0xa18c90);

// Allow the highlighted structures to show through nearby anatomy, while
// retaining ordinary depth testing against more distant foreground objects.
// Perspective depth is A + B / w. Change only z to sample at w - bias,
// so that attachments keep the exact same screen coordinates when zooming.
function revealAnatomy(shader: { vertexShader: string }): void {
  shader.vertexShader = shader.vertexShader.replace('#include <project_vertex>', `
    #include <project_vertex>
    #ifdef ANATOMY_DEPTH
      float bias = min(ANATOMY_DEPTH, max(0.0, gl_Position.w - 0.09));
      #ifdef LATISSIMUS_INSERTION
        // The final tendon turns underneath the deltoid. Ease the reveal
        // into that insertion instead of projecting the tip over the arm.
        bias *= 1.0 - smoothstep(.80, .992, fiber.y);
      #endif
      gl_Position.z += projectionMatrix[3].z * bias / max(0.09, gl_Position.w - bias);
    #endif
  `);
}

function pinMaterial(color: number) {
  const mat = new THREE.MeshBasicMaterial({ color });
  mat.defines = { ANATOMY_DEPTH: .18 };
  mat.onBeforeCompile = revealAnatomy;
  return mat;
}

function makeMaterial(spec: FascicleSpec, contraction: THREE.IUniform<number>) {
  const mat = new THREE.MeshStandardMaterial({ roughness: .63 });
  if (spec.role === 'nerve') {
    mat.roughness = .48;
    mat.onBeforeCompile = revealAnatomy;
    return mat;
  }
  mat.onBeforeCompile = (shader) => {
    revealAnatomy(shader);
    shader.uniforms.contraction = contraction;
    shader.uniforms.tendonTint = { value: spec.role === 'synergist' ? SYNERGIST_TENDON : IVORY_TENDON };
    shader.vertexShader = `
      attribute vec4 fiber;
      varying vec3 vFiber;
      uniform float contraction;
    ` + shader.vertexShader.replace('#include <begin_vertex>', `
      #include <begin_vertex>
      vFiber = fiber.xyz;
      transformed += normal * (fiber.w * contraction);
    `);
    shader.fragmentShader = `
      uniform vec3 tendonTint;
      varying vec3 vFiber;
    ` + shader.fragmentShader.replace('#include <color_fragment>', `
      #include <color_fragment>
      // Vary the spacing and direction of the strands along the muscle,
      // filtering each frequency before it can shimmer during camera motion.
      float angle = vFiber.x * 6.2831853;
      float along = vFiber.y;
      float bend = sin(3.0 * angle + along * 3.5);
      float strand = 13.0 * angle + 1.5 * bend + .65 * sin(7.0 * angle - along * 4.0);
      float detail = fwidth(vFiber.x);
      float coarse = cos(strand) * (1.0 - smoothstep(.02, .06, detail));
      float fine = cos(31.0 * angle + 2.0 * bend) * (1.0 - smoothstep(.007, .024, detail));
      float tendon = smoothstep(.0, 1.0, vFiber.z + .075 * coarse);
      diffuseColor.rgb = mix(diffuseColor.rgb, tendonTint, tendon);
      diffuseColor.rgb *= mix(.92, .99, tendon) + (.14 * coarse + .075 * fine) * (1.0 - .7 * tendon);
    `);
  };
  return mat;
}

function pathLength(curve: THREE.CatmullRomCurve3): number {
  if (curve.points.length === 2) return curve.points[0].distanceTo(curve.points[1]);
  curve.updateArcLengths();
  return curve.getLength();
}

export class MuscleSystem {
  public readonly group = new THREE.Group();
  private items: FascicleRuntime[] = [];
  private readonly contraction = { value: 0 };
  private readonly pinGeometry = new THREE.SphereGeometry(.008, 10, 8);
  private readonly pinOriginMat = pinMaterial(0x38bdf8);
  private readonly pinInsertMat = pinMaterial(0xfb7185);

  public loadFascicles(specs: FascicleSpec[], rig: HumanRig): void {
    this.clear();
    for (const spec of specs) {
      const mesh = new THREE.Mesh(new FascicleSurface(spec, rig.joints), makeMaterial(spec, this.contraction));
      this.group.add(mesh);
      const originPin = new THREE.Mesh(this.pinGeometry, this.pinOriginMat);
      const insertionPin = new THREE.Mesh(this.pinGeometry, this.pinInsertMat);
      if (spec.role !== 'nerve') this.group.add(originPin, insertionPin);

      const sockets = [spec.origin, ...(spec.via ?? []), spec.insertion];
      // Centripetal interpolation avoids loops between closely spaced wraps
      // and long limb segments. Simple two-socket paths are evaluated exactly.
      const curve = new THREE.CatmullRomCurve3(sockets.map(name => rig.getSocketWorldPos(name)), false, 'centripetal');
      curve.arcLengthDivisions = 14 * (sockets.length - 1);
      const len = pathLength(curve);
      this.items.push({
        spec, sockets, curve, mesh, originPin, insertionPin,
        dirty: true,
        restLength: len,
        maxLength: len * 1.18,
        currentLength: len,
      });
    }
  }

  public setAnatomyDetail(detailed: boolean, atlas = false): void {
    for (const item of this.items) {
      item.mesh.visible = detailed || (item.spec.role !== 'nerve' && item.spec.role !== 'synergist');
      item.originPin.visible = item.insertionPin.visible = detailed;
      const mat = item.mesh.material;
      const reveal = detailed || atlas;
      if (reveal !== ('ANATOMY_DEPTH' in mat.defines)) {
        if (reveal) mat.defines.ANATOMY_DEPTH = item.spec.role === 'nerve' ? .16 : .14;
        else delete mat.defines.ANATOMY_DEPTH;
        mat.needsUpdate = true;
      }
      const insertion = atlas && !detailed && item.spec.id.startsWith('lat-');
      if (insertion !== ('LATISSIMUS_INSERTION' in mat.defines)) {
        if (insertion) mat.defines.LATISSIMUS_INSERTION = 1;
        else delete mat.defines.LATISSIMUS_INSERTION;
        mat.needsUpdate = true;
      }
    }
  }

  public calibrateLengths(
    rig: HumanRig,
    setupLenMap: Record<string, number>,
    deepenLenMap: Record<string, number>
  ): void {
    for (const item of this.items) {
      const l0 = setupLenMap[item.spec.id] ?? item.restLength;
      const lMax = deepenLenMap[item.spec.id] ?? l0 * 1.16;
      item.restLength = l0;
      item.maxLength = lMax;
    }
    this.measureAll(rig);
  }

  public measureAll(rig: HumanRig): Record<string, number> {
    const out: Record<string, number> = {};
    for (const item of this.items) {
      this.updatePath(item, rig);
      out[item.spec.id] = item.currentLength;
    }
    return out;
  }

  private updatePath(item: FascicleRuntime, rig: HumanRig): void {
    for (let i = 0; i < item.sockets.length; ++i) {
      rig.getSocketWorldPos(item.sockets[i], item.curve.points[i]);
    }
    item.currentLength = pathLength(item.curve);
    item.dirty = true;
  }

  public update(
    rig: HumanRig,
    phase: PnfPhaseId,
    isMistake: boolean,
    elapsedSec: number,
    poseChanged = true,
    effort = 0
  ): { strainRatio: number; elongationPct: number } {
    let initial = 0, current = 0, deepest = 0;
    this.contraction.value = phase === 'resist' && !isMistake ? effort : 0;

    for (const item of this.items) {
      const { spec, mesh, originPin, insertionPin } = item;
      const isNerve = spec.role === 'nerve';
      const isSynergist = spec.role === 'synergist';
      if (poseChanged) this.updatePath(item, rig);
      const { curve, currentLength: len } = item;
      const rawStrain = THREE.MathUtils.clamp(
        (len - item.restLength) / Math.max(0.012, item.maxLength - item.restLength),
        0,
        1.25
      );
      if (!isNerve && !isSynergist) {
        initial += item.restLength;
        current += len;
        deepest += item.maxLength;
      }

      if (!mesh.visible) continue;
      // Only the uniforms change during a stationary resistance or warning
      // pulse. No resampling, vertex writes or buffer transfers are needed.
      const bellyCol = mesh.material.color;
      if (isNerve) {
        if (isMistake) {
          const pulse = 0.5 + 0.5 * Math.sin(elapsedSec * 8.0);
          bellyCol.setRGB(0.98, 0.52 - 0.25 * pulse, 0.12);
        } else {
          bellyCol.setHex(0xfacc15);
        }
      } else if (isMistake) {
        bellyCol.setHex(0x9b6464);
      } else {
        const strain = Math.min(rawStrain, 1);
        bellyCol.setRGB(.52 + .15 * strain, .074 - .036 * strain, .058 - .029 * strain);
        bellyCol.lerp(CONTRACTION_COLOR, this.contraction.value);
      }
      if (isSynergist) bellyCol.lerp(SYNERGIST_BELLY, .58);
      if (!item.dirty) continue;
      originPin.position.copy(curve.points[0]);
      insertionPin.position.copy(curve.points[curve.points.length - 1]);
      mesh.geometry.deform(curve, item.restLength, len);
      item.dirty = false;
    }

    // Compare the mean primary path length with setup in both modes.
    // This is a geometric reading, not a measurement of force or injury risk.
    return {
      strainRatio: deepest > initial ? THREE.MathUtils.clamp((current - initial) / (deepest - initial), 0, 1) : 0,
      elongationPct: initial > 0 ? 100 * (current - initial) / initial : 0,
    };
  }

  public dispose(): void {
    this.clear();
    this.pinGeometry.dispose();
    this.pinOriginMat.dispose();
    this.pinInsertMat.dispose();
  }

  public clear(): void {
    for (const item of this.items) {
      item.mesh.geometry.dispose();
      item.mesh.material.dispose();
    }
    this.items = [];
    this.group.clear();
  }
}
