/**
 * The player's body. In third person this is a person from the cast
 * (animated by the same rig as every NPC: idle, walk, run, sprint, jump, fall,
 * land, crouch, head turning to where the camera looks, footsteps). Its origin
 * is at the FEET (matches `CharacterController.position`) and it faces −Z at
 * yaw 0 (matches `CharacterController.move`).
 *
 * While the person is loading (or if the character files are unavailable) a
 * simple stand-in is drawn so the camera never looks at nothing. In first
 * person, and when the camera is inside the body, the person is drawn
 * shadow-only: the sun still sees you, the camera never clips through you.
 */
import { BoxGeometry, CapsuleGeometry, Group, Mesh, MeshStandardMaterial, SphereGeometry, Vector3, type BufferGeometry, type Material } from 'three';
import type { CharacterSpecInput } from '@aether/core';
import { resolveLook } from '@aether/assets';
import type { CharacterRig } from '../characters/rig';
import type { CharacterSystem } from '../characters/system';

/** Id of the avatar inside the {@link CharacterSystem}. */
export const AVATAR_ID = 'aether:player';

/** What the controller knows that the avatar cannot see from positions alone. */
export interface AvatarState {
  grounded: boolean;
  /** Vertical speed (m/s, positive up). */
  vy: number;
  crouching?: boolean;
  sprinting?: boolean;
  /** Seated: the sit clips play (the owner walks the body to the seat and lowers it, see the studio's seat sequence). */
  sitting?: boolean;
  /** Seat surface height above the feet (m) while a seat is in use (also during the approach and the stand-up). */
  seatTop?: number;
  /** Body facing (degrees, 0 faces −Z) imposed by the owner (turning to face out of a seat), or null/absent: the body turns toward its motion. */
  faceYawDeg?: number | null;
  /** Look pitch (degrees, positive up) of an armed player: the chest and the gun follow it. */
  aimPitchDeg?: number;
  /** The trigger is held (a crouched body brings its gun up from low ready). */
  firing?: boolean;
}

/** Most the hips turn away from the chest toward the walking direction with the facing imposed (strafing with a gun). */
const HIP_TURN_MAX = (65 * Math.PI) / 180;
/** Walking direction this far off the facing (radians) is walking backwards; back under {@link BACK_EXIT} is forwards again. */
const BACK_ENTER = (115 * Math.PI) / 180;
const BACK_EXIT = (95 * Math.PI) / 180;

/** Camera distance (m, to the head) under which the body stops being drawn. */
const CLIP_DISTANCE = 0.85;
const _v = new Vector3();

/** Player avatar object with owned resources. */
export class Avatar {
  readonly group = new Group();
  private readonly geometries: BufferGeometry[] = [];
  private readonly materials: Material[] = [];
  private readonly standIn = new Group();
  private placed = false;
  private hidden = false;
  private system: CharacterSystem | null = null;
  private spec: CharacterSpecInput | undefined;
  private rig: CharacterRig | null = null;
  private mounting = false;
  private failed = false;
  private camClose = false;
  private lastX = Number.NaN;
  private lastZ = Number.NaN;
  private bodyYaw = 0;
  private turning = false;
  private hipYaw = 0;
  private backward = false;
  private lastTime = 0;
  private readonly look = new Vector3();

  constructor(system?: CharacterSystem) {
    this.system = system ?? null;
    this.group.name = 'aether:avatar';
    const suit = this.material(new MeshStandardMaterial({ color: '#4f7cff', roughness: 0.55, metalness: 0.1 }));
    const skin = this.material(new MeshStandardMaterial({ color: '#ffd2a8', roughness: 0.7 }));
    const body = new Mesh(this.geometry(new CapsuleGeometry(0.3, 0.75, 6, 16)), suit);
    body.position.y = 0.3 + 0.375 + 0.02;
    const head = new Mesh(this.geometry(new SphereGeometry(0.22, 20, 14)), skin);
    head.position.y = 1.5;
    const face = new Mesh(this.geometry(new BoxGeometry(0.3, 0.1, 0.1)), this.material(new MeshStandardMaterial({ color: '#141a28', roughness: 0.2 })));
    face.position.set(0, 1.52, -0.17);
    for (const m of [body, head, face]) {
      m.castShadow = true;
      m.receiveShadow = true;
      this.standIn.add(m);
    }
    this.group.add(this.standIn);
    this.group.visible = false;
  }

  private geometry<G extends BufferGeometry>(g: G): G {
    this.geometries.push(g);
    return g;
  }

  private material<M extends Material>(m: M): M {
    this.materials.push(m);
    return m;
  }

  /** Give the avatar the scene's character system (done once by the renderer). */
  setSystem(system: CharacterSystem): void {
    this.system = system;
  }

