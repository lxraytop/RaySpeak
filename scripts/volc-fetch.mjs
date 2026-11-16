// 拉取并校验火山 veRTC SDK（运行库 + 模型 + 编译期头文件/导入库）。
//
// 用法：
//   npm run volc:fetch                 # 从本机探针目录复制（默认 ../_volc_probe/verify）
//   npm run volc:fetch -- --from DIR   # 指定 SDK 根目录（含 include/ lib/ bin/）
//   npm run volc:fetch -- --download   # 从官方直链下载（54 MB）
//   npm run volc:fetch -- --force      # 覆盖已存在的文件
//
// 产物：
//   src-tauri/resources/volc/          运行期资源（打包进安装包，不入库）
//   src-tauri/volc-sdk/include|lib     编译期头文件与导入库（不入库）
//
// AppId 不在这里：从 RAYSPEAK_VOLC_APPID 或 src-tauri/resources/volc/appid.txt 读取。

import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const runtimeDir = path.join(root, 'src-tauri/resources/volc')
const sdkDir = path.join(root, 'src-tauri/volc-sdk')
const DOWNLOAD_URL =
  'https://portal.volccdn.com/obj/volcfe/cloud-universal-doc/upload_ea0375d4e0a1dba99e6c4adc082da1b3.zip'

// 固定版本的 SHA256。SDK 升级时这些值会变，脚本会提示加 --force。
const EXPECTED = {
  'VolcEngineRTC.dll': '93cb530007104965978f598aecd129c8f431f6db01de6d91c8895e53e34968da',
  'RTCFFmpeg.dll': 'ae22f9d967b3f1e7a1a940790f7863266fc0b7ec970a743311699af6a9a7b818',
  // 3.60 的静态依赖：缺少它 LoadLibrary 会直接报 0x8007007E。
  'openh264-4.dll': 'abc7558fc05eb6ac1ca9826dc9e8f5354f3b7efe40406ca75cda9c7848e872fe',
  'pthreadVC2.dll': '5361e7c0336748a1ec94d43ddbd8c393f310e2777584936a3a38a9d84f1cec33',
  'AUDIO_MODEL/models/common_ainr.model':
    'a9d2fc07038ccfcb5fc90a6d8da8f05bd5b97a8a59c66b776aa048d9e1967390',
  'AUDIO_MODEL/models/crn.model':
    '3081aaf1665a72443989e600f79a61afd0a542d18ca0caaaca207e8de548af95',
}

const args = process.argv.slice(2)
const force = args.includes('--force')
const download = args.includes('--download')
const fromIndex = args.indexOf('--from')
const explicitSource = fromIndex >= 0 ? args[fromIndex + 1] : process.env.RAYSPEAK_VOLC_SOURCE

const candidates = [
  explicitSource,
  path.join(root, '../_volc_probe/verify'),
  path.join(root, '../VolcEngineRTC'),
].filter(Boolean)

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

function firstExisting(source, relatives) {
  for (const relative of relatives) {
    const candidate = path.join(source, relative)
    if (existsSync(candidate)) return candidate
  }
  return null
}

function copyRuntime(source) {
  const copied = []
  const dllDir = firstExisting(source, ['.', 'bin', 'bin/x64'])
  if (!dllDir) throw new Error(`找不到运行库目录：${source}`)
  for (const file of ['VolcEngineRTC.dll', 'RTCFFmpeg.dll', 'openh264-4.dll', 'pthreadVC2.dll']) {
    const from = path.join(dllDir, file)
    if (!existsSync(from)) throw new Error(`缺少文件：${from}`)
    const to = path.join(runtimeDir, file)
    const expected = EXPECTED[file]
    if (expected) {
      const actual = sha256(from)
      if (actual !== expected) {
        const message = `SHA256 不匹配：${file}\n  期望 ${expected}\n  实际 ${actual}`
        if (!force) throw new Error(`${message}\n如确认要换版本，加 --force`)
        console.warn(`[volc] ${message}（--force，继续）`)
      }
    }
    copyFileSync(from, to)
    copied.push([file, statSync(to).size])
  }
  const models = firstExisting(source, ['bin/AUDIO_MODEL/models', 'bin/x64/AUDIO_MODEL/models', 'AUDIO_MODEL/models'])
  if (!models) throw new Error(`缺少模型目录：${source}`)
  for (const entry of readdirSync(models)) {
    if (!entry.endsWith('.model')) continue
    const from = path.join(models, entry)
    const relative = `AUDIO_MODEL/models/${entry}`
    const to = path.join(runtimeDir, relative)
    const expected = EXPECTED[relative]
    if (expected && sha256(from) !== expected) {
      const message = `SHA256 不匹配：${relative}`
      if (!force) throw new Error(message)
      console.warn(`[volc] ${message}（--force，继续）`)
    }
    mkdirSync(path.dirname(to), { recursive: true })
    copyFileSync(from, to)
    copied.push([relative, statSync(to).size])
  }
  return copied
}

