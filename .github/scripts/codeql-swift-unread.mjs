#!/usr/bin/env node
// Print the source files of the Swift modules that the CodeQL extractor did
// not read, one path on each line.
//
// The CodeQL tracer starts one extractor process for each call of the Swift
// compiler. A process that stops early (an assertion in the extractor) reads
// no source file of its module, and the build still passes. Such a process
// writes only the first line of its log. A process that ends correctly also
// writes its arguments, with the module name.
//
// This script compares the modules that xcodebuild compiled with the modules
// that have such a complete log. The workflow then compiles the other modules
// again. See codeql-native.yml.
//
// Usage: node .github/scripts/codeql-swift-unread.mjs <extractor log directory> <xcodebuild log>...

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const [logDir, ...buildLogs] = process.argv.slice(2)
if (!logDir || buildLogs.length === 0) {
  console.error('Usage: codeql-swift-unread.mjs <extractor log directory> <xcodebuild log>...')
  process.exit(2)
}

// xcodebuild prints each argument with a backslash before a special character.
const unescape = text => text.replace(/\\(.)/g, '$1')

// Split a command line of the xcodebuild log into its arguments. A loop does
// this, not a regular expression: an expression for "escaped character or
// other character" has two ways to match a backslash, and its run time can
// grow exponentially.
const splitArguments = command => {
  const args = []
  let current = ''
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]
    if (char === '\\' && index + 1 < command.length) {
      index += 1
      current += command[index]
    } else if (char === ' ') {
      if (current) args.push(current)
      current = ''
    } else {
      current += char
    }
  }
  if (current) args.push(current)
  return args
}

// Module name -> path of the file that lists the sources of the module.
const compiled = new Map()
for (const buildLog of buildLogs) {
  for (const line of readFileSync(buildLog, 'utf8').split('\n')) {
    const command = line.trimStart()
    if (!command.startsWith('builtin-SwiftDriver -- ')) continue
    const args = splitArguments(command)
    const nameIndex = args.indexOf('-module-name')
    const moduleName = nameIndex === -1 ? undefined : args[nameIndex + 1]
    const fileList = args.find(arg => arg.startsWith('@') && arg.endsWith('.SwiftFileList'))?.slice(1)
    if (moduleName && fileList) compiled.set(moduleName, fileList)
  }
}
if (compiled.size === 0) {
  console.error('::error::No Swift driver call in the xcodebuild logs. Correct codeql-swift-unread.mjs.')
  process.exit(1)
}

const logFiles = readdirSync(logDir, { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile() && entry.name.endsWith('.log'))
  .map(entry => join(entry.parentPath, entry.name))

const read = new Set()
let stopped = 0
for (const logFile of logFiles) {
  const text = readFileSync(logFile, 'utf8')
  if (!text.includes('[extractor/')) continue
  const call = text.match(/calling extractor with arguments "(.*)"/)?.[1]
  if (!call) {
    stopped += 1
    continue
  }
  const moduleName = call.match(/(?:^| )-module-name (\S+)/)?.[1]
  if (moduleName) read.add(moduleName)
}

const unread = [...compiled.keys()].filter(moduleName => !read.has(moduleName))
console.error(
  `Swift modules: ${compiled.size} compiled, ${unread.length} not read. Stopped extractor processes: ${stopped}.`
)

for (const moduleName of unread) {
  const fileList = compiled.get(moduleName)
  console.error(`Not read: ${moduleName}`)
  if (!existsSync(fileList)) {
    console.error(`::warning::No source list for ${moduleName} at ${fileList}`)
    continue
  }
  for (const line of readFileSync(fileList, 'utf8').split('\n')) {
    // The list has one path on each line, in quotation marks if it has a space.
    const source = unescape(line.trim().replace(/^(['"])(.*)\1$/, '$2'))
    if (source.endsWith('.swift') && existsSync(source)) console.log(source)
  }
}
