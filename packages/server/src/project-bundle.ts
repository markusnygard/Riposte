/**
 * Riposte project bundles — the portable, editable interchange format.
 *
 * Two kinds (JSON content, custom extensions so email filters don't block them):
 *   `.set` — the whole set/project: set.json + all scenes/components + presets +
 *            the entire assets/ tree (base64). Save Set As / Open Set.
 *   `.rip` — one scene/template: the SceneDoc + transitively embedded components +
 *            only the presets/assets/fonts/scripts it references. Save Scene As /
 *            Import Scene (into the currently open set).
 *
 * Everything is relative-path and self-contained; nothing absolute, so a bundle
 * can be emailed and reopened on any machine.
 */

import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, posix } from 'node:path';
import type { SceneDoc, SetDoc } from '@riposte/shared';
import { AssetPool } from '@riposte/importer';

// ---- shared validation -----------------------------------------------------

const SET_NAME_RE = /^[\w .()-]+$/;
const SCENE_FILE_RE = /^scenes\/[\w .()-]+\.json$/;
const ASSET_FILE_RE = /^assets\/[\w .()\/-]+$/;
const PRESET_FILE_RE = /^(outros|intros)\/[\w .()-]+\.json$/;

function sanitizeSetName(name: string): string {
  const n = String(name ?? '').trim();
  if (!n || !SET_NAME_RE.test(n)) throw Object.assign(new Error(`bad set name: "${name}"`), { status: 400 });
  return n;
}

function sanitizeSceneFile(file: string): string {
  if (!SCENE_FILE_RE.test(file)) throw Object.assign(new Error(`bad scene file: "${file}"`), { status: 400 });
  return file;
}

function sanitizeAssetFile(file: string): string {
  if (!ASSET_FILE_RE.test(file)) throw Object.assign(new Error(`bad asset file: "${file}"`), { status: 400 });
  return file;
}

function sanitizePresetFile(file: string): string {
  if (!PRESET_FILE_RE.test(file)) throw Object.assign(new Error(`bad preset file: "${file}"`), { status: 400 });
  return file;
}

// ---- scene graph helpers ---------------------------------------------------

type SceneElement = SceneDoc['composition']['layers'][number]['element'] & {
  compositionId?: string;
  asset?: string;
  placeholder?: string;
  frames?: string[];
};

/** Collect image/imageSequence/imageLoader asset paths from a doc + its components. */
export function collectAssets(doc: SceneDoc, components: Record<string, SceneDoc | undefined>, out: Set<string>, depth = 0): void {
  if (depth >= 4) return;
  const fromEl = (el: SceneElement): void => {
    if (el.type === 'image' && el.asset) out.add(el.asset);
    if (el.type === 'imageSequence') for (const f of el.frames) out.add(f);
    if (el.type === 'imageLoader' && el.placeholder) out.add(el.placeholder);
    if (el.type === 'composition' && el.compositionId) {
      const sub = components[el.compositionId];
      if (sub) collectAssets(sub, components, out, depth + 1);
    }
  };
  for (const layer of doc.composition.layers) {
    if (layer.isGuide) continue;
    fromEl(layer.element as SceneElement);
    for (const m of layer.masks ?? []) fromEl(m as SceneElement);
  }
}

/** Collect transitively embedded component file names from a doc. */
export function collectComponents(doc: SceneDoc, components: Record<string, SceneDoc | undefined>, out: Set<string>, depth = 0): void {
  if (depth >= 4) return;
  for (const layer of doc.composition.layers) {
    const el = layer.element as SceneElement;
    if (el.type !== 'composition' || !el.compositionId) continue;
    if (!out.has(el.compositionId)) {
      out.add(el.compositionId);
      const sub = components[el.compositionId];
      if (sub) collectComponents(sub, components, out, depth + 1);
    }
  }
}