  /** Choose who the avatar looks like (`world.player.character`; default: derived from the seed). */
  setLook(spec: CharacterSpecInput | undefined): void {
    const same = JSON.stringify(spec ?? null) === JSON.stringify(this.spec ?? null);
    this.spec = spec;
    if (same) return;
    if (this.rig) {
      this.system?.remove(AVATAR_ID);
      this.rig = null;
      this.standIn.visible = true;
    }
    this.failed = false;
    if (this.placed) void this.mount();
  }

  private async mount(): Promise<void> {
    const system = this.system;
    if (!system || this.mounting || this.rig || this.failed) return;
    this.mounting = true;
    try {
      const look = resolveLook(this.spec ?? { wardrobe: 'traveller' }, 'player');
      if (this.height !== null) look.scale = this.height / look.body.height;
      const rig = await system.add(AVATAR_ID, look, this.group, { footOffset: 0, track: this.group, castShadow: true, autoMotion: true });
      if (!rig) {
        this.failed = true;
        return;
      }
      this.rig = rig;
      rig.autoMotion = true;
      this.standIn.visible = false;
      this.applyVisibility();
    } finally {
      this.mounting = false;
    }
  }

  /**
   * Load the person now, before the avatar is placed (a world that opens into play): its model, materials and programs are
   * then ready for the renderer's first-use pass behind the load screen, not linked in the first frames of play. The group
   * stays hidden until {@link set} places it.
   */
  preload(): void {
    if (!this.placed) void this.mount();
  }

  /** The person is being loaded. */
  get loading(): boolean {
    return this.mounting;
  }

  /**
   * Show the loaded but not yet placed person at a point for one warm-up draw (the renderer's first-use pass puts it behind
   * the camera, where it is clipped). Returns the restore; a no-op when there is no rig or the avatar is placed.
   */
  showForWarmup(x: number, y: number, z: number): () => void {
    const rig = this.rig;
    if (this.placed || !rig) return () => undefined;
    const p = this.group.position.clone();
    this.group.position.set(x, y, z);
    this.group.visible = true;
    // The whole body, as a third-person game draws it (an editor's eye-level view hides it, shadow-only).
    rig.setVisibleBody(true);
    this.group.updateMatrixWorld(true);
    return () => {
      this.group.position.copy(p);
      if (!this.placed) this.group.visible = false;
      if (this.rig === rig) rig.setVisibleBody(!(this.hidden || this.camClose));
      this.group.updateMatrixWorld(true);
    };
  }

  /** The person's rig once loaded (tests, HUD). */
  get character(): CharacterRig | null {
    return this.rig;
  }

