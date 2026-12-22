// Wraps the Tauri CLI so native audio dependencies (libopus) can find CMake.
// Visual Studio Build Tools ships CMake, but not on PATH; locate it via vswhere.

import { execFileSync, spawn } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function firstExisting(candidates) {
  return candidates.find((candidate) => candidate && existsSync(candidate))
}

function findCmake() {
  const candidates = [process.env.CMAKE]
  const vswhere =
    'C:/Program Files (x86)/Microsoft Visual Studio/Installer/vswhere.exe'
  if (existsSync(vswhere)) {
    try {
      const root = execFileSync(
        vswhere,
        ['-latest', '-products', '*', '-property', 'installationPath'],
        { encoding: 'utf8' },
      ).trim()
      if (root) {
        candidates.push(
          path.join(
            root,
            'Common7/IDE/CommonExtensions/Microsoft/CMake/CMake/bin/cmake.exe',
          ),
        )
      }
    } catch {
      /* vswhere unavailable */
    }
  }
  candidates.push('C:/Program Files/CMake/bin/cmake.exe')
  try {
    const found = execFileSync('where', ['cmake'], { encoding: 'utf8' })
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
    candidates.push(...found)
  } catch {
    /* cmake not on PATH */
  }
  return firstExisting(candidates)
}

const env = {
  ...process.env,
  // CMake 4 rejects opus' `cmake_minimum_required(VERSION 3.1)`.
  CMAKE_POLICY_VERSION_MINIMUM: process.env.CMAKE_POLICY_VERSION_MINIMUM ?? '3.5',
}
const cmake = findCmake()
if (cmake) env.CMAKE = cmake
else console.warn('[rayspeak] CMake not found; native audio may fail to build')

// tauri-build 需要 rc.exe（资源编译），cc 需要 cl.exe（volc shim）。
// 普通 PowerShell/CMD 里这两者都不在 PATH，这里用安装目录补齐。
function findWindowsToolchainBins() {
  const bins = []
  const kits = 'C:/Program Files (x86)/Windows Kits/10/bin'
  if (existsSync(kits)) {
    const versions = readdirSync(kits).sort()
    const latest = versions[versions.length - 1]
    if (latest) bins.push(path.join(kits, latest, 'x64'))
  }
  const vswhere =
    'C:/Program Files (x86)/Microsoft Visual Studio/Installer/vswhere.exe'
  if (existsSync(vswhere)) {
    try {
      const vsRoot = execFileSync(
        vswhere,
        ['-latest', '-products', '*', '-property', 'installationPath'],
        { encoding: 'utf8' },
      ).trim()
      const tools = path.join(vsRoot, 'VC/Tools/MSVC')
      if (vsRoot && existsSync(tools)) {
        const versions = readdirSync(tools).sort()
        const latest = versions[versions.length - 1]
        if (latest) bins.push(path.join(tools, latest, 'bin/HostX64/x64'))
      }
    } catch {
      /* vswhere unavailable */
    }
  }
  return bins.filter((bin) => existsSync(bin))
}

const toolchainBins = findWindowsToolchainBins()
// Windows 环境块里 PATH 通常以 `Path` 的写法出现。Node 的 process.env 在
// Windows 上按原始大小写枚举键；直接新增一个 `env.PATH` 会留下两个仅大小写
// 不同的键，子进程（cargo）看到的 PATH 可能仍是未补齐工具链的旧值。
// 统一改写已有的那个键，避免 Tauri CLI 报 `program not found`。
const pathKey =
  Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'PATH'
if (toolchainBins.length) {
  env[pathKey] = [...toolchainBins, env[pathKey] ?? ''].join(';')
} else {
  console.warn('[rayspeak] MSVC/Windows SDK bin not found; audio shim may fail to build')
}

const cli = path.join(root, 'node_modules', '@tauri-apps', 'cli', 'tauri.js')
const child = spawn(process.execPath, [cli, ...process.argv.slice(2)], {
  stdio: 'inherit',
  env,
  cwd: root,
})
child.on('exit', (code) => process.exit(code ?? 0))
