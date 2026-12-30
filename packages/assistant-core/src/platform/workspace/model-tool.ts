export function tool(id: string, description: string, properties: Record<string, object>) {
  return {
    id,
    version: '1.0.0',
    description: id + ' · ' + description,
    inputSchema: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false },
  }
}
export const string = { type: 'string', minLength: 1 }
