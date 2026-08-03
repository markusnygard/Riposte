/**
 * OGraf graphic import — parses an OGraf graphic folder into a Riposte scene.
 *
 * OGraf graphics are imperative ES modules — extracting a declarative
 * representation is inherently lossy. This module uses moderate regex-based
 * analysis of graphic.mjs to recover basic structure: DOM elements, inline
 * styles, text content, GSAP tweens, and image references.
 *
 * Manifest metadata (name, schema keys, custom actions) is fully recovered.
 * Unparseable constructs are reported as warnings.
 */

import { copyFile, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, relative } from 'node:path';
import { createHash } from 'node:crypto';
import type { Layer, SceneDoc, SceneElement, SetDoc } from '@riposte/shared';
import { AssetPool } from './assets.ts';

// ---- types -------------------------------------------------------------------

export interface OgrafImportResult {
  scene: string;
  sceneFile: string;
  warnings: string[];
  assetReport: { written: string[]; deduplicated: string[] };
}

interface ParsedElement {
  id: string;
  tag: string;
  varname?: string;
  className?: string;
  content?: string;
  children: ParsedElement[];
  parentId?: string;
  style: Record<string, string>;
  fontFamily?: string;
  assetSrc?: string;
  keyframes: KeyframeHint[];
}

interface KeyframeHint {
  property: string;
  from?: number | string;
  to?: number | string;
  duration?: number; // seconds
  delay?: number; // seconds
}

interface ParsedGraphic {
  elements: ParsedElement[];
  warnings: string[];
  hostFontFamily?: string;
}

/** Extract CSS rules from a STYLE_TEXT constant or <style> tag content.
 *  Applies matching properties to parsed elements by class name.
 *  Returns the :host font-family for use as default on text elements. */
function extractCssStyles(
  source: string,
  elementByVar: Map<string, ParsedElement>,
  elements: ParsedElement[],
): string {
  // Find CSS content: either a const like STYLE_TEXT = `...` or style.textContent = "..."
  let css = '';
  // Pattern: style.textContent = STYLE_TEXT (the constant is already resolved)
  // Or: const STYLE_TEXT = `...` (template literal)
  const tplRe = /const\s+STYLE_TEXT\s*=\s*\x60([\s\S]*?)\x60/g;
  const tplMatch = tplRe.exec(source);
  if (tplMatch) css = tplMatch[1]!;

  // Also try double-quoted: const STYLE_TEXT = "..."
  if (!css) {
    const strRe = /const\s+STYLE_TEXT\s*=\s*"([\s\S]*?)"/;
    const strMatch = strRe.exec(source);
    if (strMatch) css = strMatch[1]!;
  }

  // Also try style.textContent = STYLE_TEXT (or any const name)
  if (!css) {
    const scRe = /style\.textContent\s*=\s*(\w+)/;
    const scMatch = scRe.exec(source);
    if (scMatch) {
      const constName = scMatch[1]!;
      const constRe = new RegExp(`const\\s+${constName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*=\\s*\x60([\\s\\S]*?)\x60|"([\\s\\S]*?)"`);
      const cm = constRe.exec(source);
      if (cm) css = cm[1] || cm[2] || '';
    }
  }

  // Also try <style> tag content
  if (!css) {
    const styleRe = /<style[^>]*>([\s\S]*?)<\/style>/g;
    const sm = styleRe.exec(source);
    if (sm) css = sm[1]!;
  }

  if (!css) return '';

  let hostFontFamily = '';

  // Collect :host inherited properties — fontFamily stored separately so
  // structural elements don't get mistaken for text elements.
  const hostRe = /:host\s*\{([^}]*)\}/g;
  let hostMatch = hostRe.exec(css);
  // Collect :host inherited properties to apply later only to text elements.
  // Setting fontFamily on ALL elements would make structural rectangles
  // incorrectly detected as text via hasTextStyles.
  if (hostMatch) {
    const hostProps = hostMatch[1]!;
    for (const decl of hostProps.split(';')) {
      const colonIdx = decl.indexOf(':');
      if (colonIdx < 0) continue;
      const prop = decl.slice(0, colonIdx).trim();
      const val = decl.slice(colonIdx + 1).trim();
      if (!prop || !val) continue;
      if (prop === 'font-family') {
        hostFontFamily = val.replace(/['"]/g, '').split(',')[0]!.trim();
      }
      // Apply other :host properties to all elements as defaults
      for (const el of elements) {
        const camel = prop.replace(/-([a-z])/g, (_, c) => (c as string).toUpperCase());
        if (!el.style[camel]) el.style[camel] = extractCssValue(val);
      }
    }
  }

  // Parse CSS: each rule has a selector and properties
  // Match `.class-name { ... }`
  const ruleRe = /\.([\w-]+)\s*\{([^}]*)\}/g;
  let rm;
  while ((rm = ruleRe.exec(css)) !== null) {
    const className = rm[1]!;
    const props = rm[2]!;
    // Find elements with this className
    const targets = elements.filter((e) => e.className === className);
    if (targets.length === 0) continue;

    // Parse individual CSS properties
    for (const decl of props.split(';')) {
      const colonIdx = decl.indexOf(':');
      if (colonIdx < 0) continue;
      const prop = decl.slice(0, colonIdx).trim();
      const val = decl.slice(colonIdx + 1).trim();
      if (!prop || !val) continue;

      // Apply to matching elements
      for (const el of targets) {
        applyCssProp(el, prop, val);
      }
    }
  }
  return hostFontFamily;
}

