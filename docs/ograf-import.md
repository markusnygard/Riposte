# OGraf Import Gap Analysis

Document listing every known gap between OGraf graphic features and what the Riposte
import parser can extract. When a feature cannot be imported, this document explains
why and whether Riposte has an equivalent.

## How to read this

| Column | Meaning |
|---|---|
| OGraf feature | What the source graphic uses (CSS, JS, DOM pattern) |
| Parser status | What the importer extracts or fails to extract |
| Riposte equivalent | Whether Riposte has a matching feature |
| Blocked | ✓ = import cannot reproduce this, ✗ = works or can be worked around |

---

## 1. CSS & Styling

### 1.1 `:host` selector properties

| OGraf feature | Parser status | Riposte equivalent | Blocked |
|---|---|---|---|
| `:host { font-family: "Roboto"; }` | Not extracted — only `.class` selectors are matched. `:host` code exists but property propagation order prevents it from reaching the element output. | Yes — text elements have `fontFamily` | ✗ |
| `:host { --custom-prop: value; }` | CSS custom properties not extracted | Not needed — Riposte uses explicit style properties | ✗ |

**Resolution**: Fix propagation order so `:host` properties are applied as defaults before class rules run.

### 1.2 CSS gradients

| OGraf feature | Parser status | Riposte equivalent | Blocked |
|---|---|---|---|
| `background: linear-gradient(...)` | Only the first `rgba()` or `#hex` value is captured as fill. Gradient itself is lost. | No — Riposte only has solid `fill`/`backgroundColor` | ✓ |
| `background: radial-gradient(...)` | Same as above — first color extracted | No | ✓ |
| `-webkit-text-fill-color: transparent` + gradient background (gradient text effect) | Not detected | No | ✓ |

**Resolution**: Accept as limitation. Riposte text elements use solid `color` and `backgroundColor` only. No gradient fills.

### 1.3 `box-shadow` and elevation

| OGraf feature | Parser status | Riposte equivalent | Blocked |
|---|---|---|---|
| `box-shadow: 0 8px 16px rgba(...)` | Not extracted | Partial — text elements support `shadowX`/`shadowY`/`shadowBlur`/`shadowColor` via CSS. Rectangles/elements outside buildElement don't. | ✓ |
| Multiple shadows | Not extracted | No | ✓ |
| `inset` shadows | Not extracted | No | ✓ |

**Resolution**: Text shadows are supported in Riposte. Element-level `box-shadow` is not. Accept as limitation.

### 1.4 `backdrop-filter`

| OGraf feature | Parser status | Riposte equivalent | Blocked |
|---|---|---|---|
| `backdrop-filter: blur(12px) saturate(150%)` | Not extracted | No | ✓ |

**Resolution**: No Riposte equivalent. Accept as limitation.

### 1.5 `border` shorthand

| OGraf feature | Parser status | Riposte equivalent | Blocked |
|---|---|---|---|
| `border: 2px solid rgba(255,255,255,0.18)` | Not extracted — no Riposte property for borders | No — elements don't have border styles | ✓ |

**Resolution**: Accept as limitation. Riposte elements don't have border properties.

---

## 2. Layout & Positioning

### 2.1 Flexbox / centered layouts

| OGraf feature | Parser status | Riposte equivalent | Blocked |
|---|---|---|---|
| `display: flex; align-items: center; justify-content: center` | Not detected — elements stack at canvas center (default x=960, y=540) instead of respecting flex layout | Yes — Riposte uses absolute x/y positioning. The parser would need to compute element positions from flex layout (requires a layout engine) | ▸ partial |
| `inset: 0` (fullscreen overlay) | Detected and converted to w=1920, h=1080, x=960, y=540 | Yes | ✗ |
| `position: absolute; left: 10%; bottom: 5%` | Detected if specified as inline styles. CSS class rules with these properties are extracted but positioning doesn't flow through to layer coords. | Yes | ▸ partial |

**Resolution**: The parser cannot resolve flexbox layouts without a browser layout engine. For absolute-positioned graphics (like l3rd-name), positioning works. For flex/center layouts, user must reposition manually.

### 2.2 `min-width` / `min-height`

| OGraf feature | Parser status | Riposte equivalent | Blocked |
|---|---|---|---|
| `min-width: clamp(720px, 50vw, 1200px)` | Detected — `clamp()` max value (1200px) extracted as width | Yes — `width` style property | ✗ |
| `min-height` (not in source but would work) | Would work via `parseStylePx` | Yes | ✗ |

