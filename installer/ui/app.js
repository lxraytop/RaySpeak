// RaySpeak 安装程序前端：纯原生 JS，无打包步骤。
// 后端命令走 window.__TAURI__.core.invoke（tauri.conf.json 里开了 withGlobalTauri）。

const { invoke } = window.__TAURI__.core
const { listen } = window.__TAURI__.event

const INSTALL_STEPS = [
  { key: 'welcome', title: '欢迎', hint: '准备安装 RaySpeak' },
  { key: 'location', title: '安装位置', hint: '安装目录与快捷方式' },
  { key: 'config', title: '应用配置', hint: '安装后立即生效，之后随时可在设置里改' },
  { key: 'progress', title: '正在安装', hint: '请勿关闭窗口' },
  { key: 'done', title: '安装完成', hint: '' },
]

const UNINSTALL_STEPS = [
  { key: 'confirm', title: '卸载 RaySpeak', hint: '确认要移除的内容' },
  { key: 'progress', title: '正在卸载', hint: '请勿关闭窗口' },
  { key: 'done', title: '卸载完成', hint: '' },
]

const INSTALL_PHASES = [
  { key: 'prepare', label: '准备安装目录' },
  { key: 'extract', label: '写入程序文件' },
  { key: 'config', label: '生成配置与卸载程序' },
  { key: 'shortcut', label: '创建快捷方式' },
  { key: 'registry', label: '写入注册表' },
]

const UNINSTALL_PHASES = [
  { key: 'prepare', label: '准备卸载' },
  { key: 'shortcut', label: '移除快捷方式' },
  { key: 'registry', label: '清理注册表' },
  { key: 'config', label: '清理用户数据' },
  { key: 'files', label: '删除程序文件' },
]

const state = {
  boot: null,
  steps: INSTALL_STEPS,
  index: 0,
  options: {
    dir: '',
    desktopShortcut: true,
    startMenuShortcut: true,
    autostart: false,
    nickname: '',
    server: '',
    denoise: 'rnnoise',
    inputMode: 'vad',
    inputVolume: 100,
    outputVolume: 100,
    shareResolution: 0,
    shareFps: 60,
    shareAudio: true,
    signalPort: 7980,
    volcAppId: '',
  },
  uninstall: { dir: '', keepData: true, killRunning: false },
  dirCheck: null,
  dirChecking: false,
  progress: { phase: 'prepare', percent: 0, file: '', message: '' },
  summary: null,
  error: null,
  busy: false,
}

