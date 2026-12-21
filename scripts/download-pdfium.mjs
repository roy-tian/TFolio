import {
  copyFileSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { createHash } from "node:crypto"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { spawnSync } from "node:child_process"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"

// src-tauri/engine/src/pdfium/engine/text_runs.rs replays this build's text
// extraction; read its header before bumping.
const PDFIUM_BUILD = "8179"
const repositoryRoot = resolve(import.meta.dirname, "..")
const outputDirectory = join(
  repositoryRoot,
  "src-tauri",
  "resources",
  "pdfium",
)

function readTargetArgument() {
  const targetIndex = process.argv.indexOf("--target")

  if (targetIndex === -1) {
    return null
  }

  const target = process.argv[targetIndex + 1]

  if (!target) {
    throw new Error("--target requires a Rust target triple")
  }

  return target
}

function platformForTarget(target) {
  if (target?.includes("apple-darwin")) {
    return "darwin"
  }

  if (target?.includes("windows")) {
    return "win32"
  }

  if (target?.includes("linux")) {
    return "linux"
  }

  return process.platform
}

function architectureForTarget(target) {
  if (target?.startsWith("aarch64")) {
    return "arm64"
  }

  if (target?.startsWith("x86_64")) {
    return "x64"
  }

  if (target?.startsWith("i686")) {
    return "ia32"
  }

  return process.arch
}

const target = readTargetArgument()
const platform = platformForTarget(target)
const architecture = architectureForTarget(target)
const packages = {
  darwin: {
    arm64: {
      asset: "pdfium-mac-arm64.tgz",
      library: "libpdfium.dylib",
      sha256: "44b7c6f55dd33454d0909728bd0adf6c86a8e141b36f07a6b6f50e228e1dfb46",
    },
    x64: {
      asset: "pdfium-mac-x64.tgz",
      library: "libpdfium.dylib",
      sha256: "b29bbfe37efcad5b443fa3556c0485ec96fc1992d5b19d84df49d48fbed1d0d2",
    },
  },
  linux: {
    arm64: {
      asset: "pdfium-linux-arm64.tgz",
      library: "libpdfium.so",
      sha256: "18bb6d568257b28d14f6c3b8bfb48caf73d4615b319ca4d43b424c2a03431d9f",
    },
    x64: {
      asset: "pdfium-linux-x64.tgz",
      library: "libpdfium.so",
      sha256: "b4766a6bf2856efbcc6c3cc7d6ae9022bdc6bb36ddc1acdd92d1f1873f773f4b",
    },
  },
  win32: {
    arm64: {
      asset: "pdfium-win-arm64.tgz",
      library: "pdfium.dll",
      sha256: "9c659bf0cd9bdefcbf7ec0e4b1675c2961e0fdfd4ce097b411efd9742832fe06",
    },
    ia32: {
      asset: "pdfium-win-x86.tgz",
      library: "pdfium.dll",
      sha256: "bffb1e3a9410dd4a718085d5353e4063b77ccb15f005129f3d0fdfeb1cb2e312",
    },
    x64: {
      asset: "pdfium-win-x64.tgz",
      library: "pdfium.dll",
      sha256: "836a77c9053f624839c66010cddea7b675628a36b8831d2330178bb169d241b6",
    },
  },
}
const selectedPackage = packages[platform]?.[architecture]

if (!selectedPackage) {
  throw new Error(
    `PDFium ${PDFIUM_BUILD} is not configured for ${platform}/${architecture}`,
  )
}

const outputPath = join(outputDirectory, selectedPackage.library)
const versionPath = join(outputDirectory, "VERSION")
const cacheMarker = `${PDFIUM_BUILD}\n${selectedPackage.asset}`

if (
  existsSync(outputPath) &&
  existsSync(versionPath) &&
  readFileSync(versionPath, "utf8").trim() === cacheMarker
) {
  console.log(`PDFium ${PDFIUM_BUILD} is ready at ${outputPath}`)
  process.exit(0)
}

const temporaryDirectory = mkdtempSync(join(tmpdir(), "tfolio-pdfium-"))
const archivePath = join(temporaryDirectory, selectedPackage.asset)
const extractionDirectory = join(temporaryDirectory, "extracted")
const downloadUrl =
  `https://github.com/bblanchon/pdfium-binaries/releases/download/` +
  `chromium%2F${PDFIUM_BUILD}/${selectedPackage.asset}`

try {
  console.log(`Downloading PDFium ${PDFIUM_BUILD} from ${downloadUrl}`)
  const response = await fetch(downloadUrl)

  if (!response.ok) {
    throw new Error(`PDFium download failed with HTTP ${response.status}`)
  }

  if (!response.body) {
    throw new Error("PDFium download returned an empty response body")
  }

  await pipeline(
    Readable.fromWeb(response.body),
    createWriteStream(archivePath),
  )

  const archiveDigest = createHash("sha256")
    .update(new Uint8Array(await Bun.file(archivePath).arrayBuffer()))
    .digest("hex")

  if (archiveDigest !== selectedPackage.sha256) {
    throw new Error(
      `PDFium checksum mismatch: expected ${selectedPackage.sha256}, got ${archiveDigest}`,
    )
  }

  mkdirSync(extractionDirectory)

  const extraction = spawnSync(
    "tar",
    ["-xzf", archivePath, "-C", extractionDirectory],
    { stdio: "inherit" },
  )

  if (extraction.error) {
    throw extraction.error
  }

  if (extraction.status !== 0) {
    throw new Error(`tar exited with status ${extraction.status}`)
  }

  const extractedLibrary = ["lib", "bin", ""]
    .map((directory) =>
      join(extractionDirectory, directory, selectedPackage.library),
    )
    .find(existsSync)

  if (!extractedLibrary) {
    throw new Error(`PDFium archive did not contain ${selectedPackage.library}`)
  }

  mkdirSync(outputDirectory, { recursive: true })
  copyFileSync(extractedLibrary, outputPath)
  writeFileSync(versionPath, `${cacheMarker}\n`)

  const licensePath = join(extractionDirectory, "LICENSE")

  if (existsSync(licensePath)) {
    copyFileSync(licensePath, join(outputDirectory, "LICENSE.pdfium"))
  }

  console.log(`PDFium ${PDFIUM_BUILD} is ready at ${outputPath}`)
} finally {
  rmSync(temporaryDirectory, { force: true, recursive: true })
}
