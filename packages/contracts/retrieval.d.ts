import type { PersonalItem, PersonalRef } from './index.js'

export type RetrievalContext = 'draft' | 'manual'
export type RetrievalHit = PersonalRef & { score: number }
export interface RetrievalModel {
  readonly id: string
  readonly access: 'local' | 'manual-only'
  search(input: {
    readonly query: string
    readonly items: readonly PersonalItem[]
    readonly signal?: AbortSignal
  }): readonly RetrievalHit[] | Promise<readonly RetrievalHit[]>
}

export interface MemorySearch {
  search(
    items: readonly PersonalItem[],
    query: string,
    options?: {
      exclude?: readonly string[]
      signal?: AbortSignal
    },
  ): Promise<PersonalItem[]>
}

export function createMemorySearch(context: RetrievalContext, models: readonly RetrievalModel[]): MemorySearch
export const lexicalModel: RetrievalModel
export const draftSearch: MemorySearch
export function hybridModel(
  id: string,
  similarity: (query: string, refs: PersonalRef[]) => Promise<readonly number[]>,
): RetrievalModel
export function bm25Model(): RetrievalModel
export type RetrievalMetadata = { aliases?: readonly string[]; entities?: readonly string[] }
export function metadataModel(lookup?: (item: PersonalRef) => RetrievalMetadata | undefined): RetrievalModel