function copySdk(source) {
  const fromInclude = firstExisting(source, ['include', 'bin/include'])
  const fromLib = firstExisting(source, ['lib/x64/VolcEngineRTC.lib'])
  if (!fromInclude || !existsSync(path.join(fromInclude, 'bytertc_engine.h'))) {
    throw new Error(`缺少头文件目录：${source}/include`)
  }
  if (!fromLib) throw new Error(`缺少导入库：${source}/lib/x64/VolcEngineRTC.lib`)
  rmSync(sdkDir, { recursive: true, force: true })
  execFileSync('cmd', ['/c', 'xcopy', fromInclude, path.join(sdkDir, 'include'), '/E', '/I', '/Q', '/Y'], {
    stdio: 'ignore',
  })
  mkdirSync(path.join(sdkDir, 'lib/x64'), { recursive: true })
  copyFileSync(fromLib, path.join(sdkDir, 'lib/x64/VolcEngineRTC.lib'))
}

async function downloadSdk() {
  const target = path.join(tmpdir(), 'rayspeak-volc-sdk.zip')
  console.log(`[volc] 下载 ${DOWNLOAD_URL}`)
  const response = await fetch(DOWNLOAD_URL, { redirect: 'follow' })
  if (!response.ok) throw new Error(`下载失败：HTTP ${response.status}`)
  writeFileSync(target, Buffer.from(await response.arrayBuffer()))
  const unpack = path.join(tmpdir(), `rayspeak-volc-${Date.now()}`)
  mkdirSync(unpack, { recursive: true })
  execFileSync(
    'powershell',
    ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${target}' -DestinationPath '${unpack}' -Force`],
    { stdio: 'inherit' },
  )
  // 压缩包内层级不固定，找到含 include/bytertc_engine.h 的目录。
  const stack = [unpack]
  while (stack.length) {
    const dir = stack.pop()
    if (existsSync(path.join(dir, 'include/bytertc_engine.h')) && existsSync(path.join(dir, 'lib/x64/VolcEngineRTC.lib'))) {
      return dir
    }
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) stack.push(path.join(dir, entry.name))
    }
  }
  throw new Error('压缩包里没有找到 include/ 与 lib/x64/VolcEngineRTC.lib')
}

async function main() {
  let source = candidates.find((candidate) => existsSync(path.join(candidate, 'lib/x64/VolcEngineRTC.lib')))
  if (!source) {
    if (!download) {
      console.error(
        '[volc] 没找到本地 SDK。请用 --from 指定 SDK 根目录（含 include/ lib/ bin/），或加 --download 从官方直链下载。',
      )
      process.exit(1)
    }
    source = await downloadSdk()
  }
  console.log(`[volc] 源目录：${source}`)
  mkdirSync(runtimeDir, { recursive: true })
  const runtime = copyRuntime(source)
  copySdk(source)
  const total = runtime.reduce((sum, [, size]) => sum + size, 0)
  console.log(`[volc] 运行库 ${runtime.length} 个文件，共 ${(total / 1024 / 1024).toFixed(1)} MB`)
  console.log('[volc] 编译期头文件与导入库已就位（src-tauri/volc-sdk）')
  console.log('[volc] AppId 请配置环境变量 RAYSPEAK_VOLC_APPID 或 src-tauri/resources/volc/appid.txt（均不入库）')
}

main().catch((error) => {
  console.error(`[volc] ${error.message}`)
  process.exit(1)
})
