#!/usr/bin/env node
// Fail when a CodeQL scan did not extract a first-party native source file.
//
// CodeQL reads Kotlin and Swift from a traced build. A build can pass while
// the extractor drops files, and the scan then reports "no alerts" for code
// that it did not read. This script compares the "extracted files" list of
// the SARIF output with the tracked source files.
//
// The Swift extractor can also stop in the middle of a module (see
// codeql-native.yml). The source file that it had claimed then has an empty
// TRAP file, but CodeQL can still list that file as extracted. The optional
// third argument is a list of the empty TRAP files, relative to the TRAP
// directory. A required file in that list counts as not read.
//
// Usage: node .github/scripts/check-codeql-coverage.mjs <sarif directory> <kotlin|swift> [<empty TRAP file list>]

import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const REQUIRED = {
  kotlin: [
    // Hand-written Android sources of the packages.
    /^packages\/[^/]+\/android\/src\/main\/.+\.(kt|java)$/
  ],
  swift: [
    /^ios\/BSVWallet\/.+\.swift$/,
    // Hand-written iOS sources of the packages.
    /^packages\/[^/]+\/ios\/.+\.swift$/,
    // Swift packages (the Safari bridge queue).
    /^packages\/[^/]+\/swift\/[^/]+\/Sources\/.+\.swift$/
  ]
}

// Files that no scan build compiles yet. Remove a line when a build covers it.
const KNOWN_GAPS = {
  kotlin: new Map(),
  swift: new Map([
    ['packages/expo-safari-wallet-bridge/ios/BsvBridgeModule.swift', 'the BsvBridge pod is not in the app Podfile']
  ])
}

const [sarifDir, language, emptyTrapList] = process.argv.slice(2)
if (!sarifDir || !REQUIRED[language]) {
  console.error('Usage: check-codeql-coverage.mjs <sarif directory> <kotlin|swift> [<empty TRAP file list>]')
  process.exit(2)
}
if (emptyTrapList && !existsSync(emptyTrapList)) {
  console.error(`::error::No empty TRAP file list at ${emptyTrapList}`)
  process.exit(1)
}

// Repository paths of the source files that a stopped extractor process
// claimed. A TRAP file of a source is "sources<absolute source path>.trap".
const stopped = new Set()
if (emptyTrapList) {
  const prefix = `sources${process.cwd()}/`
  for (const line of readFileSync(emptyTrapList, 'utf8').split('\n')) {
    if (line.startsWith(prefix) && line.endsWith('.trap')) stopped.add(line.slice(prefix.length, -'.trap'.length))
  }
}

const sarifFiles = readdirSync(sarifDir).filter(name => name.endsWith('.sarif'))
if (sarifFiles.length === 0) {
  console.error(`::error::No SARIF file in ${sarifDir}`)
  process.exit(1)
}

const extracted = new Set()
for (const name of sarifFiles) {
  const sarif = JSON.parse(readFileSync(join(sarifDir, name), 'utf8'))
  for (const run of sarif.runs ?? []) {
    for (const invocation of run.invocations ?? []) {
      for (const note of invocation.toolExecutionNotifications ?? []) {
        if (!note.descriptor?.id?.endsWith('/successfully-extracted-files')) continue
        for (const location of note.locations ?? []) {
          const uri = location.physicalLocation?.artifactLocation?.uri
          if (uri) extracted.add(decodeURIComponent(uri))
        }
      }
    }
  }
}

const tracked = execFileSync('git', ['ls-files', '-z'], { maxBuffer: 256 * 1024 * 1024 })
  .toString('utf8')
  .split('\0')
  .filter(Boolean)

const required = tracked.filter(file => REQUIRED[language].some(pattern => pattern.test(file)))
const knownGaps = KNOWN_GAPS[language]
const isRead = file => extracted.has(file) && !stopped.has(file)
const missing = required.filter(file => !isRead(file) && !knownGaps.has(file))
const staleGaps = [...knownGaps.keys()].filter(isRead)

console.log(`CodeQL extracted ${extracted.size} files in total.`)
console.log(
  `First-party ${language} source files: ${required.length} tracked, ${required.length - missing.length - (knownGaps.size - staleGaps.length)} extracted.`
)
for (const [file, reason] of knownGaps) {
  if (!isRead(file)) console.log(`Known gap: ${file} (${reason})`)
}
if (stopped.size > 0) {
  console.log(`Source files that a stopped extractor process claimed (not read in full): ${stopped.size}`)
  for (const file of [...stopped].sort()) console.log(`  ${file}`)
}
for (const file of staleGaps) {
  console.log(`::warning file=${file}::The scan now extracts this file. Remove it from KNOWN_GAPS.`)
}

if (required.length === 0) {
  console.error('::error::No tracked source file matches the patterns. Correct REQUIRED.')
  process.exit(1)
}
if (missing.length > 0) {
  for (const file of missing) {
    const cause = stopped.has(file) ? 'The extractor stopped in this file' : 'CodeQL did not extract this file'
    console.error(`::error file=${file}::${cause}, so the scan did not read it.`)
  }
  console.error(`${missing.length} first-party ${language} source files are not in the scan.`)
  process.exit(1)
}
console.log('Every required file is in the scan.')
