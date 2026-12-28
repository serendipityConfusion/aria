export const maxStepLimit: number
export function validStepLimit(value: unknown): value is number
export function automaticStepLimit(directorySelected: boolean): number
export function checkKind(command: string): import('./index.js').ProjectCommand['check']
