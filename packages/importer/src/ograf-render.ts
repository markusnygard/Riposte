/**
 * OGraf render-to-extract prototype.
 * Serves the OGraf graphic folder via a local HTTP server, renders it
 * in headless Chromium, and extracts computed element positions + styles.
 *
 * Usage: node ograf-render.ts <ograf-dir>
 */

import { readFile, writeFile, rm } from 'node:fs/promises';
import { join, basename } from 'node:path';
import { createServer } from 'node:http';
import { chromium } from 'playwright';

async function main() {
  const ografDir = process.argv[2];
  if (!ografDir) { console.error('Usage: node ograf-render.ts <ograf-dir>'); process.exit(1); }

  // Read manifest
  const entries = await readdir(ografDir);
  const manifestFile = entries.find((f: string) => f.endsWith('.ograf.json'));
  if (!manifestFile) throw new Error('No manifest found');
  const manifest = JSON.parse(await readFile(join(ografDir, manifestFile), 'utf8'));
  const mainFile = manifest['main'] ?? 'graphic.mjs';

  // Extract default data from schema
  const defaults: Record<string, unknown> = {};
  if (manifest.schema?.properties) {
    for (const [key, def] of Object.entries(manifest.schema.properties)) {
      if ((def as any).default != null) defaults[key] = (def as any).default;
    }
  }

  const html = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><style>body{margin:0;overflow:hidden;width:1920px;height:1080px;background:transparent}</style></head>
<body>
<script type="module">
  window.__extract = null;
  window.__ografReady = false;
  try {
    const mod = await import('./billboard.js');
    const Graphic = mod.default || mod;
    if (!customElements.get('${manifest.id}')) {
      customElements.define('${manifest.id}', Graphic);
    }
    const el = document.createElement('${manifest.id}');
    document.body.appendChild(el);
    const defaults = ${JSON.stringify(defaults)};
    await el.load({ data: defaults, renderType: 'realtime', renderCharacteristics: { width: 1920, height: 1080, frameRate: 50 } });
    await el.playAction({ goto: 0 });
    await new Promise(r => setTimeout(r, 2000));
    const layers = [];
    const walk = (node) => {
      if (node.nodeType !== 1 || node.tagName === 'SCRIPT' || node.tagName === 'STYLE') return;
      const rect = node.getBoundingClientRect();
      const cs = getComputedStyle(node);
      if (rect.width >= 0 && rect.height >= 0) {
        layers.push({
          tag: node.tagName.toLowerCase(),
          text: (node.textContent || '').trim().slice(0, 100),
          className: node.className || '',
          x: Math.round(rect.x), y: Math.round(rect.y),
          w: Math.round(rect.width), h: Math.round(rect.height),
          bg: cs.backgroundColor, color: cs.color,
          fs: parseInt(cs.fontSize) || 0, fw: cs.fontWeight,
          ff: cs.fontFamily?.split(',')[0]?.trim() || '',
          br: cs.borderRadius !== '0px' ? cs.borderRadius : '',
          opacity: parseFloat(cs.opacity),
        });
      }
      for (const c of Array.from(node.children)) walk(c);
      if (node.shadowRoot) for (const c of Array.from(node.shadowRoot.children)) walk(c);
    };
    const root = document.querySelector('${manifest.id}') || document.querySelector('*:not(script):not(style)');
    if (root) walk(root);
    window.__extract = function() { return JSON.stringify(layers); };
    window.__ografReady = true;
    console.log('Extract ready. Layers found:', layers.length);
    if (layers.length === 0) {
      // Debug: count all nodes regardless of visibility
      let count = 0;
      const debugWalk = (node) => {
        if (node.nodeType === 1) { count++; }
        for (const c of Array.from(node.children || [])) debugWalk(c);
        if (node.shadowRoot) for (const c of Array.from(node.shadowRoot.children)) debugWalk(c);
      };
      debugWalk(document.body);
      console.log('Total elements in DOM (incl shadow):', count);
      console.log('Has shadowRoot:', !!document.querySelector('${manifest.id}')?.shadowRoot);
      if (document.body.firstElementChild?.shadowRoot) {
        const sr = document.body.firstElementChild.shadowRoot;
        console.log('Shadow root children:', sr.children.length);
        const first = document.body.firstElementChild.shadowRoot.children[0];
        if (first) {
          const r = first.getBoundingClientRect();
          console.log('First shadow child rect:', r.width, r.height);
        }
      }
    }
  } catch(err) {
    window.__extract = function() { return JSON.stringify([{error: err.message}]); };
    console.error('OGraf render failed:', err);
  }
</script>
</body></html>`;

  // Serve OGraf folder + temp HTML via HTTP
  const htmlFile = join(ografDir, '_riposte-render.html');
  await writeFile(htmlFile, html, 'utf8');
  console.log('HTML size:', html.length, 'bytes at', htmlFile);

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://localhost:0`);
    const filePath = url.pathname === '/' ? '_riposte-render.html' : url.pathname.slice(1);
    try {
      const content = await readFile(join(ografDir, filePath));
      const ext = filePath.split('.').pop()?.toLowerCase();
      const mime = { html: 'text/html', js: 'text/javascript', mjs: 'text/javascript', css: 'text/css', svg: 'image/svg+xml', json: 'application/json', png: 'image/png', ttf: 'font/ttf' }[ext ?? ''] ?? 'text/plain';
      res.writeHead(200, { 'Content-Type': mime, 'Access-Control-Allow-Origin': '*' });
      res.end(content);
    } catch {
      res.writeHead(404);
      res.end('Not found');
    }
  });

  await new Promise<void>(r => server.listen(0, r));
  const port = (server.address() as any).port;
  console.log(`Serving on http://localhost:${port}`);

  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  await page.setViewportSize({ width: 1920, height: 1080 });

  try {
    page.on('console', msg => console.log('BROWSER:', msg.type(), msg.text()));
    page.on('pageerror', err => console.error('BROWSER ERROR:', err.message));
    await page.goto(`http://localhost:${port}`, { waitUntil: 'networkidle', timeout: 30000 });
    await page.waitForFunction('window.__ografReady', { timeout: 15000 });

    const layersJson: string = await page.evaluate('window.__extract()') as string;
    const layers = JSON.parse(layersJson);
    console.log('Raw layers:', layersJson.slice(0, 200));

    console.log(`\nFound ${layers.length} visible elements:`);
    for (const l of layers) {
      console.log(`${l.tag} "${l.text.slice(0, 40)}" @(${l.x},${l.y}) ${l.w}x${l.h} bg=${l.bg} fs=${l.fs} fam="${l.ff}" br=${l.br}`);
    }

    // Convert to Riposte scene
    const riposteLayers = layers.filter((l: any) => l.w > 0 && l.h > 0).map((l: any, i: number) => {
      const hasBg = l.bg && l.bg !== 'rgba(0, 0, 0, 0)';
      const hasText = l.text && l.text.length > 0;
      const isContainer = !hasBg && !hasText && l.w >= 800; // likely a structural wrapper
      if (isContainer) return null; // skip structural wrappers
      const isText = hasText && (!hasBg || (l.br && l.fs && l.fs >= 24)); // text with bg = text layer
      const name = l.className || (isText ? `"${l.text.slice(0, 30)}"` : l.tag);
      const cx = l.x + l.w / 2;
      const cy = l.y + l.h / 2;
      const el: any = {
        type: isText ? 'text' : 'rectangle',
        id: `extr-${i}`,
        style: { x: { value: cx }, y: { value: cy }, width: { value: l.w }, height: { value: l.h }, opacity: { value: l.opacity }, scaleX: { value: 1 }, scaleY: { value: 1 }, rotation: { value: 0 } },
      };
      if (isText) {
        el.content = l.text;
        el.autoSize = true;
        el.textAlign = 'center';
        if (l.ff) el.fontFamily = l.ff;
        if (l.fw === 'bold' || parseInt(l.fw) >= 600) el.fontWeight = 'bold';
        if (l.fs) el.style.fontSize = { value: l.fs, unit: 'px' };
        if (l.color && l.color !== 'rgba(0, 0, 0, 0)') el.style.color = { value: l.color };
      }
      if (hasBg) {
        if (isText) el.style.backgroundColor = { value: l.bg };
        else el.fill = l.bg;
      }
      if (l.br) {
        (isText ? el.style : el).borderRadius = { value: l.br };
      }
      return { id: `l-${i}`, name, startFrame: 0, duration: 120, element: el };
    }).filter(Boolean);

    // Container detection: group children inside parent elements.
    // An element with className + background is a container if other elements
    // are fully inside its bounding box.
    const containers = (riposteLayers as any[]).filter((l: any) => 
      l.element.fill || l.element.style?.backgroundColor?.value
    ).filter((c: any) => {
      const cx = c.element.style.x.value;
      const cy = c.element.style.y.value;
      const cw = c.element.style.width.value;
      const ch = c.element.style.height.value;
      const left = cx - cw / 2;
      const right = cx + cw / 2;
      const top = cy - ch / 2;
      const bottom = cy + ch / 2;
      // Count elements whose center is inside this container + 20% margin
      const margin = Math.max(cw, ch) * 0.3;
      const children = (riposteLayers as any[]).filter((l: any) => {
        if (l === c) return false;
        const lx = l.element.style.x.value;
        const ly = l.element.style.y.value;
        return lx > left - margin && lx < right + margin && ly > top && ly < bottom + margin;
      });
      return children.length >= 2; // at least 2 children to qualify as container
    });

    for (const container of containers) {
      const cx = container.element.style.x.value;
      const cy = container.element.style.y.value;
      const cw = container.element.style.width.value;
      const ch = container.element.style.height.value;
      const left = cx - cw / 2;
      const right = cx + cw / 2;
      const top = cy - ch / 2;
      const bottom = cy + ch / 2;
      // Collect children inside this container
      const margin = Math.max(cw, ch) * 0.3;
      const children = (riposteLayers as any[]).filter((l: any) => {
        if (l === container) return false;
        const lx = l.element.style.x.value;
        const ly = l.element.style.y.value;
        return lx > left - margin && lx < right + margin && ly > top && ly < bottom + margin;
      });
      if (children.length === 0) continue;
      // Convert children positions to local coordinates
      children.forEach((c: any) => {
        c.element.style.x.value = c.element.style.x.value - cx;
        c.element.style.y.value = c.element.style.y.value - cy;
      });
      // Container gets local (0,0) position
      container.element.style.x.value = 0;
      container.element.style.y.value = 0;
      // Build component layers: container + children
      const compLayers = [container, ...children].map((l: any) => {
        const clone = JSON.parse(JSON.stringify(l));
        clone.element.style.x.value = l.element.style.x.value;
        clone.element.style.y.value = l.element.style.y.value;
        return clone;
      });
      // Remove children from main scene
      for (const child of children) {
        const idx = (riposteLayers as any[]).indexOf(child);
        if (idx >= 0) (riposteLayers as any[]).splice(idx, 1);
      }
      // Replace container with composition element at original position
      const compName = container.name;
      container.element = {
        type: 'composition',
        id: `comp-${container.id}`,
        compositionId: `components/${compName}.json`,
        style: {
          x: { value: cx }, y: { value: cy },
          width: { value: cw }, height: { value: ch },
          opacity: { value: 1 }, scaleX: { value: 1 }, scaleY: { value: 1 }, rotation: { value: 0 },
        },
      };
      container.name = compName;
    }

    const scene = {
      formatVersion: 1, name: manifest.name ?? basename(ografDir),
      previewData: defaults,
      composition: { width: 1920, height: 1080, fps: 50, duration: 150, markers: [{ type: 'pause', frame: 90 }, { type: 'outro', frame: 120 }], layers: riposteLayers },
    };

    const outFile = join(ografDir, '_riposte-extract.json');
    await writeFile(outFile, JSON.stringify(scene, null, 2), 'utf8');
    console.log(`\nScene → ${outFile} (${riposteLayers.length} layers)`);

  } finally {
    await browser.close();
    server.close();
    // Keep the HTML for debugging
    console.log('HTML file kept at:', htmlFile);
  }
}

async function readdir(dir: string): Promise<string[]> {
  const { readdir: rd } = await import('node:fs/promises');
  return rd(dir);
}

main().catch(err => { console.error(err); process.exit(1); });
