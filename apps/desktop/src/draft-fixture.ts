import { randomUUID } from 'node:crypto'
export function draftFixture({
  profile,
  models = [],
}: {
  profile: Record<string, unknown>
  models?: { model: string }[]
}) {
  const localId = randomUUID()
  const version = randomUUID()
  return {
    localId,
    next: {
      localId,
      version,
      binding: version,
      serverRevision: 0,
      profile: { proxy: '', ...profile },
      models: models.map((m) => ({ ...m, binding: randomUUID() })),
    },
  }
}