/** Apply a single CSS property to a parsed element's style record. */
function applyCssProp(el: ParsedElement, cssProp: string, cssVal: string): void {
  const camel = cssProp.replace(/-([a-z])/g, (_, c) => (c as string).toUpperCase());
  if (el.style[camel]) return; // inline styles take priority

  // Handle CSS shorthand 'inset' → expand to top/right/bottom/left
  if (cssProp === 'inset' && cssVal === '0') {
    el.style['left'] = '0';
    el.style['top'] = '0';
    el.style['width'] = '1920px';
    el.style['height'] = '1080px';
    return;
  }

  // Store the value
  el.style[camel] = extractCssValue(cssVal);

  // Handle specific Riposte element properties
  switch (cssProp) {
    case 'font-family':
      el.fontFamily = cssVal.replace(/['"]/g, '').split(',')[0]!.trim();
      break;
    case 'font-weight':
      el.style['font-weight'] = cssVal;
      el.style['fontWeight'] = cssVal;
      break;
    case 'text-transform':
      el.style['text-transform'] = cssVal;
      break;
    case 'background':
    case 'background-color': {
      const color = cssVal.match(/rgba?\([^)]+\)|#[0-9a-fA-F]+/);
      if (color) el.style['backgroundColor'] = color[0];
      break;
    }
    case 'border-radius': {
      const px = parseInt(cssVal, 10);
      if (!isNaN(px)) el.style['borderRadius'] = `${px}`;
      break;
    }
    case 'width':
    case 'height':
    case 'min-width':
    case 'min-height': {
      const px = parseInt(cssVal, 10);
      if (!isNaN(px)) el.style[camel] = `${px}px`;
      break;
    }
    case 'padding': {
      // Store padding values for later use in parsePadding
      el.style['padding'] = cssVal;
      break;
    }
  }
}

/** Extract a usable pixel-equivalent from a CSS value.
 *  clamp(36px, 2.8vw, 48px) → "48px" (max), 1.2 → 1.2 (unitless) */
function extractCssValue(raw: string): string {
  // clamp(X, Y, Z) → use the max value (closest to ideal size)
  const clamp = raw.match(/clamp\(\s*([^,]+)\s*,\s*[^,]+,\s*([^)]+)\s*\)/);
  if (clamp) return clamp[2]!.trim();
  return raw;
}

// ---- parsing -----------------------------------------------------------------

let elementCounter = 0;

function nextId(): string {
  return `ograf-${++elementCounter}`;
}

/** Parse graphic.mjs with regex-based analysis. */
function parseGraphicMjs(source: string): ParsedGraphic {
  const warnings: string[] = [];
  const elements: ParsedElement[] = [];
  const elementByVar = new Map<string, ParsedElement>();
  const elementById = new Map<string, ParsedElement>();

  // Pattern 1: `const foo = document.createElement('div')`
  const createRe = /(\w+)\s*=\s*document\.createElement\(["'](\w+)["']\)/g;
  for (const m of source.matchAll(createRe)) {
    const [, varname, tag] = m!;
    const el: ParsedElement = {
      id: nextId(),
      tag: tag!,
      varname: varname!,
      children: [],
      style: {},
      keyframes: [],
    };
    elements.push(el);
    elementByVar.set(varname!, el);
    elementById.set(el.id, el);
  }

  // Pattern 2: `foo.style.cssText = "..."`
  const cssTextRe = /(\w+)\.style\.cssText\s*=\s*["']([^"']*)["']/g;
  for (const m of source.matchAll(cssTextRe)) {
    const [, varname, text] = m!;
    const el = elementByVar.get(varname!);
    if (!el) continue;
    for (const rule of text!.split(/;\s*/)) {
      const idx = rule.indexOf(':');
      if (idx < 0) continue;
      const prop = rule.slice(0, idx).trim();
      const val = rule.slice(idx + 1).trim();
      if (prop && val) el.style[prop] = val;
    }
    if (el.style['font-family'] || el.style['fontFamily']) {
      el.fontFamily = (el.style['font-family'] ?? el.style['fontFamily'])!.replace(/['"]/g, '');
    }
  }

  // Pattern 3: `foo.style.x = "y"` or foo.style.x = \x60y\x60 (template literal)
  const stylePropRe = /(\w+)\.style\.(\w+)\s*=\s*([\"'\x60])([^\"'\x60]*)\3/g;
  for (const m of source.matchAll(stylePropRe)) {
    const [, varname, prop, , val] = m!;
    const el = elementByVar.get(varname!);
    if (!el) continue;
    const key = prop!.replace(/([A-Z])/g, '-$1').toLowerCase();
    el.style[key] = val!;
    if (key === 'font-family') el.fontFamily = val!.replace(/['"]/g, '');
  }

  // Pattern 4: `foo.innerText = "..."` / `foo.textContent = "..."`
  const textRe = /(\w+)\.(innerText|textContent)\s*=\s*["']([^"']*)["']/g;
  for (const m of source.matchAll(textRe)) {
    const [, varname, , text] = m!;
    const el = elementByVar.get(varname!);
    if (!el) continue;
    el.content = (el.content ?? '') + text;
  }

  // Pattern 5b: `foo.className = "some-class"`
  const classNameRe = /(\w+)\.className\s*=\s*["']([^"']*)["']/g;
  for (const m of source.matchAll(classNameRe)) {
    const [, varname, cls] = m!;
    const el = elementByVar.get(varname!);
    if (el) el.className = cls;
  }

  // Pattern 5: `foo.appendChild(bar)`
  const appendRe = /(\w+)\.appendChild\((\w+)\)/g;
  for (const m of source.matchAll(appendRe)) {
    const [, parentVar, childVar] = m!;
    const parent = elementByVar.get(parentVar!);
    const child = elementByVar.get(childVar!);
    if (parent && child && child.id !== parent.id) {
      child.parentId = parent.id;
      parent.children.push(child);
    }
  }

  // Pattern 6: Images — `new Image()`, `_loadImage("lib/...")`
  const imgCreateRe = /(\w+)\s*=\s*new\s+Image\(\)/g;
  for (const m of source.matchAll(imgCreateRe)) {
    const [, varname] = m!;
    const el = elementByVar.get(varname!);
    if (el) el.tag = 'img';
    else {
      const img: ParsedElement = {
        id: nextId(),
        tag: 'img',
        children: [],
        style: {},
        keyframes: [],
      };
      elements.push(img);
      elementByVar.set(varname!, img);
    }
  }

  const imgSrcRe = /(\w+)\.src\s*=\s*["']([^"']*)["']/g;
  for (const m of source.matchAll(imgSrcRe)) {
    const [, varname, src] = m!;
    const el = elementByVar.get(varname!);
    if (!el) continue;
    el.assetSrc = src;
  }

  // Pattern 7: GSAP tweens — gsap.to(el, { x: 100, opacity: 0, duration: 0.5 })
  const gsapRe = /gsap\.(?:to|from|fromTo)\(\s*(\w+)\s*,\s*\{([^}]*)\}/g;
  for (const m of source.matchAll(gsapRe)) {
    const [, varname, propsStr] = m!;
    const el = elementByVar.get(varname!);
    if (!el) continue;
    const kf: KeyframeHint = { property: 'opacity' };
    const durMatch = propsStr!.match(/duration\s*:\s*([\d.]+)/);
    if (durMatch) kf.duration = parseFloat(durMatch[1]!);
    const delayMatch = propsStr!.match(/delay\s*:\s*([\d.]+)/);
    if (delayMatch) kf.delay = parseFloat(delayMatch[1]!);
    const xMatch = propsStr!.match(/x\s*:\s*([\d.-]+)/);
    if (xMatch) { kf.property = 'x'; kf.to = parseFloat(xMatch[1]!); }
    const yMatch = propsStr!.match(/y\s*:\s*([\d.-]+)/);
    if (yMatch) { kf.property = 'y'; kf.to = parseFloat(yMatch[1]!); }
    const opMatch = propsStr!.match(/opacity\s*:\s*([\d.]+)/);
    if (opMatch) { kf.property = 'opacity'; kf.to = parseFloat(opMatch[1]!); }
    const scaleMatch = propsStr!.match(/scale(?:X|Y)?\s*:\s*([\d.]+)/);
    if (scaleMatch) { kf.property = 'scaleX'; kf.to = parseFloat(scaleMatch[1]!); }
    el.keyframes.push(kf);
  }

  // Pattern 8: Logo/image asset from import.meta.resolve
  // Matches: import.meta.resolve("./lib/ograf-logo-app.svg")
  // or: this._loadImage(import.meta.resolve("./lib/..."))
  const importResolveRe = /import\.meta\.resolve\(["']([^"']+)["']\)/g;
  for (const m of source.matchAll(importResolveRe)) {
    const path = m[1]!;
    // Find the element this is assigned to by looking at surrounding context
    // Match: something.src = await this._loadImage(import.meta.resolve("..."))
    const ctxStart = Math.max(0, m.index - 100);
    const ctxEnd = Math.min(source.length, m.index + m[0].length + 20);
    const ctx = source.slice(ctxStart, ctxEnd);
    const srcMatch = ctx.match(/(\w+)\.src\s*=\s*await/);
    if (srcMatch) {
      const el = elementByVar.get(srcMatch[1]!);
      if (el) {
        el.assetSrc = path.replace(/^\.\//, '');
        el.tag = 'img';
      }
    }
  }

  // POST-PROCESS: Propagate font styles from parent containers to children.
  // In OGraf patterns, container divs hold all styling; child divs are text anchors.
  for (const el of elements) {
    if (!el.parentId) continue;
    const parent = elementById.get(el.parentId);
    if (!parent) continue;
    // Child inherits parent's position if it has none of its own
    if (!el.style['left'] && !el.style['x'] && !el.style['right'] && !el.style['top'] && !el.style['bottom']) {
      el.style['left'] = parent.style['left'] ?? '';
      el.style['bottom'] = parent.style['bottom'] ?? '';
      if (parent.style['left']) el.style['left'] = parent.style['left'];
      if (parent.style['bottom']) el.style['bottom'] = parent.style['bottom'];
      if (parent.style['top']) el.style['top'] = parent.style['top'];
    }
    // Child inherits text styles from parent if it's a text element
    const childHasBackground = el.style['background'] || el.style['background-color'] || el.style['backgroundColor'];
    if (!childHasBackground && !el.assetSrc) {
      if (!el.fontFamily && parent.fontFamily) el.fontFamily = parent.fontFamily;
      if (!el.style['font-family'] && parent.style['font-family']) el.style['font-family'] = parent.style['font-family'];
      if (!el.style['font-size'] && parent.style['font-size']) el.style['font-size'] = parent.style['font-size'];
      if (!el.style['fontSize'] && parent.style['fontSize']) el.style['fontSize'] = parent.style['fontSize'];
      if (!el.style['font-weight'] && parent.style['font-weight']) el.style['font-weight'] = parent.style['font-weight'];
      if (!el.style['fontWeight'] && parent.style['fontWeight']) el.style['fontWeight'] = parent.style['fontWeight'];
      if (!el.style['color'] && parent.style['color']) el.style['color'] = parent.style['color'];
      if (!el.style['padding'] && parent.style['padding']) el.style['padding'] = parent.style['padding'];
    }
  }

  // Extract CSS styles from STYLE_TEXT constants and <style> tag content.
  // OGraf graphics using className-based styling need CSS parsed to Riposte
  // style properties (fontSize, color, backgroundColor, borderRadius, etc.).
  const hostFontFamily = extractCssStyles(source, elementByVar, elements);

  return { elements, warnings, hostFontFamily };
}

// ---- animation extraction ------------------------------------------------------
// Converts GSAP / anime.js tweens to Riposte keyframes.
// Keyframes are indexed by element variable name (the JS var, not the id).

interface AnimKeyframe {
  varName: string;      // JS variable name (e.g. 'container', 'logo')
  property: string;     // Riposte style key (x, y, opacity, scaleX, etc.)
  from?: number;        // start value
  to?: number;          // end value
  duration: number;     // seconds
  delay: number;        // seconds
  phase: 'in' | 'out' | 'init'; // when this animation runs
}

/** Extract animation keyframes from graphic.mjs source. */
function extractAnimations(source: string): AnimKeyframe[] {
  const kfs: AnimKeyframe[] = [];

  // Resolve this.elements = { container, nameText, ... } mapping
  const aliasMap = new Map<string, string>(); // this.elements.NAME → varName
  const elementsRe = /this\.elements\s*=\s*\{([^}]+)\}/s;
  const elementsMatch = source.match(elementsRe);
  if (elementsMatch) {
    for (const pair of elementsMatch[1]!.matchAll(/(\w+)\s*,?\s*/g)) {
      // pair[1] is just the var name itself (shorthand: { container, nameText })
      const name = pair[1]!;
      aliasMap.set(name, name);
      aliasMap.set(`this.elements.${name}`, name);
    }
  }

  // Helper: map a GSAP property name to Riposte style key
  const riposteProp = (gsapProp: string): string | null => {
    const map: Record<string, string> = {
      x: 'x', y: 'y', opacity: 'opacity', rotation: 'rotation',
      scale: 'scaleX', scaleX: 'scaleX', scaleY: 'scaleY',
      backgroundColor: 'backgroundColor', color: 'color',
    };
    return map[gsapProp] ?? null;
  };

  // Add a single animation keyframe. GSAP x/y are CSS transform offsets
  // (added to natural position). Other props are absolute values.
  const addTween = (varname: string, gsapProp: string, val: number, kind: 'to' | 'from' | 'set', dur: number, delay: number, phase: AnimKeyframe['phase']): void => {
    const rp = riposteProp(gsapProp);
    if (!rp) return;
    const isOffset = rp === 'x' || rp === 'y';
    // Store GSAP raw values; actual Riposte values are computed during
    // layer application using the layer's natural position.
    if (kind === 'set' || phase === 'init') {
      kfs.push({ varName: varname, property: rp, to: val, duration: 0, delay: 0, phase: 'init' });
    } else if (kind === 'from') {
      kfs.push({ varName: varname, property: rp, from: val, duration: dur, delay, phase });
    } else {
      kfs.push({ varName: varname, property: rp, to: val, duration: dur, delay, phase });
    }
    // GSAP 'scale' applies to both X and Y
    if (gsapProp === 'scale') {
      if (kind === 'set' || phase === 'init') {
        kfs.push({ varName: varname, property: 'scaleY', to: val, duration: 0, delay: 0, phase: 'init' });
      } else if (kind === 'from') {
        kfs.push({ varName: varname, property: 'scaleY', from: val, duration: dur, delay, phase });
      } else {
        kfs.push({ varName: varname, property: 'scaleY', to: val, duration: dur, delay, phase });
      }
    }
  };

  // Helper: parse animation function body to find tweens
  const parseTweens = (body: string, phase: AnimKeyframe['phase']): void => {
    // Match gsap.to(var, { x: 100, opacity: 0, duration: 0.5, delay: 0.3 })
    // or gsap.from(var, { ... })
    // or gsap.set(var, { ... })  — initial state only
    const tweenRe = /gsap\.(to|from|set)\(\s*(\w+(?:\.\w+)*)\s*,\s*\{([^}]*)\}/g;
    for (const m of body.matchAll(tweenRe)) {
      const kind = m[1]!;   // 'to' | 'from' | 'set'
      let varRef = m[2]!;   // e.g. 'this.elements.container' or 'container'
      const props = m[3]!;
      const varname = aliasMap.get(varRef) ?? varRef.replace(/.*\./, '');

      const durMatch = props.match(/duration\s*:\s*([\d.]+)/);
      const delMatch = props.match(/delay\s*:\s*([\d.]+)/);
      const dur = durMatch ? parseFloat(durMatch[1]!) : 0.5;
      const delay = delMatch ? parseFloat(delMatch[1]!) : 0;

      // Extract individual property values. Handles:
      //   opacity: 1, x: -30, opacity: showTitle ? 1 : 0
      for (const propMatch of props.matchAll(/(\w+)\s*:\s*(-?[\d.]+)/g)) {
        const prop = propMatch[1]!;
        const val = parseFloat(propMatch[2]!);
        if (prop === 'duration' || prop === 'delay' || prop === 'ease') continue;
        addTween(varname, prop, val, kind as 'to' | 'from' | 'set', dur, delay, phase);
      }
      // Also handle ternary expressions: opacity: showTitle ? 1 : 0 → use truthy value
      for (const ternMatch of props.matchAll(/(\w+)\s*:\s*\w+\s*\?\s*(-?[\d.]+)\s*:\s*(-?[\d.]+)/g)) {
        const prop = ternMatch[1]!;
        const truthy = parseFloat(ternMatch[2]!);  // use truthy branch
        addTween(varname, prop, truthy, kind as 'to' | 'from' | 'set', dur, delay, phase);
      }
    }
  };

  // Find _resetTimeline (init) FIRST, then _getPlayAnimation (in), _getStopAnimation (out).
  for (const [prefix, phase] of [['_resetTimeline', 'init'], ['_getPlayAnimation', 'in'], ['_getStopAnimation', 'out']] as const) {
    const defRe = new RegExp(`(?<!\\.)${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\(\\s*\\w*\\s*\\)`, 'g');
    let m;
    while ((m = defRe.exec(source)) !== null) {
      const openIdx = source.indexOf('{', m.index + m[0].length);
      if (openIdx < 0) continue;
      let depth = 0;
      let closeIdx = openIdx;
      for (let i = openIdx; i < source.length; i++) {
        if (source[i] === '{') depth++;
        else if (source[i] === '}') { depth--; if (depth === 0) { closeIdx = i; break; } }
      }
      parseTweens(source.slice(openIdx + 1, closeIdx), phase as AnimKeyframe['phase']);
    }
  }

  // Find _resetTimeline for initial state
  {
    const defRe = /(?<!\.)_resetTimeline\s*\(\s*\)/g;
    let m;
    while ((m = defRe.exec(source)) !== null) {
      const openIdx = source.indexOf('{', m.index + m[0].length);
      if (openIdx < 0) continue;
      let depth = 0;
      let closeIdx = openIdx;
      for (let i = openIdx; i < source.length; i++) {
        if (source[i] === '{') depth++;
        else if (source[i] === '}') { depth--; if (depth === 0) { closeIdx = i; break; } }
      }
      parseTweens(source.slice(openIdx + 1, closeIdx), 'init');
    }
  }

  return kfs;
}

// ---- conversion to Riposte ---------------------------------------------------

/** Convert a parsed graphic into a Riposte SceneDoc. */
function toSceneDoc(parsed: ParsedGraphic, manifest: Record<string, unknown>, setDir: string, assetBase: string, animKfs: AnimKeyframe[] = []): { doc: SceneDoc; warnings: string[] } {
  const warnings: string[] = [...parsed.warnings];
  const name = (manifest['name'] as string) ?? 'Imported OGraf';
  // Read canvas size from renderRequirements, fallback to 1920×1080
  const renderReqs = manifest['renderRequirements'] as Array<Record<string, unknown>> | undefined;
  const firstReq = renderReqs?.[0];
  const width = (firstReq?.['resolution'] as { width?: { ideal?: number } } | undefined)?.width?.ideal ?? 1920;
  const height = (firstReq?.['resolution'] as { height?: { ideal?: number } } | undefined)?.height?.ideal ?? 1080;

  // Only process root-level elements (those without a parent)
  const rootElements = parsed.elements.filter((e) => !e.parentId);

  // Build layers from parsed elements.
  const layers: Layer[] = [];
  let layerIdx = 0;

  for (const el of rootElements) {
    const layer = elementToLayer(el, layerIdx++, width, height, assetBase, warnings);
    if (layer) layers.push(layer);
    // Children: only keep images/logos; empty text divs are data anchors
    for (const child of el.children) {
      const childLayer = elementToLayer(child, layerIdx++, width, height, assetBase, warnings);
      if (childLayer && childLayer.element.type !== 'text') {
        layers.push(childLayer);
      }
    }
  }

  // Schema → previewData + assign data-binding keys to parsed text layers.
  // The manifest schema tells us what fields the graphic accepts.
  // We match schema properties to keyless text layers by order (first property
  // → first text layer, etc.), so the data keys end up on the right elements.
  const schema = manifest['schema'] as Record<string, unknown> | undefined;
  const previewData: Record<string, string> = {};
  if (schema && typeof schema['properties'] === 'object') {
    const props = schema['properties'] as Record<string, Record<string, unknown>>;
    const keylessTexts = layers.filter(
      (l) => l.element.type === 'text' && !(l.element as { key?: string }).key,
    );
    let keyIdx = 0;
    for (const [key, def] of Object.entries(props)) {
      const defValue = def.default != null ? String(def.default) : '';
      if (defValue) previewData[key] = defValue;
      if (def.type !== 'string') continue;
      if (keyIdx < keylessTexts.length) {
        const tl = keylessTexts[keyIdx]!.element as { key?: string; content?: string };
        tl.key = key;
        if (!tl.content && defValue) tl.content = defValue;
        keyIdx++;
      }
    }
  }

  // Add companion rectangles with sizeBind for text layers whose source
  // container had a background. The rectangle auto-tracks text width via sizeBind
  // while anchoring at the left edge, so the bg bar grows with content.
  const bgTextLayers = layers.filter(
    (l) => l.element.type === 'text' && !l.element.style.backgroundColor,
  );
  let insertOffset = 0;
  for (const tl of bgTextLayers) {
    const rootEl = parsed.elements.find((e) => e.id === tl.element.id);
    if (!rootEl) continue;
    const hasBg = rootEl.style['background'] || rootEl.style['background-color'] || rootEl.style['backgroundColor'];
    if (!hasBg) continue;
    const bgColor = getCssColor(hasBg);
    const corners = getCornerRadii(rootEl.style);
    // Build 4-value corner radius string: TL TR BR BL
    const brValue = `${corners['borderTopLeftRadius'] ?? 0} ${corners['borderTopRightRadius'] ?? 0} ${corners['borderBottomRightRadius'] ?? 0} ${corners['borderBottomLeftRadius'] ?? 0}`;
    const textEl = tl.element as { content?: string; fontFamily?: string; fontWeight?: string; autoSize?: boolean; padding?: [number, number, number, number]; style: Record<string, unknown> };
    const sx = ((textEl.style['x'] as Record<string, unknown>) ?? {}) as { value: number };
    const sy = ((textEl.style['y'] as Record<string, unknown>) ?? {}) as { value: number };
    const sw = ((textEl.style['width'] as Record<string, unknown>) ?? {}) as { value: number };
    const sh = ((textEl.style['height'] as Record<string, unknown>) ?? {}) as { value: number };
    const padX = textEl.padding ? (textEl.padding[1] ?? 0) + (textEl.padding[3] ?? 0) : 0;
    const rect: Layer = {
      id: `l-bg-${tl.id}`,
      name: 'bg bar',
      startFrame: tl.startFrame,
      duration: tl.duration,
      element: {
        type: 'rectangle',
        id: `${tl.element.id}-bg`,
        fill: bgColor,
        sizeBind: { sourceId: tl.element.id, axis: 'x', padX, grow: 'left' },
        borderRadius: { value: brValue },
        style: {
          x: { value: sx.value },
          y: { value: sy.value },
          width: { value: sw.value ?? 200 },
          height: { value: sh.value ?? 32 },
          opacity: { value: 1 },
          scaleX: { value: 1 },
          scaleY: { value: 1 },
          rotation: { value: 0 },
        },
      },
    };
    const tIdx = layers.indexOf(tl);
    layers.splice(tIdx, 0, rect);
    insertOffset++;
  }

  const customActions = manifest['customActions'] as Array<Record<string, unknown>> | undefined;
  if (customActions?.length) {
    warnings.push(`${customActions.length} custom action(s) not auto-converted — review the scene's action code`);
  }

  // Markers from step model. stepCount default = 1 means a graphic with one
  // step (play→pause→stop). stepCount 0 means fire-and-forget (play→end).
  const stepCount = (manifest['stepCount'] as number) ?? 1;
  const markers: Array<{ type: string; frame: number }> = [];
  if (stepCount > 0) {
    const stepDur = 90;
    for (let i = 0; i < stepCount; i++) {
      markers.push({ type: 'pause', frame: (i + 1) * stepDur });
    }
    markers.push({ type: 'outro', frame: stepCount * stepDur + 30 });
  }

  // Apply extracted animations to layers' style properties.
  // varName (from GSAP tweens) → parsed element id → layer + companion bg bar.
  const fps = 50;
  // Save natural positions before animations modify them (x/y are GSAP offsets).
  const naturalPos = new Map<string, { x: number; y: number }>();
  for (const l of layers) {
    naturalPos.set(l.element.id, {
      x: (l.element.style.x as unknown as { value: number }).value ?? 0,
      y: (l.element.style.y as unknown as { value: number }).value ?? 0,
    });
  }
  for (const kf of animKfs) {
    const pel = parsed.elements.find((e) => e.varname === kf.varName);
    if (!pel) continue;
    const layer = layers.find((l) => l.element.id === pel.id);
    const np = naturalPos.get(pel.id) ?? { x: 0, y: 0 };
    if (layer) applyKeyframe(layer.element.style as Record<string, unknown>, kf, fps, markers, np.x, np.y);
    const bgLayer = layers.find((l) => l.element.type === 'rectangle' && l.element.sizeBind?.sourceId === pel.id);
    if (bgLayer) applyKeyframe(bgLayer.element.style as Record<string, unknown>, kf, fps, markers, np.x, np.y);
  }

  const doc: SceneDoc = {
    formatVersion: 1,
    name,
    previewData: Object.keys(previewData).length > 0 ? previewData : undefined,
    composition: {
      width,
      height,
      fps: 50,
      duration: stepCount > 0 ? (stepCount + 1) * 60 : 120,
      markers: markers as SceneDoc['composition']['markers'],
      layers,
    },
  };

  return { doc, warnings };
}

/** Convert a single parsed element to a Riposte layer. */
function elementToLayer(
  el: ParsedElement,
  idx: number,
  canvasW: number,
  canvasH: number,
  _assetBase: string,
  _warnings: string[],
): Layer | null {
  const style = el.style;

  // Determine effective dimensions and styling strategy.
  const hasBackground = style['background'] || style['background-color'] || style['backgroundColor'];
  const hasTextStyles = el.fontFamily || el.content !== undefined || style['color'] || style['font-size'] || style['fontSize'] ||
    style['font-family'] || style['font-weight'] || style['fontWeight'];
  const isTextChild = !!(el.parentId && !hasBackground);
  const hasExplicitWidth = style['width'] !== undefined;
  const hasMinWidth = style['min-width'] !== undefined || style['minWidth'] !== undefined;

  // Estimate text width from content + fontSize when auto-sizing.
  // Rough heuristic: fontSize * 0.6 * charCount, plus padding.
  let estW = parseStylePx(style['width'] ?? style['min-width'] ?? style['minWidth'], 200, canvasW);
  if (!hasExplicitWidth && el.content) {
    const fs = parseStylePx(style['font-size'] ?? style['fontSize'], 16);
    const textW = Math.round(fs * 0.55 * (el.content.length || 5));
    const pad = parsePadding(style['padding']);
    const padW = pad ? pad[1] + pad[3] : 40;
    estW = Math.max(estW, textW + padW + 20); // +20 as safety margin
  }
  // Text elements with background: autoSize=false so textAlign controls text
  // alignment within the box (not box position). Use generous fixed width.
  // Text without background: autoSize=true, alignment on the text itself.
  const useAutoSize = hasBackground ? false : !hasExplicitWidth;

  const w = estW;
  // Logo: height defaults to width for square images
  const h = el.tag === 'img' || el.assetSrc
    ? parseStylePx(style['height'], w, canvasH)
    : parseStylePx(style['height'], 60, canvasH);

  // Position: CSS left/right are edge positions; Riposte x/y are element centers.
  // For auto-size elements, width is estimated; center = leftEdge + halfWidth.
  let x: number;
  if (style['left'] !== undefined) {
    x = parseStylePos(style['left'], canvasW, canvasW / 2) + (w / 2);
  } else if (style['right'] !== undefined) {
    x = canvasW - parseStylePos(style['right'], canvasW, 0) - (w / 2);
  } else {
    x = parseStylePx(style['x'], canvasW / 2);
  }
  let y: number;
  if (style['bottom'] !== undefined) {
    const bottomPx = parseStylePos(style['bottom'], canvasH, 0);
    y = canvasH - bottomPx - (h / 2);
  } else if (style['top'] !== undefined) {
    const topPx = parseStylePos(style['top'], canvasH, canvasH / 2);
    y = topPx + (h / 2);
  } else {
    y = parseStylePx(style['y'], canvasH / 2);
  }

  // Image detection
  if (el.tag === 'img' || el.assetSrc) {
    const asset = el.assetSrc ? el.assetSrc.replace(/^.*\/lib\//, 'assets/').replace(/^\.\//, 'assets/').replace(/^lib\//, 'assets/') : '';
    return {
      id: `l${idx}`,
      name: 'logo',
      startFrame: 0,
      duration: 120,
      element: {
        type: 'image',
        id: el.id,
        asset,
        style: baseStyle(x, y, w, h),
      },
    };
  }

  // Text detection: check explicit content, className hints, or child-of-container
  const isTextLike = /title|text|name|sponsor|tagline|label|heading/i.test(el.className ?? '');
  const isVisual = /overlay|glass|container|glow|backdrop|panel/i.test(el.className ?? '');

  if (el.content !== undefined || isTextChild || el.tag === 'span' || hasTextStyles || isTextLike) {
    const useAutoSize = !hasExplicitWidth;
    return {
      id: `l${idx}`,
      name: el.content ? `"${el.content.slice(0, 20)}"` : el.tag,
      startFrame: 0,
      duration: 120,
      element: {
        type: 'text',
        id: el.id,
        content: el.content ?? '',
        fontFamily: el.fontFamily ?? (((style['font-family'] ?? '').replace(/['"]/g, '')) || undefined),
        fontWeight: (style['font-weight'] ?? style['fontWeight']) ? 'bold' : undefined,
        textAlign: 'left',
        verticalAlign: 'middle',
        autoSize: useAutoSize,
        padding: parsePadding(style['padding']),
        style: {
          ...baseStyle(x, y, Math.max(100, w), h),
          ...(style['color'] ? { color: { value: getCssColor(style['color']) } } : {}),
          ...(style['font-size'] ? { fontSize: { value: parseStylePx(style['font-size'], 16), unit: 'px' } } : {}),
          ...(style['fontSize'] ? { fontSize: { value: parseStylePx(style['fontSize'], 16), unit: 'px' } } : {}),
        },
      },
    };
  }

  // Rectangle: has background color or is a structural visual element (class name hint)
  if (hasBackground || isVisual) {
    const bgColor = hasBackground ? getCssColor(hasBackground) : '';
    // If no explicit height, estimate from padding (e.g. 64px top+bottom)
    let estH = h;
    const pad = parsePadding(style['padding']);
    if (pad && !style['height'] && !style['Height']) estH = (pad[0] + pad[2]) + 60; // +60 for content
    // If no explicit width, estimate from padding
    let estW2 = w;
    if (pad && !style['width'] && !style['Width']) estW2 = Math.max(estW2, (pad[1] + pad[3]) + 200);
    const brVal = getBorderRadius(style);
    return {
      id: `l${idx}`,
      name: 'bg',
      startFrame: 0,
      duration: 120,
      element: {
        type: 'rectangle',
        id: el.id,
        fill: bgColor || undefined,
        ...(brVal ? { borderRadius: { value: String(brVal) } } : {}),
        style: {
          ...baseStyle(x, y, estW2, estH),
        },
      },
    };
  }

  // Skip elements with no visible properties
  return null;
}

function getCssColor(raw: string): string {
  const rgba = raw.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+))?\s*\)/);
  if (rgba) {
    const a = rgba[4] !== undefined ? rgba[4] : '1';
    return `rgba(${rgba[1]},${rgba[2]},${rgba[3]},${a})`;
  }
  const hex = raw.match(/#([0-9a-fA-F]{3,6})/);
  if (hex) {
    let h = hex[1]!;
    if (h.length === 3) h = h[0]! + h[0] + h[1]! + h[1] + h[2]! + h[2];
    return `rgba(${parseInt(h.slice(0, 2), 16)},${parseInt(h.slice(2, 4), 16)},${parseInt(h.slice(4, 6), 16)},1)`;
  }
  return '';
}

// Collect all individual corner radii from parsed style properties.
function getCornerRadii(style: Record<string, string>): Record<string, number> {
  const out: Record<string, number> = {};
  const cornerMap: Record<string, string> = {
    'border-top-left-radius': 'borderTopLeftRadius',
    'border-top-right-radius': 'borderTopRightRadius',
    'border-bottom-right-radius': 'borderBottomRightRadius',
    'border-bottom-left-radius': 'borderBottomLeftRadius',
    'borderTopLeftRadius': 'borderTopLeftRadius',
    'borderTopRightRadius': 'borderTopRightRadius',
    'borderBottomRightRadius': 'borderBottomRightRadius',
    'borderBottomLeftRadius': 'borderBottomLeftRadius',
  };
  for (const [key, val] of Object.entries(style)) {
    const mapped = cornerMap[key];
    if (mapped) {
      const px = parseInt(val.replace(/px$/i, ''), 10);
      if (!isNaN(px)) out[mapped] = px;
    }
  }
  return out;
}

// Pick a single border radius for the uniform borderRadius style property
// (fallback when individual corners aren't supported).
function getBorderRadius(style: Record<string, string>): number | null {
  // Check uniform borderRadius first (CSS class extraction stores it as single value)
  if (style['borderRadius']) {
    const px = parseInt(style['borderRadius'].replace(/px$/i, ''), 10);
    if (!isNaN(px)) return px;
  }
  const corners = getCornerRadii(style);
  const values = Object.values(corners);
  if (values.length === 0) return null;
  return values[0] ?? null;
}

/** Parse a CSS value that may contain calc(), %, or px. */
/** Apply keyframes to a style, converting GSAP x/y offsets to absolute Riposte positions. */
function applyKeyframe(style: Record<string, unknown>, kf: AnimKeyframe, fps: number, markers: Array<{ type: string; frame: number }>, naturalX: number, naturalY: number): void {
  // For x/y: GSAP stores CSS transform offsets. Convert to absolute Riposte positions.
  const isXY = kf.property === 'x' || kf.property === 'y';
  const natural = kf.property === 'x' ? naturalX : kf.property === 'y' ? naturalY : 0;

  let frameStart = 0;
  let frameEnd = 0;
  if (kf.phase === 'init' || kf.duration === 0) {
    const prop = (style[kf.property] as Record<string, unknown>) ?? {};
    // GSAP x/y offset → absolute Riposte position
    (prop as Record<string, number>).value = isXY ? natural + (kf.to ?? 0) : (kf.to ?? 0);
    style[kf.property] = prop;
    return;
  }

  const durFrames = Math.round(kf.duration * fps);
  const delayFrames = Math.round(kf.delay * fps);

  if (kf.phase === 'in') {
    frameStart = delayFrames;
    frameEnd = frameStart + durFrames;
  } else if (kf.phase === 'out') {
    const outro = markers.find((m) => m.type === 'outro');
    frameStart = (outro?.frame ?? 90) + delayFrames;
    frameEnd = frameStart + durFrames;
  }

  const prop = (style[kf.property] ?? { value: 0 }) as Record<string, unknown>;
  const kfsArr = (prop['keyframes'] as Array<Record<string, unknown>>) ?? [];

  // Compute absolute values for x/y
  const fromAbs = isXY && kf.from !== undefined ? natural + kf.from : kf.from;
  const toAbs = isXY && kf.to !== undefined ? natural + kf.to : kf.to;

  // Find current value at frameStart from existing keyframes or static
  let currentVal = prop['value'] ?? 0;
  if (kfsArr.length > 0) {
    const sorted = [...kfsArr].sort((a, b) => (a.frame as number) - (b.frame as number));
    const prev = sorted.filter((k) => (k.frame as number) <= frameStart);
    if (prev.length > 0) currentVal = prev[prev.length - 1]!['value'] as number;
  }

  const existingAt = kfsArr.findIndex((k) => k.frame === frameStart);
  if (existingAt >= 0) {
    if (toAbs !== undefined) kfsArr[existingAt]!['value'] = toAbs;
  } else {
    if (fromAbs !== undefined) {
      kfsArr.push({ frame: frameStart, value: fromAbs });
      kfsArr.push({ frame: frameEnd, value: (toAbs ?? currentVal) });
    } else if (toAbs !== undefined) {
      kfsArr.push({ frame: frameStart, value: currentVal });
      kfsArr.push({ frame: frameEnd, value: toAbs });
    }
  }
  prop['keyframes'] = kfsArr;
  style[kf.property] = prop;
}

function parseStylePos(raw: string | undefined, refSize: number, fallback: number): number {
  if (!raw) return fallback;
  // calc(10% + 60px) → 0.1 * refSize + 60
  const calcAdd = raw.match(/calc\(\s*(\d+)%\s*\+\s*(\d+)px\s*\)/i);
  if (calcAdd) return (parseInt(calcAdd[1]!) / 100) * refSize + parseInt(calcAdd[2]!);
  // calc(10%) → 0.1 * refSize
  const calcPct = raw.match(/calc\(\s*(\d+)%\s*\)/i);
  if (calcPct) return (parseInt(calcPct[1]!) / 100) * refSize;
  // 10% → 0.1 * refSize
  const pct = raw.match(/^(\d+)%$/);
  if (pct) return (parseInt(pct[1]!) / 100) * refSize;
  // Npx → N
  const px = parseFloat(raw.replace(/px$/i, ''));
  return Number.isFinite(px) ? px : fallback;
}

function parsePadding(raw: string | undefined): [number, number, number, number] | undefined {
  if (!raw) return undefined;
  const parts = raw.split(/\s+/).map((s) => parseStylePx(s.trim(), 0));
  if (parts.length === 1) return [parts[0]!, parts[0]!, parts[0]!, parts[0]!];
  if (parts.length === 2) return [parts[0]!, parts[1]!, parts[0]!, parts[1]!];
  if (parts.length === 4) return [parts[0]!, parts[1]!, parts[2]!, parts[3]!];
  return undefined;
}

function baseStyle(x: number, y: number, w: number, h: number) {
  return {
    x: { value: x },
    y: { value: y },
    width: { value: w },
    height: { value: h },
    opacity: { value: 1 },
    scaleX: { value: 1 },
    scaleY: { value: 1 },
    rotation: { value: 0 },
  };
}

function parseStylePx(raw: string | undefined, fallback: number, refPx = 1920): number {
  if (!raw) return fallback;
  const pct = raw.match(/^(\d+)\s*%$/);
  if (pct) return (parseInt(pct[1]!) / 100) * refPx;
  const px = parseFloat(raw.replace(/px$/i, ''));
  return Number.isFinite(px) ? px : fallback;
}

// ---- main import function ----------------------------------------------------

export async function importOgraf(ografDir: string, setDir: string): Promise<OgrafImportResult> {
  const warnings: string[] = [];

  // 1. Find manifest file
  const entries = await readdir(ografDir);
  const manifestFile = entries.find((f) => f.endsWith('.ograf.json'));
  if (!manifestFile) {
    throw new Error(`No *.ograf.json manifest found in ${ografDir}`);
  }
  const manifest = JSON.parse(await readFile(join(ografDir, manifestFile), 'utf8')) as Record<string, unknown>;

  // 2. Find and parse graphic.mjs
  const mainFile = (manifest['main'] as string) ?? 'graphic.mjs';
  const mainPath = join(ografDir, mainFile);
  let parsed: ParsedGraphic = { elements: [], warnings: [], hostFontFamily: '' };
  let source = '';
  try {
    source = await readFile(mainPath, 'utf8');
    parsed = parseGraphicMjs(source);
  } catch (err) {
    warnings.push(`Could not read ${mainFile}: ${err instanceof Error ? err.message : err}`);
  }

  // 3. Build SceneDoc with extracted animation keyframes
  const assetBase = join(ografDir, 'lib');
  const animKfs = source ? extractAnimations(source) : [];
  const { doc, warnings: convWarnings } = toSceneDoc(parsed, manifest, setDir, assetBase, animKfs);
  warnings.push(...convWarnings);

  // 4. Copy assets from lib/ (if it exists)
  const assetPool = await AssetPool.open(setDir);
  let libDir = join(ografDir, 'lib');
  try {
    await stat(libDir);
    await copyAssetDir(libDir, '', setDir, assetPool);
  } catch {
    // lib/ doesn't exist — that's OK
  }

  // 5. Write scene file
  const safeName = (manifest['name'] as string ?? basename(ografDir)).replace(/[^\w .()-]/g, '_');
  const sceneName = (manifest['name'] as string) ?? basename(ografDir);
  const sceneFile = `scenes/${safeName}.json`;
  await mkdir(join(setDir, 'scenes'), { recursive: true });
  await writeFile(join(setDir, sceneFile), JSON.stringify(doc, null, 2) + '\n', 'utf8');

  // 6. Update set.json
  const setPath = join(setDir, 'set.json');
  const set = JSON.parse(await readFile(setPath, 'utf8')) as SetDoc;
  if (!set.scenes.includes(sceneFile)) {
    set.scenes.push(sceneFile);
  }
  // Register detected fonts
  const fonts = new Set((set.fonts ?? []).map((f) => f.family));
  for (const layer of doc.composition.layers) {
    const el = layer.element;
    if (el.type === 'text' && el.fontFamily && !fonts.has(el.fontFamily)) {
      fonts.add(el.fontFamily);
      set.fonts = [...(set.fonts ?? [])];
    }
  }
  await writeFile(setPath, JSON.stringify(set, null, 2) + '\n', 'utf8');

  return {
    scene: safeName,
    sceneFile,
    warnings,
    assetReport: {
      written: assetPool.report.written,
      deduplicated: assetPool.report.deduplicated.map((d) => `${d.name} → ${d.canonical}`),
    },
  };
}

async function copyAssetDir(
  srcDir: string,
  relPath: string,
  setDir: string,
  pool: AssetPool,
): Promise<void> {
  for (const entry of await readdir(srcDir, { withFileTypes: true })) {
    const src = join(srcDir, entry.name);
    const rel = join(relPath, entry.name);
    if (entry.isDirectory()) {
      await copyAssetDir(src, rel, setDir, pool);
    } else if (entry.isFile()) {
      const bytes = await readFile(src);
      await pool.store(bytes, entry.name, relPath);
    }
  }
}