/** Rewrite element asset refs via a path map (bundle path → canonical set path). */
export function rewriteAssetRefs(doc: SceneDoc, components: Record<string, SceneDoc | undefined>, pathMap: Map<string, string>, depth = 0): void {
  if (depth >= 4) return;
  for (const layer of doc.composition.layers) {
    const el = layer.element as SceneElement;
    if (el.type === 'image' && el.asset) el.asset = pathMap.get(el.asset) ?? el.asset;
    if (el.type === 'imageSequence' && el.frames) {
      el.frames = el.frames.map((f) => pathMap.get(f) ?? f);
    }
    if (el.type === 'imageLoader' && el.placeholder) el.placeholder = pathMap.get(el.placeholder) ?? el.placeholder;
    if (el.type === 'composition' && el.compositionId) {
      const sub = components[el.compositionId];
      if (sub) rewriteAssetRefs(sub, components, pathMap, depth + 1);
    }
  }
}

// ---- .set bundle (whole project) ------------------------------------------

export interface SetBundle {
  format: 'riposte-set';
  version: 1;
  name: string;
  created: string;
  set: SetDoc;
  scenes: Record<string, SceneDoc>;
  presets: Record<string, unknown>;
  files: Record<string, string>;
}

/** Build a `.set` bundle from a set folder on disk. */
export async function buildSetBundle(setDir: string): Promise<SetBundle> {
  const set = JSON.parse(await readFile(join(setDir, 'set.json'), 'utf8')) as SetDoc;
  const scenes: Record<string, SceneDoc> = {};
  for (const file of [...(set.scenes ?? []), ...(set.components ?? [])]) {
    if (!SCENE_FILE_RE.test(file)) continue;
    try {
      scenes[file] = JSON.parse(await readFile(join(setDir, file), 'utf8')) as SceneDoc;
    } catch {
      /* unreadable scene — skip */
    }
  }
  const presets: Record<string, unknown> = {};
  for (const folder of ['intros', 'outros']) {
    try {
      for (const entry of await readdir(join(setDir, folder), { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
        const file = `${folder}/${entry.name}`;
        try {
          presets[file] = JSON.parse(await readFile(join(setDir, file), 'utf8'));
        } catch {
          /* skip */
        }
      }
    } catch {
      /* no folder */
    }
  }
  const files: Record<string, string> = {};
  const walk = async (rel: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(join(setDir, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const childRel = posix.join(rel, e.name);
      if (e.isDirectory()) await walk(childRel);
      else if (ASSET_FILE_RE.test(childRel)) files[childRel] = (await readFile(join(setDir, childRel))).toString('base64');
    }
  };
  await walk('assets');

  return { format: 'riposte-set', version: 1, name: set.name ?? basename(setDir), created: new Date().toISOString(), set, scenes, presets, files };
}

// ---- .rip bundle (one scene/template) --------------------------------------

export interface SceneBundle {
  format: 'riposte-scene';
  version: 1;
  name: string;
  created: string;
  /** Minimal set context (name + shared fonts). */
  set: { name: string; fonts?: { family: string; file: string }[] };
  scene: SceneDoc;
  components: Record<string, SceneDoc>;
  presets: Record<string, unknown>;
  files: Record<string, string>;
}

/** Build a `.rip` bundle for one scene (its components + referenced assets/fonts/scripts). */
export async function buildSceneBundle(setDir: string, set: SetDoc, sceneFile: string): Promise<SceneBundle> {
  const file = sanitizeSceneFile(sceneFile);
  const scene = JSON.parse(await readFile(join(setDir, file), 'utf8')) as SceneDoc;

  const allComps: Record<string, SceneDoc> = {};
  for (const cf of set.components ?? []) {
    if (!SCENE_FILE_RE.test(cf)) continue;
    try {
      allComps[cf] = JSON.parse(await readFile(join(setDir, cf), 'utf8')) as SceneDoc;
    } catch {
      /* skip */
    }
  }
  const compFiles = new Set<string>();
  collectComponents(scene, allComps, compFiles);
  const components: Record<string, SceneDoc> = {};
  for (const cf of compFiles) components[cf] = allComps[cf]!;

  // referenced presets (outro/intro by name) across scene + components
  const presets: Record<string, unknown> = {};
  const presetNames = new Set<string>();
  const notePreset = (d: SceneDoc): void => {
    if (d.outro) presetNames.add(`outros/${d.outro}.json`);
    if (d.intro) presetNames.add(`intros/${d.intro}.json`);
  };
  notePreset(scene);
  for (const c of Object.values(components)) notePreset(c);
  for (const p of presetNames) {
    try {
      presets[p] = JSON.parse(await readFile(join(setDir, p), 'utf8'));
    } catch {
      /* missing preset — skip */
    }
  }

  // referenced asset files
  const assetPaths = new Set<string>();
  collectAssets(scene, components, assetPaths);
  for (const f of set.fonts ?? []) assetPaths.add(f.file);
  const files: Record<string, string> = {};
  for (const a of assetPaths) {
    if (!ASSET_FILE_RE.test(a)) continue;
    try {
      files[a] = (await readFile(join(setDir, a))).toString('base64');
    } catch {
      /* missing asset — skip */
    }
  }

  return {
    format: 'riposte-scene',
    version: 1,
    name: scene.name ?? basename(file, '.json'),
    created: new Date().toISOString(),
    set: { name: set.name ?? basename(setDir), fonts: set.fonts },
    scene,
    components,
    presets,
    files,
  };
}

// ---- parsing / validation ---------------------------------------------------

export function parseBundle(json: string | unknown): SetBundle | SceneBundle {
  const b = typeof json === 'string' ? (JSON.parse(json) as Record<string, unknown>) : (json as Record<string, unknown>);
  if (b?.['format'] === 'riposte-set' && b['version'] === 1) return b as unknown as SetBundle;
  if (b?.['format'] === 'riposte-scene' && b['version'] === 1) return b as unknown as SceneBundle;
  throw Object.assign(new Error('not a Riposte .set / .rip bundle'), { status: 400 });
}

// ---- import: .set into projects/ -------------------------------------------

/**
 * Write a `.set` bundle into `projects/<name>/`. If the target already exists and
 * `overwrite` is false, throws a 409 (the editor offers overwrite / new name).
 */
export async function importSetBundle(bundle: SetBundle, projectsDir: string, targetName?: string, overwrite = false): Promise<{ name: string }> {
  const name = sanitizeSetName(targetName ?? bundle.name);
  const dir = join(projectsDir, name);
  if (await fileExists(join(dir, 'set.json'))) {
    if (!overwrite) throw Object.assign(new Error(`set "${name}" already exists`), { status: 409 });
    await rm(dir, { recursive: true, force: true });
  }

  // validate every path up front before writing anything
  for (const f of Object.keys(bundle.scenes)) sanitizeSceneFile(f);
  for (const f of Object.keys(bundle.presets)) sanitizePresetFile(f);
  for (const f of Object.keys(bundle.files)) sanitizeAssetFile(f);

  await mkdir(join(dir, 'assets'), { recursive: true });
  await mkdir(join(dir, 'scenes'), { recursive: true });
  await writeFile(join(dir, 'set.json'), JSON.stringify({ ...bundle.set, name }, null, 2) + '\n', 'utf8');
  for (const [f, doc] of Object.entries(bundle.scenes)) {
    await mkdir(join(dir, dirname(f)), { recursive: true });
    await writeFile(join(dir, f), JSON.stringify(doc, null, 2) + '\n', 'utf8');
  }
  for (const [f, doc] of Object.entries(bundle.presets)) {
    await mkdir(join(dir, dirname(f)), { recursive: true });
    await writeFile(join(dir, f), JSON.stringify(doc, null, 2) + '\n', 'utf8');
  }
  for (const [f, b64] of Object.entries(bundle.files)) {
    await mkdir(join(dir, dirname(f)), { recursive: true });
    await writeFile(join(dir, f), Buffer.from(b64, 'base64'));
  }
  return { name };
}

// ---- import: .rip into an existing set --------------------------------------

/**
 * Merge a `.rip` scene bundle into an existing set: store assets via the
 * content-hash AssetPool, write the scene + components, merge fonts/scripts,
 * register everything in set.json. Component name collisions are content-deduped
 * or `-2`-suffixed with compositionId refs rewritten (same rule as OGraf import).
 */
export async function importSceneBundle(
  setDir: string,
  bundle: SceneBundle,
  overwrite = false,
): Promise<{ sceneFile: string }> {
  const setPath = join(setDir, 'set.json');
  const set = JSON.parse(await readFile(setPath, 'utf8')) as SetDoc;

  // asset storage + reference rewrite (bundle path → canonical set path)
  const pool = await AssetPool.open(setDir);
  const pathMap = new Map<string, string>();
  for (const [f, b64] of Object.entries(bundle.files)) {
    const clean = sanitizeAssetFile(f);
    const subdir = dirname(clean).replace(/^assets\/?/, '');
    const rel = await pool.store(Buffer.from(b64, 'base64'), basename(clean), subdir === '.' ? '' : subdir);
    pathMap.set(f, rel);
  }
  rewriteAssetRefs(bundle.scene, bundle.components, pathMap);
  for (const c of Object.values(bundle.components)) rewriteAssetRefs(c, bundle.components, pathMap);

  // component name collisions across imports: identical content overwrites in
  // place; different content gets a -2/-3 suffix and every compositionId ref is
  // rewritten.
  const taken = new Set<string>([...set.scenes, ...(set.components ?? [])]);
  const renamed = new Map<string, string>();
  const compFiles: string[] = [];
  for (const [file, doc] of Object.entries(bundle.components)) {
    const clean = sanitizeSceneFile(file);
    let out = clean;
    if (taken.has(out)) {
      const existing = await readFile(join(setDir, out), 'utf8').catch(() => null);
      if (existing !== JSON.stringify(doc, null, 2) + '\n') {
        const stem = out.replace(/\.json$/, '');
        let n = 2;
        while (taken.has(`${stem}-${n}.json`)) n++;
        out = `${stem}-${n}.json`;
        doc.name = basename(out, '.json');
        renamed.set(clean, out);
      }
    }
    taken.add(out);
    compFiles.push(out);
  }
  if (renamed.size > 0) {
    const rewriteComps = (d: SceneDoc): void => {
      for (const layer of d.composition.layers) {
        const el = layer.element as SceneElement;
        if (el.type === 'composition' && el.compositionId) {
          el.compositionId = renamed.get(el.compositionId) ?? el.compositionId;
        }
      }
    };
    rewriteComps(bundle.scene);
    for (const c of Object.values(bundle.components)) rewriteComps(c);
  }

  // scene file name — collision without overwrite → 409 (editor offers overwrite
  // / new name); with overwrite the existing scene is replaced in place. This is
  // what makes the "client edits the .rip and sends it back" round-trip update
  // the original scene instead of spawning a duplicate.
  const sceneName = bundle.scene.name || bundle.name || 'Imported Scene';
  const sceneBase = sceneName.replace(/[^\w .()-]/g, '_');
  const sceneFile = `scenes/${sceneBase}.json`;
  if (set.scenes.includes(sceneFile) && !overwrite) {
    throw Object.assign(new Error(`scene "${sceneBase}" already exists in this set`), { status: 409 });
  }

  await mkdir(join(setDir, 'scenes'), { recursive: true });
  await writeFile(join(setDir, sceneFile), JSON.stringify(bundle.scene, null, 2) + '\n', 'utf8');
  for (const cf of compFiles) {
    const srcFile = Object.keys(bundle.components).find((k) => (renamed.get(k) ?? k) === cf);
    const doc = srcFile ? bundle.components[srcFile]! : Object.values(bundle.components)[0]!;
    await writeFile(join(setDir, cf), JSON.stringify(doc, null, 2) + '\n', 'utf8');
  }

  // register in set.json
  if (!set.scenes.includes(sceneFile)) set.scenes.push(sceneFile);
  set.components ??= [];
  for (const cf of compFiles) {
    if (!set.components.includes(cf)) set.components.push(cf);
  }
  const haveFonts = new Set((set.fonts ?? []).map((f) => f.family));
  for (const f of bundle.set.fonts ?? []) {
    if (!haveFonts.has(f.family)) {
      set.fonts = [...(set.fonts ?? []), f];
      haveFonts.add(f.family);
    }
  }
  await writeFile(setPath, JSON.stringify(set, null, 2) + '\n', 'utf8');

  return { sceneFile };
}

// ---- helpers ----------------------------------------------------------------

async function fileExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}
