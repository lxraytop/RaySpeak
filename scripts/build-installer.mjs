// 构建 RaySpeak 安装程序：编译安装器外壳，再把应用文件压缩后追加到它的尾部。
//
//   node scripts/build-installer.mjs            # 编译 + 打包
//   node scripts/build-installer.mjs --skip-build
//   node scripts/build-installer.mjs --app <rayspeak.exe> --volc <volc 目录> --out <输出目录>
//
// 产物：dist-installer/RaySpeak-Setup-<版本>.exe（单文件，自解压）。
//
// 追加格式与 installer/src/payload.rs 一一对应：
//   [PE][数据块…][索引 JSON][索引长度 u32 LE][魔数 "RSPKPY01"]

import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { deflateRawSync } from 'node:zlib'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const MAGIC = 'RSPKPY01'

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`)
  return index > 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback
}

const version = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).version
const installerDir = path.join(root, 'installer')
const shellExe = path.join(installerDir, 'target', 'release', 'rayspeak-installer.exe')
const appExe = path.resolve(arg('app', path.join(root, 'src-tauri', 'target', 'release', 'rayspeak.exe')))
const volcDir = path.resolve(arg('volc', path.join(root, 'src-tauri', 'resources', 'volc')))
const outDir = path.resolve(arg('out', path.join(root, 'dist-installer')))
const skipBuild = process.argv.includes('--skip-build')

function findWindowsToolchainBins() {
  const bins = []
  const kits = 'C:/Program Files (x86)/Windows Kits/10/bin'
  if (existsSync(kits)) {
    const versions = readdirSync(kits).sort()
    const latest = versions[versions.length - 1]
    if (latest) bins.push(path.join(kits, latest, 'x64'))
  }
  const vswhere = 'C:/Program Files (x86)/Microsoft Visual Studio/Installer/vswhere.exe'
  if (existsSync(vswhere)) {
    try {
      const vsRoot = execFileSync(vswhere, [
        '-latest',
        '-products',
        '*',
        '-property',
        'installationPath',
      ], { encoding: 'utf8' }).trim()
      const tools = path.join(vsRoot, 'VC/Tools/MSVC')
      if (vsRoot && existsSync(tools)) {
        const versions = readdirSync(tools).sort()
        const latest = versions[versions.length - 1]
        if (latest) bins.push(path.join(tools, latest, 'bin/HostX64/x64'))
      }
    } catch {
      /* vswhere 不可用时退回默认路径 */
    }
  }
  return bins.filter((bin) => existsSync(bin))
}

function buildShell() {
  const env = { ...process.env }
  env.RUSTUP_HOME ??= 'F:/dev/rustup'
  env.CARGO_HOME ??= 'F:/dev/cargo'
  const bins = findWindowsToolchainBins()
  if (bins.length) {
    // Windows 的进程环境里键名通常是 `Path`，不是 `PATH`；直接新增 `env.PATH`
    // 会留下两个大小写不同的键，子进程的 cargo.exe 仍拿不到补齐后的目录。
    const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'PATH'
    env[pathKey] = [...bins, env[pathKey] ?? ''].join(';')
  }
  const cargo = process.platform === 'win32' ? 'cargo.exe' : 'cargo'
  console.log('[installer] cargo build --release …')
  const result = spawnSync(cargo, ['build', '--release'], {
    cwd: installerDir,
    env,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  })
  if (result.status !== 0) {
    throw new Error(`安装器编译失败（退出码 ${result.status}）`)
  }
}

function walk(dir, prefix = '') {
  const files = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) files.push(...walk(full, relative))
    else if (entry.isFile()) files.push({ full, relative })
  }
  return files
}

function collectEntries() {
  if (!existsSync(appExe)) {
    throw new Error(`找不到主程序 ${appExe}（先跑 npm run app:build 或用 --app 指定）`)
  }
  const entries = [{ full: appExe, relative: 'RaySpeak.exe' }]
  if (existsSync(volcDir)) {
    for (const file of walk(volcDir)) {
      entries.push({ full: file.full, relative: `volc/${file.relative}` })
    }
  } else {
    console.warn('[installer] 未找到 volc 资源目录，安装包将不含火山 veRTC（麦克风不可用）')
  }
  return entries
}

function pack() {
  if (!existsSync(shellExe)) throw new Error(`找不到安装器外壳 ${shellExe}`)
  const shell = readFileSync(shellExe)
  const chunks = [shell]
  let offset = shell.length
  const index = { base: shell.length, appVersion: version, entries: [] }

  for (const item of collectEntries()) {
    const raw = readFileSync(item.full)
    const packed = deflateRawSync(raw, { level: 9 })
    // 压不动就原样存，避免体积反涨
    const useDeflate = packed.length < raw.length
    const block = useDeflate ? packed : raw
    index.entries.push({
      path: item.relative,
      offset,
      size: block.length,
      original: raw.length,
      deflate: useDeflate,
    })
    chunks.push(block)
    offset += block.length
    console.log(
      `[installer] ${item.relative.padEnd(46)} ${(raw.length / 1048576).toFixed(2).padStart(8)} MB` +
        (useDeflate ? ` → ${(block.length / 1048576).toFixed(2)} MB` : '（原样存储）'),
    )
  }

  const indexJson = Buffer.from(JSON.stringify(index), 'utf8')
  // 尾部 12 字节 = 魔数(8) + 索引长度(4)，小端
  const tail = Buffer.alloc(12)
  tail.write(MAGIC, 0, 'ascii')
  tail.writeUInt32LE(indexJson.length, 8)
  chunks.push(indexJson, tail)

  mkdirSync(outDir, { recursive: true })
  const output = path.join(outDir, `RaySpeak-Setup-${version}.exe`)
  writeFileSync(output, Buffer.concat(chunks))
  const total = statSync(output).size
  console.log(`[installer] 完成：${output}`)
  console.log(`[installer] 体积 ${(total / 1048576).toFixed(1)} MB，条目 ${index.entries.length} 个`)
}

if (!skipBuild) buildShell()
pack()
