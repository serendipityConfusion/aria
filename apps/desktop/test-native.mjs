// Command Line Tools includes swiftc but may not include XCTest.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const cwd = new URL('./src-tauri/native/macos/', import.meta.url)
const dir = mkdtempSync(join(tmpdir(), 'aria-native-'))
try {
  const files = readdirSync(new URL('Calendar/', cwd)).filter((name) => name.endsWith('.swift'))
  const binary = join(dir, 'calendar-tests')
  execFileSync(
    'xcrun',
    [
      '--sdk',
      'macosx',
      'swiftc',
      '-swift-version',
      '6',
      '-warnings-as-errors',
      '-parse-as-library',
      'Bridge.swift',
      ...files.map((name) => join('Calendar', name)),
      'Tests/CalendarTests.swift',
      '-o',
      binary,
    ],
    { cwd, stdio: 'inherit' },
  )
  execFileSync(binary, [], { cwd, stdio: 'inherit' })
} finally {
  rmSync(dir, { recursive: true, force: true })
}
