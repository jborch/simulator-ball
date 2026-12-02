import * as THREE from 'three';
import { expect, test } from 'vitest';
import { AIRLOCK, DOOR } from '../sim/floor';
import { Airlock } from './hall';

/** Whether anyone in the airlock can be seen from somewhere round it, with the wall cut away. */
function seen(open: number): number {
  const airlock = new Airlock();
  airlock.open(open);
  airlock.group.updateMatrixWorld(true);
  const ray = new THREE.Raycaster();
  let n = 0;
  for (const slot of AIRLOCK)
    for (const y of [0.1, 0.9, 1.4, 1.75])
      for (const dx of [-0.22, 0, 0.22]) {
        const body = new THREE.Vector3(slot.x + dx, y, -slot.y);
        for (let a = 0; a < 48; a++)
          for (const h of [0.3, 1.2, 1.9, 2.3, 2.6, 4])
            for (const r of [1.5, 2, 5]) {
              const eye = new THREE.Vector3(DOOR.x + Math.cos((a / 48) * 2 * Math.PI) * r, h, -DOOR.wall - 1 + Math.sin((a / 48) * 2 * Math.PI) * r);
              const dir = body.clone().sub(eye);
              ray.set(eye, dir.clone().normalize());
              ray.far = dir.length();
              if (ray.intersectObject(airlock.group, true).length === 0) n++;
            }
      }
  return n;
}

test('the shut airlock hides everyone in it, from any side and also with the wall cut away', () => {
  expect(seen(0)).toBe(0);
  expect(seen(1)).toBeGreaterThan(0);
});
