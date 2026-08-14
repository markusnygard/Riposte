# PR Plan — Riposte fork → upstream (rschurade/Riposte)

**Status: NO pull requests raised yet.** Every feature ships as its **own** PR. Before any PR:
run a fresh-install test of that PR's branch on a separate machine against our own fork.

Unmerged work today = 5 commits on `master` (`origin/master..master`) + an uncommitted
working tree (render-mode OGraf importer v2). All of it is split below into individual PRs.

---

## Feedback from upstream review (rschurade) — must be satisfied by every PR

> "I suspect this runs fine in your working tree — packages/importer/src/import-ograf.ts is
> presumably still sitting there untracked, so your server resolves the import normally. It
> isn't on the pushed branch, though … so a clean checkout fails at module-link time before
> anything runs. package-lock.json is a useful tell here: it still declares a
> riposte-import-ograf bin, which npm install only writes when the bin exists in
> packages/importer/package.json. This also clumps a few different things together which
> would be better split into their own pull requests."

Three lessons, each with a rule for PRs here:

1. **No untracked files referenced by tracked files.** A PR branch must be fully
   self-contained — every `import`/`export`/bin target must exist in the committed tree.
   `git grep -l "import-ograf-render\|ograf-build\|ograf-extract"` is currently only docs +
   `cli-ograf.ts` + `index.ts`, but those two tracked files import the **untracked**
   `import-ograf-render.ts` (transitively `ograf-build.ts`/`ograf-extract.ts`), and
   `server/src/index.ts` imports `importOgrafRender` through `@riposte/importer`. A clean
   checkout breaks. → **Before any fork push / fresh-install test, the render-mode files must
   be committed on `master`** (or the tracked references reverted). See PR 12.
2. **package-lock.json must match the branch's package.json.** Commit `8d8a4d9` added a
   `riposte-import-ograf` bin entry to the root `package-lock.json` that the same commit's
   `packages/importer/package.json` does not declare (and `src/cli-ograf.ts` did not exist on
   that branch). `npm install`/`npm ci` on a clean checkout fails. → Regenerate
   `package-lock.json` at the end of each PR branch so lock ↔ manifest agree; never hand-edit.
3. **One feature per PR.** `a71822d` and `8d8a4d9` each bundle export + editor + runtime +
   importer + docs. Those bundles are split below.

---

## Pre-PR fresh-install test checklist (for each PR branch)

