/**
 * app.js — 主控制器：书架、导入、目录、设置、听书面板、路由
 */

import { db, newId, storageInfo } from './db.js?v=1.68';
import { settings, saveSettings } from './settings.js?v=1.68';
import { parseFile } from './parser.js?v=1.68';
import { reader } from './reader.js?v=1.68';
import { pdfview } from './pdfview.js?v=1.68';
import { ttsSupported, isNativeApp } from './tts.js?v=1.68';
import { roleLabel, MALE_POOL, FEMALE_POOL, FEMALE_DIALECT_POOL } from './roles.js?v=1.68';
import { baseOf, pitchOf, slotOf, PITCH_STEPS } from './rolebook.js?v=1.68';

const $ = id => document.getElementById(id);
/** 角色音色池的显示名（原生音色目录不可用时兜底：7 个普通话 + 4 个方言/台湾/粤语） */
const VOICE_LABELS = {
  'edge:zh-CN-YunxiNeural': '云希',
  'edge:zh-CN-YunjianNeural': '云健',
  'edge:zh-CN-YunyangNeural': '云扬',
  'edge:zh-CN-YunxiaNeural': '云夏',
  'edge:zh-CN-XiaoyiNeural': '晓伊',
  'edge:zh-CN-XiaoxuanNeural': '晓萱',
  'edge:zh-CN-XiaoxiaoNeural': '晓晓',
  'edge:zh-CN-liaoning-XiaobeiNeural': '晓北',
  'edge:zh-CN-shaanxi-XiaoniNeural': '晓妮',
  'edge:zh-TW-HsiaoChenNeural': '晓臻',
  'edge:zh-HK-HiuMaanNeural': '晓曼',
};
const GRADS = [
  'linear-gradient(135deg,#8fa5ff,#4a63d9)',
  'linear-gradient(135deg,#ff9a8b,#e8577a)',
  'linear-gradient(135deg,#5fd0b5,#2b9b86)',
  'linear-gradient(135deg,#ffc46b,#e08e36)',
  'linear-gradient(135deg,#a78bfa,#6d4fd6)',
  'linear-gradient(135deg,#7f8c9b,#3f4a57)',
];

