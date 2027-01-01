import mermaid from 'mermaid'
import DOMPurify from 'dompurify'

// Mermaid shares its configuration across diagrams. Keep initialize/render together.
let queue: Promise<void> = Promise.resolve()
let serial = 0
export type Diagram = { svg: string; src: string; width: number; height: number }

const presentation = new Set([
  'fill',
  'fill-opacity',
  'fill-rule',
  'opacity',
  'color',
  'stroke',
  'stroke-width',
  'stroke-linecap',
  'stroke-linejoin',
  'stroke-dasharray',
  'stroke-dashoffset',
  'stroke-opacity',
  'stroke-miterlimit',
  'font-family',
  'font-size',
  'font-weight',
  'font-style',
  'text-anchor',
  'dominant-baseline',
  'alignment-baseline',
  'text-decoration',
  'letter-spacing',
  'visibility',
  'display',
  'paint-order',
])
const localPaint = /^url\(["']?#[\w.:-]+["']?\)$/i
function safeValue(value: string) {
  return !/url\s*\(|\\|@import|(?:https?|data|javascript):/i.test(value) || localPaint.test(value)
}

// Freeze presentation into SVG attributes. The exported file needs no stylesheet,
// document context, JS bindings, embedded HTML, images or network access.
function applyPaint(node: Element, style: CSSStyleDeclaration) {
  for (const property of style) {
    const value = style.getPropertyValue(property).trim()
    if (presentation.has(property) && safeValue(value)) node.setAttribute(property, value)
  }
}
function staticDiagram(raw: string, background: string): Diagram {
  const tree = DOMPurify.sanitize(raw, {
    USE_PROFILES: { svg: true },
    ALLOW_DATA_ATTR: false,
    FORBID_TAGS: [
      'a',
      'script',
      'foreignObject',
      'image',
      'use',
      'filter',
      'animate',
      'set',
      'animateTransform',
      'animateMotion',
    ],
    FORBID_ATTR: ['filter'],
    RETURN_DOM_FRAGMENT: true,
  })
  if (!tree) throw Error()
  const svg = tree.firstElementChild
  if (!(svg instanceof SVGSVGElement) || tree.childElementCount !== 1) throw Error()
  const { x, y, width, height } = svg.viewBox.baseVal
  if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0 || width > 32000 || height > 32000)
    throw Error()
  for (const sheet of svg.querySelectorAll('style')) {
    const css = new CSSStyleSheet()
    css.replaceSync(sheet.textContent ?? '')
    for (const rule of css.cssRules) {
      if (!(rule instanceof CSSStyleRule)) continue
      for (const node of tree.querySelectorAll(rule.selectorText)) applyPaint(node, rule.style)
    }
    sheet.remove()
  }
  // CSP can leave a style attribute unparsed. Read it on a detached declaration
  // and copy only supported presentation properties.
  const inline = document.createElement('span').style
  for (const node of [svg, ...svg.querySelectorAll('*')]) {
    if (!(node instanceof SVGElement)) throw Error()
    const attributes = node.getAttribute('style')
    if (attributes) {
      inline.cssText = attributes
      applyPaint(node, inline)
    }
    for (const attr of [...node.attributes]) {
      if (attr.name === 'xmlns') continue
      if (attr.namespaceURI || /^on|^(?:style|href|src|tabindex)$/i.test(attr.name) || !safeValue(attr.value)) {
        node.removeAttributeNode(attr)
      }
    }
  }
  svg.setAttribute('width', String(Math.ceil(width)))
  svg.setAttribute('height', String(Math.ceil(height)))
  const surface = document.createElementNS('http://www.w3.org/2000/svg', 'rect')
  for (const [name, value] of Object.entries({ x, y, width, height, fill: background }))
    surface.setAttribute(name, String(value))
  svg.prepend(surface)
  const markup = new XMLSerializer().serializeToString(svg)
  const bytes = new TextEncoder().encode(markup)
  if (bytes.length > 4 * 1024 * 1024) throw Error()
  let binary = ''
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192))
  return { svg: markup, src: 'data:image/svg+xml;base64,' + btoa(binary), width, height }
}

async function draw(source: string) {
  const root = document.documentElement
  const style = getComputedStyle(root)
  const color = (name: string) => style.getPropertyValue('--' + name).trim()
  const background = color('surface')
  const ink = color('ink')
  const line = color('muted')
  const accent = color('accent')
  const tint = color('tint')
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: 'strict',
    htmlLabels: false,
    suppressErrorRendering: true,
    maxTextSize: 16000,
    maxEdges: 350,
    theme: 'base',
    fontFamily: '-apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif',
    themeVariables: {
      darkMode: root.dataset.theme === 'night',
      background,
      textColor: ink,
      primaryColor: tint,
      primaryBorderColor: accent,
      primaryTextColor: ink,
      secondaryColor: color('soft'),
      secondaryTextColor: ink,
      tertiaryColor: background,
      tertiaryTextColor: ink,
      lineColor: line,
      edgeLabelBackground: background,
      actorBkg: tint,
      actorTextColor: ink,
      actorBorder: accent,
      actorLineColor: line,
      signalColor: line,
      signalTextColor: ink,
      noteBkgColor: color('caution'),
      noteTextColor: ink,
      pie1: tint,
      pie2: color('positive'),
      pie3: color('caution'),
      pie4: color('negative'),
      pieStrokeColor: line,
      pieOuterStrokeColor: line,
      pieStrokeWidth: '1px',
      pieOpacity: 1,
      pieSectionTextColor: ink,
      pieLegendTextColor: ink,
      pieTitleTextColor: ink,
    },
  })
  const host = document.createElement('div')
  host.className = 'diagram-measure'
  host.inert = true
  document.body.append(host)
  try {
    const { svg } = await mermaid.render('aria_diagram_' + ++serial, source, host)
    return staticDiagram(svg, background)
  } finally {
    host.remove()
  }
}
export function renderDiagram(source: string, signal: AbortSignal) {
  const task = queue.then(() => {
    signal.throwIfAborted()
    return draw(source)
  })
  queue = task.then(
    () => {},
    () => {},
  )
  return task
}
