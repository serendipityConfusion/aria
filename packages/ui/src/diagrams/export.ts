import { uiHost } from '../host'
import type { Diagram } from './render'

async function png(diagram: Diagram) {
  const image = new Image()
  image.src = diagram.src
  await image.decode()
  const { width, height } = diagram
  const scale = Math.min(2, 4096 / Math.max(width, height), Math.sqrt(8_000_000 / (width * height)))
  const canvas = document.createElement('canvas')
  canvas.width = Math.ceil(width * scale)
  canvas.height = Math.ceil(height * scale)
  const context = canvas.getContext('2d')
  if (!context) throw Error()
  context.drawImage(image, 0, 0, canvas.width, canvas.height)
  return new Promise<Blob>((resolve, reject) =>
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(Error())), 'image/png'),
  )
}

async function encode(file: Blob) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(reader.error)
    reader.onload = () => resolve(String(reader.result).split(',')[1]!)
    reader.readAsDataURL(file)
  })
}

export async function saveDiagram(diagram: Diagram, format: 'png' | 'svg') {
  const file = format === 'png' ? await png(diagram) : new Blob([diagram.svg], { type: 'image/svg+xml' })
  const host = uiHost()
  if (host.kind === 'desktop') {
    if (!host.saveDiagram) throw Error()
    return host.saveDiagram(format, await encode(file))
  }
  const link = document.createElement('a')
  link.href = URL.createObjectURL(file)
  link.download = 'Aria-Mermaid.' + format
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 30000)
  return true
}
