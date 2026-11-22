// RaySpeak native capture bridge for the embedded Piik room window.
// Injected by Tauri before page scripts and only active on the configured
// origin. getDisplayMedia is replaced with WGC frames (JPEG) and WASAPI
// system audio supplied by RaySpeak; the page still owns WebRTC/encoding.
(function () {
  "use strict";
  var ORIGIN = __RAYS_ORIGIN_JSON__;
  if (!ORIGIN || location.origin !== ORIGIN) return;
  if (window.__rayspeakShareBridge) return;
  var internals = window.__TAURI_INTERNALS__;
  if (!internals || typeof internals.invoke !== "function") return;
  var media = navigator.mediaDevices;
  if (!media) return;

  window.__rayspeakShareBridge = true;
  var invoke = function (command, args) { return internals.invoke(command, args); };
  var session = null;
  var styleReady = false;
  var TIER_HEIGHTS = [720, 1080, 1440, 2160];

  function element(tag, css, text) {
    var node = document.createElement(tag);
    if (css) node.style.cssText = css;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function installStyle() {
    if (styleReady) return;
    styleReady = true;
    var style = document.createElement("style");
    style.id = "rayspeak-share-bridge-style";
    style.textContent = [
      ".rsb-overlay{position:fixed;inset:0;z-index:2147483647;display:grid;place-items:center;background:rgba(8,12,20,.62);backdrop-filter:blur(8px);font:13px/1.55 ui-sans-serif,system-ui,'Segoe UI','Microsoft YaHei',sans-serif;color:#e9eef8;padding:16px}",
      ".rsb-panel{width:min(560px,94vw);max-height:76vh;display:flex;flex-direction:column;gap:12px;padding:18px;border-radius:16px;background:linear-gradient(180deg,rgba(33,42,58,.98),rgba(24,31,44,.98));border:1px solid rgba(122,150,255,.22);box-shadow:0 24px 70px rgba(0,0,0,.55)}",
      ".rsb-head{display:flex;align-items:center;justify-content:space-between;gap:10px}",
      ".rsb-head b{font-size:15px;font-weight:600;letter-spacing:.2px}",
      ".rsb-x{width:28px;height:28px;border:0;border-radius:8px;background:transparent;color:#93a2bc;font-size:18px;cursor:pointer}",
      ".rsb-x:hover{background:rgba(255,255,255,.08);color:#fff}",
      ".rsb-sub{color:#93a2bc;font-size:11.5px}",
      ".rsb-list{display:flex;flex-direction:column;gap:4px;overflow:auto;padding-right:2px;min-height:80px}",
      ".rsb-item{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:8px;width:100%;padding:9px 11px;border-radius:10px;border:1px solid transparent;background:rgba(255,255,255,.04);color:inherit;text-align:left;cursor:pointer}",
      ".rsb-item:hover{background:rgba(61,107,245,.18);border-color:rgba(61,107,245,.45)}",
      ".rsb-item b{display:block;font-size:12.5px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
      ".rsb-item span{display:block;font-size:10.5px;color:#93a2bc}",
      ".rsb-size{font:10.5px ui-monospace,Consolas,monospace;color:#93a2bc}",
      ".rsb-empty{padding:18px 8px;text-align:center;color:#93a2bc;font-size:12px}",
      ".rsb-foot{display:flex;align-items:center;justify-content:space-between;gap:10px;padding-top:4px;border-top:1px solid rgba(255,255,255,.08)}",
      ".rsb-audio{display:flex;align-items:center;gap:7px;color:#b9c6dc;font-size:12px;cursor:pointer}",
      ".rsb-audio input{accent-color:#3d6bf5;margin:0}",
      ".rsb-cancel{height:30px;padding:0 12px;border-radius:8px;border:1px solid rgba(255,255,255,.16);background:transparent;color:#c7d2e6;font-size:12px;cursor:pointer}",
      ".rsb-cancel:hover{background:rgba(255,255,255,.08)}",
      ".rsb-note{font-size:10.5px;color:#7787a2}",
    ].join("");
    (document.head || document.documentElement).appendChild(style);
  }

  function targetHeight(video) {
    var height = video && video.height;
    var wanted = typeof height === "number" ? height
      : (height && (height.max || height.ideal)) || 1080;
    var tier = 720;
    for (var i = 0; i < TIER_HEIGHTS.length; i += 1) {
      if (TIER_HEIGHTS[i] <= wanted) tier = TIER_HEIGHTS[i];
    }
    return tier;
  }

  function targetFps(video) {
    var rate = video && video.frameRate;
    var wanted = typeof rate === "number" ? rate : (rate && (rate.ideal || rate.max)) || 30;
    wanted = Math.round(wanted);
    if (wanted >= 60) return 60;
    if (wanted >= 30) return 30;
    return Math.max(15, wanted || 30);
  }

  function chooseSource(allowAudio) {
    return new Promise(function (resolve, reject) {
      installStyle();
      var overlay = element("div", "", "");
      overlay.className = "rsb-overlay";
      overlay.setAttribute("role", "dialog");
      overlay.setAttribute("aria-modal", "true");
      overlay.setAttribute("aria-label", "选择要共享的画面");

      var panel = element("div", "", "");
      panel.className = "rsb-panel";
      var head = element("div", "", "");
      head.className = "rsb-head";
      head.appendChild(element("b", "", "选择要共享的画面"));
      var close = element("button", "", "×");
      close.className = "rsb-x";
      close.type = "button";
      close.setAttribute("aria-label", "取消共享");
      head.appendChild(close);

      var sub = element("p", "", "画面由 RaySpeak 原生采集（Windows Graphics Capture）提供，不经过浏览器选屏器。");
      sub.className = "rsb-sub";
      var list = element("div", "", "");
      list.className = "rsb-list";
      list.appendChild(element("div", "", "正在读取屏幕与窗口…")).className = "rsb-empty";

      var foot = element("div", "", "");
      foot.className = "rsb-foot";
      var audioBox = document.createElement("input");
      audioBox.type = "checkbox";
      audioBox.checked = allowAudio;
      var audioLabel = element("label", "", "");
      audioLabel.className = "rsb-audio";
      audioLabel.appendChild(audioBox);
      audioLabel.appendChild(document.createTextNode("同时共享系统声音"));
      audioLabel.style.display = allowAudio ? "flex" : "none";
      var right = element("div", "", "");
      right.style.cssText = "display:flex;align-items:center;gap:10px;";
      right.appendChild(element("span", "", "语音仍走 TeamSpeak")).className = "rsb-note";
      var cancel = element("button", "", "取消");
      cancel.className = "rsb-cancel";
      cancel.type = "button";
      right.appendChild(cancel);
      foot.appendChild(audioLabel);
      foot.appendChild(right);

      panel.appendChild(head);
      panel.appendChild(sub);
      panel.appendChild(list);
      panel.appendChild(foot);
      overlay.appendChild(panel);

      function cleanup() {
        document.removeEventListener("keydown", onKey, true);
        if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
      }
      function finish(source) {
        cleanup();
        resolve({ source: source, audio: allowAudio && audioBox.checked });
      }
      function abort() {
        cleanup();
        reject(new DOMException("用户取消了共享", "NotAllowedError"));
      }
      function onKey(event) {
        if (event.key === "Escape") {
          event.preventDefault();
          abort();
        }
      }
      close.addEventListener("click", abort);
      cancel.addEventListener("click", abort);
      document.addEventListener("keydown", onKey, true);
      overlay.addEventListener("click", function (event) {
        if (event.target === overlay) abort();
      });

      (document.body || document.documentElement).appendChild(overlay);
      cancel.focus();

      invoke("plugin:rayshare|capture_sources").then(function (sources) {
        list.textContent = "";
        if (!Array.isArray(sources) || sources.length === 0) {
          list.appendChild(element("div", "", "没有可采集的屏幕或窗口")).className = "rsb-empty";
          return;
        }
        sources.forEach(function (source) {
          var item = element("button", "", "");
          item.className = "rsb-item";
          item.type = "button";
          var text = element("span", "", "");
          text.appendChild(element("b", "", source.name || "未命名来源"));
          text.appendChild(element("span", "", source.kind === "monitor" ? "显示器" : "窗口"));
          var size = element("span", "", source.width && source.height ? source.width + " × " + source.height : "自适应");
          size.className = "rsb-size";
          item.appendChild(text);
          item.appendChild(size);
          item.addEventListener("click", function () { finish(source); });
          list.appendChild(item);
        });
        var first = list.querySelector("button");
        if (first) first.focus();
      }).catch(function () {
        list.textContent = "";
        list.appendChild(element("div", "", "读取采集来源失败，请确认 RaySpeak 仍在运行")).className = "rsb-empty";
      });
    });
  }

  function initialSize(source, constraints) {
    var maxWidth = (constraints.width && (constraints.width.max || constraints.width.ideal)) || source.width || 0;
    var maxHeight = targetHeight(constraints);
    var sourceWidth = source.width || maxWidth || 0;
    var sourceHeight = source.height || maxHeight || 0;
    var scale = 1;
    if (sourceWidth && sourceHeight) {
      scale = Math.min(1, maxWidth ? maxWidth / sourceWidth : 1, maxHeight ? maxHeight / sourceHeight : 1);
    }
    return {
      width: Math.round(sourceWidth * scale),
      height: Math.round(sourceHeight * scale),
    };
  }

  function makeVideoTrack(source, constraints) {
    var initial = initialSize(source, constraints);
    var width = initial.width;
    var height = initial.height;
    var fps = targetFps(constraints);
    var settings = {
      width: width,
      height: height,
      frameRate: fps,
      displaySurface: source.kind === "monitor" ? "monitor" : "window",
    };
    var generatorApi = window.MediaStreamTrackGenerator;
    var track;
    var writeFrame;
    var stopped = false;
    var lastTimestamp = 0;

    if (typeof generatorApi === "function") {
      var generator = new generatorApi({ kind: "video" });
      var writer = generator.writable.getWriter();
      track = generator;
      writeFrame = function (bitmap) {
        var timestamp = Math.max(lastTimestamp + 1000, Math.round(performance.now() * 1000));
        lastTimestamp = timestamp;
        var frame = new VideoFrame(bitmap, { timestamp: timestamp });
        return writer.write(frame).then(function () { frame.close(); }, function (error) {
          try { frame.close(); } catch (ignored) {}
          throw error;
        });
      };
    } else {
      // Older Chromium without MediaStreamTrackGenerator: canvas pull path.
      var canvas = document.createElement("canvas");
      var ctx = canvas.getContext("2d", { alpha: false, desynchronized: true });
      var capture = canvas.captureStream(0);
      track = capture.getVideoTracks()[0];
      writeFrame = function (bitmap) {
        if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
          canvas.width = bitmap.width;
          canvas.height = bitmap.height;
        }
        ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        if (typeof track.requestFrame === "function") track.requestFrame();
        return Promise.resolve();
      };
    }

    var nativeStop = track.stop.bind(track);
    Object.defineProperty(track, "getSettings", { value: function () { return settings; } });
    Object.defineProperty(track, "getCapabilities", { value: function () { return {}; } });
    Object.defineProperty(track, "getConstraints", { value: function () { return constraints || {}; } });
    Object.defineProperty(track, "applyConstraints", { value: function () { return Promise.resolve(); } });
    Object.defineProperty(track, "stop", {
      value: function () {
        if (!stopped) {
          stopped = true;
          stopSession();
        }
        nativeStop();
      },
    });

    return {
      track: track,
      updateSize: function (nextWidth, nextHeight) {
        width = nextWidth;
        height = nextHeight;
        settings.width = nextWidth;
        settings.height = nextHeight;
      },
      writeFrame: writeFrame,
      isStopped: function () { return stopped; },
    };
  }

  async function startAudio() {
    var info = await invoke("plugin:rayshare|audio_start");
    var rate = info && info.sampleRate ? info.sampleRate : 48000;
    var channels = info && info.channels ? info.channels : 2;
    var generatorApi = window.MediaStreamTrackGenerator;
    if (typeof generatorApi !== "function") return null;
    var generator = new generatorApi({ kind: "audio" });
    var writer = generator.writable.getWriter();
    var audioState = { stopped: false, rate: rate, channels: channels };
    Object.defineProperty(generator, "getSettings", {
      value: function () {
        return {
          sampleRate: rate,
          channelCount: channels,
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        };
      },
    });
    var nativeStop = generator.stop.bind(generator);
    Object.defineProperty(generator, "stop", {
      value: function () {
        if (audioState.stopped) {
          nativeStop();
          return;
        }
        audioState.stopped = true;
        nativeStop();
        void invoke("plugin:rayshare|audio_stop").catch(function () {});
      },
    });

    var timestamp = Math.round(performance.now() * 1000);
    void (async function pump() {
      while (!audioState.stopped) {
        var buffer;
        try {
          buffer = await invoke("plugin:rayshare|audio_read", { maxFrames: 1920 });
        } catch (error) {
          break;
        }
        if (!buffer || buffer.byteLength === 0) {
          await new Promise(function (resolve) { setTimeout(resolve, 12); });
          continue;
        }
        var frames = Math.floor(buffer.byteLength / (4 * channels));
        if (frames <= 0) continue;
        var data = new AudioData({
          format: "f32-planar",
          sampleRate: rate,
          numberOfFrames: frames,
          numberOfChannels: channels,
          timestamp: timestamp,
          data: buffer,
        });
        timestamp += Math.round((frames / rate) * 1e6);
        try {
          await writer.write(data);
        } catch (error) {
          data.close();
          break;
        }
        data.close();
      }
      try { await writer.close(); } catch (ignored) {}
    })();

    return { track: generator };
  }

  function stopSession() {
    var current = session;
    if (!current) return;
    session = null;
    if (current.video && current.video.track) {
      try { current.video.track.stop(); } catch (ignored) {}
    }
    if (current.audio && current.audio.track) {
      try { current.audio.track.stop(); } catch (ignored) {}
    } else {
      void invoke("plugin:rayshare|audio_stop").catch(function () {});
    }
    void invoke("plugin:rayshare|capture_stop", { id: current.captureId }).catch(function () {});
  }

  async function startCapture(choice, videoConstraints, wantAudio) {
    if (session) stopSession();
    var info = await invoke("plugin:rayshare|capture_start", {
      sourceId: choice.source.id,
      resolution: targetHeight(videoConstraints),
      frameRate: targetFps(videoConstraints),
    });
    var captureId = info && info.id ? info.id : "";
    if (!captureId) throw new Error("采集会话未启动");

    var video = makeVideoTrack(choice.source, videoConstraints);
    var stream = new MediaStream();
    stream.addTrack(video.track);
    var audio = null;
    if (wantAudio) {
      try {
        audio = await startAudio();
        if (audio) stream.addTrack(audio.track);
      } catch (error) {
        audio = null;
      }
    }
    session = { captureId: captureId, video: video, audio: audio };
    window.addEventListener("pagehide", stopSession, { once: true });

    void (async function pump() {
      while (session && session.captureId === captureId && !video.isStopped()) {
        var buffer;
        try {
          buffer = await invoke("plugin:rayshare|capture_frame", { id: captureId });
        } catch (error) {
          break;
        }
        if (!(buffer instanceof ArrayBuffer) && buffer) {
          try { buffer = new Uint8Array(buffer).buffer; } catch (ignored) {}
        }
        if (!buffer || buffer.byteLength <= 8) continue;
        var view = new DataView(buffer);
        var width = view.getUint32(0, true);
        var height = view.getUint32(4, true);
        var bitmap;
        try {
          bitmap = await createImageBitmap(new Blob([new Uint8Array(buffer, 8)], { type: "image/jpeg" }));
          video.updateSize(width || bitmap.width, height || bitmap.height);
          await video.writeFrame(bitmap);
        } catch (error) {
          if (session && session.captureId === captureId) continue;
          break;
        } finally {
          if (bitmap) bitmap.close();
        }
      }
      if (session && session.captureId === captureId) stopSession();
    })();

    return stream;
  }

  media.getDisplayMedia = function (constraints) {
    var video = constraints && constraints.video;
    if (!video) return Promise.reject(new DOMException("需要视频轨道", "NotSupportedError"));
    var wantAudio = Boolean(constraints && constraints.audio);
    return chooseSource(wantAudio).then(function (choice) {
      return startCapture(choice, typeof video === "object" ? video : {}, wantAudio && choice.audio);
    });
  };
})();