const app = {
  books: [],
  curBookId: null,

  /* ================= 启动 ================= */
  async init() {
    reader.init();
    reader.onToast = m => this.toast(m);
    reader.onTtsState = s => this.onTtsState(s);
    // 后台原生跨章时网页会跟着换章，角色列表也要跟着变
    reader.onRoles = () => this.renderRoles();

    pdfview.init();
    pdfview.onToast = m => this.toast(m);
    pdfview.onExit = () => {
      if (location.hash) location.hash = '';
      this.showPage('library');
      this.refreshShelf();
    };
    pdfview.onSwitch = mode => this.switchReadMode(mode);
    this.bindBookMode();

    this.bindNav();
    this.bindImport();
    this.bindReader();
    this.bindSettings();
    this.bindTts();
    this.bindCatalog();
    this.bindSheets();

    await this.refreshShelf();
    this.route();
    window.addEventListener('hashchange', () => this.route());

    if (!isNativeApp() && 'serviceWorker' in navigator) {
      navigator.serviceWorker.register('sw.js').catch(() => {});
    }
    if (navigator.storage && navigator.storage.persist) {
      navigator.storage.persist().catch(() => {});
    }
    if (!ttsSupported()) {
      $('tts-voice-tip').textContent = '当前浏览器不支持语音朗读，建议用 Chrome / Edge / Safari 打开';
    }

    // 安卓 APP：原生 TTS 状态显示 —— 拉模式（随时同步 getDiag()，无时序竞争）
    if (isNativeApp()) {
      const ttsTip = () => {
        const tip = $('tts-voice-tip');
        if (!tip) return;
        let d = null;
        try { d = JSON.parse(window.AndroidTTS.getDiag() || '{}'); } catch (e) { /* ignore */ }
        if (!d) return;
        const act = `style="color:#4a63d9;font-weight:600"`;
        const ver = d.ver ? ` <span style="opacity:.55;font-size:11px">轻阅 ${d.ver}</span>` : '';
        const downloading = d.modelProgress !== undefined && d.modelProgress !== null && d.modelProgress >= 0;
        if (downloading) {
          const p = Math.max(0, Math.min(100, d.modelProgress));
          tip.innerHTML = `<div style="margin-bottom:6px">正在下载离线语音包 <b>${p}%</b>　<span style="opacity:.65">${escapeHtml(d.modelMsg || '')}</span></div>` +
            `<div style="height:6px;border-radius:3px;background:rgba(120,135,180,.22);overflow:hidden">` +
            `<div style="height:100%;width:${p}%;background:#4a63d9;transition:width .3s"></div></div>`;
          return;
        }
        if (d.builtinReady) {
          tip.innerHTML = `当前语音引擎：<b>${escapeHtml(d.engine || '内置离线语音')}</b>（内置·离线可用） · ` +
            `<a href="javascript:void(0)" data-tts-act="test" ${act}>试听</a>` + ver;
        } else if (d.edgeOn) {
          const eStr = d.edgeErr ? String(d.edgeErr) : '';
          const is403 = /403/i.test(eStr);
          const bad = eStr ? ` <span style="color:#c0392b">· 上次合成失败：${escapeHtml(eStr.slice(0, 60))}${is403 ? '（网络被拒，可换「百度女声」试试）' : ''}</span>` : '';
          tip.innerHTML = `当前音色：<b>${escapeHtml(d.voiceName || '晓晓')}</b>（在线合成，需联网）${bad} · ` +
            `<a href="javascript:void(0)" data-tts-act="test" ${act}>试听</a>` +
            (d.zh ? ` · <a href="javascript:void(0)" data-tts-act="edgeoff" ${act}>改用系统语音</a>` : '') + ver;
        } else if (d.zh) {
          tip.innerHTML = `当前语音引擎：<b>${escapeHtml(d.engine || '系统默认')}</b>` +
            `${d.voices ? `（${d.voices} 个音色）` : ''} · ` +
            `<a href="javascript:void(0)" data-tts-act="edgeon" ${act}>用在线音色「晓晓」</a> · ` +
            `<a href="javascript:void(0)" data-tts-act="choose" ${act}>更换引擎</a> · ` +
            `<a href="javascript:void(0)" data-tts-act="test" ${act}>试听</a>` + ver;
        } else {
          // 离线语音包已移除：系统里没中文引擎时，直接引导用在线音色
          tip.innerHTML = `⚠️ 系统里没有可用的中文语音引擎。建议 ` +
            `<a href="javascript:void(0)" data-tts-act="edgeon" ${act}>使用在线音色「晓晓」</a>` +
            `（联网即可，无需安装引擎）；或 ` +
            `<a href="javascript:void(0)" data-tts-act="market" ${act}>去应用商店装中文语音引擎</a>` + ver;
        }
        tip.querySelectorAll('[data-tts-act]').forEach(a => {
          a.addEventListener('click', () => {
            const act2 = a.dataset.ttsAct;
            try {
              if (act2 === 'choose') window.AndroidTTS.chooseEngine();
              else if (act2 === 'settings') window.AndroidTTS.openTtsSettings();
              else if (act2 === 'market') { this.toast('安装中文语音引擎后回来点「重新检测」'); window.AndroidTTS.openMarket(); }
              else if (act2 === 'refresh') { this.toast('正在重新加载语音引擎…'); window.AndroidTTS.reinit(); }
              else if (act2 === 'edgeoff') { window.AndroidTTS.setEdge(false); this.toast('已改用系统语音'); setTimeout(ttsTip, 400); }
              else if (act2 === 'edgeon') { window.AndroidTTS.setEdge(true); this.toast('已切换到在线音色「晓晓」'); setTimeout(ttsTip, 800); }
              else if (act2 === 'reload') { this.toast('正在重新检测系统语音…'); window.AndroidTTS.reinit(); }
              else if (act2 === 'enablebi') { this.toast('正在开启离线语音（实验）…'); window.AndroidTTS.enableBuiltin(); setTimeout(ttsTip, 1500); setTimeout(ttsTip, 5000); }
              else if (act2 === 'disablebi') { window.AndroidTTS.disableBuiltin(); this.toast('已改用系统语音'); setTimeout(ttsTip, 500); }
              else if (act2 === 'reset') {
                if (confirm('会删除已下载的离线语音包（约 78MB），下次需要重新下载。确定吗？')) {
                  try { window.AndroidTTS.resetModel(); } catch (e) { /* ignore */ }
                  this.toast('已删除，可重新下载语音包');
                  setTimeout(ttsTip, 500);
                } else {
                  setTimeout(ttsTip, 100);
                }
              }
              else if (act2 === 'download') {
                this.toast('离线语音包已移除，请直接使用在线音色「晓晓」或系统语音');
              }
              else if (act2 === 'crashlog') {
                try {
                  const s = String(window.AndroidTTS.getCrashLog() || '').replace(/⏎/g, '\n').trim();
                  if (!s) { this.toast('暂无崩溃日志'); return; }
                  this.copyText(s).then(ok => {
                    this.toast(ok ? '崩溃日志已复制，回聊天里粘贴发我即可' : '复制失败，日志：' + s.slice(0, 200));
                  });
                } catch (e) { this.toast('读取日志失败'); }
              }
              else if (act2 === 'test') { this.toast('正在试听…'); window.AndroidTTS.testSpeak(); }
            } catch (e) { /* ignore */ }
          });
        });
        this.fillVoices();
      };
      window.__ttsState = () => ttsTip();
      window.__ttsTest = ok => {
        this.toast(ok ? '✅ 试听成功，可以正常听书了' : '❌ 试听失败，请看提示行说明');
        ttsTip();
      };
      window.__renderTtsTip = ttsTip;
      // 原生下载语音包的进度推送
      window.__onModel = st => {
        try {
          if (st && st.installed) {
            if (!this.__modelWasInstalled) {
              this.__modelWasInstalled = true;
              this.toast('✅ 离线语音包已就绪');
            }
          } else if (st && st.progress === -1 && st.msg && String(st.msg).indexOf('失败') >= 0) {
            this.toast('下载失败：' + st.msg);
          }
        } catch (e) { /* ignore */ }
        ttsTip();
        setTimeout(ttsTip, 1500);
        setTimeout(ttsTip, 4000);
      };
      try {
        const s0 = JSON.parse(window.AndroidTTS.modelStatus() || '{}');
        this.__modelWasInstalled = !!s0.installed;
      } catch (e) { /* ignore */ }
      // 首次渲染；内置引擎模型是异步加载的（1~2 秒），加载前后多刷几次确保提示跟上
      ttsTip();
      setTimeout(ttsTip, 800);
      setTimeout(ttsTip, 2500);
      setTimeout(ttsTip, 6000);
    }

    // 安卓 APP 环境适配：返回键接管、隐藏「添加到桌面」引导
    this.setupNativeHooks();
    // 启动静默检查更新：有新版本只在「关于」里标一下 + 轻提示，失败完全静默
    if (isNativeApp()) setTimeout(() => this.checkUpdate(true), 1500);
  },

  /* ================= 检查更新 ================= */
  checkUpdate(silent) {
    if (!isNativeApp() || !window.AndroidUpdate || !window.AndroidUpdate.checkUpdate) return;
    const box = $('update-box');
    if (box) box.hidden = false;
    if (!silent) this.setUpdateBtn('检查中…', 'busy');
    if (silent) {
      $('update-title').textContent = '检查更新';
      $('update-detail').textContent = '';
    }
    window.__updateResult = res => {
      if (!res || !res.ok) {
        if (!silent) {
          $('update-title').textContent = '检查失败';
          $('update-detail').textContent = '请检查网络后重试';
          this.setUpdateBtn('重试', 'check');
        } else {
          this.setUpdateBtn('检查更新', 'check');
        }
        return;
      }
      if (res.hasUpdate) {
        this._updateInfo = res;
        $('update-title').textContent = '发现新版本 v' + res.remote;
        $('update-detail').textContent = (res.name || '点击查看更新说明').replace(/^轻阅\s*/, '');
        this.setUpdateBtn('立即更新', 'update');
        this.bindUpdateCallbacks();
        if (silent) this.toast('发现新版本 v' + res.remote + '，可在「关于」里直接更新');
      } else {
        this._updateInfo = null;
        $('update-title').textContent = '已是最新版本';
        $('update-detail').textContent = '当前 v' + (res.local || '?');
        this.setUpdateBtn('检查更新', 'check');
      }
    };
    try { window.AndroidUpdate.checkUpdate(); }
    catch (e) {
      if (!silent) {
        $('update-title').textContent = '检查失败';
        $('update-detail').textContent = '当前环境不支持检查更新';
        this.setUpdateBtn('重试', 'check');
      }
    }
  },

  /** 更新按钮三态：check=检查/重试；update=开始或重试下载；busy=进行中不可点 */
  setUpdateBtn(text, mode) {
    const btn = $('btn-check-update');
    this._updateBtnMode = mode;
    if (!btn) return;
    btn.textContent = text;
    btn.disabled = mode === 'busy';
  },

  /** 绑定原生下载/安装回调（发现新版本时挂上，避免残留旧 res） */
  bindUpdateCallbacks() {
    window.__updateProgress = pct => {
      if (pct >= 100) { this.setUpdateBtn('下载完成', 'busy'); return; }
      this.setUpdateBtn(pct >= 0 ? '下载中 ' + pct + '%' : '下载中…', 'busy');
      $('update-detail').textContent = '正在下载安装包，完成后自动打开系统安装界面';
    };
    window.__updateNeedPermission = () => {
      this.setUpdateBtn('等待授权…', 'busy');
      $('update-detail').textContent = '请在设置中允许本应用「安装未知应用」，返回后自动继续下载';
    };
    window.__updateDownloaded = () => {
      this.setUpdateBtn('正在安装…', 'busy');
      $('update-detail').textContent = '安装包已下载，按系统弹窗提示完成安装即可';
      this.toast('安装包已下载，请按系统提示安装');
    };
    window.__updateFail = msg => {
      this.setUpdateBtn('重试下载', 'update');
      $('update-detail').textContent = '自动更新失败：' + (msg || '请稍后重试');
      this.toast(msg || '自动更新失败');
    };
  },

  /** 点「立即更新」：原生下载 APK 并拉起安装；拿不到直链时退回浏览器发布页 */
  startUpdate() {
    const res = this._updateInfo;
    if (!res) return;
    if (!window.AndroidUpdate || !window.AndroidUpdate.downloadAndInstall || !res.apk) {
      try { window.AndroidUpdate.openReleasePage(res.page); }
      catch (e) { this.toast('打开失败，请到 GitHub Releases 手动下载'); }
      return;
    }
    this.setUpdateBtn('准备下载…', 'busy');
    $('update-detail').textContent = '正在连接下载服务器…';
    try { window.AndroidUpdate.downloadAndInstall(res.apk, res.apkSize || 0); }
    catch (e) {
      this.setUpdateBtn('重试下载', 'update');
      $('update-detail').textContent = '自动更新失败：' + (e && e.message ? e.message : '环境不支持自动下载');
    }
  },

  setupNativeHooks() {
    if (!isNativeApp()) return;
    window.__onBack = () => {
      const openSheet = document.querySelector('.sheet.open');
      if (openSheet) { this.closeSheets(); return true; }
      if ($('page-reader').classList.contains('active')) { $('btn-back').click(); return true; }
      return false;
    };
    // 网页版的提示文案（装到桌面 / Google 语音包）在安卓里都不适用，换成原生说法。
    // 用 :not(.about-ver) 精确挑，避免依赖「版本行必须排在最后」这种隐式顺序
    const tips = document.querySelectorAll('.about-tip:not(.about-ver)');
    if (tips[0]) tips[0].remove();
    if (tips[1]) {
      tips[1].innerHTML = '<b>听书没声音？</b>在系统「设置 → 系统 → 语言和输入法 → 文字转语音」中确认已安装中文语音包，并在本页听书面板里选到中文音色。';
    }
    const about = document.querySelector('.about-body p');
    if (about) about.innerHTML = '<b>轻阅</b> 安卓版：所有书籍保存在手机本地，无需联网、无需登录。';
    // 安卓独有能力：内置在线语音 + 跨章连播（网页版只有系统语音）
    const nativeOnly = $('about-native-only');
    if (nativeOnly) nativeOnly.hidden = false;
    // 版本号取真实安装包信息，避免「关于」里的能力列表与版本对不上号
    try {
      const ver = window.AndroidTTS && window.AndroidTTS.getAppVersion ? window.AndroidTTS.getAppVersion() : '';
      if (ver) {
        const el = $('about-ver');
        el.textContent = '版本 ' + ver;
        el.hidden = false;
      }
    } catch (e) { /* 老版本壳没有该接口，静默跳过 */ }
  },

  /* ================= 路由 ================= */
  route() {
    const m = /^#\/read\/(.+)$/.exec(location.hash || '');
    if (m) {
      const b = this.books.find(x => x.id === m[1]);
      // 已经在这本书的阅读页里（openBook 自己改 hash 会再触发一次 route），不要重开
      if (b && this.curBookId === b.id &&
          ($('page-reader').classList.contains('active') || $('page-pv').classList.contains('active'))) return;
      if (b) this.openBook(b);
      else { location.hash = ''; this.showPage('library'); }
    } else {
      this.showPage('library');
    }
  },

  showPage(name) {
    // 离开阅读页时先存一次（趁版面还在、还量得到真实位置）
    if (name !== 'reader' && $('page-reader').classList.contains('active') && reader.book) {
      reader.saveProgress();
    }
    if (name !== 'pv' && $('page-pv').classList.contains('active')) pdfview.saveProgress();
    $('page-library').classList.toggle('active', name === 'library');
    $('page-reader').classList.toggle('active', name === 'reader');
    $('page-pv').classList.toggle('active', name === 'pv');
  },

  /* ================= 书架 ================= */
  async refreshShelf() {
    this.books = await db.allBooks();
    this.renderShelf();
  },

  sortBooks() {
    const by = settings.sortBy;
    const arr = this.books.slice();
    if (by === 'title') arr.sort((a, b) => a.title.localeCompare(b.title, 'zh'));
    else if (by === 'added') arr.sort((a, b) => b.createdAt - a.createdAt);
    else arr.sort((a, b) => (b.lastReadAt || 0) - (a.lastReadAt || 0));
    return arr;
  },

  renderShelf() {
    const shelf = $('shelf');
    const list = this.sortBooks();
    shelf.innerHTML = '';
    $('empty-state').classList.toggle('show', !list.length);
    $('lib-count').textContent = list.length + ' 本';
    $('btn-sort').textContent = { recent: '按最近阅读', title: '按书名', added: '按导入时间' }[settings.sortBy];

    for (const b of list) {
      const el = document.createElement('div');
      el.className = 'book-card';
      const pct = (b.progress && b.progress.percent) || 0;
      const cover = b.cover ? `<img alt="">` : '';
      el.innerHTML = `
        <div class="bk-cover" style="background:${GRADS[b.color % GRADS.length]}">
          ${cover}
          <span class="bk-fmt">${(b.format || '').toUpperCase()}</span>
          <span class="bk-cover-text">${escapeHtml(b.title.slice(0, 1))}</span>
        </div>
        <button class="bk-menu" title="更多"><svg><use href="#i-more"/></svg></button>
        <div class="bk-info">
          <div class="bk-name">${escapeHtml(b.title)}</div>
          <div class="bk-prog"><i style="width:${pct.toFixed(1)}%"></i></div>
          <div class="bk-foot">
            <span>${pct > 0 ? '已读 ' + pct.toFixed(0) + '%' : (b.author || '未开始')}</span>
            <span>${relativeTime(b.lastReadAt)}</span>
          </div>
        </div>`;
      if (b.cover) {
        const img = el.querySelector('.bk-cover img');
        img.src = URL.createObjectURL(b.cover);
      }
      el.addEventListener('click', e => {
        if (e.target.closest('.bk-menu')) { this.openBookSheet(b); return; }
        this.openBook(b);
      });
      shelf.appendChild(el);
    }
  },

  /* ================= 导入 ================= */
  bindImport() {
    const input = $('file-input');
    const canNative = () => !!(window.AndroidFile && typeof window.AndroidFile.pickFiles === 'function');

    $('btn-import').addEventListener('click', () => {
      if (canNative()) {
        try {
          this.toast('正在打开文件选择器…');
          window.AndroidFile.pickFiles();   // 原生 SAF 选择器（APP 主通道）
          return;
        } catch (e) {
          console.warn('native pick failed, fallback', e);
        }
      }
      input.click();                        // 网页兜底
    });

    input.addEventListener('change', async e => {
      const files = Array.from(e.target.files || []);
      e.target.value = '';
      if (files.length) await this.importFiles(files);
    });

    /* 原生 APP：系统选择器返回后，把 content:// 文件从虚拟域取回来 */
    window.__onFilesPickedB64 = async b64 => {
      const mask = $('loading-mask'), text = $('loading-text');
      try {
        const json = new TextDecoder().decode(Uint8Array.from(atob(b64), c => c.charCodeAt(0)));
        const list = JSON.parse(json);
        const files = [];
        for (let i = 0; i < list.length; i++) {
          const it = list[i];
          const name = this.pickName(it.name, it.mime);
          const mb = it.size ? (it.size / 1048576).toFixed(1) : '?';
          text.textContent = `正在读取 ${name}（${mb} MB，${i + 1}/${list.length}）`;
          mask.classList.add('show');
          const bigLimit = /\.pdf$/i.test(name) ? 100 : 60;
          if (it.size > bigLimit * 1048576) {
            this.toast(`${name} 超过 ${bigLimit} MB，导入可能因内存不足失败`);
          }
          const buf = await this.fetchNativeFile(it);
          if (!buf || !buf.byteLength) { this.toast(`${name} 读取失败`); continue; }
          files.push(new File([buf], name, { type: it.mime || 'application/octet-stream' }));
        }
        mask.classList.remove('show');
        if (files.length) await this.importFiles(files);
      } catch (err) {
        mask.classList.remove('show');
        console.error(err);
        this.toast('导入失败：' + (err.message || '无法读取所选文件'));
      }
    };
  },

  async fetchNativeFile(it) {
    // 优先用原生侧复制到应用缓存的副本（f），避免 content:// 授权失效
    const q = it.f ? ('f=' + encodeURIComponent(it.f)) : ('u=' + encodeURIComponent(it.uri));
    const res = await fetch('/__local__/?' + q);
    if (!res.ok) return null;
    return await res.arrayBuffer();
  },

  /** 系统选择器给出的文件名可能缺后缀，补一个以便正确识别 EPUB / PDF */
  pickName(name, mime) {
    let n = (name || '').trim() || '未命名.txt';
    if (!/\.[a-z0-9]+$/i.test(n)) {
      if (mime && /pdf/i.test(mime)) n += '.pdf';
      else if (mime && /epub|zip/i.test(mime)) n += '.epub';
      else if (mime && /mobipocket|mobi|kindle/i.test(mime)) n += '.mobi';
      else n += '.txt';
    }
    return n;
  },

  async importFiles(files) {
    const mask = $('loading-mask'), text = $('loading-text');
    mask.classList.add('show');
    let ok = 0;
    const warns = [];
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      text.textContent = `正在解析 ${f.name}（${i + 1}/${files.length}）`;
      await sleep(30);
      try {
        const parsed = await parseFile(f, { onProgress: p => { text.textContent = `正在解析 ${f.name} ${p}%`; } });
        // 结构体检的结论（竖排/多栏）不阻止导入，但必须让用户知道排版可能乱
        if (parsed.warnings && parsed.warnings.length) {
          warns.push(`${parsed.title}：${parsed.warnings.join('；')}`);
        }
        const book = await reader.saveBook(parsed, f, { color: (this.books.length + ok) % GRADS.length });
        this.books.push(book);
        ok++;
      } catch (err) {
        console.error(err);
        this.toast(`${f.name} 解析失败：${err.message || '格式不支持'}`);
      }
    }
    mask.classList.remove('show');
    if (ok) {
      await this.refreshShelf();
      if (warns.length) this.toast(`成功导入 ${ok} 本，但注意：${warns.join('；')}`, 6000);
      else this.toast(`成功导入 ${ok} 本`);
    }
  },

  /* ================= 阅读 ================= */
  openBook(book) {
    this.curBookId = book.id;
    if (location.hash !== '#/read/' + book.id) location.hash = '#/read/' + book.id;
    // 结构体检判定这本书不该重排（扫描件/竖排/多栏）：按页原样显示
    if (book.format === 'pdf' && book.readMode === 'page') {
      this.showPage('pv');
      pdfview.open(book).then(ok => { if (ok) pdfview.chrome(false); });
      return;
    }
    const r = reader.open(book);
    this.showPage('reader');
    r.then(ok => {
      if (ok) reader.toggleChrome(false);
      // 章节数据没读全：回书架，别把人留在一个空的阅读页上（那页会顺手把进度写坏）
      else { location.hash = '#/'; this.showPage('library'); }
    });
  },

  /**
   * 切换阅读方式（PDF 专用）。
   * progress.chapterIndex 在两种读法下含义不同——按页时是页序号，重排时是章序号，
   * 直接沿用会让「读到第 90 页」变成「跳到第 90 章」。因此一律按全书百分比重新定位。
   */
  async switchReadMode(mode) {
    const cur = pdfview.book || this.books.find(x => x.id === this.curBookId);
    if (!cur || cur.readMode === mode) return;
    if (mode === 'text' && !cur.chapterCount) { this.toast('这本书没有可重排的文字，只能原样阅读'); return; }

    if (cur.readMode === 'page') await pdfview.saveProgress();   // 先把页位置落库
    const nb = await this.applyReadMode(cur.id, mode);
    if (!nb) { this.toast('切换失败：书不见了'); return; }

    pdfview.unmount();
    this.curBookId = null;          // 让 openBook 照常重开（同书也不走「已在这一页」的短路）
    this.openBook(nb);
    this.toast(mode === 'page' ? '已切换为原样阅读（按页显示）' : '已切换为重排阅读');
  },

  /** 改 readMode 并按百分比换算进度；返回更新后的书 */
  async applyReadMode(id, mode) {
    const b = await db.getBook(id);
    if (!b) return null;
    if (b.readMode !== mode) {
      if (!b.readMode) {
        // v1.44 之前导入的书没有 readMode 字段：只是补记字段，进度本就是重排坐标系，不能重算
        await db.patchBook(id, { readMode: mode });
      } else {
        const pct = Math.min(100, Math.max(0, (b.progress && b.progress.percent) || 0));
        const progress = await this.mapProgress(b, mode, pct);
        await db.patchBook(id, { readMode: mode, progress, lastReadAt: Date.now() });
        // 旧读法的本地备份与原生朗读位置属于另一套坐标系，留着会被当成「更新的进度」顶回去
        reader.clearPos(id);
      }
    }
    const nb = await db.getBook(id);
    if (nb) this.books = this.books.map(x => (x.id === nb.id ? nb : x));
    return nb;
  },

  /** 全书百分比 → 目标读法下的位置 */
  async mapProgress(book, mode, pct) {
    if (mode === 'page') {
      const n = Math.max(1, book.pageCount || 1);
      return { chapterIndex: Math.round(pct / 100 * (n - 1)), blockIndex: 0, ratio: 0, percent: pct };
    }
    // 按累计字数定位章节：各章长度差别很大，按章数均分会明显偏
    let titles = [];
    try { titles = await db.getTitles(book.id); } catch (e) { titles = []; }
    const total = titles.reduce((a, t) => a + (t.len || 0), 0);
    if (!total) {
      const n = Math.max(1, titles.length || book.chapterCount || 1);
      return { chapterIndex: Math.round(pct / 100 * (n - 1)), blockIndex: 0, ratio: 0, percent: pct };
    }
    const target = total * pct / 100;
    let acc = 0, ci = 0;
    for (let i = 0; i < titles.length; i++) {
      acc += titles[i].len || 0;
      ci = i;
      if (acc >= target) break;
    }
    return { chapterIndex: ci, blockIndex: 0, ratio: 0, percent: pct };
  },

  /** 书籍详情里的「阅读方式」分段按钮 */
  bindBookMode() {
    const seg = $('bk-mode');
    if (!seg) return;
    seg.addEventListener('click', async e => {
      const btn = e.target.closest('button');
      if (!btn) return;
      const b = this._sheetBook;
      const mode = btn.dataset.v;
      if (!b || b.readMode === mode) { this.closeSheets(); return; }
      if (mode === 'text' && !b.chapterCount) {
        this.toast('这本书没有可重排的文字，只能原样阅读');
        return;
      }
      this.closeSheets();
      const nb = await this.applyReadMode(b.id, mode);
      if (!nb) return;
      await this.refreshShelf();
      this.openBook(nb);
    });
  },

  bindReader() {
    $('btn-back').addEventListener('click', () => {
      reader.saveProgress();
      if (reader.speaker.playing) reader.speaker.stop();
      location.hash = '';
      this.showPage('library');
      this.refreshShelf();
    });
    $('btn-catalog').addEventListener('click', () => this.openCatalog());
    $('btn-mode').addEventListener('click', () => {
      const now = reader.setMode(settings.scrollMode === 'page' ? 'scroll' : 'page');
      this.syncSettingsUI();
      this.toast(now === 'page' ? '翻页模式：左右点两侧 / 左右划屏 翻一页，点中间唤出菜单' : '已切换为上下滚动');
    });
    $('btn-font').addEventListener('click', () => this.openSheet('sheet-settings'));
    $('btn-listen').addEventListener('click', () => this.startListen());
    $('btn-tts-open').addEventListener('click', () => this.startListen());
    $('btn-theme').addEventListener('click', () => {
      const order = ['paper', 'white', 'green', 'gray', 'dark'];
      const next = order[(order.indexOf(settings.theme) + 1) % order.length];
      this.setTheme(next);
    });
    $('btn-next-chap').addEventListener('click', () => { reader.noteUserNav(reader.chapterIndex + 1); reader.loadChapter(reader.chapterIndex + 1, { toTop: true }); });
    $('btn-prev-chap').addEventListener('click', () => { reader.noteUserNav(reader.chapterIndex - 1); reader.loadChapter(reader.chapterIndex - 1, { toTop: true }); });
  },

  setTheme(t) {
    saveSettings({ theme: t });
    reader.applyStyle();
    this.syncSettingsUI();
    document.querySelector('meta[name=theme-color]').setAttribute('content',
      { paper: '#f7f3e8', white: '#ffffff', green: '#d3e8d0', gray: '#ececec', dark: '#16181c' }[t] || '#f7f3e8');
  },

  /* ================= 目录 ================= */
  openCatalog() {
    const b = this.books.find(x => x.id === this.curBookId);
    if (!b) return;
    this.openSheet('sheet-catalog');
    $('catalog-search').value = '';
    this._catQ = '';
    db.getTitles(b.id).then(titles => {
      this._catTitles = titles;
      this.renderCatalog(true);
    });
  },

  /** 渲染目录列表。desc=true 时按「最新章节在上」倒序。 */
  renderCatalog(centerCur) {
    const titles = this._catTitles || [];
    const desc = !!settings.catalogDesc;
    const btn = $('catalog-sort');
    btn.querySelector('span').textContent = desc ? '倒序' : '正序';
    btn.classList.toggle('on', desc);
    $('catalog-count').textContent = titles.length + ' 章';

    const list = $('catalog-list');
    list.innerHTML = '';
    const frag = document.createDocumentFragment();
    const rows = desc ? titles.slice().reverse() : titles;
    const q = (this._catQ || '').toLowerCase();
    for (const t of rows) {
      const d = document.createElement('div');
      d.className = 'cat-item' + (t.index === reader.chapterIndex ? ' cur' : '');
      if (q && !(t.title || '').toLowerCase().includes(q)) d.classList.add('hide');
      d.dataset.idx = t.index;
      d.innerHTML = `<span class="cat-idx">${t.index + 1}</span><span class="cat-t">${escapeHtml(t.title)}</span>`;
      d.addEventListener('click', () => {
        reader.noteUserNav(t.index);
        reader.loadChapter(t.index, { toTop: true });
        this.closeSheets();
      });
      frag.appendChild(d);
    }
    list.appendChild(frag);

    const cur = list.querySelector('.cat-item.cur');
    if (centerCur) {
      // 打开时定位到当前章（倒序时可能在列表顶部附近，也不冲突）
      if (cur) cur.scrollIntoView({ block: 'center' });
      else list.scrollTop = 0;
    } else {
      list.scrollTop = 0;
    }
  },

  toggleCatalogSort() {
    saveSettings({ catalogDesc: !settings.catalogDesc });
    this.renderCatalog(false);
  },

  bindCatalog() {
    $('catalog-search').addEventListener('input', e => {
      const q = e.target.value.trim().toLowerCase();
      this._catQ = q;
      document.querySelectorAll('.cat-item').forEach(el => {
        el.classList.toggle('hide', !!q && !el.textContent.toLowerCase().includes(q));
      });
    });
    $('catalog-sort').addEventListener('click', () => this.toggleCatalogSort());
  },

  /* ================= 设置 ================= */
  bindSettings() {
    const bind = (id, key, fmt, apply) => {
      const el = $(id);
      el.addEventListener('input', () => {
        const v = el.type === 'checkbox' ? el.checked : parseFloat(el.value);
        saveSettings({ [key]: v });
        if (fmt) fmt(v);
        if (apply !== false) reader.applyStyle();
        this.syncSettingsUI();
      });
    };
    bind('rng-font', 'fontSize');
    bind('rng-line', 'lineHeight');
    bind('rng-pad', 'padding');
    $('sw-auto-next').addEventListener('change', e => saveSettings({ autoNext: e.target.checked }));
    $('sw-wake').addEventListener('change', e => {
      saveSettings({ keepAwake: e.target.checked });
      if (reader.speaker.playing) reader.speaker.requestWake(e.target.checked);
    });
    $('sw-follow').addEventListener('change', e => saveSettings({ follow: e.target.checked }));
    const swSeam = $('sw-seamless');
    if (swSeam) swSeam.addEventListener('change', e => {
      saveSettings({ seamless: e.target.checked });
      if (window.AndroidTTS && window.AndroidTTS.setSeamless) {
        try { window.AndroidTTS.setSeamless(e.target.checked); } catch (err) { /* ignore */ }
      }
    });
    const swJoin = $('sw-join');
    if (swJoin) swJoin.addEventListener('change', e => {
      saveSettings({ joinShort: e.target.checked });
      if (window.AndroidTTS && window.AndroidTTS.setJoinShort) {
        try { window.AndroidTTS.setJoinShort(e.target.checked); } catch (err) { /* ignore */ }
      }
    });

    $('seg-font').addEventListener('click', e => {
      const b = e.target.closest('button'); if (!b) return;
      const v = Math.max(14, Math.min(30, settings.fontSize + parseInt(b.dataset.v, 10)));
      saveSettings({ fontSize: v });
      reader.applyStyle(); this.syncSettingsUI();
    });
    $('theme-picker').addEventListener('click', e => {
      const b = e.target.closest('button'); if (!b) return;
      this.setTheme(b.dataset.theme);
    });
    $('seg-family').addEventListener('click', e => {
      const b = e.target.closest('button'); if (!b) return;
      saveSettings({ family: b.dataset.v });
      reader.applyStyle(); this.syncSettingsUI();
    });
    $('seg-scroll').addEventListener('click', e => {
      const b = e.target.closest('button'); if (!b) return;
      const now = reader.setMode(b.dataset.v);
      this.syncSettingsUI();
      this.toast(now === 'page' ? '翻页模式：点左右两侧翻页，点中间唤出菜单' : '已切换为滚动模式');
    });
    this.syncSettingsUI();
  },

  syncSettingsUI() {
    const s = settings;
    $('rng-font').value = s.fontSize; $('val-font').textContent = s.fontSize;
    $('rng-line').value = s.lineHeight; $('val-line').textContent = s.lineHeight.toFixed(1);
    $('rng-pad').value = s.padding; $('val-pad').textContent = s.padding;
    $('sw-auto-next').checked = s.autoNext;
    $('sw-wake').checked = s.keepAwake;
    $('sw-follow').checked = s.follow;
    const swS = $('sw-seamless');
    if (swS) swS.checked = s.seamless !== false;
    const swJ = $('sw-join');
    if (swJ) swJ.checked = s.joinShort !== false;
    const swR = $('sw-roles');
    if (swR) swR.checked = s.multiRole !== false;
    document.querySelectorAll('#theme-picker button').forEach(b => b.classList.toggle('on', b.dataset.theme === s.theme));
    document.querySelectorAll('#seg-family button').forEach(b => b.classList.toggle('on', b.dataset.v === s.family));
    document.querySelectorAll('#seg-scroll button').forEach(b => b.classList.toggle('on', b.dataset.v === s.scrollMode));
    const pm = s.scrollMode === 'page';
    const mb = $('btn-mode');
    if (mb) {
      const u = mb.querySelector('use');
      if (u) u.setAttribute('href', pm ? '#i-roll' : '#i-flip');
      mb.querySelector('span').textContent = pm ? '滚动' : '翻页';
      mb.title = pm ? '当前：左右翻页，点击切换为上下滚动' : '当前：上下滚动，点击切换为左右翻页';
    }
    document.querySelectorAll('#seg-timer button').forEach(b => b.classList.toggle('on', parseInt(b.dataset.v, 10) === s.timerMin));
    $('rng-rate').value = s.ttsRate; $('val-rate').textContent = s.ttsRate.toFixed(1);
    $('rng-pitch').value = s.ttsPitch; $('val-pitch').textContent = s.ttsPitch.toFixed(1);
    const btn = $('btn-theme');
    btn.querySelector('span').textContent = s.theme === 'dark' ? '日间' : '夜间';
  },

  /* ================= 听书 ================= */
  bindTts() {
    $('tts-play').addEventListener('click', () => {
      const sp = reader.speaker;
      if (!sp.playing) this.startListen();
      else sp.toggle();
    });
    $('tts-stop').addEventListener('click', () => {
      reader.speaker.stop();
      $('tts-text').textContent = '已停止';
    });
    $('tts-prev').addEventListener('click', () => reader.speaker.prev());
    $('tts-next').addEventListener('click', () => reader.speaker.next());

    const swRoles = $('sw-roles');
    if (swRoles) swRoles.addEventListener('change', e => {
      saveSettings({ multiRole: e.target.checked });
      reader.refreshRoles();
      this.renderRoles();
      this.restartForVoices();
      this.toast(e.target.checked ? '多角色朗读已开启' : '已关闭，全部用旁白音色');
    });

    $('tts-voice').addEventListener('change', e => {
      saveSettings({ ttsVoice: e.target.value });
      reader.speaker.setOpt({ voiceURI: e.target.value });
    });
    $('rng-rate').addEventListener('input', e => {
      const v = parseFloat(e.target.value);
      saveSettings({ ttsRate: v }); $('val-rate').textContent = v.toFixed(1);
      reader.speaker.setOpt({ rate: v });
    });
    $('rng-pitch').addEventListener('input', e => {
      const v = parseFloat(e.target.value);
      saveSettings({ ttsPitch: v }); $('val-pitch').textContent = v.toFixed(1);
      reader.speaker.setOpt({ pitch: v });
    });
    $('seg-timer').addEventListener('click', e => {
      const b = e.target.closest('button'); if (!b) return;
      const v = parseInt(b.dataset.v, 10);
      saveSettings({ timerMin: v });
      reader.speaker.setOpt({ timerMin: v });
      this.syncSettingsUI();
      if (v && reader.speaker.playing) this.toast(`${v} 分钟后自动停止朗读`);
    });

    $('btn-battery').addEventListener('click', () => {
      try {
        if (window.AndroidTTS && window.AndroidTTS.requestIgnoreBattery) {
          window.AndroidTTS.requestIgnoreBattery();
          this.toast('请在系统弹窗里选择「允许」，把轻阅加入白名单');
        } else {
          this.toast('当前环境无需设置');
        }
      } catch (e) { this.toast('打开设置失败'); }
      setTimeout(() => this.refreshBattery(), 1200);
    });
  },

  /** 锁屏保活状态：未忽略电池优化时，锁屏久了系统会冻结 App */
  refreshBattery() {
    const el = $('battery-state');
    if (!el) return;
    if (!isNativeApp() || !window.AndroidTTS || !window.AndroidTTS.isIgnoringBattery) {
      $('grp-battery').style.display = 'none';
      return;
    }
    let ok = true;
    try { ok = !!window.AndroidTTS.isIgnoringBattery(); } catch (e) { ok = true; }
    el.textContent = ok ? '已加入白名单，锁屏可长时间播放' : '未加入白名单，锁屏久了可能被系统暂停';
    el.style.color = ok ? '' : 'var(--danger)';
    $('btn-battery').textContent = ok ? '去查看' : '去设置';
  },

  startListen(startAt) {
    if (!ttsSupported()) { this.toast('当前浏览器不支持语音朗读'); return; }
    const sp = reader.speaker;
    if (!reader.book) { this.toast('请先打开一本书'); return; }
    if (sp.playing) { this.openSheet('sheet-tts'); return; }

    this.openSheet('sheet-tts');
    this.fillVoices();
    // 每次起播都按当前设置重算一遍逐句音色（旁白音色可能刚被换过）
    reader.refreshRoles();
    this.renderRoles();
    if (window.AndroidTTS && window.AndroidTTS.setSeamless) {
      try { window.AndroidTTS.setSeamless(settings.seamless !== false); } catch (e) { /* ignore */ }
    }
    if (window.AndroidTTS && window.AndroidTTS.setJoinShort) {
      try { window.AndroidTTS.setJoinShort(settings.joinShort !== false); } catch (e) { /* ignore */ }
    }
    const start = (typeof startAt === 'number' && startAt >= 0)
      ? startAt
      : (reader.currentBlock ? reader.currentBlock() : 0);
    sp.play(start, {
      rate: settings.ttsRate,
      pitch: settings.ttsPitch,
      voiceURI: settings.ttsVoice,
      lang: 'zh-CN',
      keepAwake: settings.keepAwake,
      timerMin: settings.timerMin,
      seamless: settings.seamless !== false,
      joinShort: settings.joinShort !== false,
    });
  },

  /** 播放中改了音色分配：从当前句重新起播（原生队列要重新下发才带新音色） */
  restartForVoices() {
    const sp = reader.speaker;
    if (!sp.playing) return;
    const at = sp.index || 0;
    sp.stop();
    setTimeout(() => { if (!reader.speaker.playing) this.startListen(at); }, 160);
  },

  /** 音色目录（原生下才有在线音色列表） */
  voiceCatalog() {
    if (isNativeApp() && window.AndroidTTS && window.AndroidTTS.getVoiceList) {
      try { return JSON.parse(window.AndroidTTS.getVoiceList() || '[]'); } catch (e) { return []; }
    }
    return [];
  },

  /**
   * 参与多角色朗读的音色勾选区。
   * 男声 4 个 + 女声 7 个（3 个普通话 + 4 个方言/台湾/粤语，方言默认关闭、可勾选启用）。
   * 点一下切换「启用/屏蔽」；旁白音色不在此列。
   * 每组至少保留 1 个，避免把某性别全屏蔽后该性别角色无音色可用。
   */
  renderVoicePool() {
    const box = $('voice-pool');
    if (!box) return;
    if (settings.multiRole === false) { box.hidden = true; return; }
    box.hidden = false;
    const rp = settings.rolePool;
    const allFemale = FEMALE_POOL.concat(FEMALE_DIALECT_POOL);
    const enabled = {
      male: rp && Array.isArray(rp.male) ? rp.male : MALE_POOL.slice(),
      female: rp && Array.isArray(rp.female) ? rp.female : FEMALE_POOL.slice(),
    };
    const list = this.voiceCatalog();
    const label = id => {
      const hit = list.find(v => v.id === id);
      return hit ? hit.name : (VOICE_LABELS[id] || id.replace(/^edge:[a-zA-Z-]+-/, '').replace('Neural', ''));
    };
    const group = (key, ids, genderName) => {
      const el = $(key === 'male' ? 'pool-male' : 'pool-female');
      if (!el) return;
      el.className = 'pool-group';
      el.dataset.label = genderName;
      el.innerHTML = '<div class="pool-chips">' + ids.map(id => {
        const on = enabled[key].includes(id);
        const hit = list.find(v => v.id === id);
        const desc = hit && hit.desc ? ` title="${escapeHtml(hit.desc)}"` : '';
        return `<button class="pool-chip ${on ? '' : 'off'}" data-pool="${key}" data-id="${escapeHtml(id)}"${desc}>` +
          `<b>${escapeHtml(label(id))}</b><span class="pool-x">${on ? '✓' : '×'}</span></button>`;
      }).join('') + '</div>';
      el.querySelectorAll('[data-pool]').forEach(btn => {
        btn.addEventListener('click', () => this.togglePoolVoice(btn.dataset.pool, btn.dataset.id));
      });
    };
    group('male', MALE_POOL, '男声 · 对白里的男性角色');
    group('female', allFemale, '女声 · 对白里的女性角色（晓北/晓妮/晓臻/晓曼 为方言/台湾/粤语，默认关闭）');
    const blocked = (MALE_POOL.length + allFemale.length) - (enabled.male.length + enabled.female.length);
    const tip = $('pool-tip');
    if (tip) tip.textContent = blocked
      ? `已关闭 ${blocked} 个音色（方言/台湾/粤语默认关闭，点一下即可启用）；被屏蔽的角色会换用池内音色`
      : '全部音色参与朗读；取消勾选可屏蔽不喜欢的音色';
  },

  /** 勾选/屏蔽一个朗读音色：落盘 → 清理旧分配 → 重算 → 重排播放 */
  togglePoolVoice(gender, id) {
    const rp = settings.rolePool;
    const cur = {
      male: rp && Array.isArray(rp.male) ? rp.male.slice() : MALE_POOL.slice(),
      female: rp && Array.isArray(rp.female) ? rp.female.slice() : FEMALE_POOL.slice(),
    };
    const arr = cur[gender];
    const at = arr.indexOf(id);
    if (at >= 0) {
      if (arr.length <= 1) { this.toast('每组至少保留 1 个音色'); return; }
      arr.splice(at, 1);
    } else {
      const full = gender === 'male' ? MALE_POOL : FEMALE_POOL.concat(FEMALE_DIALECT_POOL);
      // 按默认顺序插回，保证勾选区顺序稳定
      cur[gender] = full.filter(x => x === id || arr.includes(x));
    }
    saveSettings({ rolePool: cur });
    // 被屏蔽音色若已被角色占用（含音高变体/手动指定），清掉分配让它们换用池内音色
    this.pruneBlockedVoices(cur);
    reader.refreshRoles();
    this.renderRoles();   // 内部会一并刷新音色勾选区
    this.restartForVoices();
    const on = cur[gender].includes(id);
    const hit = this.voiceCatalog().find(v => v.id === id);
    const nm = (hit && hit.name) || VOICE_LABELS[id] || id;
    this.toast(`${on ? '已启用' : '已屏蔽'}「${nm}」`);
  },

  /** 清理被屏蔽音色在角色档案/手动覆盖里的残留，避免旧分配压过新池 */
  pruneBlockedVoices(pool) {
    const allowed = new Set((pool.male || []).concat(pool.female || []));
    const managedPool = new Set(MALE_POOL.concat(FEMALE_POOL, FEMALE_DIALECT_POOL));
    // 只清理「音色池内（含可选方言）、但当前被屏蔽」的分配；用户手动指定的池外音色不碰
    const isBlocked = v => {
      const b = baseOf(v);
      return managedPool.has(b) && !allowed.has(b);
    };
    const bk = reader.roleBook();
    if (bk) {
      let changed = false;
      for (const name of Object.keys(bk.chars || {})) {
        const c = bk.chars[name];
        if (c && c.v && isBlocked(c.v)) { c.v = ''; c.fx = false; changed = true; }
      }
      if (changed) bk.save();
    }
    // roleOverrides 里指向被屏蔽音色的手动指定也清掉
    const ov = settings.roleOverrides || {};
    const next = {};
    let ovChanged = false;
    for (const k of Object.keys(ov)) {
      if (ov[k] && ov[k] !== 'default' && isBlocked(ov[k])) { ovChanged = true; continue; }
      next[k] = ov[k];
    }
    if (ovChanged) saveSettings({ roleOverrides: next });
  },

  /** 听书面板里的角色列表：点一下换一个音色 */
  renderRoles() {
    const box = $('role-list');
    const tip = $('role-tip');
    if (!box) return;
    this.renderVoicePool();
    const roles = reader.roles || [];
    if (settings.multiRole === false) { box.hidden = true; box.innerHTML = ''; if (tip) tip.hidden = true; return; }
    if (!roles.length) {
      box.hidden = true;
      box.innerHTML = '';
      if (tip) { tip.hidden = false; tip.textContent = '本章没识别到对白，整章用旁白音色朗读'; }
      return;
    }
    const list = this.voiceCatalog();
    // 音色名 + 音高后缀：'edge:zh-CN-YunxiNeural@-10' → '云希 ↓10'
    const nameOf = id => {
      if (!id) return '旁白';
      const base = baseOf(id);
      const hit = list.find(v => v.id === base);
      const nm = hit ? hit.name : base.replace(/^edge:[a-zA-Z-]+-/, '');
      const hz = pitchOf(id);
      return hz ? `${nm} ${hz > 0 ? '↑' : '↓'}${Math.abs(hz)}` : nm;
    };
    box.hidden = false;
    box.innerHTML = roles.map(r =>
      `<button class="role-chip" data-role="${escapeHtml(r.name)}">` +
      `<b>${escapeHtml(roleLabel(r.name))}</b>` +
      `<span>${escapeHtml(nameOf(r.voiceId))} · ${r.count}句</span></button>`
    ).join('') +
      `<button class="role-chip role-reset" data-role-reset="1">` +
      `<b>重排全书音色</b><span>清空角色档案后重新分配</span></button>`;
    box.querySelectorAll('[data-role]').forEach(btn => {
      btn.addEventListener('click', () => this.cycleRoleVoice(btn.dataset.role));
    });
    box.querySelectorAll('[data-role-reset]').forEach(btn => {
      btn.addEventListener('click', () => this.resetRoleBook());
    });
    if (tip) {
      tip.hidden = false;
      let t = '点角色换下一个音色（含音高变体），改完立即生效；整本书同一角色始终同一个声音';
      const rpNow = settings.rolePool;
      const fPoolNow = (rpNow && Array.isArray(rpNow.female) && rpNow.female.length) ? rpNow.female : FEMALE_POOL;
      if (roles.filter(r => r.gender === 'f').length > fPoolNow.length) {
        t += `。女性角色多于 ${fPoolNow.length} 个时会用同一音色的不同音高区分`;
      }
      tip.textContent = t;
    }
  },

  /** 清空本书的角色档案：性别与音色全部重新识别 */
  resetRoleBook() {
    const bk = reader.roleBook();
    if (!bk) return;
    bk.reset();
    reader.refreshRoles();
    this.renderRoles();
    this.restartForVoices();
    this.toast('已重排本书角色音色');
  },

  /**
   * 换角色音色。走「槽」而不是「音色」：Edge 普通话只有 7 个音色，
   * 一部长篇的角色数远多于 7，靠音高变体才能做到一人一音，轮换必须在这个空间里进行。
   */
  cycleRoleVoice(name) {
    const roles = reader.roles || [];
    const r = roles.find(x => x.name === name);
    if (!r) return;
    const isF = r.gender === 'f';
    // 只轮换用户启用的音色，屏蔽的不参与
    const rp = settings.rolePool;
    let pool = isF ? FEMALE_POOL : MALE_POOL;
    if (rp) {
      const chosen = rp[isF ? 'female' : 'male'];
      if (Array.isArray(chosen) && chosen.length) pool = chosen;
    }
    const cands = [];
    for (const hz of PITCH_STEPS[isF ? 'f' : 'm']) for (const b of pool) cands.push(slotOf(b, hz));
    // 别人（含旁白）已占用的槽不能选，否则一人一音就破了
    const used = new Set(roles.filter(x => x.name !== name).map(x => x.voiceId).filter(Boolean));
    const narration = reader.currentVoiceId();
    if (narration) used.add(narration);
    const at = cands.indexOf(r.voiceId);
    let next = '';
    for (let k = 1; k <= cands.length; k++) {
      const c = cands[(at + k) % cands.length];
      if (!used.has(c)) { next = c; break; }
    }
    if (!next) { this.toast('音色槽已用尽'); return; }

    const bk = reader.roleBook();
    if (bk) bk.setVoice(name, next);
    // 旧的全局覆盖会压过档案，同步清掉，避免「点了没反应」
    const bid = (reader.book && reader.book.id) || '';
    const key = bid ? bid + '|' + name : name;
    if (settings.roleOverrides && settings.roleOverrides[key]) {
      const ov = Object.assign({}, settings.roleOverrides);
      delete ov[key];
      saveSettings({ roleOverrides: ov });
    }
    reader.refreshRoles();
    this.renderRoles();
    this.restartForVoices();
  },

  fillVoices() {
    // 安卓 APP：用原生音色表渲染卡片网格（在线多音色 + 系统语音）
    if (isNativeApp() && window.AndroidTTS && window.AndroidTTS.getVoiceList) {
      const grid = $('voice-grid');
      const sel = $('tts-voice');
      if (!grid) return;
      try {
        let list = [];
        try { list = JSON.parse(window.AndroidTTS.getVoiceList() || '[]'); } catch (e) { list = []; }
        if (!list.length) { grid.hidden = true; sel.hidden = false; return; }
        let cur = '';
        try { cur = window.AndroidTTS.getVoiceId() || ''; } catch (e) { cur = ''; }
        sel.hidden = true;
        grid.hidden = false;
        const online = list.filter(v => v.group === 'online');
        const system = list.filter(v => v.group === 'system');
        const card = v => `<button class="voice-card ${v.id === cur ? 'on' : ''}" data-vid="${escapeHtml(v.id)}">` +
          `<b>${escapeHtml(v.name)}</b><span>${escapeHtml(v.desc || '')}</span></button>`;
        grid.innerHTML =
          `<div class="voice-sec" style="grid-column:1/-1">在线音色 · 需联网</div>` +
          online.map(card).join('') +
          (system.length ? `<div class="voice-sec" style="grid-column:1/-1">系统语音 · 离线</div>` + system.map(card).join('') : '') +
          `<div class="voice-sec" style="grid-column:1/-1">离线音色需要在系统里安装中文语音引擎；本机未检测到，故暂不提供离线音色下载</div>`;
        grid.querySelectorAll('[data-vid]').forEach(btn => {
          btn.addEventListener('click', () => {
            const vid = btn.dataset.vid;
            try { window.AndroidTTS.setVoiceId(vid); } catch (e) { /* ignore */ }
            grid.querySelectorAll('.voice-card').forEach(b => b.classList.toggle('on', b === btn));
            this.toast(`已切换到「${btn.querySelector('b').textContent}」`);
            // 旁白换了，角色音色可能撞色：重算并刷新角色列表
            const clash = (reader.roles || []).some(r => r.voiceId === vid);
            reader.refreshRoles();
            this.renderRoles();
            if (reader.speaker.playing) {
              // 撞色要整队重新下发；否则只重读当前句，不打断节奏
              if (clash) this.restartForVoices();
              else reader.speaker.restartCurrent();
            } else {
              try { window.AndroidTTS.testSpeak(); } catch (e) { /* ignore */ }
            }
            if (window.__renderTtsTip) setTimeout(window.__renderTtsTip, 400);
          });
        });
        return;
      } catch (e) {
        // 任何异常都退回系统音色下拉，保证面板还能用
        grid.hidden = true;
        sel.hidden = false;
      }
    }

    // 浏览器 / PWA：退回系统音色下拉
    const sel = $('tts-voice');
    const opts = reader.speaker.voiceOptions();
    sel.innerHTML = '';
    if (!opts.length) {
      sel.innerHTML = '<option value="">（使用系统默认音色）</option>';
      return;
    }
    for (const v of opts) {
      const o = document.createElement('option');
      o.value = v.voiceURI;
      if (v.name === '系统默认音色' || v.voiceURI === '系统默认音色') {
        o.textContent = '系统默认音色（未检测到其它音色，仍可朗读）';
      } else {
        const local = v.localService ? '本地' : '云端';
        o.textContent = `${v.name} · ${v.lang}${local ? ' · ' + local : ''}`;
      }
      sel.appendChild(o);
    }
    if (settings.ttsVoice && opts.some(v => v.voiceURI === settings.ttsVoice)) sel.value = settings.ttsVoice;
  },

  onTtsState(s) {
    $('tts-play').classList.toggle('playing', s.playing && !s.paused);
    $('tts-play-ic').innerHTML = `<use href="#${s.playing && !s.paused ? 'i-pause' : 'i-play'}"/>`;
    $('tts-text').textContent = s.playing ? (s.text || '…') : '已停止';
    $('tts-now').textContent = s.playing && reader.book
      ? `正在朗读：${reader.book.title} · ${reader.titles[reader.chapterIndex]?.title || ''}（${s.index + 1}/${s.total}）`
      : (reader.book ? reader.book.title : '—');
    $('tts-timer-left').textContent = s.timer || '';
    $('btn-listen').classList.toggle('on', s.playing);
    $('btn-tts-open').classList.toggle('on', s.playing);
  },

  /* ================= 书籍详情 ================= */
  openBookSheet(book) {
    this.curBookId = book.id;
    this._sheetBook = book;
    $('bk-title').textContent = book.title;
    const p = book.progress || {};
    // 按页阅读的书没有章节与字数（扫描件连文字都没有），显示页码才不显得像坏数据
    const byPage = book.readMode === 'page' && book.pageCount;
    const rows = [
      ['作者', book.author || '—'],
      ['格式', (book.format || '').toUpperCase() + (book.encoding ? ' · ' + book.encoding : '')],
      ...(byPage
        ? [['页数', book.pageCount + ' 页'], ['读法', '原样按页（不重排）'],
           ['章节', book.chapterCount ? book.chapterCount + ' 章（可重排）' : '无文字层']]
        : [['章节', book.chapterCount + ' 章'], ['字数', fmtChars(book.chars)]]),
      ['大小', fmtSize(book.size)],
      ['导入时间', fmtDate(book.createdAt)],
      ['上次阅读', (p.chapterIndex !== undefined ? `第 ${p.chapterIndex + 1} 章 · ` : '') + (p.percent ? p.percent.toFixed(1) + '%' : '未读')],
    ];
    $('bk-info').innerHTML = rows.map(([k, v]) => `<dt>${k}</dt><dd>${escapeHtml(String(v))}</dd>`).join('');
    $('bk-encode-group').style.display = book.format === 'txt' ? '' : 'none';
    $('bk-encode').value = 'auto';

    // 阅读方式开关：只有 PDF 有两种读法（按页原样 / 抽文字重排）
    const mg = $('bk-mode-group');
    const canText = book.format === 'pdf' && !!book.chapterCount;
    const canPage = book.format === 'pdf';
    mg.style.display = (canText && canPage) ? '' : 'none';
    if (canText && canPage) {
      const cur = book.readMode === 'page' ? 'page' : 'text';
      document.querySelectorAll('#bk-mode button').forEach(b => b.classList.toggle('on', b.dataset.v === cur));
      $('bk-mode-tip').textContent = cur === 'page'
        ? '当前按页原样显示：版式不会乱，但不能改字号与主题'
        : '当前为文字重排：可改字号与主题，个别版式可能分段偏粗';
    }
    this.openSheet('sheet-book');
  },

  /* ================= 面板通用 ================= */
  bindNav() {
    $('btn-about').addEventListener('click', async () => {
      $('about-storage').textContent = await storageInfo();
      // 从没检查过就主动查一次，让用户点进「关于」时一定能看到更新状态
      if (isNativeApp() && $('update-title').textContent === '检查更新') {
        this.checkUpdate(true);
      }
      this.openSheet('sheet-about');
    });
    $('btn-check-update').addEventListener('click', () => {
      if (this._updateBtnMode === 'update') { this.startUpdate(); return; }
      if (this._updateBtnMode === 'busy') return;
      this.checkUpdate(false);
    });
    $('btn-sort').addEventListener('click', () => {
      const order = ['recent', 'title', 'added'];
      saveSettings({ sortBy: order[(order.indexOf(settings.sortBy) + 1) % order.length] });
      this.renderShelf();
    });

    $('bk-restart').addEventListener('click', async () => {
      const b = this.books.find(x => x.id === this.curBookId);
      if (!b) return;
      await db.patchBook(b.id, { progress: { chapterIndex: 0, blockIndex: 0, ratio: 0, percent: 0 } });
      Object.assign(b, { progress: { chapterIndex: 0, blockIndex: 0, ratio: 0, percent: 0 } });
      reader.clearPos(b.id);
      this.closeSheets();
      this.openBook(b);
    });
    $('bk-reparse').addEventListener('click', async () => {
      const b = this.books.find(x => x.id === this.curBookId);
      if (!b) return;
      const enc = $('bk-encode').value;
      $('loading-mask').classList.add('show');
      $('loading-text').textContent = '正在重新分章…';
      try {
        const parsed = await reader.reparse(b.id, enc);
        b.chapterCount = parsed.chapters.length;
        b.chars = parsed.chapters.reduce((a, c) => a + c.text.length, 0);
        b.encoding = parsed.encoding || enc;
        await db.patchBook(b.id, { chapterCount: b.chapterCount, chars: b.chars, encoding: b.encoding });
        this.closeSheets();
        this.renderShelf();
        this.toast(`已重新分章，共 ${b.chapterCount} 章`);
      } catch (e) {
        this.toast(e.message || '重新分章失败');
      } finally {
        $('loading-mask').classList.remove('show');
      }
    });
    $('bk-delete').addEventListener('click', async () => {
      const b = this.books.find(x => x.id === this.curBookId);
      if (!b) return;
      if (!confirm(`确定从书架删除《${b.title}》？\n该书的阅读进度也会一并删除。`)) return;
      await db.deleteBook(b.id);
      this.closeSheets();
      await this.refreshShelf();
      this.toast('已删除');
    });
  },

  bindSheets() {
    document.querySelectorAll('[data-close]').forEach(el => {
      el.addEventListener('click', () => this.closeSheets());
    });
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape') this.closeSheets();
    });
  },

  openSheet(id) {
    document.querySelectorAll('.sheet').forEach(s => s.classList.remove('open'));
    $(id).classList.add('open');
    if (id === 'sheet-tts') {
      this.fillVoices();
      this.refreshBattery();
      if (isNativeApp() && window.__renderTtsTip) window.__renderTtsTip();
    }
  },
  closeSheets() {
    document.querySelectorAll('.sheet').forEach(s => s.classList.remove('open'));
  },

  toast(msg, ms = 2000) {
    const t = $('toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(this._t);
    this._t = setTimeout(() => t.classList.remove('show'), ms);
  },

  async copyText(s) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(s);
        return true;
      }
    } catch (e) { /* fallthrough */ }
    try {
      const ta = document.createElement('textarea');
      ta.value = s;
      ta.style.cssText = 'position:fixed;opacity:0;top:0;left:0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch (e) { return false; }
  },
};

/* ---------- 工具 ---------- */
function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}
function fmtChars(n) {
  n = n || 0;
  return n >= 10000 ? (n / 10000).toFixed(1) + ' 万字' : n + ' 字';
}
function fmtSize(n) {
  n = n || 0;
  return n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB';
}
function fmtDate(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
function relativeTime(ts) {
  if (!ts) return '未读';
  const d = Date.now() - ts;
  if (d < 60000) return '刚刚';
  if (d < 3600000) return Math.floor(d / 60000) + ' 分钟前';
  if (d < 86400000) return Math.floor(d / 3600000) + ' 小时前';
  if (d < 604800000) return Math.floor(d / 86400000) + ' 天前';
  const dt = new Date(ts);
  return `${dt.getMonth() + 1}-${dt.getDate()}`;
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

app.init();
