import { Ajv2020 } from 'ajv/dist/2020.js'
import { fingerprint } from '../../../platform/hash.js'
import type { ToolDecl } from '../../plugins/contract/index.js'

export function safePath(name: string) {
  return (
    name.length > 0 &&
    [...name].length <= 512 &&
    name.isWellFormed() &&
    !/[\\:\p{Cc}\p{Cf}]/u.test(name) &&
    name.split('/').every((part) => part.length > 0 && !part.startsWith('.'))
  )
}

export function fileProvider() {
  const cache = new Map<string, { validate: (params: unknown) => boolean; output: (value: unknown) => boolean }>()
  return {
    resolve(decl: ToolDecl, version: string) {
      const { target, effect, permission, id, egress, longRunning, ...schema } = decl
      if (effect !== 'read' || longRunning || decl.implementation) return
      const filePlugin = id === 'files.search' || id === 'files.read'
      const checkPath = (name: string) => safePath(name) && (filePlugin || name.endsWith('.md'))
      if (id === 'reports.search' || id === 'files.search') {
        if (
          version !== (filePlugin ? '1.0.0' : '1.1.0') ||
          target !== 'device' ||
          permission !== 'file.search' ||
          egress.kind !== 'none' ||
          fingerprint(schema) !==
            (filePlugin
              ? '60412c90d84f3b3b6ccae3dbb215b14ad526c024d41388f24693258de11ce87e'
              : '7bf2c3e99fe3de2be7c2818939653b54b40341c4dcf36b091f1357ac87d327f6')
        )
          return
        if (!cache.has(id)) {
          const ajv = new Ajv2020({ strict: true, ownProperties: true })
          const output = ajv.compile<{ files: { path: string }[] }>(schema.outputSchema)
          cache.set(id, {
            validate: ajv.compile(schema.inputSchema),
            output: (v) =>
              output(v) &&
              v.files.every((f) => checkPath(f.path)) &&
              new Set(v.files.map((f) => f.path)).size === v.files.length,
          })
        }
        return cache.get(id)
      }
      if (version !== '1.0.0' && !(id === 'reports.read' && version === '1.1.0')) return
      if (id === 'reports.read' || id === 'files.read') {
        if (
          target !== 'device' ||
          permission !== 'file.read' ||
          egress.kind !== 'none' ||
          fingerprint(schema) !==
            (filePlugin
              ? '103f9f038c39c46780ca47b4f917a69668fb9c09bdde2cba5603dc8072d7f204'
              : 'a6bf9188424cb358b1a3369d2f99a7b8236d2a1ea3c249f72bf7f54650e3efb0')
        )
          return
        if (!cache.has(id)) {
          const ajv = new Ajv2020({ strict: true, ownProperties: true })
          const validate = ajv.compile<{ relativePath: string }>(schema.inputSchema)
          cache.set(id, {
            validate: (value) => validate(value) && checkPath(value.relativePath),
            output: ajv.compile(schema.outputSchema),
          })
        }
        return cache.get(id)
      }
    },
  }
}
