import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BlenderPlanRequestSchema } from '@aether/agent/blender';
import { BlenderService } from '../src/index';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A service over a Setwright whose `setwright.sh` holds its lock until `scenes/<id>/go` exists. */
async function service() {
  const root = mkdtempSync(join(tmpdir(), 'aether-room-'));
  dirs.push(root);
  writeFileSync(join(root, 'setwright.sh'), `#!/usr/bin/env bash
case "$1" in --publish) echo "push=\${NO_PUSH:-yes}"; [ "$2" = tea ]; exit;; esac
run="$(dirname "$0")/scenes/$1"; exec 7> "$run/.lock"; flock -n 7 || exit 4
echo "made: $2 photo=\${SCENE_PHOTO:+$(wc -c < "$SCENE_PHOTO")}"
until [ -e "$run/go" ]; do sleep 0.05; done
mkdir -p "$run/web"; touch "$run/web/.done"
`);
  chmodSync(join(root, 'setwright.sh'), 0o755);
  const svc = new BlenderService({ dataDir: join(root, 'data'), ttlMs: 0, detect: () => ({ blender: '/x/blender', addon: null, uvx: null }), probeSocket: async () => false, setwrightRoot: root });
  await svc.setEnabled(true);
  const run = async (request: unknown, confirm = true) => {
    const plan = await svc.plan(BlenderPlanRequestSchema.parse(request));
    const out = await svc.run(plan.planId, confirm);
    return { plan, result: out.kind === 'json' ? out.result : null };
  };
  return { root, svc, run };
}
const until = async (ok: () => boolean): Promise<void> => {
  for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setTimeout(r, 50));
  expect(ok()).toBe(true);
};

describe('photoreal places', () => {
  it('starts a room in the background from a description and a picture, and tells how far it is', async () => {
    const { root, run } = await service();
    const dir = join(root, 'scenes', 'tea');
    const create = { action: 'photoreal_create', input: { id: 'tea', description: "a tea room; it's dusk", photo: 'data:image/png;base64,AAAA' } };
    await expect(run(create, false)).rejects.toMatchObject({ code: 'confirmation_required' });
    expect(existsSync(dir)).toBe(false);
    const { plan, result } = await run(create);
    expect(plan.code).toContain(`tea 'a tea room; it'\\''s dusk'`);
    expect(result?.text).toContain('in the background');
    await until(() => existsSync(join(dir, 'scene.log')) && readFileSync(join(dir, 'scene.log'), 'utf8').includes('photo=3'));
    await expect(run(create)).rejects.toMatchObject({ code: 'busy' });
    writeFileSync(join(dir, 'photo.png'), 'png');
    mkdirSync(join(dir, 'finish'));
    writeFileSync(join(dir, 'finish', 'review_1.json'), JSON.stringify({ pass: false, objects: [{ name: 'Kettle', problem: 'no spout seam' }] }));
    const seen = (await run({ action: 'photoreal_review', input: {} }, false)).result;
    expect(seen?.text).toContain('Scene "tea": being made');
    expect(seen?.text).toContain('Kettle: no spout seam');
    expect(seen?.image).toMatch(/^data:image\/png;base64,/);
    writeFileSync(join(dir, 'go'), '');
    await until(() => existsSync(join(dir, 'web', '.done')));
    await new Promise((r) => setTimeout(r, 200));
    expect((await run({ action: 'photoreal_review', input: { id: 'tea' } }, false)).result?.text).toContain('finished');
    expect((await run({ action: 'photoreal_open', input: { id: 'tea' } })).result?.text).toContain('not published');
    expect(readFileSync(join(dir, 'scene.log'), 'utf8')).toContain('push=1');
  });

  it('refuses rooms it does not know, bad ids, and work without Setwright', async () => {
    const { root, svc, run } = await service();
    await expect(run({ action: 'photoreal_refine', input: { id: 'nowhere', notes: 'x' } })).rejects.toMatchObject({ code: 'not_found' });
    expect(BlenderPlanRequestSchema.safeParse({ action: 'photoreal_create', input: { id: '../x', description: 'x' } }).success).toBe(false);
    rmSync(join(root, 'setwright.sh'));
    await expect(svc.plan({ action: 'photoreal_review', input: {} })).rejects.toMatchObject({ code: 'blender_unavailable' });
  });
});