1. Cut the branch from current upstream `master` (not from our fork's old state).
2. `git clone` our fork on a **different machine** (clean npm cache), `npm ci` — must not error
   on lock/manifest mismatch or missing bin targets.
3. `npm run check` and `npm test` pass.
4. `npm run server` + `npm run dev` boot; the feature is exercised once end-to-end.
5. Export the demo set in the PR's export mode and open the result in CasparCG's CEF / a browser.
6. Only then open the PR against `rschurade/Riposte:master`.

---

## The PRs

### PR 1 — Runtime: autoSize text anchors box edge to `textAlign`/`verticalAlign`
- **What:** For auto-sized text, the transform origin follows alignment — left-aligned text
  pins its left edge at `x` (was center-anchored), top/bottom align the box edge on `y`.
- **Files:** `packages/runtime/src/dom.ts`
- **Source commits:** `cea4eda` (runtime half)
- **Why it matters:** Loopic/OGraf import fidelity — left-aligned name fields land at their
  authored x.
- **Verify:** a left-aligned autoSize text layer holds its left edge during update().

### PR 2 — Editor: text Inspector — 4-corner `borderRadius` inputs
- **What:** Per-corner border-radius editing for text elements, under Padding.
- **Files:** `packages/editor/src/lib/Inspector.svelte`
- **Source commits:** `cea4eda` (editor half)

### PR 3 — Editor: text Inspector — Auto size checkbox
- **What:** Toggle that auto-sizes a text box to its content (disables width/height).
- **Files:** `packages/editor/src/lib/Inspector.svelte`
- **Source commits:** `c135c91`
- **Note:** PRs 2 & 3 touch the same file — raise sequentially, or combine as one "text
  Inspector" PR if preferred. Do NOT ship them as part of any other feature.

### PR 4 — Runtime: lifecycle additions used by the export bridges
- **What:** `Runtime.stop({ skipAnimation })` instant-hide option; `onPaused(cb)` /
  `onEnded(cb)` lifecycle listeners (fired on pause-marker parking and every hide path).
- **Files:** `packages/runtime/src/runtime.ts`
- **Source commits:** `8d8a4d9` (runtime half)
- **Depends on:** nothing. **Required by:** PR 5 (SPX) and PR 6 (OGraf) bridges.
- **Verify:** `npm test` runtime suite (player + lifecycle cases).

### PR 5 — SPX export: spec-compliant template definition
- **What:** `dataformat: "json"`, `steps` as a string, `spxData` bridge that flushes into
  `riposte.update()` on play/next, `out` field from pause/outro markers, text/image/visibility
  DataField generation. No hidden divs or `spx_interface.js` bridge.
- **Files:** `packages/exporter/src/spx-def.ts`, `packages/exporter/src/index.ts` (`spxShell`),
  `packages/exporter/test/spx-template.mjs`
- **Source commits:** `a71822d`, `8d8a4d9`
- **⚠** Regenerate `package-lock.json` on this branch so it agrees with the branch's
  `package.json` (do not carry the importer bin drift from `8d8a4d9`).

### PR 6 — OGraf export: EBU manifest + `graphic.mjs` bridge
- **What:** Per-scene `<name>.ograf.json` manifest (schema from data keys, customActions from
  `useOnInvoke`, stepCount from pause markers, actionDurations from frames) + a custom-element
  bridge that maps `load/playAction/stopAction/updateAction/customAction/dispose` onto the
  runtime, resolving promises on real `onPaused`/`onEnded`.
- **Files:** `packages/exporter/src/ograf-export.ts`,
  `packages/exporter/test/ograf-lifecycle.mjs`
- **Source commits:** `a71822d`, `8d8a4d9`
- **Depends on:** PR 4. **⚠** Same package-lock caveat as PR 5.
- **Verify:** `node --experimental-strip-types packages/exporter/test/ograf-lifecycle.mjs` on a
  live export.

### PR 7 — Export dialog: choose mode + target directory
- **What:** Export button opens a dialog (read-only mode display, target-dir text input
  persisted in `localStorage` as `riposte.exportDir`); server `POST /api/export` accepts
  `outDir`.
- **Files:** `packages/editor/src/lib/ExportDialog.svelte`, `packages/server/src/index.ts`
- **Source commits:** `a71822d`, `8d8a4d9`

### PR 8 — Loopic import fixes
- **What:** The `.loo`-path fixes bundled into `a71822d` (asset handling, convert/scene
  mapping). Exact file set to confirm when splitting.
- **Files:** `packages/importer/src/assets.ts`, `convert.ts`, `import-loo.ts`, `loo-format.ts`
- **Source commits:** `a71822d`
- **Note:** Split out the *OGraf* importer changes; this PR is Loopic-only.

### PR 9 — Editor: Set Options dialog + sidebar set interactions
- **What:** Clicking a set in the sidebar opens Set Options (export mode, image format/webp);
  related `state.svelte.ts`/`App.svelte`/`Sidebar.svelte` changes.
- **Files:** `packages/editor/src/lib/SetOptions.svelte`, `state.svelte.ts`, `App.svelte`,
  `Sidebar.svelte`
- **Source commits:** `a71822d`
- **Note:** If the export-mode dropdown reactivity fix lives here, keep it in this PR.

### PR 10 — Editor: OGraf import dialog + "+ OGraf" sidebar button
- **Status:** **REMOVED** — OGraf import shelved entirely (2026-08-14). `OgrafImportDialog.svelte`
  and the button are deleted; no import direction (OGraf/HTML/SPX) has a real content source.

### PR 11 — OGraf importer v1: regex parser
- **Status:** **REMOVED** — `import-ograf.ts`, `cli-ograf.ts`, `ograf-render.ts`,
  `docs/ograf-import.md`, the `riposte-import-ograf` bin, and the server `apiImportOgraf`
  endpoint are all deleted. The set-level `scripts` (GSAP) feature was also reverted.

### PR 12 — OGraf importer v2: render-first importer
- **Status:** **REMOVED** — `import-ograf-render.ts`, `ograf-build.ts`, `ograf-extract.ts`,
  `ograf-build.test.ts`, the Inspector gradient chip, and the server mode param are gone.
  This also resolves rschurade's clean-checkout breakage (no tracked file references missing
  modules anymore).

