/**
 * Photoreal scenes behind `/api/local/blender/*` (`photoreal_create`, `photoreal_refine`, `photoreal_review`, `photoreal_open`): the Setwright
 * workflow on this computer (`setwright.sh`: Claude Code plans, models and reviews a scene in Blender, Codex draws the pictures
 * it models from, Cycles bakes its light). It takes hours, so a run goes on by itself, also after the server stops, and
 * writes to `scenes/<id>/scene.log`; `photoreal_review` tells how far it is. See `docs/BLENDER-HARNESS.md` ("Scenes").
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, openSync, closeSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BridgeError } from '../errors';

/** Setwright's folder: `SETWRIGHT_ROOT`, else `setwright` beside this checkout. */
export function defaultSetwrightRoot(): string {
  return process.env['SETWRIGHT_ROOT'] ?? resolve(dirname(fileURLToPath(import.meta.url)), '../../../../../setwright');
}

/** One run of `setwright.sh`. */
export interface SceneJob {
  id: string;
  dir: string;
  log: string;
  argv: string[];
  env: Record<string, string>;
  /** The user's own picture of the scene (a data URL), written to `env.SCENE_PHOTO` before the run. */
  photo?: string;
  /** Wait for the end (adding a finished scene to the gallery) instead of leaving it running. */
  wait: boolean;
}

/** The folder and command of a scene. */
export function sceneJob(root: string, id: string, args: string[], opts: { photo?: string; open?: boolean } = {}): SceneJob {
  const dir = join(root, 'scenes', id);
  const env: Record<string, string> = opts.open ? { NO_PUSH: '1' } : opts.photo ? { SCENE_PHOTO: join(dir, 'picture') } : {};
  return { id, dir, log: join(dir, 'scene.log'), argv: [join(root, 'setwright.sh'), ...args], env, wait: opts.open === true, ...(opts.photo ? { photo: opts.photo } : {}) };
}

/** The plan's text: the exact command and what it does. */
export function scenePlanText(job: SceneJob): string {
  const quote = (a: string): string => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, "'\\''")}'`);
  return [
    job.wait
      ? '# Adds the finished scene to the gallery of this checkout. Nothing is committed or pushed:'
      : '# Builds the scene in the background, for hours. It uses the graphics card and your Claude Code or Codex plan,\n# and the agent works unattended, with its file and shell tools allowed and no sandbox:',
    [...Object.entries(job.env).map(([k, v]) => `${k}=${quote(v)}`), ...job.argv.map(quote)].join(' '),
  ].join('\n');
}

/** Is `setwright.sh` at work on this scene? It holds the lock of the scene's folder while it runs. */
export function sceneRunning(dir: string): boolean {
  return existsSync(join(dir, '.lock')) && spawnSync('flock', ['-n', join(dir, '.lock'), 'true']).status === 1;
}

/** Start a scene's run; resolves when it is started, or finished when the job waits. */
export function runSceneProcess(job: SceneJob): Promise<void> {
  mkdirSync(job.dir, { recursive: true });
  if (job.photo) writeFileSync(job.env['SCENE_PHOTO']!, Buffer.from(job.photo.slice(job.photo.indexOf(',') + 1), 'base64'));
  const out = openSync(job.log, 'a');
  return new Promise((done, fail) => {
    const child = spawn('bash', job.argv, { detached: true, stdio: ['ignore', out, out], env: { ...process.env, ...job.env } });
    closeSync(out);
    child.once('error', fail);
    if (job.wait) child.once('exit', (code) => (code === 0 ? done() : fail(new BridgeError('backend_error', `The scene was not added: ${tail(job.log, 6)}`))));
    else child.once('spawn', () => {
      child.unref();
      done();
    });
  });
}

function tail(file: string, lines: number): string {
  return existsSync(file) ? readFileSync(file, 'utf8').trimEnd().split('\n').slice(-lines).join('\n').slice(-3000) : '';
}

/** The scene worked on last, or null. */
export function latestScene(root: string): string | null {
  const dir = join(root, 'scenes');
  if (!existsSync(dir)) return null;
  const scenes = readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => ({ id: d.name, at: statSync(existsSync(join(dir, d.name, 'scene.log')) ? join(dir, d.name, 'scene.log') : join(dir, d.name)).mtimeMs }));
  return scenes.sort((a, b) => b.at - a.at)[0]?.id ?? null;
}

/** How far a scene is: its state, the end of its log, what the last review found, and its newest picture. */
export function sceneProgress(root: string, id: string): { text: string; image?: string } {
  const dir = join(root, 'scenes', id);
  if (!existsSync(dir)) throw new BridgeError('not_found', `No scene "${id}" was made here yet: create it first.`);
  const finish = join(dir, 'finish');
  const webs = readdirSync(dir).filter((n) => /^web(_refined\d+)?$/.test(n));
  const reviews = existsSync(finish) ? readdirSync(finish).flatMap((n) => /^review_(\d+)\.json$/.exec(n)?.[1] ?? []).map(Number) : [];
  const last = Math.max(0, ...reviews);
  const done = webs.some((w) => existsSync(join(dir, w, '.done')));
  const lines = [`Scene "${id}": ${sceneRunning(dir) ? 'being made' : done ? 'finished' : 'stopped before the end (photoreal_create or photoreal_refine with the same id goes on)'}.`, tail(join(dir, 'scene.log'), 8)];
  if (last > 0) {
    const r = JSON.parse(readFileSync(join(finish, `review_${last}.json`), 'utf8')) as { pass?: boolean; objects?: { name?: string; problem?: string }[] };
    lines.push(`Review ${last}: ${r.pass ? 'passed' : `${r.objects?.length ?? 0} objects to repair`}.`, ...(r.objects ?? []).slice(0, 8).map((o) => `- ${o.name}: ${o.problem}`));
  }
  lines.push(`Files: ${dir}`);
  const looks = webs.flatMap((w) => readdirSync(join(dir, w)).filter((n) => /^look_\d+$/.test(n)).flatMap((l) => readdirSync(join(dir, w, l)).filter((n) => n.endsWith('_day.png')).sort().slice(0, 1).map((n) => join(dir, w, l, n))));
  const newest = [join(dir, 'photo.png'), join(finish, 'review.png'), ...looks]
    .filter((p) => existsSync(p) && statSync(p).size < 16 * 1024 * 1024)
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
  return { text: lines.filter(Boolean).join('\n').slice(0, 20_000), ...(newest ? { image: `data:image/png;base64,${readFileSync(newest).toString('base64')}` } : {}) };
}