const $ = (id) => document.getElementById(id)
const body = $('body')
const btnBack = $('btnBack')
const btnNext = $('btnNext')

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '—'
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`
}

const ICONS = {
  sparkles:
    '<svg viewBox="0 0 24 24"><path d="M12 3l1.8 4.7L18.5 9.5l-4.7 1.8L12 16l-1.8-4.7L5.5 9.5l4.7-1.8L12 3z"/><path d="M19 15l.9 2.1L22 18l-2.1.9L19 21l-.9-2.1L16 18l2.1-.9L19 15z"/></svg>',
  check:
    '<svg viewBox="0 0 24 24"><path d="M20 6L9 17l-5-5"/></svg>',
  info: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/></svg>',
  warn: '<svg viewBox="0 0 24 24"><path d="M12 4l9 16H3l9-16z"/><path d="M12 10v4M12 17h.01"/></svg>',
  trash:
    '<svg viewBox="0 0 24 24"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/></svg>',
}

function notice(kind, text) {
  return `<div class="notice ${kind}">${ICONS[kind === 'error' ? 'warn' : kind === 'warn' ? 'warn' : 'info']}<div>${text}</div></div>`
}

// ---------- 渲染 ----------

function renderSteps() {
  $('steps').innerHTML = state.steps
    .map((step, index) => {
      const cls = index === state.index ? 'active' : index < state.index ? 'done' : ''
      return `<li class="${cls}"><span class="index">${index < state.index ? '✓' : index + 1}</span><span>${esc(step.title)}</span></li>`
    })
    .join('')
}

function renderHeader() {
  const step = state.steps[state.index]
  $('stepTitle').textContent = step.title
  $('stepHint').textContent = step.hint
}

function renderFooter() {
  const step = state.steps[state.index].key
  const uninstall = state.boot?.mode === 'uninstall'
  btnBack.className = 'btn ghost'
  btnNext.className = 'btn primary'
  btnBack.disabled = state.busy
  btnNext.disabled = state.busy
  btnBack.style.display = ''
  btnNext.style.display = ''
  $('footerNote').textContent = ''

  if (step === 'welcome') {
    btnBack.textContent = '取消'
    btnNext.textContent = '下一步'
    btnNext.disabled = state.busy || !state.boot?.hasPayload || state.boot?.appRunning
    $('footerNote').textContent = state.boot?.appRunning
      ? '请先退出正在运行的 RaySpeak'
      : `将安装 ${state.boot?.payloadFiles ?? 0} 个文件，约 ${formatBytes(state.boot?.payloadBytes)}`
  } else if (step === 'location') {
    btnBack.textContent = '上一步'
    btnNext.textContent = '下一步'
    btnNext.disabled = state.busy || !dirValid()
  } else if (step === 'config') {
    btnBack.textContent = '上一步'
    btnNext.textContent = '开始安装'
    btnNext.disabled = state.busy || !configValid()
  } else if (step === 'confirm') {
    btnBack.textContent = '取消'
    btnNext.textContent = '卸载'
    btnNext.className = 'btn danger'
    $('footerNote').textContent = state.uninstall.dir
  } else if (step === 'progress') {
    btnBack.textContent = state.error ? '返回' : '取消'
    btnNext.textContent = state.error ? '重试' : '安装中…'
    if (uninstall && !state.error) btnNext.textContent = '卸载中…'
    btnBack.style.display = state.error ? '' : 'none'
    btnNext.disabled = !state.error
  } else if (step === 'done') {
    btnBack.textContent = uninstall ? '' : '打开安装目录'
    btnBack.style.display = uninstall ? 'none' : ''
    btnNext.textContent = uninstall ? '完成' : '启动 RaySpeak'
    $('footerNote').textContent = uninstall ? '' : '首次启动会自动套用刚才的配置'
  }
}

function dirValid() {
  if (!state.options.dir.trim()) return false
  if (state.dirChecking) return false
  return Boolean(state.dirCheck && state.dirCheck.writable)
}

function configValid() {
  return validateServer(state.options.server) === '' && validateNickname(state.options.nickname) === ''
}

function renderBody() {
  const step = state.steps[state.index].key
  const html = {
    welcome: renderWelcome,
    location: renderLocation,
    config: renderConfig,
    confirm: renderConfirm,
    progress: renderProgress,
    done: renderDone,
  }[step]()
  body.innerHTML = `<div class="fade">${html}</div>`
  body.scrollTop = 0
}

function renderWelcome() {
  const boot = state.boot
  const items = [
    ['主程序', 'RaySpeak.exe（Tauri + Rust 媒体栈）'],
    ['语音引擎', 'Opus 编解码、RNNoise 与 DeepFilter 降噪模型'],
    ['屏幕共享', 'WebView2 原生采集 + WebRTC 点对点，高清低延迟'],
    ['音频 SDK', '火山 veRTC 运行库与 AI 降噪模型'],
  ]
  let extra = ''
  if (!boot.hasPayload) {
    extra += notice('error', '安装包损坏：没有找到内置的应用文件。请重新下载安装包。')
  }
  if (boot.existingDir) {
    extra += notice(
      'info',
      `检测到已安装的 RaySpeak${boot.existingVersion ? ` v${esc(boot.existingVersion)}` : ''}（${esc(boot.existingDir)}），继续安装会覆盖它。`,
    )
  }
  if (boot.appRunning) {
    extra += notice('warn', 'RaySpeak 正在运行。请先退出程序，再继续安装。')
  }
  return `
    <div class="hero">
      <div class="hero-icon">${ICONS.sparkles}</div>
      <div>
        <h2>把 RaySpeak 装到这台电脑</h2>
        <p>TeamSpeak 兼容的语音客户端：低延迟语音、频道与私聊、频道文件传输，以及高清低延迟的屏幕共享。</p>
      </div>
    </div>
    ${extra}
    <div class="section">
      <h3>安装内容 <small>共 ${boot.payloadFiles} 个文件，约 ${formatBytes(boot.payloadBytes)}</small></h3>
      <div class="card">
        ${items
          .map(
            ([name, desc]) =>
              `<div class="row"><div class="label">${esc(name)}</div><div class="control" style="font-size:13px;color:var(--ink-2)">${esc(desc)}</div></div>`,
          )
          .join('')}
      </div>
    </div>
  `
}

function renderLocation() {
  return `
    <div class="section" style="margin-top:0">
      <h3>安装位置</h3>
      <div class="card">
        <div class="row">
          <div class="label">安装目录</div>
          <div class="control">
            <div class="path-row">
              <input class="field" id="dirInput" value="${esc(state.options.dir)}" spellcheck="false" />
              <button class="btn ghost" id="btnBrowse" style="flex:none">浏览…</button>
            </div>
          </div>
        </div>
      </div>
      <div class="meta" id="dirMeta"></div>
      <div id="dirError"></div>
    </div>
    <div class="section">
      <h3>快捷方式与启动</h3>
      <div class="card">
        <div class="row">
          <div class="label">创建</div>
          <div class="control">
            <div class="checks">
              <label class="check"><input type="checkbox" data-opt="desktopShortcut" ${state.options.desktopShortcut ? 'checked' : ''} />桌面快捷方式</label>
              <label class="check"><input type="checkbox" data-opt="startMenuShortcut" ${state.options.startMenuShortcut ? 'checked' : ''} />开始菜单快捷方式</label>
              <label class="check"><input type="checkbox" data-opt="autostart" ${state.options.autostart ? 'checked' : ''} />开机自动启动</label>
            </div>
          </div>
        </div>
      </div>
    </div>
  `
}

/** 只刷新目录校验相关的两块，不整页重绘，避免打断正在输入的输入框。 */
function updateDirFeedback() {
  const meta = $('dirMeta')
  const error = $('dirError')
  const input = $('dirInput')
  if (!meta || !error || !input) return
  const check = state.dirCheck
  const parts = []
  if (state.dirChecking) {
    parts.push('<span>正在检查目录…</span>')
  } else if (check?.writable) {
    parts.push(`<span>可用空间 <b>${formatBytes(check.freeBytes)}</b></span>`)
    parts.push(`<span>需要约 <b>${formatBytes(state.boot.payloadBytes)}</b></span>`)
  }
  meta.innerHTML = parts.join('')
  const failed = Boolean(state.options.dir.trim()) && !state.dirChecking && check && !check.writable
  error.innerHTML = failed ? notice('error', esc(check.error || '该目录不可用')) : ''
  input.classList.toggle('invalid', failed)
}

function segmented(name, options, current) {
  return `<div class="segmented" data-seg="${name}">${options
    .map(
      ([value, label]) =>
        `<button type="button" data-value="${value}" class="${String(current) === String(value) ? 'on' : ''}">${label}</button>`,
    )
    .join('')}</div>`
}

function validateServer(value) {
  const text = value.trim()
  if (!text) return ''
  if (/\s/.test(text)) return '服务器地址不能包含空格'
  const parts = text.split(':')
  if (parts.length > 2) return '服务器地址格式应为 host:port'
  if (parts.length === 2 && !/^\d{1,5}$/.test(parts[1])) return '端口必须是数字'
  return ''
}

function validateNickname(value) {
  if (value.trim().length > 30) return '昵称不能超过 30 个字符'
  return ''
}

function renderConfig() {
  const o = state.options
  const serverError = validateServer(o.server)
  const nicknameError = validateNickname(o.nickname)
  return `
    <div class="section" style="margin-top:0">
      <h3>账号与服务器</h3>
      <div class="card">
        <div class="row">
          <div class="label">默认昵称</div>
          <div class="control">
            <input class="field ${nicknameError ? 'invalid' : ''}" id="nickname" value="${esc(o.nickname)}" placeholder="登录时默认填入的名字" maxlength="40" />
          </div>
        </div>
        <div class="row">
          <div class="label">服务器地址</div>
          <div class="control">
            <input class="field ${serverError ? 'invalid' : ''}" id="server" value="${esc(o.server)}" placeholder="${esc(state.boot.defaultServer)}" spellcheck="false" />
          </div>
        </div>
      </div>
      ${serverError ? notice('error', esc(serverError)) : ''}
      ${nicknameError ? notice('error', esc(nicknameError)) : ''}
    </div>

    <div class="section">
      <h3>语音</h3>
      <div class="card">
        <div class="row">
          <div class="label">降噪方式</div>
          <div class="control">
            ${segmented('denoise', [['rnnoise', 'RNNoise'], ['dfn', 'DeepFilter'], ['off', '关闭']], o.denoise)}
          </div>
        </div>
        <div class="row">
          <div class="label">输入模式</div>
          <div class="control">
            ${segmented('inputMode', [['vad', '语音激活'], ['ptt', '按键说话'], ['open', '常开']], o.inputMode)}
          </div>
        </div>
        <div class="row">
          <div class="label">麦克风音量</div>
          <div class="control">
            <input class="slider" type="range" min="0" max="150" step="5" data-slider="inputVolume" value="${o.inputVolume}" />
            <span class="slider-value" data-for="inputVolume">${o.inputVolume}%</span>
          </div>
        </div>
        <div class="row">
          <div class="label">耳机音量</div>
          <div class="control">
            <input class="slider" type="range" min="0" max="150" step="5" data-slider="outputVolume" value="${o.outputVolume}" />
            <span class="slider-value" data-for="outputVolume">${o.outputVolume}%</span>
          </div>
        </div>
      </div>
    </div>

    <div class="section">
      <h3>屏幕共享</h3>
      <div class="card">
        <div class="row">
          <div class="label">默认画质</div>
          <div class="control">
            <select class="field small" id="shareResolution">
              <option value="0" ${o.shareResolution === 0 ? 'selected' : ''}>原画</option>
              <option value="1080" ${o.shareResolution === 1080 ? 'selected' : ''}>1080p</option>
              <option value="720" ${o.shareResolution === 720 ? 'selected' : ''}>720p</option>
            </select>
            ${segmented('shareFps', [[60, '60 帧'], [30, '30 帧']], o.shareFps)}
            <label class="check"><input type="checkbox" data-opt="shareAudio" ${o.shareAudio ? 'checked' : ''} />共享系统声音</label>
          </div>
        </div>
        <div class="row">
          <div class="label">信令端口</div>
          <div class="control">
            <input class="field small" id="signalPort" type="number" min="1024" max="65535" value="${o.signalPort}" />
            <span class="hint" style="margin:0">房主模式在本机监听的端口</span>
          </div>
        </div>
      </div>
    </div>

    <div class="section">
      <h3>高级 <small>一般不用改</small></h3>
      <div class="card">
        <div class="row">
          <div class="label">veRTC AppID</div>
          <div class="control">
            <input class="field" id="volcAppId" value="${esc(o.volcAppId)}" placeholder="留空则沿用安装包内置的 AppID" spellcheck="false" />
          </div>
        </div>
      </div>
    </div>
  `
}

function renderConfirm() {
  const running = state.boot.appRunning
  return `
    <div class="hero">
      <div class="hero-icon">${ICONS.trash}</div>
      <div>
        <h2>从这台电脑移除 RaySpeak</h2>
        <p>程序文件、快捷方式与卸载入口都会被删除。默认保留你的身份、设置与聊天缓存。</p>
      </div>
    </div>
    ${running ? notice('warn', 'RaySpeak 正在运行。可以在下面勾选「强制结束」继续卸载。') : ''}
    <div class="section">
      <h3>要移除的内容</h3>
      <div class="card">
        <div class="row">
          <div class="label">安装目录</div>
          <div class="control" style="font-size:13px;word-break:break-all">${esc(state.uninstall.dir || '未找到安装目录')}</div>
        </div>
        <div class="row">
          <div class="label">用户数据</div>
          <div class="control">
            <div class="checks">
              <label class="check"><input type="checkbox" data-un="keepData" ${state.uninstall.keepData ? 'checked' : ''} />保留身份、设置与聊天缓存</label>
              ${
                running
                  ? `<label class="check"><input type="checkbox" data-un="killRunning" ${state.uninstall.killRunning ? 'checked' : ''} />强制结束正在运行的 RaySpeak</label>`
                  : ''
              }
            </div>
          </div>
        </div>
      </div>
    </div>
  `
}

function renderProgress() {
  const uninstall = state.boot.mode === 'uninstall'
  const phases = uninstall ? UNINSTALL_PHASES : INSTALL_PHASES
  const current = phases.findIndex((phase) => phase.key === state.progress.phase)
  const percent = Math.max(0, Math.min(100, state.progress.percent || 0))
  const list = phases
    .map((phase, index) => {
      const cls = state.progress.phase === 'done' || index < current ? 'done' : index === current ? 'active' : ''
      return `<div class="phase ${cls}"><span class="bullet"></span><span>${phase.label}</span></div>`
    })
    .join('')
  return `
    <div class="progress-wrap">
      <div class="progress-head">
        <span>${esc(state.progress.message || '正在处理…')}</span>
        <b>${percent.toFixed(0)}%</b>
      </div>
      <div class="progress-bar"><i style="width:${percent}%"></i></div>
      <div class="progress-file">${esc(state.progress.file || '')}</div>
    </div>
    <div class="phase-list">${list}</div>
    ${state.error ? notice('error', esc(state.error)) : ''}
  `
}

function renderDone() {
  const uninstall = state.boot.mode === 'uninstall'
  if (uninstall) {
    return `
      <div class="hero">
        <div class="hero-icon">${ICONS.check}</div>
        <div>
          <h2>RaySpeak 已卸载</h2>
          <p>${state.uninstall.keepData ? '用户数据已保留，重新安装后会恢复你的身份与设置。' : '用户数据已一并清除。'}</p>
        </div>
      </div>
    `
  }
  const summary = state.summary
  return `
    <div class="hero">
      <div class="hero-icon">${ICONS.check}</div>
      <div>
        <h2>RaySpeak 安装完成</h2>
        <p>首次启动会自动套用你在向导里填的配置，之后随时可以在设置里修改。</p>
      </div>
    </div>
    <div class="section">
      <h3>安装摘要</h3>
      <div class="done-card">
        <div class="summary-grid">
          <span>版本</span><b>RaySpeak ${esc(summary?.appVersion || state.boot.appVersion)}</b>
          <span>安装目录</span><b>${esc(summary?.dir || state.options.dir)}</b>
          <span>文件</span><b>${summary?.files ?? state.boot.payloadFiles} 个，约 ${formatBytes(summary?.bytes ?? state.boot.payloadBytes)}</b>
          <span>配置文件</span><b>${esc(summary?.configPath || '—')}</b>
        </div>
      </div>
    </div>
  `
}

function render() {
  renderSteps()
  renderHeader()
  renderBody()
  renderFooter()
  if (state.steps[state.index].key === 'location') updateDirFeedback()
}

// ---------- 交互 ----------

let dirTimer = null

async function refreshDirCheck() {
  const dir = state.options.dir.trim()
  if (!dir) {
    state.dirCheck = null
    updateDirFeedback()
    renderFooter()
    return
  }
  state.dirChecking = true
  updateDirFeedback()
  renderFooter()
  try {
    state.dirCheck = await invoke('check_dir', { path: dir })
  } catch (error) {
    state.dirCheck = { exists: false, writable: false, freeBytes: 0, error: String(error) }
  } finally {
    state.dirChecking = false
    updateDirFeedback()
    renderFooter()
  }
}

function scheduleDirCheck() {
  clearTimeout(dirTimer)
  dirTimer = setTimeout(refreshDirCheck, 350)
}

body.addEventListener('input', (event) => {
  const target = event.target
  if (!(target instanceof HTMLElement)) return
  if (target.id === 'dirInput') {
    state.options.dir = target.value
    scheduleDirCheck()
    renderFooter()
  } else if (target.id === 'nickname') {
    state.options.nickname = target.value
    renderFooter()
  } else if (target.id === 'server') {
    state.options.server = target.value
    renderFooter()
  } else if (target.id === 'signalPort') {
    const value = Number(target.value)
    state.options.signalPort = Number.isFinite(value) ? Math.min(65535, Math.max(1024, value)) : 7980
  } else if (target.id === 'volcAppId') {
    state.options.volcAppId = target.value
  } else if (target.id === 'shareResolution') {
    state.options.shareResolution = Number(target.value)
  } else if (target.dataset.slider) {
    const key = target.dataset.slider
    state.options[key] = Number(target.value)
    const label = body.querySelector(`[data-for="${key}"]`)
    if (label) label.textContent = `${target.value}%`
  }
})

body.addEventListener('change', (event) => {
  const target = event.target
  if (!(target instanceof HTMLInputElement)) return
  if (target.dataset.opt) {
    state.options[target.dataset.opt] = target.checked
  } else if (target.dataset.un) {
    state.uninstall[target.dataset.un] = target.checked
    renderFooter()
  }
})

body.addEventListener('click', async (event) => {
  const target = event.target
  if (!(target instanceof HTMLElement)) return
  const segButton = target.closest('.segmented button')
  if (segButton) {
    const host = segButton.closest('.segmented')
    const name = host.dataset.seg
    const raw = segButton.dataset.value
    state.options[name] = name === 'shareFps' ? Number(raw) : raw
    for (const button of host.querySelectorAll('button')) button.classList.toggle('on', button === segButton)
    return
  }
  if (target.id === 'btnBrowse') {
    const picked = await invoke('pick_dir', { start: state.options.dir })
    if (picked) {
      state.options.dir = picked
      render()
      await refreshDirCheck()
    }
  }
})

btnBack.addEventListener('click', async () => {
  const step = state.steps[state.index].key
  if (step === 'welcome' || step === 'confirm') {
    await invoke('window_close')
    return
  }
  if (step === 'progress' && state.error) {
    state.error = null
    state.index = state.boot.mode === 'uninstall' ? 0 : 1
    render()
    return
  }
  if (step === 'done') {
    await invoke('open_path', { path: state.summary?.dir || state.options.dir })
    return
  }
  state.index = Math.max(0, state.index - 1)
  render()
})

btnNext.addEventListener('click', async () => {
  const step = state.steps[state.index].key
  if (step === 'done') {
    if (state.boot.mode === 'uninstall') {
      await invoke('window_close')
      return
    }
    try {
      await invoke('launch_app', { dir: state.summary?.dir || state.options.dir })
    } catch (error) {
      state.error = String(error)
      render()
      return
    }
    await invoke('window_close')
    return
  }
  if (step === 'config') {
    await runInstall()
    return
  }
  if (step === 'confirm') {
    await runUninstall()
    return
  }
  if (step === 'progress') {
    // 出错后的「重试」
    if (state.boot.mode === 'uninstall') await runUninstall()
    else await runInstall()
    return
  }
  state.index = Math.min(state.steps.length - 1, state.index + 1)
  render()
  if (state.steps[state.index].key === 'location') refreshDirCheck()
})

async function runInstall() {
  state.busy = true
  state.error = null
  state.progress = { phase: 'prepare', percent: 0, file: '', message: '正在准备安装目录…' }
  state.index = INSTALL_STEPS.findIndex((step) => step.key === 'progress')
  render()
  try {
    state.summary = await invoke('start_install', { options: state.options })
    state.busy = false
    state.index = INSTALL_STEPS.findIndex((step) => step.key === 'done')
    render()
  } catch (error) {
    state.busy = false
    state.error = String(error)
    render()
  }
}

async function runUninstall() {
  state.busy = true
  state.error = null
  state.progress = { phase: 'prepare', percent: 0, file: '', message: '正在准备卸载…' }
  state.index = UNINSTALL_STEPS.findIndex((step) => step.key === 'progress')
  render()
  try {
    await invoke('start_uninstall', { options: state.uninstall })
    state.busy = false
    state.index = UNINSTALL_STEPS.findIndex((step) => step.key === 'done')
    render()
  } catch (error) {
    state.busy = false
    state.error = String(error)
    render()
  }
}

$('btnMin').addEventListener('click', () => invoke('window_minimize'))
$('btnClose').addEventListener('click', () => invoke('window_close'))

// ---------- 启动 ----------

async function main() {
  await listen('setup://progress', (event) => {
    const payload = event.payload || {}
    state.progress = {
      phase: payload.phase || state.progress.phase,
      percent: payload.percent ?? state.progress.percent,
      file: payload.file || '',
      message: payload.message || '',
    }
    if (state.steps[state.index].key === 'progress') {
      renderBody()
      renderFooter()
    }
  })

  const boot = await invoke('bootstrap')
  state.boot = boot
  state.steps = boot.mode === 'uninstall' ? UNINSTALL_STEPS : INSTALL_STEPS
  state.options.dir = boot.existingDir || boot.defaultDir
  state.options.server = boot.existingServer || boot.defaultServer
  state.uninstall.dir = boot.uninstallDir || ''
  state.uninstall.killRunning = false

  $('brandVersion').textContent = `v${boot.appVersion || boot.version}`
  if (boot.mode === 'uninstall') {
    $('brandTitle').textContent = '卸载向导'
    $('brandLead').textContent = '移除程序文件与快捷方式，可选择是否保留用户数据。'
    $('brandFoot').textContent = '卸载在本机完成，不联网上传任何数据'
  }

  render()
  if (boot.mode !== 'uninstall') refreshDirCheck()
}

main().catch((error) => {
  body.innerHTML = `<div class="fade">${notice('error', esc(String(error)))}</div>`
})
