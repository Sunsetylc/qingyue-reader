/**
 * reader.js — 阅读器核心：章节渲染、进度记录与恢复、目录跳转、朗读联动
 */

import { db, newId } from './db.js?v=1.68';
import { settings, saveSettings } from './settings.js?v=1.68';
import { splitSentences } from './parser.js?v=1.68';
import { Speaker } from './tts.js?v=1.68';
import { buildVoices } from './roles.js?v=1.68';
import { roleBookOf } from './rolebook.js?v=1.68';

const $ = id => document.getElementById(id);
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

export const reader = {
  book: null,
  titles: [],
  charsBefore: [],
  chapterIndex: 0,
  chapter: null,
  sentences: [],
  voices: [],        // 与 sentences 平行：null = 旁白音色，非空 = 角色固定音色
  roles: [],         // 本章识别出的角色 [{name, gender, voiceId, count}]
  spans: [],
  speaker: new Speaker(),
  page: 0,
  pages: 1,
  step: 0,
  chromeOn: false,
  onExit: null,
  onTtsState: null,
  onToast: null,

  /* ---------------- 初始化 ---------------- */
  init() {
    this.el = {
      page: $('page-reader'),
      scroll: $('rd-scroll'),
      content: $('rd-content'),
      text: $('rd-text'),
      title: $('rd-chapter-title'),
      bookName: $('rd-book-name'),
      chapName: $('rd-chap-name'),
      top: $('rd-top'),
      bottom: $('rd-bottom'),
      fill: $('rd-progress-fill'),
      endInfo: $('rd-end-info'),
      toast: $('rd-toast'),
    };

    this.speaker.on({
      getSentences: () => this.sentences,
      getVoices: () => this.voices,
      getMeta: () => ({
        book: this.book ? this.book.title : '',
        bookId: this.book ? this.book.id : '',
        chapter: this.titles[this.chapterIndex] ? this.titles[this.chapterIndex].title : '',
        chapterIndex: this.chapterIndex,
      }),
      collectChapters: (from, count) => this.collectChapters(from, count),
      onRemoteChapter: (i, t) => this.onRemoteChapter(i, t),
      highlight: i => this.highlight(i),
      onChapterEnd: async () => {
        if (this.chapterIndex + 1 < this.titles.length) {
          await this.loadChapter(this.chapterIndex + 1, { toTop: true, auto: true });
          return true;
        }
        return false;
      },
      onState: s => { if (this.onTtsState) this.onTtsState(s); },
      onError: m => { if (this.onToast) this.onToast(m); },
      onSlowNet: () => {
        // 连续多段的实际吞吐都追不上音频码率：再加深缓冲也没用，只能换不吃网络的音色
        if (this._slowNetTold) return;      // 一次会话只提示一次，避免反复骚扰
        this._slowNetTold = true;
        if (this.onToast) {
          this.onToast('网速偏慢，朗读容易卡顿。可在音色里选择「系统语音」离线朗读');
        }
      },
    });

    // 点击正文切换顶/底栏；翻页模式下左右翻页
    this.el.scroll.addEventListener('click', e => {
      if (e.target.closest('button')) return;
      // 刚划过一页：浏览器随后补发的 click 别再翻一次
      if (this._swipedAt && Date.now() - this._swipedAt < 400) return;
      if (settings.scrollMode === 'page') {
        const x = e.clientX, w = window.innerWidth;
        if (x < w * 0.3) return this.goPage(this.page - 1);
        if (x > w * 0.7) return this.goPage(this.page + 1);
      }
      this.toggleChrome();
    });

    // 翻页模式下真正的手势：左右一划翻一页（跟点击相比更接近纸质书的手感）
    let tx = 0, ty = 0, tt = 0;
    this.el.scroll.addEventListener('touchstart', e => {
      if (settings.scrollMode !== 'page' || e.touches.length !== 1) { tt = 0; return; }
      const t = e.touches[0];
      tx = t.clientX; ty = t.clientY; tt = Date.now();
    }, { passive: true });
    this.el.scroll.addEventListener('touchend', e => {
      if (settings.scrollMode !== 'page' || !tt) return;
      const t = e.changedTouches[0];
      const dx = t.clientX - tx, dy = t.clientY - ty, dt = Date.now() - tt;
      tt = 0;
      // 只认「横向为主、够长、够快」的滑动；竖着划是误会，交还给滚动
      if (dt > 700 || Math.abs(dx) < 40 || Math.abs(dx) < Math.abs(dy) * 1.4) return;
      this._swipedAt = Date.now();
      this.goPage(this.page + (dx < 0 ? 1 : -1));
    }, { passive: true });

    // 滚动模式：在章节顶部继续往回拉（下拉越界）→ 回到上一章末尾。
    // 与翻页模式第 1 页往回翻（goPage(-1)）行为一致，两种读法的跨章回退手感统一。
    // 起点和终点都要求在顶部附近：正常回读（中途往回滚）不会被误判成换章。
    let ry = 0, rx = 0, rt = 0, rtop = 0;
    this.el.scroll.addEventListener('touchstart', e => {
      if (settings.scrollMode === 'page' || e.touches.length !== 1) { rt = 0; return; }
      const t = e.touches[0];
      rx = t.clientX; ry = t.clientY; rtop = this.el.scroll.scrollTop; rt = Date.now();
    }, { passive: true });
    this.el.scroll.addEventListener('touchend', e => {
      if (settings.scrollMode === 'page' || !rt) return;
      const t = e.changedTouches[0];
      const dy = t.clientY - ry, dx = t.clientX - rx, dt = Date.now() - rt;
      rt = 0;
      if (rtop > 4 || this.el.scroll.scrollTop > 4) return;   // 起点/终点都须在顶部
      if (dt > 1500 || dy < 70 || Math.abs(dx) > Math.abs(dy)) return; // 竖向为主、够长的下拉；时间只作异常过滤
      if (Date.now() < (this._navLockUntil || 0)) return;    // 换章/回位进行中不重复触发
      if (this.chapterIndex <= 0) { this.toast('已经是第一章'); return; }
      this.toast('回到上一章末尾');
      this.noteUserNav(this.chapterIndex - 1, true);
      this.loadChapter(this.chapterIndex - 1, { toEnd: true });
    }, { passive: true });

    // 手势标记：只有「真正的手指滚动」才允许改写阅读位置。
    // 字体晚到改变行高、换章归零、程序回位都会触发 scroll 事件，
    // 这些如果被当成用户阅读动作，一次版面抖动就会把进度写成章首。
    const gestureStart = () => { this._gestureAt = Date.now(); this._gestureHeld = true; };
    const gestureEnd = () => { this._gestureHeld = false; this._gestureAt = Date.now(); };
    ['touchstart', 'touchmove'].forEach(ev =>
      this.el.scroll.addEventListener(ev, gestureStart, { passive: true }));
    ['touchend', 'touchcancel'].forEach(ev =>
      this.el.scroll.addEventListener(ev, gestureEnd, { passive: true }));
    this.el.scroll.addEventListener('wheel', () => { gestureStart(); gestureEnd(); }, { passive: true });
    this.el.scroll.addEventListener('mousedown', gestureStart, { passive: true });
    window.addEventListener('mouseup', gestureEnd);
    window.addEventListener('wheel', gestureEnd, { passive: true });

    let timer = null;
    this.el.scroll.addEventListener('scroll', () => {
      if (settings.scrollMode === 'page') return;
      this.updateProgressBar();
      // 同步写一份本地备份：手机上滑完立刻划掉 App，防抖的 400ms 根本等不到
      if (!this._noteScroll()) return;
      clearTimeout(timer);
      timer = setTimeout(() => this.saveProgress(), 400);
    }, { passive: true });

    // 用户真的动手了就放弃自动定位，避免「回位」跟用户抢滚动条。
    // 只认会改变滚动位置的动作：单击（开/关工具栏）不算，
    // 否则点一下工具栏，后续字体晚到的版面抖动就没人按住了。
    const markUser = () => { this._userScrolled = true; this._hold = null; };
    ['touchmove', 'wheel', 'mousedown', 'keydown'].forEach(ev =>
      this.el.scroll.addEventListener(ev, markUser, { passive: true }));

    window.addEventListener('resize', () => {
      if (settings.scrollMode === 'page') this.measurePages();
    });

    // 退出/切后台/被系统杀掉前都存一次
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) this.saveProgress(true);
      // 页面真正可见后，若还没回到位就再补一次；再做一次「位置漂移自检」——
      // WebView 从后台恢复会重新布局，scrollTop 常被清零，可信位置却没变。
      else { this.retryRestore(); this._resyncOnShow(); }
    });
    window.addEventListener('pagehide', () => this.saveProgress(true));
    window.addEventListener('beforeunload', () => this.saveProgress(true));
    window.addEventListener('pageshow', () => this.retryRestore());

    // 连点章节标题 3 次 → 阅读位置诊断（真机排查用）
    let taps = 0, tapT = 0;
    this.el.title.addEventListener('click', () => {
      const now = Date.now();
      taps = now - tapT < 900 ? taps + 1 : 1;
      tapT = now;
      if (taps >= 3) { taps = 0; this.showDiag(); }
    });
  },

  /* ---------------- 位置持久化（双写：IndexedDB + localStorage） ---------------- */
  posKey() { return 'nr.pos.' + (this.book ? this.book.id : ''); },
  navKey(id) { return 'nr.nav.' + (id || (this.book ? this.book.id : '')); },

  /**
   * 唯一可信的阅读位置。只由三类来源改写：
   *   1) 用户手势产生的滚动 / 翻页
   *   2) 换章时的目标位置（目录跳转、上下章、跨章续读）
   *   3) 回位目标（恢复上次位置）
   * 绝不「现量版面再落盘」——真机首帧量不到高度时量到的是 0，
   * 那一笔写下去就是「一进去停在章首」，而且要等到下一次正确写入才自愈。
   */
  _setPos(chapterIndex, blockIndex, ratio) {
    const p = {
      chapterIndex: Math.max(0, chapterIndex | 0),
      blockIndex: Math.max(0, blockIndex | 0),
      ratio: Math.min(1, Math.max(0, +ratio || 0)),
    };
    this._pos = p;
    this._lastPos = p;                 // 旧字段保留：诊断与旧测试仍读它
    this.savePosLocal(p);
    return p;
  },

  /**
   * 这次 scroll 是否代表「用户真的读到了别处」？是则更新位置并返回 true。
   *
   * v1.53 起不再依赖「手势时间窗」。旧实现要求 scroll 前后 1.2 秒内有 touchmove，
   * 但安卓 WebView 的滚动跑在合成线程上：抬手后的惯性滚动（fling）完全可能
   * 晚于 touchend 数秒才派发 scroll，那段位移一个字节都不记账——
   * 用户读完停下，落盘的还是他起手时的位置。
   *
   * 现在改成「排除程序写入」，判据不依赖时序：
   *   ① 程序刚赋过 scrollTop（回位/按住/换章归零）→ 紧随的 scroll 不算
   *   ② 回位进行中 / 换章窗口中 → 位置由程序负责，不记账
   *   ③ 内容高度变了（字体晚到、换字号、重排）→ 这一次位移不可信，只更新基准
   * ③ 是关键：重排是唯一能凭空改变 scrollTop 的原因，而它必然改变 scrollHeight；
   * 用户滚动绝不会改变 scrollHeight。这比猜手势可靠得多。
   */
  _noteScroll() {
    if (!this.book || !this.chapter) { this._skip = 'no-book'; return false; }
    const sc = this.el.scroll;
    const top = sc.scrollTop;
    // ① 紧随我们自己赋值（回位/按住/换章归零）而来的 scroll，不是用户动作。
    //    差值在 8px 内即是那一笔；超过就说明用户在程序赋值之后又滚了，照常记账。
    if (this._progTop != null) {
      if (Math.abs(top - this._progTop) <= 8) { this._progTop = null; this._skip = 'prog-write'; return false; }
      this._progTop = null;
    }
    // ② 回位途中与换章窗口中，位置由程序决定。
    //    但这两个标志可能因未捕获的异常卡住，卡住期间所有滚动都拒绝记账，
    //    用户读完一整章进度还是章首——正是「每次都回本章开头」的形态。
    //    这里加超时自检：标志超过合理时长仍未归位，就地解除。
    if (this._restoring && this._restoreStartAt && Date.now() - this._restoreStartAt > 15000) {
      this._restoring = false;
      this._restoreDone = true;
      this._diagPush('回位标志超时，强制解除');
    }
    if (this._loadingIndex != null && this._loadingAt && Date.now() - this._loadingAt > 10000) {
      this._loadingIndex = null;
      this._diagPush('换章标志超时，强制解除');
    }
    if (this._restoring || this._loadingIndex != null) { this._skip = 'restoring-or-loading'; return false; }
    if (!this.hasLayout()) { this._skip = 'no-layout'; return false; }
    // ③ 内容高度变化 = 版面重排（字体晚到、换字号、图片加载）。
    //    用户滚动绝不会改变 scrollHeight，所以这一次只更新基准、不记账。
    const h = sc.scrollHeight;
    if (this._contentH != null && Math.abs(h - this._contentH) > 4) {
      this._contentH = h;
      this._skip = 'reflow-' + h;
      return false;
    }
    this._contentH = h;
    const block = this.currentBlock(), ratio = this.currentRatio();
    const prev = this._pos;
    // ④ 无手势时同章内大幅倒退，一律不采信。
    //    能凭空把 scrollTop 变小的只有排版副作用。重排会派发两次 scroll，
    //    第二次高度已经一致、③ 拦不住，只有这条挡得住——旧实现就是被它写成章首的。
    //    用户自己往回读一定带手势（touchmove/wheel），不受影响。
    if (!this._gestureHeld && prev && prev.chapterIndex === this.chapterIndex
        && block < (prev.blockIndex || 0) - 5) {
      this._skip = 'no-gesture-regress-' + block;
      return false;
    }
    // 没实质变化就不写盘：滚动事件很密，避免无谓的同步 IO
    if (prev && prev.chapterIndex === this.chapterIndex
        && prev.blockIndex === block && Math.abs(prev.ratio - ratio) < 0.002) { this._skip = 'same-' + block; return false; }
    this._skip = 'ok-' + block;
    this._setPos(this.chapterIndex, block, ratio);
    return true;
  },

  savePosLocal(p) {
    try {
      localStorage.setItem(this.posKey(), JSON.stringify({
        chapterIndex: p.chapterIndex, blockIndex: p.blockIndex,
        ratio: p.ratio, percent: p.percent,
        // 绝对像素也留一份：换字号/换屏宽时比例会漂，同设备重进时它比比例准
        top: p.top, max: p.max, ts: Date.now(),
      }));
    } catch (e) {}
  },

  /** 兼容旧调用：立即把可信位置写一份本地备份（不等数据库） */
  savePosQuick() { return this._noteScroll(); },

  /**
   * 得出该从哪儿续读。
   * 库与本地备份不一致时取「更靠后」的那份：位置只会因用户自己往回读而变小，
   * 那种情况两份是同一笔写入、不会不一致；不一致就说明有一份被写坏过。
   */
  readPos(book) {
    const norm = o => (o && typeof o === 'object') ? {
      chapterIndex: Math.max(0, o.chapterIndex | 0),
      blockIndex: Math.max(0, o.blockIndex | 0),
      ratio: Math.min(1, Math.max(0, +o.ratio || 0)),
    } : null;
    const dbPos = norm(book && book.progress);
    let lsPos = null;
    try { lsPos = norm(JSON.parse(localStorage.getItem('nr.pos.' + book.id) || 'null')); } catch (e) {}

    // 用户刚刚主动跳到某章（目录/上下章/重置）：以这次跳章为准，
    // 不能拿「更靠后」的旧记录把他顶回去
    let nav = null;
    try { nav = JSON.parse(localStorage.getItem('nr.nav.' + book.id) || 'null'); } catch (e) {}
    if (nav && Date.now() - (nav.ts || 0) < 10 * 60 * 1000) {
      // 往回跨章（回到上一章末尾）时标记带 end:1，重进也要落在章末而不是章首
      const end = !!nav.end;
      this._diagPush('按主动跳章标记取第' + ((nav.chapterIndex | 0) + 1) + '章' + (end ? '末尾' : '开头'));
      return { chapterIndex: Math.max(0, nav.chapterIndex | 0), blockIndex: 0, ratio: end ? 1 : 0 };
    }

    const ahead = (a, b) => {
      if (!b) return true;
      if (a.chapterIndex !== b.chapterIndex) return a.chapterIndex > b.chapterIndex;
      if (a.blockIndex !== b.blockIndex) return a.blockIndex > b.blockIndex;
      return a.ratio > b.ratio + 0.01;
    };
    let best = dbPos || lsPos;
    if (lsPos && (!dbPos || ahead(lsPos, dbPos))) best = lsPos;
    // 两份都读不到时，旧实现直接返回「第 1 章开头」，随后整条打开流程
    // 就按章首落位并把进度写回库里——读到第 175 章的人一进书就变第 1 章。
    // 现在返回 null，让调用方去库里复查一次；复查仍为空就保持原位置不动。
    if (!best) {
      this._diagPush('库与备份都没有位置记录，交回数据库复查');
      return null;
    }
    if (lsPos && dbPos && (lsPos.chapterIndex !== dbPos.chapterIndex
        || Math.abs(lsPos.blockIndex - dbPos.blockIndex) > 2
        || Math.abs(lsPos.ratio - dbPos.ratio) > 0.02)) {
      this._diagPush('两份位置不一致（库 第' + (dbPos.chapterIndex + 1) + '章 b' + dbPos.blockIndex
        + ' / 备份 第' + (lsPos.chapterIndex + 1) + '章 b' + lsPos.blockIndex + '），取靠后者');
    }
    return best;
  },

  _diagPush(s) {
    this._diag = this._diag || [];
    this._diag.push(s);
    if (this._diag.length > 12) this._diag.shift();
  },

  /** 手动重置进度/重新解析时，本地备份也要一起清掉 */
  clearPos(id) {
    try { localStorage.removeItem('nr.pos.' + id); } catch (e) {}
    try { localStorage.removeItem('nr.nav.' + id); } catch (e) {}
    // 原生那边落盘的朗读位置同样作废，否则下次又被旧位置顶回去
    try {
      const n = this.speaker && this.speaker.native;
      if (n && n.clearLastPos) n.clearLastPos();
    } catch (e) {}
    this._baseChapter = 0;
    this._saved = null;
    if (!this.book || this.book.id === id) {
      this._pos = null;
      this._lastPos = null;
    }
  },

  /* ---------------- 打开书籍 ---------------- */
  /**
   * 打开书 / 换章期间禁止写进度。
   * 这段时间里 this.chapter 还是「上一章（甚至是上一本书）」的内容，
   * 一旦被 visibilitychange、切后台、滚动防抖撞上，就会拿旧章节的数据
   * 去写新书/新章的进度——表现就是「某次进去是第 1 章开头，再进才对」。
   */
  _enterBusy() { this._busyDepth = (this._busyDepth || 0) + 1; },
  _exitBusy() { this._busyDepth = Math.max(0, (this._busyDepth || 0) - 1); },

  /** 章节列表是否读全了（book.chapterCount 是导入时写入的真实章数） */
  _titlesIncomplete(book) {
    const expect = (book && book.chapterCount) || 0;
    if (!expect) return this.titles.length === 0;
    return this.titles.length < expect;
  },

  /**
   * 章号超出已读章数时的兜底。
   * IndexedDB 的游标遍历可能被并发事务打断、只读到前几章；这时把章号
   * 夹到 titles.length-1 就正好夹成第 1 章——用户看到的就是「某次进去是第一章」。
   * 这里改为：补读目录 → 直读目标章确认 → 用真实章节补齐目录项。
   */
  async _ensureChapterList(book, need) {
    for (let r = 0; r < 5 && !(this.titles.length > need); r++) {
      await new Promise(res => setTimeout(res, 100 * (r + 1)));
      this.titles = await db.getTitles(book.id);
    }
    if (this.titles.length > need) {
      this._diagPush('重读目录补全到 ' + this.titles.length + ' 章');
      return need;
    }
    // 目录读不全，但目标章正文可能读得到：直读确认这本书真有这一章。
    // 冷启动时 IndexedDB 往往要 1 秒以上才就绪，旧实现三次连读没有间隔，
    // 三次全撞在同一个未就绪窗口里必然读空——这就是「第一次进是第 1 章」的发端。
    let ch = null;
    for (let r = 0; !ch && r < 4; r++) {
      if (r) await new Promise(res => setTimeout(res, 180 * r));
      try { ch = await db.getChapter(book.id, need); } catch (e) { ch = null; }
    }
    if (ch) {
      // 目标章确实存在：再重读一次完整目录，优先用真实章名与字数
      for (let r = 0; r < 3 && this.titles.length <= need; r++) {
        await new Promise(res => setTimeout(res, 200 * (r + 1)));
        this.titles = await db.getTitles(book.id);
      }
      if (this.titles.length > need) {
        this._diagPush('重读目录补全到 ' + this.titles.length + ' 章');
        return need;
      }
      for (let i = this.titles.length; i <= need; i++) {
        this.titles.push({
          index: i,
          title: (i === need && ch.title) || ('第 ' + (i + 1) + ' 章'),
          len: i === need ? (ch.len || String(ch.text || '').length) : 0,
        });
      }
      this._diagPush('目录缺项，直读目标章补齐到 ' + this.titles.length + ' 章');
      return need;
    }
    this._diagPush('目标第' + (need + 1) + '章读不到，且目录只读到 ' + this.titles.length + ' 章');
    return -1;      // -1 = 无法确认目标章，调用方必须保持原位置不动
  },

  async open(book) {
    this.book = book;
    this._enterBusy();
    try {
      return await this._open(book);
    } finally {
      this._exitBusy();
    }
  },

  async _open(book) {
    // 上一本的回位/按住状态全部作废，否则会按旧目标把新书顶到别处
    this.cancelRestore();
    const navSeq0 = this._navSeq || 0;
    // 换书时上一本还在朗读：声音会继续念旧书，页面却已经是新书，停下来更符合预期。
    // nativeState() 已按 bookId 过滤——同书重进会返回状态，不会被误停。
    if (this.speaker && this.speaker.playing) {
      const same = this.speaker.nativeState ? this.speaker.nativeState() : null;
      if (!same) this.speaker.stop();
    }
    this.titles = await db.getTitles(book.id);
    // IndexedDB 游标遍历可能被并发写事务（写进度/写章节）截断，只读到前几章。
    // 这时下面 Math.min(idx, titles.length-1) 会把「第 172 章」夹成第 1 章——
    // 用户看到的就是「某次进去是第 1 章开头，再进才对」。所以按 chapterCount 校验并重读。
    for (let r = 0; r < 3 && this._titlesIncomplete(book); r++) {
      this._diagPush('章节列表不完整 ' + this.titles.length + '/' + (book.chapterCount || '?') + '，重读');
      await new Promise(res => setTimeout(res, 120 * (r + 1)));
      this.titles = await db.getTitles(book.id);
    }
    if (!this.titles.length) { this.toast('这本书没有章节数据'); return false; }
    if (this._titlesIncomplete(book)) {
      this._diagPush('章节列表仍不完整：' + this.titles.length + '/' + (book.chapterCount || '?'));
      this.toast('章节数据没读全，请退出重进一次');
    }
    this.applyStyle();
    let p = this.readPos(book);
    if (!p) {
      // book 可能只是启动瞬间的旧快照（冷启动、后台被回收后重进尤其明显）：
      // 位置信息不全时直接问库要一次，别拿「没有位置」当「从第 1 章开始」。
      let fresh = null;
      try { fresh = await db.getBook(book.id); } catch (e) { this._diagPush('库复查失败 ' + (e.message || e)); }
      if (fresh) { book = fresh; this.book = book; }
      const fp = fresh && fresh.progress;
      if (fp && typeof fp === 'object'
          && ((fp.chapterIndex | 0) > 0 || (fp.blockIndex | 0) > 0 || (+fp.ratio || 0) > 0.02)) {
        p = {
          chapterIndex: Math.max(0, fp.chapterIndex | 0),
          blockIndex: Math.max(0, fp.blockIndex | 0),
          ratio: Math.min(1, Math.max(0, +fp.ratio || 0)),
        };
        this._diagPush('库内复查到位置：第' + (p.chapterIndex + 1) + '章 b' + p.blockIndex);
      }
    }
    if (!p) {
      // 库里确实没有进度（新书）才算「从第 1 章开始」；读不到数据不是同义词。
      this._diagPush('定位失败：库内也无进度，保持库内位置不动');
      this.toast('进度数据没读全，请退出重进一次');
      return false;
    }
    this.el.bookName.textContent = book.title;
    const wantIdx = Math.max(0, p.chapterIndex || 0);
    let rblock = p.blockIndex || 0;
    let rratio = p.ratio || 0;
    // 章号超出已读章数时，不能直接夹回去（那一夹就是「一进去是第 1 章」）。
    // 先尽力把目录补全，再用单章直读确认这本书确实有这一章。
    let idx = wantIdx;
    if (idx > this.titles.length - 1) {
      this._diagPush('位置章号 ' + (wantIdx + 1) + ' 超出已读章数 ' + this.titles.length);
      idx = await this._ensureChapterList(book, wantIdx);
      if (idx < 0) {
        // 找不到目标章时，旧实现退回 titles.length-1（目录只读到 1 章时就是第 1 章），
        // 并且立刻 _setPos 落盘 —— 这一笔就把「读到第 175 章」永久改成「刚开第 1 章」。
        // 现在什么都不写：库和本地备份保持原样，用户重进一次即可。
        this._diagPush('定位失败：保持库内位置不动（第' + (wantIdx + 1) + '章）');
        this.toast('章节数据没读全，请退出重进一次');
        return false;
      }
      if (idx !== wantIdx) { rblock = 0; rratio = 0; }
    }
    // 目录可能刚被补齐，字数累计必须重算（进度百分比依赖它）
    this.charsBefore = [0];
    let acc = 0;
    for (const t of this.titles) { acc += t.len || 0; this.charsBefore.push(acc); }

    this._baseChapter = idx;
    // 本次定位的决策留档：下次出现「进去是第 1 章」时，直接看这一行就知道
    // 是库里没位置、目录没读全，还是被原生听书位置顶的。
    try {
      localStorage.setItem('nr.open.' + book.id, JSON.stringify({
        ts: Date.now(), want: wantIdx, got: idx, block: rblock,
        ratio: +rratio.toFixed(3), titles: this.titles.length,
        dbCh: book.progress ? (book.progress.chapterIndex | 0) : null,
      }));
    } catch (e) {}
    // 本次 open 的目标位置立即成为唯一可信位置，并作为「已落盘」基准
    this._setPos(idx, rblock, rratio);
    this._saved = { chapterIndex: idx, blockIndex: rblock, ratio: rratio };

    // 原生队列还活着（App 重进、或网页被系统重载但朗读没停）：
    // 这时朗读进度才是真的，网页里存的那份是冻结前的旧位置。
    const ns = this.speaker && this.speaker.nativeState ? this.speaker.nativeState() : null;
    const live = ns && (ns.playing || ns.paused)
      && ns.chapter >= 0 && ns.chapter < this.titles.length
      && (ns.chapter > idx || (ns.chapter === idx && (ns.index || 0) > rblock));
    if (live) {
      idx = ns.chapter;
      rblock = ns.index || 0;
      rratio = ns.total > 0 ? Math.min(0.999, rblock / ns.total) : 0;
      this._diagPush('用原生朗读位置：第' + (ns.chapter + 1) + '章 ' + (rblock + 1) + '/' + ns.total);
    } else {
      // 队列已经停了（App 被杀过）：原生上次落盘的位置也可能比库里的新。
      // 但听书和手动阅读是两条轨道。用户听完书、又手动读了几个小时，
      // 库里 lastReadAt 早已晚于原生落盘时间，此时原生位置属于「上一轮听书」，
      // 拿它覆盖阅读进度就是「每次进书都被拽回听书那一章」——真机上实测过。
      // 只有原生落盘时间不早于上次阅读时间（容许 2 分钟误差）才认为它是用户最后的活动。
      const lp = this.lastNativePos(book.id);
      const readAt = (book && book.lastReadAt) || 0;
      const lpFresh = lp && (!lp.ts || !readAt || lp.ts >= readAt - 120000);
      if (lp && !lpFresh) {
        this._diagPush('忽略旧听书位置 第' + (lp.chapter + 1) + '章'
          + '（落盘 ' + new Date(lp.ts || 0).toLocaleString('zh-CN')
          + ' 早于上次阅读 ' + new Date(readAt).toLocaleString('zh-CN') + '）');
      }
      if (lpFresh && lp.chapter > idx && lp.chapter < this.titles.length) {
        idx = lp.chapter;
        rblock = lp.index || 0;
        rratio = lp.total > 0 ? Math.min(0.999, rblock / lp.total) : 0;
        this._diagPush('用原生落盘位置：第' + (lp.chapter + 1) + '章 ' + (rblock + 1) + '/' + lp.total);
      }
    }

    // 本次 open 的 await 期间用户自己去点了目录/上一章：那次跳章优先，别再覆盖回去。
    // 判断用「调用序号」而不是时间窗口——时间窗口在换书时会误伤（chapterIndex 还是上一本的章号）。
    if ((this._navSeq || 0) !== navSeq0) {
      this._diagPush('open 期间用户已跳章，保留第' + (this.chapterIndex + 1) + '章');
      return true;
    }
    await this.loadChapter(idx, { block: rblock, ratio: rratio, restore: true });
    // 兜底：章节读取偶发失败时 loadChapter 会静默返回，页面停在上一屏，
    // 用户看到的就是「进去是第 1 章开头，再进才对」。这里校验并补一次。
    if (this.chapterIndex !== idx || !this.chapter || this.chapter.index !== idx) {
      this._diagPush('首次加载未落到第' + (idx + 1) + '章，补一次');
      await this.loadChapter(idx, { block: rblock, ratio: rratio, restore: true });
    }

    if (live) {
      // 把高亮和播放状态接上，避免页面显示第一句而声音在读别处
      this._ttsBlock = rblock;
      this.speaker.chapter = ns.chapter;
      this.speaker.index = rblock;
      this.speaker.total = ns.total || 0;
      this.speaker.playing = true;
      this.speaker.paused = !!ns.paused;
      this.speaker.sentences = this.sentences;
      this.highlight(rblock);
      this.speaker.emit();
    }
    // 把「应用认为你读到哪」直接显示出来：位置对不对不用猜，也不用翻诊断。
    const pos = this._pos || { chapterIndex: this.chapterIndex, ratio: rratio };
    const rp = Math.round((pos.ratio || 0) * 100);
    if ((pos.chapterIndex || 0) === 0 && rp < 2) this.toast('从第 1 章开头开始');
    else this.toast('续读 第' + ((pos.chapterIndex || 0) + 1) + '章' + (rp > 0 ? ' · 本章 ' + rp + '%' : ''));
    return true;
  },

  /** 当前旁白音色 id（原生优先，取不到再用网页设置） */
  currentVoiceId() {
    try {
      if (window.AndroidTTS && window.AndroidTTS.getVoiceId) {
        const v = window.AndroidTTS.getVoiceId();
        if (v) return v;
      }
    } catch (e) { /* ignore */ }
    return settings.ttsVoice || '';
  },

  /** 本书的角色档案（跨章一致 + 一人一音都靠它） */
  roleBook() {
    if (!this.book) return null;
    return roleBookOf(this.book.id);
  },

  /** 多角色朗读的选项：开关、旁白音色、用户手动指定的角色音色、书级角色档案 */
  roleOptions(chapter) {
    // 角色音色覆盖按书隔离：A 书把「张三」调成云扬，不该影响 B 书的「张三」。
    // 存储键是 `${bookId}|${角色名}`，这里剥回角色名交给 buildVoices。
    const bid = (this.book && this.book.id) || '';
    const prefix = bid ? bid + '|' : '';
    const own = {};
    const all = settings.roleOverrides || {};
    for (const k of Object.keys(all)) {
      if (prefix && k.startsWith(prefix)) own[k.slice(prefix.length)] = all[k];
      else if (!prefix) own[k] = all[k];
    }
    const book = this.roleBook();
    // 换章要清掉「已投票」标记，否则后面每一章都拿不到新的性别证据
    if (book) book.beginChapter(chapter == null ? this.chapterIndex : chapter);
    // 参与朗读的音色白名单：用户勾选后只从这些音色里分配角色。
    // rolePool 为 null（默认）或某性别数组为空时，对应性别回退到各自默认池。
    const rp = settings.rolePool;
    const malePool = rp && Array.isArray(rp.male) && rp.male.length ? rp.male : null;
    const femalePool = rp && Array.isArray(rp.female) && rp.female.length ? rp.female : null;
    return {
      enabled: settings.multiRole !== false,
      narration: this.currentVoiceId(),
      overrides: own,
      book,
      malePool,
      femalePool,
    };
  },

  /** 重新计算当前章每一句的音色（换章、换旁白音色、改角色设置后都要调） */
  refreshRoles() {
    const opt = this.roleOptions(this.chapterIndex);
    const rv = buildVoices(this.sentences, opt);
    this.voices = rv.voices;
    this.roles = rv.roles;
    // 本章可能给新角色定了性别、分了音色：落盘，下次开 App 还是同一套声音
    if (opt.book) opt.book.save();
    if (this.onRoles) { try { this.onRoles(this.roles); } catch (e) { /* ignore */ } }
  },

  /**
   * 收集 fromChapter 起的 count 章句子，交给原生连续播放（锁屏/后台跨章的核心）。
   * 当前章直接用已切好的 this.sentences，其余章现读现切。
   */
  async collectChapters(fromChapter, count) {
    if (!this.book) return '[]';
    const out = [];
    const end = Math.min(fromChapter + (count || 8), this.titles.length);
    for (let i = fromChapter; i < end; i++) {
      let sents = null;
      let vs = null;
      if (i === this.chapterIndex && this.sentences.length) {
        sents = this.sentences.slice();
        // 音色表与句子必须等长，否则宁可不带（退回旁白）
        if (this.voices && this.voices.length === sents.length) vs = this.voices.slice();
      } else {
        const ch = await db.getChapter(this.book.id, i);
        if (!ch) break;
        sents = [];
        String(ch.text || '').split(/\n+/).map(s => s.trim()).filter(Boolean)
          .forEach(p => { for (const s of splitSentences(p)) sents.push(s); });
        vs = buildVoices(sents, this.roleOptions(i)).voices;
      }
      if (!sents.length) break;   // 遇到空章就停，避免章节序号错位
      out.push({
        t: (this.titles[i] && this.titles[i].title) || ('第 ' + (i + 1) + ' 章'),
        s: sents,
        v: vs || null,
      });
    }
    // 预读的这几章可能引入了新角色：一次性落盘，避免每章都写 localStorage
    const bk = this.roleBook();
    if (bk) bk.save();
    return JSON.stringify(out);
  },

  /** 原生已读到别的章：网页跟随切换（后台期间冻结，回到前台时由 syncFromNative 补） */
  onRemoteChapter(chapter) {
    if (!this.book) return;
    if (chapter === this.chapterIndex) return;
    if (!(chapter >= 0 && chapter < this.titles.length)) return;
    this.loadChapter(chapter, { toTop: true, auto: true, keepIndex: true });
  },

  async loadChapter(index, opt = {}) {
    if (!this.book) return;
    // 手动翻章/跳转时停掉朗读；自动跨章续播（opt.auto）则保持播放
    if (!opt.auto && this.speaker && this.speaker.playing) this.speaker.stop();
    // 用户自己翻章（上下章按钮、目录、翻页越界）：允许位置「往回走」，
    // 与「回位 / 自动续读」区分开，否则会被防回退逻辑当成异常
    const userNav = !opt.restore && !opt.auto && !opt.keepIndex;
    if (userNav) this._posNavAt = Date.now();
    // 一次往回跨 20 章以上的换章请求，只可能是某个异步回调把章号算成了 0。
    // 用户真要回前面读走目录/进度条，那条路带 _posNavAt，不受这条限制。
    // 拦下时把调用栈留档：下次再出现就知道是谁在偷偷换章。
    if (!userNav && this.chapterIndex - index > 20) {
      try {
        const st = (new Error().stack || '').split('\n').slice(2, 5).join(' / ').replace(/https?:\/\/[^/]+/g, '');
        localStorage.setItem('nr.load.' + ((this.book && this.book.id) || 'x'),
          JSON.stringify({ ts: Date.now(), from: this.chapterIndex, to: index, st }));
      } catch (e) { /* ignore */ }
      this._diagPush('拦截：异常回跳 第' + (this.chapterIndex + 1) + '→第' + (index + 1) + '章');
      return;
    }
    // 目录没读全时，Math.min 会把「第 175 章」静默夹成第 1 章——用户看到的就是
    // 「某次进去是第一章」。跨度大就直接拒绝，让上层去补目录，而不是就地降到章首。
    // 跨度不超过 2 章仍按原样夹取：那是「下一章」按钮在末章的正常越界。
    if (index > this.titles.length - 1 + 2) {
      this._diagPush('拒绝越界加载：第' + (index + 1) + '章 超出目录 ' + this.titles.length + ' 章');
      this.toast('章节数据没读全，请退出重进一次');
      return;
    }
    index = Math.max(0, Math.min(index, this.titles.length - 1));
    this.chapterIndex = index;
    this._loadingIndex = index;          // 到新章数据取回为止，禁止写进度
    this._loadingAt = Date.now();        // 配合 _noteScroll 的超时自检
    this._hold = null;
    clearInterval(this._holdTimer);
    this._holdTimer = null;
    clearTimeout(this._retryTimer);
    this._retryTimer = null;
    clearTimeout(this._resyncT);       // 换章后不要再补回上一章的位置

    // 换章窗口里 pages 和 translateX 都还是旧章的，这期间的翻页请求全部忽略，
    // 否则会被算成「新章第 2 页」——用户看到的就是第 1 页被跳过。
    this._navLockUntil = Date.now() + 400;
    // 加载代次：快速连点目录/连点书籍时，先发起的读取可能后返回，
    // 若不加判断就会把旧章渲染上来——页面显示第 1 章、进度却已是第 N 章。
    const loadSeq = this._loadSeq = (this._loadSeq || 0) + 1;

    let ch = await db.getChapter(this.book.id, index);
    // IndexedDB 偶发空读（冷启动/事务抢占）：再试两次，别让页面停在上一屏
    for (let r = 0; !ch && r < 2; r++) {
      await new Promise(res => setTimeout(res, 120));
      ch = await db.getChapter(this.book.id, index);
    }
    if (loadSeq !== this._loadSeq) return;     // 已被更新的加载请求取代，本次作废
    if (!ch) {
      this._loadingIndex = null;
      this._navLockUntil = 0;
      this._diagPush('章节读取失败：第' + (index + 1) + '章');
      this.toast('章节读取失败，可再点一次进入');
      return;
    }
    this.chapter = ch;
    this._loadingIndex = null;           // 新章数据到手，恢复正常保存
    this.sentences = [];
    this.spans = [];

    this.el.title.textContent = ch.title || ('第 ' + (index + 1) + ' 章');
    this.el.chapName.textContent = ch.title || ('第 ' + (index + 1) + ' 章');

    // 逐段、逐句渲染（句子 span 用于朗读高亮与位置记忆）
    let idx = 0;
    const paras = String(ch.text || '').split(/\n+/).map(s => s.trim()).filter(Boolean);
    const html = paras.map(p => {
      const sents = splitSentences(p);
      const inner = sents.map(s => {
        this.sentences.push(s);
        return `<span class="sent" data-i="${idx++}">${esc(s)}</span>`;
      }).join('');
      return `<p>${inner}</p>`;
    }).join('');
    this.el.text.innerHTML = html || '<p style="text-indent:0">（本章无内容）</p>';
    this.spans = Array.from(this.el.text.querySelectorAll('.sent'));
    this.refreshRoles();

    // 章末信息
    const rest = this.titles.length - index - 1;
    this.el.endInfo.textContent = rest > 0
      ? `本章 ${ch.len || 0} 字 · 还有 ${rest} 章`
      : `本章 ${ch.len || 0} 字 · 已到全书结尾`;

    this.el.scroll.scrollTop = 0;
    this._progTop = 0;               // 这次归零是程序做的，紧随的 scroll 不算用户读数
    // 记下新章刚渲染完的内容高度。字体/图片晚到还会再变，那一次 scroll 会被
    // _noteScroll 判成「重排」跳过——只跳一次，换来的是不会把重排的 0 写进进度。
    this._contentH = this.el.scroll.scrollHeight;
    this.page = 0;
    this._userScrolled = false;
    // 多列翻页的 translateX 是「绝对页码」，不会随章节内容自动归零：
    // 上一章末页的偏移留着，往后翻就像跳过了新章第 1 页；
    // 往前翻则因为偏移恰好是 0，直接停在上一章第 1 页而不是最后一页。
    if (settings.scrollMode === 'page') {
      this.el.content.style.transition = 'none';
      this.el.content.style.transform = 'translateX(0px)';
    }

    const wantBlock = opt.block > 0 ? opt.block : 0;
    const wantRatio = opt.ratio > 0 ? opt.ratio : 0;
    // opt.toEnd：跨章往回翻时停在上一章最后一页。
    // 这里用「比例 1」定位而不是最后一句的 offsetLeft ——
    // 末句可能是跨页的，按它的起点算会停到倒数第二页。
    const toEnd = !!opt.toEnd && this.spans.length > 0;
    const needRestore = wantBlock > 0 || wantRatio > 0.02 || opt.restore || toEnd;
    this._want = needRestore
      ? (toEnd ? { block: 0, ratio: 1 } : { block: wantBlock, ratio: wantRatio })
      : null;
    this._restoreTries = 0;
    this._restoreDone = false;
    // 换章目标立刻成为唯一可信位置：之后无论回位成功与否、版面能不能量，
    // 保存写的都是这个目标，绝不会写成「章首」。
    // 新章从顶部打开（目录跳转/自动续读）时目标就是章首，属于用户真实意图。
    this._setPos(index, toEnd ? 0 : wantBlock, toEnd ? 1 : wantRatio);
    this._saved = { chapterIndex: index, blockIndex: toEnd ? 0 : wantBlock, ratio: toEnd ? 1 : wantRatio };

    if (needRestore) {
      // 恢复慢时先把正文藏住：真机首帧要 1 秒以上时，用户会先看到「章首」
      // 再被跳走，主观上就是「位置没保存」。180ms 内恢复完就不藏，正常情况无感。
      clearTimeout(this._veilT);
      this._veilT = setTimeout(() => {
        if (!this._restoreDone && this.el.text) {
          this.el.text.style.visibility = 'hidden';
          this.el.text.dataset.veil = '1';
        }
      }, 180);
      if (toEnd) this.restoreTo(0, 1, false);
      else this.restoreTo(wantBlock, wantRatio);
      if (!toEnd) this._watchLayout(wantBlock, wantRatio);
    } else {
      requestAnimationFrame(() => { requestAnimationFrame(async () => {
        // 换章后必须重测页数：goPage 的越界判断若沿用上一章的 pages，
        // 点击一次就会直接落到第 2 页（新章第 1 页从没显示过）
        if (settings.scrollMode === 'page') this.measurePages(true);
        this._navLockUntil = 0;
        this.afterRender();
        // 字体晚到会改变每页容量，就绪后再校一次页数（不动当前页）
        if (document.fonts && document.fonts.ready) {
          try { await document.fonts.ready; } catch (e) {}
          if (this.chapterIndex === index && settings.scrollMode === 'page') this.measurePages(true);
        }
      }); });
    }

    if (this.speaker.playing) {
      // 句子表更新为当前显示章；index 由原生进度回调驱动，这里不重置
      this.speaker.sentences = this.sentences;
    }
  },

  /**
   * 回到上次位置。
   * 真机上章节内容长、字体/布局可能还没稳定，一次 scrollTop 赋值会被夹回 0；
   * 部分安卓 WebView 甚至会忽略程序化 scrollTop。所以：
   *   1) 分多轮重试；2) 赋值不生效时让浏览器自己 scrollIntoView；3) 用比例兜底。
   */
  async restoreTo(block, ratio, hold = true) {
    const sc = this.el.scroll;
    const pm = settings.scrollMode === 'page';
    // 每次回位带上「代次」：快速连续切章时，上一章还在 await 的循环必须立刻放手，
    // 否则它会把新章的位置顶到旧章的目标上（表现为"跳章后位置乱跑"）。
    const seq = this._restoreSeq = (this._restoreSeq || 0) + 1;
    this._restoring = true;
    this._restoreStartAt = Date.now();   // 配合 _noteScroll 的超时自检
    let ok = false;

    if (pm) {
      // 翻页模式：要先量出每页容量才谈页码，按档位重试即可
      const delays = [0, 50, 120, 260, 480, 800];
      for (let k = 0; k < delays.length && !ok; k++) {
        if (delays[k]) await new Promise(r => setTimeout(r, delays[k]));
        if (seq !== this._restoreSeq) { this._restoring = false; this._clearVeil(); return; }
        this._navLockUntil = Date.now() + 400;
        if (this._userScrolled) { this._diagPush('k' + k + ' 用户已滚动，放弃'); break; }
        if (k === 3 && document.fonts && document.fonts.ready) {
          try { await document.fonts.ready; } catch (e) {}
        }
        this.measurePages(true);
        if (this.pages <= 1) {
          this._diagPush('k' + k + ' 页数未测出 p=' + this.pages);
          if (k >= 2) ok = true;
          continue;
        }
        const el = block > 0 ? this.spans[block] : null;
        let pg = el ? Math.round(el.offsetLeft / (this.step || 1)) : 0;
        if ((pg <= 0 || pg >= this.pages) && ratio > 0.02) pg = Math.round(ratio * (this.pages - 1));
        pg = Math.max(0, Math.min(this.pages - 1, pg));
        this.page = pg;
        this.el.content.style.transition = 'none';
        this.el.content.style.transform = `translateX(${-pg * this.step}px)`;
        ok = true;
        this._diagPush('k' + k + ' 翻页 p=' + pg + '/' + this.pages);
        requestAnimationFrame(() => { this.el.content.style.transition = ''; });
      }
    } else {
      // 回位过程若抛异常，必须让 _restoring 归位：这个标志一旦卡在 true，
      // 之后每一次触摸滚动都会被判成「回位途中」而拒绝记账，
      // 用户读完一整章都不会更新进度——表现就是「每次都回到本章开头」。
      try {
        ok = await this._scrollRestore(sc, block, ratio, seq);
      } catch (e) {
        ok = false;
        this._diagPush('回位异常 ' + (e && e.message ? e.message : e));
      }
    }

    if (seq !== this._restoreSeq) { this._restoring = false; return; }
    this._restoring = false;
    this._userScrolled = false;
    this._restoreDone = ok;
    this._navLockUntil = 0;      // 回位落定，放开翻页
    this._diagPush('恢复' + (ok ? '成功' : '失败') + ' 目标block=' + block + ' ratio=' + (ratio || 0).toFixed(3));
    this._clearVeil();
    if (ok && hold !== false) this._holdPos(block, ratio);
    this.afterRender();

    // 兜底：还没到位就再补一次（真机布局可能更慢）
    if (!ok && (this._restoreTries || 0) < 2) {
      this._restoreTries = (this._restoreTries || 0) + 1;
      clearTimeout(this._retryTimer);
      this._retryTimer = setTimeout(() => {
        if (!this._restoreDone && !this._userScrolled) this.restoreTo(block, ratio);
      }, 600);
    }
  },

  /**
   * 滚动模式的回位。判据不是「试了几次」，而是「版面有高度 且 scrollTop 真的落在目标上」。
   * 真机 WebView 的首帧高度可能要 1~2 秒才出现（字体、合成、慢设备），
   * 固定 6 档累计只有 1.7 秒，提前放弃就停在章首——这正是反复出现的那个现象。
   * 这里每 16ms 轮询，最长 3 秒，高度一就绪立刻落位，落位后立刻返回。
   */
  async _scrollRestore(sc, block, ratio, seq) {
    const deadline = Date.now() + 4000;
    let lastLog = 0;
    while (Date.now() < deadline) {
      if (seq !== this._restoreSeq) return false;
      if (this._userScrolled) { this._diagPush('用户已滚动，放弃回位'); return false; }
      if (!this.hasLayout()) { await new Promise(r => setTimeout(r, 16)); continue; }
      this._navLockUntil = Date.now() + 400;
      const max = sc.scrollHeight - sc.clientHeight;
      // 内容不足一屏（短章）：没有任何可滚动量，当前位置就是唯一位置（章首即章末）。
      // 旧实现这里 continue 空转到 4 秒超时并判失败，连带重试 2 次、期间换章锁不放开；
      // 回上一章末尾进到短章时（toEnd 的 ratio=1 永远到不了）就会卡住 10 秒以上。
      if (max <= 0) {
        this._diagPush('到位 短章无需滚动 top=' + Math.round(sc.scrollTop));
        return true;
      }
      const el = block > 0 ? this.spans[block] : null;
      let y = 0;
      if (el) {
        const r = el.getBoundingClientRect(), sr = sc.getBoundingClientRect();
        y = r.top - sr.top + sc.scrollTop - 8;
      } else if (ratio > 0.02) {
        y = ratio * max;
      }
      y = Math.max(0, Math.min(max, Math.round(y)));
      if (Math.abs(sc.scrollTop - y) > 4) {
        sc.scrollTop = y;
        this._progTop = Math.round(sc.scrollTop);
        // scrollTop 被忽略时让浏览器自己把目标元素滚到顶
        if (Math.abs(sc.scrollTop - y) > 24 && el) {
          try { el.scrollIntoView({ block: 'start' }); } catch (e) { try { el.scrollIntoView(true); } catch (e2) {} }
          if (sc.scrollTop > 8) sc.scrollTop -= 8;
          this._progTop = Math.round(sc.scrollTop);
        }
      }
      if (Math.abs(sc.scrollTop - y) <= 4) {
        this._diagPush('到位 目标=' + y + ' 实到=' + Math.round(sc.scrollTop) + ' max=' + Math.round(max));
        return true;
      }
      if (Date.now() - lastLog > 600) {
        lastLog = Date.now();
        this._diagPush('等待到位 目标=' + y + ' 实到=' + Math.round(sc.scrollTop) + ' max=' + Math.round(max));
      }
      await new Promise(r => setTimeout(r, 16));
    }
    this._diagPush('4 秒未到位 max=' + Math.round(sc.scrollHeight - sc.clientHeight) + ' top=' + Math.round(sc.scrollTop));
    return false;
  },

  /** 恢复慢时先藏住正文，避免用户看到「章首」再跳过去；恢复完立刻放出 */
  _clearVeil() {
    clearTimeout(this._veilT);
    this._veilT = null;
    if (this.el.text && this.el.text.dataset.veil) {
      this.el.text.style.visibility = '';
      delete this.el.text.dataset.veil;
    }
  },

  /** 主动翻页/跳章后，取消还在排队的「回位重试」，别把用户的操作顶回去 */
  cancelRestore() {
    this._want = null;
    this._restoreDone = true;
    this._navLockUntil = 0;      // 主动操作优先，立刻放开翻页
    this._restoreSeq = (this._restoreSeq || 0) + 1;   // 让正在 await 的回位循环立刻退出
    this._restoring = false;
    this._hold = null;
    this._clearVeil();
    try { if (this._ro) this._ro.disconnect(); } catch (e) {}
    this._ro = null;
    clearTimeout(this._roT);
    clearTimeout(this._retryTimer);
    clearInterval(this._holdTimer);
    this._retryTimer = null;
    this._holdTimer = null;
  },

  /**
   * 版面晚到兜底：中文字体（Noto/思源）在低端机上可能 1～2 秒才就绪，
   * 字体一换行高就变，已经回好的位置会被浏览器挤到别处、甚至顶回章首。
   * 这里盯住正文尺寸，变了且还没回位成功就再校一次（最多 4 次，4 秒后自动停）。
   */
  _watchLayout(block, ratio) {
    if (typeof ResizeObserver === 'undefined') return;
    try {
      if (this._ro) this._ro.disconnect();
      let fires = 0;
      const ro = new ResizeObserver(() => {
        if (this._restoreDone || this._userScrolled) { try { ro.disconnect(); } catch (e) {} if (this._ro === ro) this._ro = null; return; }
        if (++fires > 10) { try { ro.disconnect(); } catch (e) {} if (this._ro === ro) this._ro = null; return; }
        clearTimeout(this._roT);
        this._roT = setTimeout(() => {
          if (!this._restoreDone && !this._userScrolled) {
            this._diagPush('版面变化后补一次(' + fires + ')');
            this.restoreTo(block, ratio);
          }
        }, 90);
      });
      ro.observe(this.el.content);
      if (this.el.text) ro.observe(this.el.text);
      this._ro = ro;
      setTimeout(() => { try { ro.disconnect(); } catch (e) {} if (this._ro === ro) this._ro = null; }, 10000);
    } catch (e) { /* 老 WebView 不支持就算了，restoreTo 自己还有重试 */ }
  },

  /**
   * 回位之后把目标位置「按住」几秒。
   * 真机上字体/图片/WebView 首帧常晚于我们恢复，一次到位后又被顶回章首；
   * 这几秒里只要用户没动手，就继续把位置按回去。
   */
  _holdPos(block, ratio) {
    // 6 秒：中文字体（Noto/思源）在低端机上晚到很常见，字体一换行高就变，
    // 只按住 4 秒有可能在换行高之后被顶回章首
    this._hold = { block, ratio, until: Date.now() + 6000 };
    clearInterval(this._holdTimer);
    this._holdTimer = setInterval(() => this._applyHold(), 150);
    setTimeout(() => { clearInterval(this._holdTimer); this._holdTimer = null; }, 6300);
  },

  _applyHold() {
    const h = this._hold;
    if (!h || Date.now() > h.until || this._userScrolled) { this._hold = null; clearInterval(this._holdTimer); this._holdTimer = null; return; }
    if (!this.hasLayout()) return;

    if (settings.scrollMode === 'page') {
      // 翻页模式：版面（行高/字号/字体）晚到会让每页的偏移量变，按句/比例重算一次页码
      this.measurePages(true);
      if (this.pages <= 1) return;
      const el = h.block > 0 ? this.spans[h.block] : null;
      let p = el ? Math.round(el.offsetLeft / (this.step || 1)) : 0;
      if ((p <= 0 || p >= this.pages) && h.ratio > 0.02) p = Math.round(h.ratio * (this.pages - 1));
      p = Math.max(0, Math.min(this.pages - 1, p));
      if (p !== this.page && p > 0) {
        this.page = p;
        this.el.content.style.transition = 'none';
        this.el.content.style.transform = `translateX(${-p * this.step}px)`;
        this._diagPush('锁定翻页 p=' + p + '/' + this.pages);
      }
      return;
    }

    const sc = this.el.scroll;
    const max = sc.scrollHeight - sc.clientHeight;
    if (max <= 0) return;
    let y = null;
    const el = h.block > 0 ? this.spans[h.block] : null;
    if (el) {
      const r = el.getBoundingClientRect(), sr = sc.getBoundingClientRect();
      y = r.top - sr.top + sc.scrollTop - 8;
    } else if (h.ratio > 0.02) {
      y = h.ratio * max;
    }
    if (y == null) return;
    y = Math.max(0, Math.min(max, Math.round(y)));
    if (Math.abs(sc.scrollTop - y) > 24) {
      sc.scrollTop = y;
      this._progTop = Math.round(sc.scrollTop);
      this._diagPush('锁定回位 目标=' + y + ' 实到=' + Math.round(sc.scrollTop));
    }
  },

  /** 页面重新可见时，若上次没回到位就再补一次 */  retryRestore() {
    if (!this._want || this._restoreDone || this._userScrolled) return;
    if ((this._restoreTries || 0) >= 2) return;
    this._restoreTries = (this._restoreTries || 0) + 1;
    this._diagPush('可见后补一次：' + this._restoreTries);
    this.restoreTo(this._want.block, this._want.ratio);
  },

  /**
   * 从后台切回来时做一次位置自检。
   * 真机上「切出去回微信再回来」，WebView 会重新布局并把 scrollTop 清零，
   * 而可信位置没变——用户看到的就是「一回来停在章首」，滑回去之后
   * 下一笔滚动又从章首开始记账。这里在版面稳定后按回可信位置。
   */
  _resyncOnShow() {
    if (!this.book || !this._pos || !this.hasLayout()) return;
    clearTimeout(this._resyncT);
    this._resyncT = setTimeout(() => {
      if (document.hidden || !this.book || !this._pos || !this.hasLayout()) return;
      const block = this._pos.blockIndex || 0;
      const cur = this.currentBlock();
      if (cur === block) return;
      this._diagPush('回到前台位置漂了 b' + cur + '→补回 b' + block);
      // 这次不是用户动作，允许回位（否则 _scrollRestore 会因「用户已滚动」放弃）
      this._userScrolled = false;
      this.restoreTo(block, this._pos.ratio);
    }, 300);
  },

  /** 连点章节标题 3 次触发：把位置相关的数据摊开，方便截图排查 */
  async showDiag() {
    let saved = '读取失败';
    try {
      const b = await db.getBook(this.book.id);
      saved = JSON.stringify(b && b.progress);
    } catch (e) { saved = 'err ' + e.message; }
    let ls = '无';
    try { ls = localStorage.getItem(this.posKey()) || '无'; } catch (e) {}
    const ns = this.speaker && this.speaker.nativeState ? this.speaker.nativeState() : null;
    let wlog = [];
    try { wlog = JSON.parse(localStorage.getItem('nr.wlog') || '[]'); } catch (e) {}
    const sc = this.el.scroll;
    const lines = [
      '【阅读位置诊断 v1.32】',
      '书: ' + (this.book ? this.book.title : '-'),
      '当前: 第' + (this.chapterIndex + 1) + '章 block=' + this.currentBlock(),
      '最后一次滚动判定: ' + (this._skip || '-')
        + '（ok-N 已记账；其余为被拦原因）',
      '可信位置: ' + (this._pos ? JSON.stringify(this._pos) : '无')
        + ' 已落盘: ' + (this._saved ? JSON.stringify(this._saved) : '无'),
      '滚动: top=' + Math.round(sc.scrollTop) + ' / max=' + Math.round(sc.scrollHeight - sc.clientHeight),
      '屏高=' + sc.clientHeight + ' 屏宽=' + sc.clientWidth + ' 模式=' + settings.scrollMode,
      '版面可量=' + this.hasLayout() + ' 页面active=' + this.el.page.classList.contains('active'),
      '回位状态: want=' + (this._want ? JSON.stringify(this._want) : '无')
        + ' done=' + this._restoreDone + ' tries=' + (this._restoreTries || 0)
        + ' 用户滚过=' + !!this._userScrolled,
      '听书: playing=' + (this.speaker && this.speaker.playing) + ' 读到句=' + (this._ttsBlock == null ? '-' : this._ttsBlock),
      '原生: ' + (ns ? ('第' + (ns.chapter + 1) + '章 ' + ((ns.index || 0) + 1) + '/' + ns.total + ' playing=' + ns.playing + ' paused=' + ns.paused) : '无'),
      '库里存的: ' + saved,
      '本地备份: ' + ls,
      '主动跳章标记: ' + (() => { try { return localStorage.getItem(this.navKey()) || '无'; } catch (e) { return '?'; } })(),
      '写进度流水(时间|章|块|来源): ' + (wlog.length ? wlog.slice(-6).join('  ') : '空'),
    ].concat(this._diag || ['（无可重试）']);
    const txt = lines.join('\n');
    try { alert(txt); } catch (e) { this.toast(txt.slice(0, 90)); }
    if (this.onToast) this.onToast('诊断已弹出，可截图');
  },

  afterRender() {
    this.updateProgressBar();
    const w = this._want;
    if (w && (w.block > 0 || w.ratio > 0.02)) {
      const atTop = settings.scrollMode === 'page'
        ? this.page === 0
        : this.el.scroll.scrollTop < 4;
      // 没能回到原位置就别存，避免把已有的位置覆盖成 0
      if (atTop) return;
    }
    this.saveProgress(true);
  },


  /* ---------------- 样式 ---------------- */
  applyStyle() {
    const s = settings;
    const el = this.el.page;
    el.className = 'page active t-' + s.theme;
    el.style.setProperty('--rd-font', s.fontSize + 'px');
    el.style.setProperty('--rd-line', s.lineHeight);
    el.style.setProperty('--rd-pad', s.padding + 'px');
    const fam = s.family === 'serif'
      ? '"Noto Serif SC","Source Han Serif SC","Songti SC",SimSun,serif'
      : s.family === 'kai'
        ? '"Kaiti SC",KaiTi,"STKaiti","Noto Serif SC",serif'
        : '-apple-system,"PingFang SC","Microsoft YaHei",sans-serif';
    this.el.text.style.fontFamily = fam;
    el.querySelector('.rd-chapter-title').style.fontFamily = fam;
    const pm = s.scrollMode === 'page';
    this.el.scroll.classList.toggle('page-mode', pm);
    if (!pm) {
      // 切回滚动模式：必须清掉列宽，否则残留的多列会让正文横向被裁掉
      this.el.content.style.columnWidth = '';
      this.el.content.style.columnCount = '';
      this.el.content.style.transform = '';
      this._colW = 0;
    }
    if (pm) requestAnimationFrame(() => this.measurePages(true));
  },

  measurePages(stay = false) {
    const c = this.el.content;
    if (settings.scrollMode === 'page') {
      // 列宽必须是实测像素：column-width 不支持百分比，写 100% 会让多列排布整体失效
      const cs = getComputedStyle(c);
      const inner = Math.round(c.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0));
      if (inner > 0 && this._colW !== inner) {
        this._colW = inner;
        c.style.columnWidth = inner + 'px';
        c.style.columnCount = 'auto';
      }
    }
    const gap = parseFloat(getComputedStyle(c).columnGap) || 0;
    const w = c.clientWidth;
    this.step = w + gap;
    // 页数按「最后一个句子排到的位置」算：scrollWidth 会把末尾的列间距也算进去，
    // 直接用它会多出半页空白，翻到最后一页就什么都看不到
    const last = this.spans[this.spans.length - 1];
    if (last) {
      const base = this.spans[0] ? this.spans[0].offsetLeft : 0;
      const end = last.offsetLeft - base + last.offsetWidth;
      this.pages = Math.max(1, Math.floor((end - 1) / this.step) + 1);
    } else {
      this.pages = Math.max(1, Math.round(c.scrollWidth / this.step));
    }
    if (!stay) {
      // 只把页码夹回有效范围，不走 goPage：避免被换章锁挡掉、或误取消正在进行的回位
      const p = Math.max(0, Math.min(this.page, this.pages - 1));
      if (p !== this.page) {
        this.page = p;
        this.el.content.style.transition = 'none';
        this.el.content.style.transform = `translateX(${-p * this.step}px)`;
      }
    }
  },

  goPage(p) {
    if (settings.scrollMode !== 'page') return;
    // 换章/回位还在进行：此刻 this.pages 与 translateX 属于上一章，翻页必然算错页
    if (Date.now() < (this._navLockUntil || 0)) return;
    // 用户/代码主动翻页：不再自动按住旧位置，也取消还没跑完的回位重试
    this.cancelRestore();
    if (p < 0) {
      if (this.chapterIndex > 0) {
        this.noteUserNav(this.chapterIndex - 1, true);
        this.loadChapter(this.chapterIndex - 1, { toEnd: true });
      } else this.toast('已经是第一章');
      return;
    }
    if (p >= this.pages) {
      if (this.chapterIndex + 1 < this.titles.length) {
        this.noteUserNav(this.chapterIndex + 1);
        this.loadChapter(this.chapterIndex + 1, { toTop: true });
      } else this.toast('已经是最后一章');
      return;
    }
    this.page = p;
    this.el.content.style.transition = 'transform .22s ease';
    this.el.content.style.transform = `translateX(${-p * this.step}px)`;
    // 用户翻页就是明确的阅读进度，先记到可信位置再落库
    this._setPos(this.chapterIndex, this.currentBlock(), this.currentRatio());
    this.saveProgress();
  },

  /**
   * 滚动 / 翻页 二选一切换。
   * 换完必须停在同一句上：先量出当前句子和比例，改完版面再回位一次，
   * 否则从滚动切到翻页会直接跳回章首（用户很容易以为丢进度了）。
   */
  setMode(mode) {
    const next = mode === 'page' ? 'page' : 'scroll';
    if (settings.scrollMode === next) return next;
    const ready = !!(this.book && this.sentences && this.sentences.length && this.hasLayout());
    const block = ready ? this.currentBlock() : 0;
    const ratio = ready ? this.currentRatio() : 0;
    saveSettings({ scrollMode: next });
    this.cancelRestore();
    this.applyStyle();
    if (ready) {
      this._want = { block, ratio };
      // 两种模式换算出的那一句就是用户当前所在，先定成可信位置
      this._setPos(this.chapterIndex, block, ratio);
      this._restoreTries = 0;
      this._restoreDone = false;
      this._userScrolled = false;
      // 不用 hold：切换是用户自己刚做的操作，按住位置反而会跟他的手势打架
      this.restoreTo(block, ratio, false);
    }
    return next;
  },

  /* ---------------- 进度 ---------------- */
  /**
   * 版面现在能不能量到真实位置。
   * 阅读页被隐藏（切到书架、App 在后台）时 display:none，scrollHeight/clientHeight 全是 0，
   * 这时候读出来的 block/ratio 是假的（ratio 会算成 1 = 章末），绝不能拿去存。
   */
  hasLayout() {
    const sc = this.el.scroll;
    return this.el.page.classList.contains('active') && sc.clientHeight > 0;
  },

  currentRatio() {
    const sc = this.el.scroll;
    if (settings.scrollMode === 'page') return this.pages > 1 ? this.page / (this.pages - 1) : 1;
    const max = sc.scrollHeight - sc.clientHeight;
    // 内容比屏幕短（整章一屏能看完）：1 是对的；
    // 但版面不可见时 max 也是 0，那种情况返回 0，别把「章末」写进进度
    if (max <= 0) return this.hasLayout() ? 1 : 0;
    return Math.min(1, Math.max(0, sc.scrollTop / max));
  },

  currentBlock() {
    if (settings.scrollMode === 'page') {
      const target = this.page * this.step;
      let best = 0;
      for (let i = 0; i < this.spans.length; i++) {
        if (this.spans[i].offsetLeft >= target - 4) { best = i; break; }
      }
      return best;
    }
    const sc = this.el.scroll;
    const top = sc.scrollTop + 8;
    let lo = 0, hi = this.spans.length - 1, res = 0;
    // 二分查找视口顶部所在的句子
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const t = this.spans[mid].offsetTop;
      if (t <= top) { res = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return res;
  },

  /**
   * 落盘进度。
   * 关键改动：写的是 this._pos（可信位置），不再「现量 DOM 再存」。
   * 真机上版面量不到时 DOM 停在 0，旧实现存下去就把「读到一半」变成「刚开章」，
   * 而且要等下一次正确写入才自愈——这就是反复出现的「位置丢了」。
   */
  async saveProgress(force) {
    if (!this.book || !this.chapter) return;
    // 正在打开书 / 换章：this.chapter 还是旧章（甚至旧书）的内容
    if (this._busyDepth > 0) return;
    // 换章 / 回位标志若卡在 true，保存会被永久挡住。超时就地解除（同 _noteScroll）。
    if (this._loadingIndex != null && this._loadingAt && Date.now() - this._loadingAt > 10000) {
      this._loadingIndex = null;
      this._diagPush('换章标志超时(保存侧)，强制解除');
    }
    if (this._loadingIndex != null) return;
    // 双保险：章节对象与当前显示的章/书对不上，一律不写
    if (this.chapter.bookId && this.book.id && this.chapter.bookId !== this.book.id) return;
    if (this.chapter.index != null && this.chapter.index !== this.chapterIndex) return;
    // 回位还在跑：不主动存（强制存照存——写的是目标位置，不会错）
    if (this._restoring && !force) {
      if (Date.now() - (this._restoreStartAt || 0) > 15000) {
        this._restoring = false;
        this._restoreDone = true;
        this._diagPush('回位标志超时(保存侧)，强制解除');
      } else return;
    }

    const at = this._pos;
    if (!at) return;
    let chIdx = at.chapterIndex, block = at.blockIndex, ratio = at.ratio;
    let src = 'pos';

    // 原生队列才是真位置：后台连播会自己跨章，网页这边还冻在老章上。
    // 但只有「真的在播」或「暂停且停在当前这一章」时才采信——
    // 否则用户暂停听书后手动翻到别处阅读，每次存进度都会被拉回听书的旧位置。
    const ns = this.speaker && this.speaker.nativeState ? this.speaker.nativeState() : null;
    const nativeTrusted = ns && (ns.playing || (ns.paused && ns.chapter === this.chapterIndex));
    if (nativeTrusted && ns.chapter >= 0 && ns.chapter < this.titles.length) {
      chIdx = ns.chapter;
      block = ns.index || 0;
      ratio = ns.total > 0 ? Math.min(0.999, block / ns.total) : 0;
      src = 'native';
      this._ttsBlock = block;
    } else if (document.hidden && this.speaker && this.speaker.playing && this._ttsBlock > 0) {
      // 浏览器语音（无原生队列）时，用朗读到的那句做位置
      block = this._ttsBlock;
      ratio = this.spans.length > 1 ? block / (this.spans.length - 1) : ratio;
      src = 'speech';
    }

    // 防回退只做「跨章」这一层：位置往小走必须是用户自己翻章/跳目录，
    // 章内前进后退属于正常阅读，由 _pos 的来源把关。
    const prev = this._saved;
    const userJumped = this._posNavAt && Date.now() - this._posNavAt < 8000;
    // 章号「归零」也要拦。定位失败时 open 会把目标算成第 1 章，
    // _saved 同步变成 0，上面那条跨章防回退就判不出来了——基准因此取库里最后落盘的位置。
    // 用户真的退回第 1 章重读走的是目录/上下章，带 _posNavAt，不受影响。
    const dbCh = this.book && this.book.progress ? (this.book.progress.chapterIndex | 0) : 0;
    if (!userJumped && dbCh > 0 && chIdx === 0) {
      this._diagPush('拦截：拒绝把第' + (dbCh + 1) + '章写成第 1 章');
      this._wlog(chIdx, block, 'blocked-zero');
      return;
    }
    if (!userJumped && prev && chIdx < prev.chapterIndex) {
      this._diagPush('拦截：拒绝从第' + (prev.chapterIndex + 1) + '章退到第' + (chIdx + 1) + '章');
      this._wlog(prev.chapterIndex, prev.blockIndex, 'blocked-regress');
      return;
    }

    const before = this.charsBefore[chIdx] || 0;
    const len = (chIdx === this.chapterIndex && this.chapter.len)
      || (this.titles[chIdx] && this.titles[chIdx].len) || 0;
    const read = before + Math.round(len * ratio);
    const total = this.book.chars || this.charsBefore[this.charsBefore.length - 1] || 1;
    const pct = Math.max(0, Math.min(99.9, read / total * 100));
    const patch = {
      progress: { chapterIndex: chIdx, blockIndex: block, ratio, percent: pct },
      lastReadAt: Date.now(),
    };
    this._baseChapter = chIdx;
    this._pos = { chapterIndex: chIdx, blockIndex: block, ratio };
    this._lastPos = this._pos;
    this._saved = { chapterIndex: chIdx, blockIndex: block, ratio };
    Object.assign(this.book, patch);
    // 本地备份额外带绝对像素：同设备同字号重进时，它比按比例换算更准。
    // 位置不来自当前版面（native/speech）时没有可信 top，就不带。
    const scNow = this.el.scroll;
    this.savePosLocal(src === 'pos' && this.hasLayout()
      ? Object.assign({}, patch.progress,
        { top: Math.round(scNow.scrollTop), max: Math.round(scNow.scrollHeight - scNow.clientHeight) })
      : patch.progress);                        // 先写本地备份，数据库失败也不丢
    this._wlog(chIdx, block, src);
    // 已经落盘：库与备份一致了，主动跳章标记完成使命，删掉免得过期后还压着后续进度
    try { localStorage.removeItem(this.navKey()); } catch (e) {}
    try { await db.patchBook(this.book.id, patch); } catch (e) { this._diagPush('写库失败 ' + (e.message || e)); }
    this.updateProgressBar();
  },

  /** 原生上次落盘的朗读位置（队列已停也能取到；不是这本书或太旧就返回 null） */
  lastNativePos(bookId) {
    try {
      const n = this.speaker && this.speaker.native;
      if (!n || !n.lastPos) return null;
      const p = JSON.parse(n.lastPos() || '{}');
      if (!p || p.book !== bookId) return null;
      if (!(p.chapter >= 0)) return null;
      // 超过 30 天视为过期，避免很久以前听过的位置把现在的进度顶掉
      if (p.ts && Date.now() - p.ts > 30 * 86400000) return null;
      return p;
    } catch (e) { return null; }
  },

  /**
   * 用户主动跳章（目录、上一章/下一章、重置进度）：记一个标记，
   * 下次进书以它为准——「取更靠后的记录」这条规则不能把用户自己往回读的意图顶掉。
   */
  noteUserNav(targetChapter, toEnd) {
    this._userNavAt = Date.now();
    this._posNavAt = Date.now();
    this._navSeq = (this._navSeq || 0) + 1;
    // 只认明确的章号：没有目标章就不写标记，免得把「当前章」记成一次跳转
    if (!(targetChapter >= 0)) return;
    try {
      localStorage.setItem(this.navKey(), JSON.stringify({
        chapterIndex: targetChapter | 0, ts: Date.now(), ...(toEnd ? { end: 1 } : {}),
      }));
    } catch (e) {}
  },

  /** 写进度流水（环形，20 条），出问题时能看出是哪一步把位置写坏的 */
  _wlog(chIdx, block, src) {
    try {
      const k = 'nr.wlog';
      const arr = JSON.parse(localStorage.getItem(k) || '[]');
      arr.push([Date.now() % 1000000, chIdx + 1, block, src].join('|'));
      while (arr.length > 20) arr.shift();
      localStorage.setItem(k, JSON.stringify(arr));
    } catch (e) {}
  },

  updateProgressBar() {
    const before = this.charsBefore[this.chapterIndex] || 0;
    const len = this.chapter ? (this.chapter.len || 0) : 0;
    const total = (this.book && this.book.chars) || this.charsBefore[this.charsBefore.length - 1] || 1;
    const pct = Math.min(100, (before + len * this.currentRatio()) / total * 100);
    this.el.fill.style.width = pct.toFixed(1) + '%';
  },

  /* ---------------- 朗读高亮 ---------------- */
  highlight(i) {
    if (i >= 0) this._ttsBlock = i;          // 记住朗读到哪一句，后台/不可见时也能存进度
    this.el.text.querySelectorAll('.sent.speaking').forEach(n => n.classList.remove('speaking'));
    if (i < 0 || !this.spans[i]) return;
    const el = this.spans[i];
    el.classList.add('speaking');
    if (settings.follow) {
      if (settings.scrollMode === 'page') {
        const p = Math.max(0, Math.round(el.offsetLeft / (this.step || 1)));
        if (p !== this.page) this.goPage(p);
      } else {
        const r = el.getBoundingClientRect();
        const sr = this.el.scroll.getBoundingClientRect();
        if (r.top < sr.top + 40 || r.bottom > sr.bottom - 60) {
          this.el.scroll.scrollTop = r.top - sr.top + this.el.scroll.scrollTop - sr.height * 0.35;
        }
      }
    }
  },

  /* ---------------- 交互 ---------------- */
  toggleChrome(force) {
    const on = force === undefined ? !this.chromeOn : force;
    this.chromeOn = on;
    this.el.top.classList.toggle('show', on);
    this.el.bottom.classList.toggle('show', on);
    this.el.scroll.classList.toggle('pad-mode', !on);
  },

  toast(msg) {
    if (this.onToast) return this.onToast(msg);
    const t = this.el.toast;
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(this._tt);
    this._tt = setTimeout(() => t.classList.remove('show'), 1600);
  },

  /* ---------------- 导入后的章节写入 ---------------- */
  async saveBook(parsed, file, opts = {}) {
    const id = opts.id || newId();
    const chapters = parsed.chapters;
    const chars = chapters.reduce((a, c) => a + c.text.length, 0);
    const book = {
      id,
      title: parsed.title,
      author: parsed.author || '',
      format: parsed.format,
      encoding: parsed.encoding || '',
      cover: parsed.cover || null,
      color: opts.color !== undefined ? opts.color : Math.floor(Math.random() * 6),
      // 阅读方式由导入时的结构体检决定：正常横排单栏走重排，其余按页原样显示
      readMode: parsed.readMode || 'text',
      pageCount: parsed.pageCount || 0,
      toc: parsed.toc || null,
      chapterCount: chapters.length,
      chars,
      size: file ? file.size : 0,
      fileName: file ? file.name : '',
      createdAt: opts.createdAt || Date.now(),
      lastReadAt: Date.now(),
      progress: { chapterIndex: 0, blockIndex: 0, ratio: 0, percent: 0 },
    };
    await db.putBook(book);
    await db.putChapters(id, chapters);
    if (file) { try { await db.putRaw(id, file); } catch (e) {} }
    return book;
  },

  async reparse(bookId, encoding) {
    const raw = await db.getRaw(bookId);
    if (!raw || !raw.file) throw new Error('原始文件已不存在，请重新导入');
    const { parseFile } = await import('./parser.js');
    const parsed = await parseFile(raw.file, { encoding, cover: false });
    const chars = parsed.chapters.reduce((a, c) => a + c.text.length, 0);
    await db.putChapters(bookId, parsed.chapters);
    await db.patchBook(bookId, {
      chapterCount: parsed.chapters.length,
      chars,
      encoding: parsed.encoding || encoding,
      readMode: parsed.readMode || 'text',
      pageCount: parsed.pageCount || 0,
      toc: parsed.toc || null,
      progress: { chapterIndex: 0, blockIndex: 0, ratio: 0, percent: 0 },
    });
    this.clearPos(bookId);
    this._baseChapter = 0;    // 重新分章后章节号全变了，防回退基准重置
    return parsed;
  },
};

/* 自动进入下一章：滚到底部后继续下滑即触发 */
(() => {
  const sc = $('rd-scroll');
  let lastTop = 0, lock = 0, lastChapter = -1;
  sc.addEventListener('scroll', () => {
    if (!settings.autoNext || settings.scrollMode === 'page' || !reader.book) return;
    // 程序在恢复上次位置（或恢复后正在按住位置），不是用户在往下滑，别误判成"读到底了"
    if (reader._restoring || reader._hold) { lastTop = sc.scrollTop; return; }
    // 换章后的第一次滚动不判断方向
    if (reader.chapterIndex !== lastChapter) { lastChapter = reader.chapterIndex; lastTop = sc.scrollTop; return; }
    const max = sc.scrollHeight - sc.clientHeight;
    if (max <= 0) return;
    const bottomGap = max - sc.scrollTop;
    const down = sc.scrollTop > lastTop;
    lastTop = sc.scrollTop;
    if (bottomGap < 8 && down && Date.now() - lock > 1200) {
      if (reader.chapterIndex + 1 < reader.titles.length) {
        lock = Date.now();
        reader.toast('正在进入下一章…');
        reader.loadChapter(reader.chapterIndex + 1, { toTop: true });
      }
    }
  }, { passive: true });
})();