### PR 13 — Portable project bundles (.set / .rip): Save Set/Scene As + Open Set/Import Scene
- **What:** Riposte's editable projects become portable single-file bundles. `.set` = whole
  project (set.json + scenes/components + presets + entire assets/ tree, base64); `.rip` = one
  scene (SceneDoc + embedded components + referenced presets/assets/fonts). Custom extensions
  dodge email filters. **Save Set As** (🖫 on a set row) / **Open Set** (Sets header) /
  **Save Scene As** (🖫 on a scene row) / **Import Scene** (`+ scene`, Scenes header). Name
  collisions → 409 → the editor asks overwrite / new name (the client-round-trip update path).
- **Files:** `packages/server/src/project-bundle.ts` (new),
  `packages/server/src/index.ts` (`export-set`/`export-scene`/`import-set`/`import-scene`),
  `packages/editor/src/lib/Sidebar.svelte` (buttons + conflict dialog),
  `packages/editor/src/lib/state.svelte.ts` (save/open methods + pending-conflict state),
  `tools/project-bundle-test.mjs` (round-trip test)
- **Verify:** `node --experimental-strip-types tools/project-bundle-test.mjs` (18 assertions:
  build, import, 409-on-collision, overwrite, fresh-set import).

---

## Actual PR branches (2026-08-14)

Pushed to `markusnygard/Riposte` (fork), all based on `origin/master` (upstream).
Open each against `rschurade/Riposte:master`. No `gh` CLI available, so create them
via these compare links (one click → New pull request):

| PR | Branch | Diff vs upstream |
|---|---|---|
| 1. Runtime autoSize text anchor | `pr/runtime-text-anchor` | https://github.com/rschurade/Riposte/compare/master...markusnygard:pr/runtime-text-anchor |
| 2. Text Inspector: border-radius + auto-size | `pr/editor-text-inspector` | https://github.com/rschurade/Riposte/compare/master...markusnygard:pr/editor-text-inspector |
| 3. Runtime: size-bind to longest text | `pr/runtime-sizebind-longest` | https://github.com/rschurade/Riposte/compare/master...markusnygard:pr/runtime-sizebind-longest |
| 4. Runtime: lifecycle listeners + stop(skipAnimation) | `pr/runtime-lifecycle` | https://github.com/rschurade/Riposte/compare/master...markusnygard:pr/runtime-lifecycle |
| 5. SPX + OGraf export modes + export dialog | `pr/export-spx-ograf` | https://github.com/rschurade/Riposte/compare/master...markusnygard:pr/export-spx-ograf |
| 6. Editor: set management (duplicate/delete + reference guides) | `pr/editor-set-management` | https://github.com/rschurade/Riposte/compare/master...markusnygard:pr/editor-set-management |
| 7. Importer: Loopic .loo fixes | `pr/importer-loopic-fixes` | https://github.com/rschurade/Riposte/compare/master...markusnygard:pr/importer-loopic-fixes |
| 8. Portable project bundles (.set/.rip) | `pr/project-bundles` | https://github.com/rschurade/Riposte/compare/master...markusnygard:pr/project-bundles |

**Merge order matters:** PR 4 (runtime lifecycle) must merge before PR 5 — the
OGraf bridge calls `onPaused`/`onEnded`/`stop({skipAnimation})`. PR 5 is branched
off `pr/runtime-lifecycle`, so its diff against upstream currently includes
`runtime.ts`; once PR 4 merges, that file drops out of PR 5's diff automatically.

Each branch typechecks/builds on its own; the round-trip test
(`tools/project-bundle-test.mjs`, 18 assertions) passes on `pr/project-bundles`.

---

## Packaging / hygiene notes

- `COMMITS.md` (added in `a71822d`, 148 lines) — local notes file; decide whether it ships
  upstream at all (probably not).
- The old pushed branch `fork/export-spec-compliance` stays as-is for reference; the granular
  PRs above supersede it. Cut each new branch from current upstream `master`.
- Every PR must pass: `npm run check`, `npm test`, and the fresh-install checklist above.