  /**
   * Place at a feet position with a yaw in degrees (the camera's heading).
   * Non-finite input is ignored. `state` carries what the controller knows
   * (grounded, vertical speed, crouch, sprint).
   */
  set(x: number, y: number, z: number, yawDeg: number, state?: AvatarState): void {
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return;
    this.group.position.set(x, y, z);
    if (Number.isFinite(yawDeg)) this.group.rotation.set(0, (yawDeg * Math.PI) / 180, 0);
    const first = !this.placed;
    this.placed = true;
    if (first && this.system && !this.rig && !this.failed) void this.mount();
    const now = typeof performance !== 'undefined' ? performance.now() : 0;
    const dt = this.lastTime > 0 ? Math.min(0.2, (now - this.lastTime) / 1000) : 0;
    this.lastTime = now;
    // The body turns toward where it walks; at rest it keeps its heading (first person: the camera's).
    const camYaw = this.group.rotation.y;
    let moving = false;
    const face = state?.faceYawDeg;
    let hipWant = 0;
    let offMoving = false;
    if (face !== undefined && face !== null && Number.isFinite(face)) {
      // Imposed facing (turning round to sit, aiming a gun): a quick, smooth turn the short way.
      this.bodyYaw = turnToward(this.bodyYaw, (face * Math.PI) / 180, Math.min(1, dt * 8));
      // Walking off the facing (strafing, backing off): the hips turn toward the walking direction and the chest stays on the
      // aim, and walking backwards plays the gait in reverse, so the feet step the way the body goes instead of sliding.
      if (Number.isFinite(this.lastX) && dt > 0 && state?.sitting !== true) {
        const dx = x - this.lastX;
        const dz = z - this.lastZ;
        if (Math.hypot(dx, dz) / dt > 0.4) {
          offMoving = true;
          const rel = wrapPi(Math.atan2(-dx, -dz) - this.bodyYaw);
          this.backward = this.backward ? Math.abs(rel) > BACK_EXIT : Math.abs(rel) > BACK_ENTER;
          const legs = this.backward ? wrapPi(rel - Math.PI) : rel;
          hipWant = Math.max(-HIP_TURN_MAX, Math.min(HIP_TURN_MAX, legs));
        }
      }
    } else if (Number.isFinite(this.lastX) && dt > 0) {
      const dx = x - this.lastX;
      const dz = z - this.lastZ;
      if (Math.hypot(dx, dz) / dt > 0.4) {
        moving = true;
        const target = Math.atan2(-dx, -dz);
        this.bodyYaw = turnToward(this.bodyYaw, target, dt * 9);
        this.turning = false;
      } else {
        // Standing still: the body turns on the spot once the view is well round (not for every small look).
        let off = camYaw - this.bodyYaw;
        while (off > Math.PI) off -= Math.PI * 2;
        while (off < -Math.PI) off += Math.PI * 2;
        if (Math.abs(off) > (70 * Math.PI) / 180) this.turning = true;
        if (this.turning) {
          this.bodyYaw = turnToward(this.bodyYaw, camYaw, Math.min(1, dt * 5));
          if (Math.abs(off) < (20 * Math.PI) / 180) this.turning = false;
        }
      }
    } else if (first) this.bodyYaw = camYaw;
    this.lastX = x;
    this.lastZ = z;
    if (!offMoving) this.backward = false;
    this.hipYaw += (hipWant - this.hipYaw) * Math.min(1, dt * 10);
    const rig = this.rig;
    if (rig) {
      rig.root.rotation.y = this.hidden ? 0 : this.bodyYaw - camYaw;
      rig.hipYaw = this.hidden ? 0 : this.hipYaw;
      rig.backward = this.backward;
      rig.aiming = state?.firing === true;
      rig.aimPitch = state?.aimPitchDeg !== undefined && Number.isFinite(state.aimPitchDeg) && face !== undefined && face !== null ? (state.aimPitchDeg * Math.PI) / 180 : 0;
      if (state) {
        rig.input.grounded = state.grounded;
        rig.input.vy = state.vy;
        rig.input.crouching = state.crouching ?? false;
        rig.input.sprinting = state.sprinting ?? false;
        rig.input.sitting = state.sitting ?? false;
        rig.seatTop = state.seatTop ?? null;
      }
      // The head follows the camera's direction only while the body is at rest (and then within the head's limits);
      // on the move, in the air or turning it looks ahead.
      if (!moving && !this.turning) {
        this.look.set(x - Math.sin(camYaw) * 6, y + 1.55, z - Math.cos(camYaw) * 6);
        rig.lookTarget = this.look;
      } else rig.lookTarget = null;
    }
    this.applyVisibility();
  }

  /** Take the avatar out of the world (play ended); the loaded person is kept for the next {@link set}. */
  clear(): void {
    this.placed = false;
    this.lastX = Number.NaN;
    this.lastZ = Number.NaN;
    this.applyVisibility();
  }

  /** True once a position has been set. */
  get isPlaced(): boolean {
    return this.placed;
  }

  /** Current yaw in radians. */
  get yaw(): number {
    return this.group.rotation.y;
  }

  /** Height (m) to draw the person at, whoever they are; null: their own height. Applies when they load. */
  height: number | null = null;

  /** Hide (first-person view) or show the avatar. Hidden means shadow-only once the person is loaded. */
  setHidden(hidden: boolean): void {
    this.hidden = hidden;
    this.applyVisibility();
  }

  /** Tell the avatar how far the camera is from its head (m); the body fades out when the camera is inside it. */
  setCameraDistance(d: number): void {
    const close = this.camClose ? d < CLIP_DISTANCE + 0.15 : d < CLIP_DISTANCE;
    if (close === this.camClose) return;
    this.camClose = close;
    this.applyVisibility();
  }

  private applyVisibility(): void {
    const rig = this.rig;
    const hide = this.hidden || this.camClose;
    if (rig) {
      this.group.visible = this.placed;
      rig.setVisibleBody(!hide);
      this.standIn.visible = false;
    } else {
      this.group.visible = this.placed && !this.hidden;
      this.standIn.visible = true;
    }
  }

  /** World position of the head (for cameras and speech), falling back to a standing height. */
  headPosition(out: Vector3): Vector3 {
    if (this.rig) return this.rig.headWorld(out);
    return out.copy(this.group.position).setY(this.group.position.y + 1.65);
  }

  /** Release resources. */
  dispose(): void {
    this.system?.remove(AVATAR_ID);
    this.rig = null;
    for (const g of this.geometries) g.dispose();
    for (const m of this.materials) m.dispose();
    this.group.removeFromParent();
    void _v;
  }
}

/** Wrap an angle (radians) to [-π, π]. */
function wrapPi(a: number): number {
  let d = a;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return d;
}

/** Rotate `from` toward `to` (radians) by at most `rate` of the remaining angle (shortest way). */
export function turnToward(from: number, to: number, rate: number): number {
  let d = to - from;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return from + d * Math.min(1, Math.max(0, rate));
}
