export const maxStepLimit = 128
export function validStepLimit(value) {
  return Number.isInteger(value) && value >= 1 && value <= maxStepLimit
}
export function automaticStepLimit(directorySelected) {
  return directorySelected ? 32 : 8
}
