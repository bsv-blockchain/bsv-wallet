#!/usr/bin/env bash
# Warm-up for the CodeQL Swift extractor. Run it after the CodeQL init step and
# before the traced app build.
#
# Why: the extractor stops with an assertion (SIGABRT in the Clang importer,
# seen with CodeQL 2.27.6) in the first compiler calls in C++ interop mode.
# The stops are in the C++ standard library: the Clang module `std` and its
# Swift overlay `CxxStdlib`. A stopped extractor loses every source file of
# its module. The extractor claims each imported module before it reads it,
# and a stopped process keeps its claim. Later compiler calls skip the claimed
# modules and pass. This script makes small throwaway modules take these
# stops, so that the modules of the app do not. It does not protect a module
# of the app from a defect in its own C++ headers: the later passes of the
# app build do that (codeql-native.yml).
#
# One swiftc call can start more than one compiler process, and each of them
# starts the extractor. The script passes when the extractor reads two warm-up
# modules in sequence to the end. If that does not occur, it fails here, before
# the long app build.
#
# Measured on macos-26 with Xcode 26.6: two stops in attempt 1, then no stop.
# Remove this script when a later CodeQL version does not have the assertion:
# the script then passes with attempts 1 and 2 and reports 0 failed attempts.
set -euo pipefail

LOG_DIR="${CODEQL_EXTRACTOR_SWIFT_LOG_DIR:?Run this after the CodeQL init step.}"
INCLUDE_DIR="${SWIFT_TOOLCHAIN_INCLUDE:?Set SWIFT_TOOLCHAIN_INCLUDE to the usr/include directory of the Xcode toolchain.}"
WORK="${RUNNER_TEMP:?}/codeql-swift-warmup"
SDK="$(xcrun --sdk iphonesimulator --show-sdk-path)"
SWIFTC="$(xcrun --find swiftc)"
MAX_ATTEMPTS=8
passes=0
failures=0

mkdir -p "$WORK"
for attempt in $(seq 1 "$MAX_ATTEMPTS"); do
  module="CodeqlWarmup${attempt}"
  src="$WORK/${module}.swift"
  # The system frameworks that the C++ interop modules of this repository import.
  cat >"$src" <<SWIFT
import CoreBluetooth
import CoreNFC
import CryptoKit
import Foundation
import Network
import Security
import os.log

public func codeqlWarmup${attempt}() -> Bool { NFCReaderSession.readingAvailable }
SWIFT
  "$SWIFTC" -target arm64-apple-ios16.4-simulator -sdk "$SDK" \
    -module-cache-path "$WORK/module-cache" -swift-version 5 -parse-as-library -wmo \
    -cxx-interoperability-mode=default -Xcc -std=c++20 -Xcc -isystem -Xcc "$INCLUDE_DIR" \
    -emit-module -emit-module-path "$WORK/${module}.swiftmodule" -module-name "$module" \
    -c "$src" -o "$WORK/${module}.o"
  # The extractor writes "> <file>" to its log when it reads a source file.
  if grep -rqF "> ${src}" "$LOG_DIR"; then
    passes=$((passes + 1))
    echo "The extractor read warm-up module ${attempt}."
    if [[ $passes -ge 2 ]]; then
      echo "Warm-up complete. Failed attempts: ${failures}."
      exit 0
    fi
  else
    passes=0
    failures=$((failures + 1))
    echo "The extractor did not read warm-up module ${attempt}."
  fi
done

echo "::error::The CodeQL Swift extractor did not read a warm-up module in ${MAX_ATTEMPTS} attempts."
exit 1
