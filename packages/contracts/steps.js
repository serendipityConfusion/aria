export const maxStepLimit = 128
export function validStepLimit(value) {
  return Number.isInteger(value) && value >= 1 && value <= maxStepLimit
}
export function automaticStepLimit(directorySelected) {
  return directorySelected ? 32 : 8
}

// Labels describe the command, never infer individual test results from stdout.
export function checkKind(command) {
  const text = command.trim()
  if (
    !/^[\w./:@ -]+$/u.test(text) ||
    /skipTests|skip-tests|--dry-run|--help|--version|--no-run|--list|--collect-only|(?:^| )-(?:n|h|t)(?: |$)/u.test(
      text,
    )
  )
    return
  if (/^(?:pytest|py\.test|ctest|vitest run|node --test|python3? -m (?:pytest|unittest))(?: |$)/u.test(text))
    return 'test'
  const match =
    /^(?:make|gmake|npm|pnpm|yarn|bun|go|cargo|swift|dotnet|mvn|\.\/mvnw|gradle|\.\/gradlew) (?:-r )?(?:run )?([\w:-]+)(?: |$)/u.exec(
      text,
    )
  const target = match?.[1] ?? ''
  if (/^(?:test|desktop-test|test[:-](?:unit|e2e|ci|integration))$/u.test(target)) return 'test'
  if (/^(?:build|desktop-build|compile|package|assemble)$/u.test(target)) return 'build'
  if (/^(?:check|typecheck|verify|lint)$/u.test(target) || text === 'tsc --noEmit') return 'check'
}
