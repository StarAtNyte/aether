import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BlenderPlanRequestSchema } from '@aether/agent/blender';
import { BlenderService } from '../src/index';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A service over a Setwright whose `setwright.py` works until `scenes/<id>/go` exists. */
async function service() {
  const root = mkdtempSync(join(tmpdir(), 'aether-room-'));
  dirs.push(root);
  writeFileSync(join(root, 'setwright.py'), `import os, sys, time
args = sys.argv[1:]
if args[0] == '--publish':
    print('push=' + str('--no-push' not in args)); sys.exit(args[1] != 'tea')
running = args[0] == '--running'
run = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'scenes', args[running])
if running:
    sys.exit(not (os.path.exists(run + '/busy') and not os.path.exists(run + '/go')))
open(run + '/busy', 'w').close()
print('made:', args[1], 'photo=%d' % os.path.getsize(args[args.index('--photo') + 1]), flush=True)
while not os.path.exists(run + '/go'): time.sleep(.05)
os.makedirs(run + '/web'); open(run + '/web/.done', 'w').close()
`);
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
    expect(readFileSync(join(dir, 'scene.log'), 'utf8')).toContain('push=False');
  });

  it('refuses rooms it does not know, bad ids, and work without Setwright', async () => {
    const { root, svc, run } = await service();
    await expect(run({ action: 'photoreal_refine', input: { id: 'nowhere', notes: 'x' } })).rejects.toMatchObject({ code: 'not_found' });
    expect(BlenderPlanRequestSchema.safeParse({ action: 'photoreal_create', input: { id: '../x', description: 'x' } }).success).toBe(false);
    rmSync(join(root, 'setwright.py'));
    await expect(svc.plan({ action: 'photoreal_review', input: {} })).rejects.toMatchObject({ code: 'blender_unavailable' });
  });
});