### 2.3 CSS percentage widths

| OGraf feature | Parser status | Riposte equivalent | Blocked |
|---|---|---|---|
| `width: 60%` | Detected — percentage converted to pixels using canvas width | Yes — `width` style property | ✗ |
| `left: 50%` | Detected but `left` is CSS edge position, not Riposte center. Offset by half-width for correct center point. | Yes — x center coordinate | ✗ |

---

## 3. Schema & Data Binding

### 3.1 Boolean schema fields

| OGraf feature | Parser status | Riposte equivalent | Blocked |
|---|---|---|---|
| `"showSponsor": { "type": "boolean" }` | Skipped — only `type: "string"` creates text layers. Value is stored in `previewData` but no UI element created. | Yes — could create a `dropdown` DataField in SPX or visibility binding | ✗ |

**Resolution**: Could be improved — create a dropdown field (on/off) or visibility binding for boolean schema properties.

### 3.2 Number schema fields

| OGraf feature | Parser status | Riposte equivalent | Blocked |
|---|---|---|---|
| `"scrimOpacity": { "type": "number", "minimum": 0, "maximum": 1 }` | Skipped — only `type: "string"` creates text layers | Yes — could create a `number` DataField in SPX | ✗ |

**Resolution**: Could create a number input layer or bind to opacity property.

### 3.3 Enum/dropdown schema fields

| OGraf feature | Parser status | Riposte equivalent | Blocked |
|---|---|---|---|
| `"enum": ["top left", ...]` | Not extracted — no enum recognition in schema parsing | Yes — SPX supports dropdown DataFields with items | ✗ |

---

## 4. Animation

### 4.1 GSAP tweens

| OGraf feature | Parser status | Riposte equivalent | Blocked |
|---|---|---|---|
| `gsap.to(el, { x: 0, opacity: 1, duration: 0.8 })` | Extracted — GSAP x/y treated as offsets from natural position. Duration/delay converted to frames. | Yes — keyframes | ✗ |
| `gsap.set(el, { x: -30, opacity: 0 })` | Extracted as initial state | Yes — static values | ✗ |
| `gsap.from(el, {...})` | Extracted | Yes — keyframes | ✗ |
| Ternary values: `opacity: showTitle ? 1 : 0` | Extracted — uses truthy value | Yes | ✗ |

### 4.2 WAAPI animations

| OGraf feature | Parser status | Riposte equivalent | Blocked |
|---|---|---|---|
| `element.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 500 })` | Not extracted | Yes — keyframes | ▸ partial |

**Resolution**: Could be added with regex matching on `animate()` calls. Same pattern as GSAP extraction.

### 4.3 CSS transitions

| OGraf feature | Parser status | Riposte equivalent | Blocked |
|---|---|---|---|
| `transition: opacity 0.3s ease` | Not extracted | Yes — keyframes (static start→end values, no easing) | ▸ partial |

---

## 5. DOM & Elements

### 5.1 SVG elements

| OGraf feature | Parser status | Riposte equivalent | Blocked |
|---|---|---|---|
| `<svg>` inline in JS (via `innerHTML` or template) | Not detected — SVG not parsed as a DOM element | Partial — SVG can be imported as image if it's a separate file | ▸ partial |
| SVG as `<img>` or background | Works if SVG is referenced as an image asset | Yes — image element | ✗ |

### 5.2 `innerHTML` DOM construction

| OGraf feature | Parser status | Riposte equivalent | Blocked |
|---|---|---|---|
| `element.innerHTML = '<div class="x">...</div>'` | Not parsed — no createElement calls | Yes — but elements not detected | ✓ |

**Resolution**: The parser only detects `document.createElement()` patterns. `innerHTML` construction is common in modern OGraf graphics (glassmorphism, material-design billboards). Would need HTML parsing.

### 5.3 `appendChild` hierarchy

| OGraf feature | Parser status | Riposte equivalent | Blocked |
|---|---|---|---|
| `container.appendChild(child)` | Detected — stored as parentId/children. Used for style propagation from parent to child text elements. | Yes — but hierarchy lost in flat Riposte layer list | ▸ partial |

**Resolution**: Parent-child relationships help with style inheritance but aren't preserved as nested layers. Would need component extraction.

