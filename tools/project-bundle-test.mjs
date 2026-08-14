/**
 * Round-trip test for .set / .rip bundles (server-side functions, no HTTP).
 * Usage: node --experimental-strip-types tools/project-bundle-test.mjs
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSceneBundle, buildSetBundle, importSceneBundle, importSetBundle } from '../packages/server/src/project-bundle.ts';

const DEMO = join(import.meta.dirname, '..', 'examples', 'demo');
const SCENE = 'scenes/GreenBar.json';

let pass = 0;
let fail = 0;
const ok = (cond, label) => { cond ? pass++ : (fail++, console.error(`  ✗ ${label}`)); if (cond) console.log(`  ✓ ${label}`); };

// --- .set build -------------------------------------------------------------
console.log('buildSetBundle(examples/demo):');
const setB = await buildSetBundle(DEMO);
ok(setB.format === 'riposte-set', 'format');
ok(setB.scenes['scenes/GreenBar.json'] != null, 'scene present');
ok(setB.scenes['scenes/Component.json'] != null, 'component present');
ok(Object.keys(setB.files).length === 4, `assets bundled (${Object.keys(setB.files).length})`);

// --- .rip build -------------------------------------------------------------
console.log('buildSceneBundle(examples/demo, GreenBar):');
const setDoc = JSON.parse(await readFile(join(DEMO, 'set.json'), 'utf8'));
const scB = await buildSceneBundle(DEMO, setDoc, SCENE);
ok(scB.format === 'riposte-scene', 'format');
ok(scB.scene.composition.layers.length > 0, 'scene has layers');
ok(scB.name === 'GreenBar', `name = "${scB.name}"`);

// --- .set import round-trip --------------------------------------------------
console.log('importSetBundle → temp projects dir:');
const tmp = await mkdtemp(join(tmpdir(), 'riposte-bundle-'));
try {
  const projectsDir = join(tmp, 'projects');
  const { name } = await importSetBundle(setB, projectsDir);
  ok(name === setB.name, `imported set "${name}"`);
  const back = await buildSetBundle(join(projectsDir, name));
  ok(back.scenes['scenes/GreenBar.json'] != null, 'rebuilt from import has scene');
  ok(back.files['assets/riposte.js'] !== undefined || Object.keys(back.files).length > 0, 'assets survived');

  // conflict detection
  let conflicted = false;
  try { await importSetBundle(setB, projectsDir); } catch (e) { conflicted = e.status === 409; }
  ok(conflicted, 'second import without overwrite → 409');

  // overwrite
  const again = await importSetBundle(setB, projectsDir, undefined, true);
  ok(again.name === name, 'overwrite import ok');

  // --- .rip import into the imported set -------------------------------------
  console.log('importSceneBundle → the imported set (name already exists):');
  const targetDir = join(projectsDir, name);
  let sceneConflict = false;
  try { await importSceneBundle(targetDir, scB, false); } catch (e) { sceneConflict = e.status === 409; }
  ok(sceneConflict, 'scene already exists → 409 (offers overwrite / new name)');

  // overwrite replaces the existing scene in place
  const { sceneFile } = await importSceneBundle(targetDir, scB, true);
  ok(sceneFile === 'scenes/GreenBar.json', `overwrite → "${sceneFile}"`);
  const setAfter = JSON.parse(await readFile(join(targetDir, 'set.json'), 'utf8'));
  ok(setAfter.scenes.includes(sceneFile), 'scene registered in set.json');
  ok(await readFile(join(targetDir, sceneFile), 'utf8'), 'scene written to disk');

  // clean import into an EMPTY set lands at its own name
  console.log('importSceneBundle → an empty set:');
  const emptyDir = join(tmp, 'empty');
  await mkdir(join(emptyDir, 'scenes'), { recursive: true });
  await writeFile(join(emptyDir, 'set.json'), JSON.stringify({ formatVersion: 1, name: 'empty', scenes: [], components: [], fonts: [] }, null, 2) + '\n', 'utf8');
  const { sceneFile: fFile } = await importSceneBundle(emptyDir, scB, false);
  ok(fFile === 'scenes/GreenBar.json', `fresh import → "${fFile}"`);
  const fSet = JSON.parse(await readFile(join(emptyDir, 'set.json'), 'utf8'));
  ok(fSet.scenes.includes(fFile), 'registered in empty set');
} finally {
  await rm(tmp, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
