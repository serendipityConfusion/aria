import { asksWritePreview, requestsFileWrite } from '../platform/file-write-request.js'
import { CalendarService, calendarTool } from '../modules/tools/internal/calendar.js'
import { fileCapabilities } from '../modules/tools/internal/session-files.js'
import type { ToolDecl } from '../modules/plugins/contract/index.js'

type DevicePlugin = {
  id: string
  inheritWrite?: (tool: string, request: string) => boolean
  schemas: (tools: readonly ToolDecl[]) => { id: string; description: string; inputSchema: object }[]
}
export const calendarProvider = {
  id: 'calendar',
  owns: (id: string) => id.startsWith('calendar.'),
  policy: () => ({ dispatchTimeoutMs: 30000, executionTimeoutMs: 30000, maxRetries: 0 }),
  accepts: calendarTool,
  create: (...args: ConstructorParameters<typeof CalendarService>) => new CalendarService(...args),
  schemas: (tools: readonly ToolDecl[]) =>
    tools
      .filter((t) => calendarTool(t, '1.0.0'))
      .map(({ id, description, inputSchema }) => ({ id, description, inputSchema })),
}
const devicePlugins: DevicePlugin[] = [
  {
    id: 'files',
    schemas: () => fileCapabilities(true, true, '', true),
    inheritWrite(tool, request) {
      if (tool !== 'files.write') return false
      if (!requestsFileWrite(request) || !fileCapabilities(true, true, request, true).some((t) => t.id === tool))
        throw Error('PERMISSION_DENIED')
      return !asksWritePreview(request)
    },
  },
  calendarProvider,
]
export function deviceRegistry(enabled: readonly string[], tools: readonly ToolDecl[]) {
  const owners = new Map<string, DevicePlugin>()
  const schemas = devicePlugins.flatMap((plugin) => {
    if (!enabled.includes(plugin.id)) return []
    const definitions = plugin.schemas(tools)
    for (const { id } of definitions) {
      if (owners.has(id)) throw Error('DUPLICATE_TOOL')
      owners.set(id, plugin)
    }
    return definitions
  })
  return {
    schemas,
    authorize(tool: string, request: string) {
      const owner = owners.get(tool)
      if (!owner) throw Error('PERMISSION_DENIED')
      return owner.inheritWrite?.(tool, request) ?? false
    },
  }
}