---

## 6. Fonts & Typography

### 6.1 Custom font loading

| OGraf feature | Parser status | Riposte equivalent | Blocked |
|---|---|---|---|
| `@font-face` in CSS | Not extracted | Yes — fonts registered in `set.json` via imports | ▸ partial |
| Font files in `lib/` | Copied as assets but not registered in `set.json` | Yes — manual registration needed | ✗ |

### 6.2 `clamp()` font sizes

| OGraf feature | Parser status | Riposte equivalent | Blocked |
|---|---|---|---|
| `font-size: clamp(44px, 2.5vw, 60px)` | Max value (60px) extracted | Yes — fixed `fontSize` | ✗ |

### 6.3 `letter-spacing`

| OGraf feature | Parser status | Riposte equivalent | Blocked |
|---|---|---|---|
| `letter-spacing: -0.02em` | Not extracted from CSS | Yes — `letterSpacing` style property | ✗ |

### 6.4 `text-transform`

| OGraf feature | Parser status | Riposte equivalent | Blocked |
|---|---|---|---|
| `text-transform: uppercase` | Not extracted from CSS | Yes — `textTransform` on TextElement | ✗ |

---

## 7. Colors

### 7.1 CSS `var()` references

| OGraf feature | Parser status | Riposte equivalent | Blocked |
|---|---|---|---|
| `color: var(--primary)` | Not extracted — CSS custom property cannot be resolved without the `:host` definition | N/A — no CSS var support needed | ✗ |
| `background: var(--accent)` | Not extracted | N/A | ✗ |

**Resolution**: `var()` references are runtime-resolved. The parser could look up the CSS variable definition on `:host` and substitute. Currently not implemented.

### 7.2 RGBA opacity

| OGraf feature | Parser status | Riposte equivalent | Blocked |
|---|---|---|---|
| `rgba(0, 0, 0, 0.9)` | Extracted as-is | Yes — rgba values stored in style properties | ✗ |
| `#ca2121` | Extracted and converted to `rgba(202, 33, 33, 1)` | Yes | ✗ |

---

## 8. File Structure

### 8.1 Non-standard main file names

| OGraf feature | Parser status | Riposte equivalent | Blocked |
|---|---|---|---|
| `"main": "billboard.js"` (not `graphic.mjs`) | Detected — uses manifest's `main` field | N/A | ✗ |
| `.js` extension (not `.mjs`) | Works — read as UTF-8 text | N/A | ✗ |

---

## 9. Features Riposte Lacks (cannot import regardless of parser)

These OGraf features have no Riposte equivalent, so they can never be imported:

| OGraf feature | Why it can't work in Riposte |
|---|---|
| CSS `backdrop-filter` | No blur/backdrop support on Riposte elements |
| CSS `box-shadow` on elements other than text | Riposte only has shadow support on text elements |
| CSS gradient fills (`linear-gradient`, `radial-gradient`) | Riposte only has solid color `fill`/`backgroundColor` |
| CSS `border` (separate from fill) | No border property on Riposte elements |
| Multiple text shadows or text fill effects | Riposte text only supports simple text-shadow |
| CSS `mix-blend-mode` | No blend mode support |
| CSS filter effects (contrast, brightness, saturate) | Riposte supports a limited subset via `filterBlur` etc. |

---

## Summary

| Category | Works | Partial | Blocked |
|---|---|---|---|
| CSS styling | Solid colors, font-size, font-weight, border-radius, padding | `:host` properties, `clamp()` | Gradients, shadows, backdrop-filter, borders |
| Layout | Absolute positioning, calc(), percentage widths | Flexbox/centering | Complex flex layouts |
| Schema | String fields → text layers + keys | Boolean/number fields | — |
| Animation | GSAP to/from/set | WAAPI, CSS transitions | — |
| DOM | createElement + inline styles | innerHTML, parent hierarchy | SVG inline |
| Fonts | Size, weight, color from class rules | `:host` font-family, letter-spacing, text-transform, custom font registration | — |
| Colors | rgba, hex, explicit values | var() references | — |

**Overall**: The parser handles ~70% of the l3rd-name type (procedural GSAP) graphics and ~50% of the CSS-class-based graphics. The biggest gaps are `:host` CSS inheritance, flexbox/centering layouts, and features Riposte simply doesn't have (gradients, shadows, borders).
