/*
 * jessyan.me 3D 首页 —— 油画小行星 · 滚动叙事
 *
 * 结构：
 *   1. 滚动进度      纯 DOM，WebGL 不可用时也照常工作（页面退化为普通长页）
 *   2. 笔触系统      每一笔是一个实例化四边形，钉在物体表面；片元里程序化出笔毛纹理和厚涂起伏
 *   3. 小行星        地形、树、云、天空、轨道环、地标
 *   4. 纸飞机        叙事模式下追着轨道目标飞；探索模式下由玩家驾驶
 *   5. 每帧          滚动 → 星球朝向与镜头；探索模式混合；HUD
 *
 * 内容（项目、文章、个人简介）不写在这里：由 index.html 里的 #world-data 提供，那是 Jekyll 按站点配置生成的 JSON。
 * 依赖：three.js r149（全局 THREE）。无构建步骤，无外部请求。
 */
(function () {
  'use strict';

  const root = document.documentElement;
  const byId = (id) => document.getElementById(id);
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const damp = (rate, dt) => 1 - Math.exp(-rate * dt);     // 与帧率无关的指数趋近系数
  const smooth = (t) => t * t * (3 - 2 * t);
  const pad2 = (n) => String(n).padStart(2, '0');
  const DEG = Math.PI / 180;
  const reducedMotion = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  const coarsePointer = !!(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
  // 调试入口：#shot-<章节序号> / #shot-explore / #shot-near / #shot-reveal，用于截图自检。
  // 章节序号后可加后缀：r = 在星球顶部强制制造一处笔触扰动，t = 光标停在左侧文字上
  const debugShot = location.hash.indexOf('#shot-') === 0 ? location.hash.slice(6) : '';

  /* ==================================================================
   *  1. 滚动进度
   * ================================================================== */
  const sections = Array.prototype.slice.call(document.querySelectorAll('[data-ch]'));
  const dots = Array.prototype.slice.call(document.querySelectorAll('.dots button'));
  const progressBar = document.querySelector('.bar i');
  const topBar = document.querySelector('.top');
  const viewport = { w: 1, h: 1, narrow: false };
  const FRAME_GAP = 14;           // 3D 主体与文字块之间留的空隙（像素）
  const heroText = document.querySelector('.hero .wrap');
  // 窄屏上首屏文字随滚动淡出的区间（章节进度）。文字和星球之间只隔着 FRAME_GAP 那么一点空隙，
  // 所以一离开首屏就得开始淡；滚过大约七分之一屏、文字刚碰到星球下沿时已经基本淡完
  const HERO_FADE_START = 0, HERO_FADE_END = 0.15;
  let heroFadeKey = '';
  let sceneAvailable = true;      // 3D 画面是否可用；初始化失败后置为 false，页面按普通长页工作
  let stops = [];
  let frames = [];                // 每个章节里留给 3D 主体的那块空地（顶栏以下、文字以上），窄屏取景用，见 chapterPose
  let forcedProgress = null;      // 仅调试截图用：跳过真实滚动，直接指定章节进度
  let lastRatio = '';
  let textFx = null;              // 文字的动态（字标的残影与变粗、逐字扰动、展签转向），见下方 1b

  // 每个章节在滚动轴上的"停留区间"：章节顶到达视口顶 ~ 章节底到达视口底
  function measure() {
    viewport.w = window.innerWidth;
    viewport.h = window.innerHeight;
    viewport.narrow = viewport.w <= 760 || viewport.w / viewport.h < 0.85;
    root.classList.toggle('narrow', viewport.narrow);
    const scrollTop = window.scrollY || root.scrollTop || 0;
    stops = sections.map((el) => {
      const rect = el.getBoundingClientRect(), top = rect.top + scrollTop;
      return { start: top, end: Math.max(top, top + rect.height - viewport.h) };
    });
    // 章节停稳时（章节顶贴着视口顶），文字块的上沿离视口顶有多远 —— 它上面那块空地留给 3D 主体。
    // 用 offsetTop 而不是 getBoundingClientRect：只看排版位置，不受入场动画和展签倾斜的影响
    const inset = topBar ? topBar.offsetHeight : 0;
    frames = sections.map((el) => {
      const block = el.querySelector('.panel, .wrap');
      // 找不到文字块，或章节当前没有参与排版（调试截图时其余章节是隐藏的）：当作整屏都是空地
      const blockTop = block && block.offsetParent ? block.offsetTop - el.offsetTop : viewport.h;
      return { top: inset, bottom: Math.max(inset, blockTop - FRAME_GAP) };
    });
    if (textFx) textFx.measure();
  }

  // 返回 0 ~ N-1 的连续章节进度：停留区间内是整数，区间之间线性过渡
  function scrollProgress() {
    if (forcedProgress !== null) return forcedProgress;
    const y = window.scrollY || root.scrollTop || 0;
    for (let i = 0; i < stops.length - 1; i++) {
      const leave = stops[i].end, arrive = stops[i + 1].start;
      if (y <= leave) return i;
      if (y < arrive) return i + (y - leave) / (arrive - leave);
    }
    return stops.length - 1;
  }

  function updateStoryDom(progress) {
    const active = Math.round(progress);
    sections.forEach((el, i) => el.classList.toggle('in', Math.abs(progress - i) < 0.42));
    dots.forEach((el, i) => el.classList.toggle('on', i === active));
    const ratio = (progress / Math.max(1, sections.length - 1)).toFixed(4);
    if (ratio !== lastRatio) { lastRatio = ratio; progressBar.style.transform = `scaleX(${ratio})`; }
    updateHeroFade(progress);
  }

  /**
   * 窄屏首屏文字的淡出。
   * 手机上文字紧贴在星球下面，又没有底板；一滚动，整段文字就会从星球上扫过去，和笔触叠在一起很乱
   * （展签有不透明的底板，盖在画面上没问题，所以只处理首屏）。做法是让文字跟着滚动淡出，滚回来再淡入。
   * 淡完以后加 visibility:hidden —— 否则会留下一排看不见却点得到的链接。
   * 桌面端文字和星球左右分开；没有 3D 画面时文字背后是白纸 —— 这两种情况都保持原样。
   * @param {number} progress 章节进度（0 = 首屏停稳，1 = 第一个项目停稳）
   */
  function updateHeroFade(progress) {
    if (!heroText) return;
    const fading = viewport.narrow && sceneAvailable;
    const visible = fading ? 1 - smooth(clamp((progress - HERO_FADE_START) / (HERO_FADE_END - HERO_FADE_START), 0, 1)) : 1;
    const key = visible.toFixed(2);
    if (key === heroFadeKey) return;      // 绝大多数帧里数值没变，不碰样式
    heroFadeKey = key;
    heroText.style.opacity = key === '1.00' ? '' : key;
    heroText.style.visibility = key === '0.00' ? 'hidden' : '';
  }

  dots.forEach((el, i) => el.addEventListener('click', () => {
    if (sections[i]) sections[i].scrollIntoView({ behavior: reducedMotion ? 'auto' : 'smooth', block: 'start' });
  }));

  // 驼峰写法的长名字（AndroidAutoSize）在窄卡片里一行放不下时，只允许从单词交界处断开：
  // 在每个"小写后面跟着大写"的位置插一个 <wbr>。没有脚本时由样式里的 overflow-wrap 兜底
  Array.prototype.slice.call(document.querySelectorAll('.panel h2:not(.zh)')).forEach((heading) => {
    const text = heading.textContent, pieces = [];
    let begin = 0;
    for (let i = 1; i < text.length; i++) {
      if (/[a-z]/.test(text[i - 1]) && /[A-Z]/.test(text[i])) { pieces.push(text.slice(begin, i)); begin = i; }
    }
    if (!pieces.length) return;
    pieces.push(text.slice(begin));
    heading.textContent = '';
    pieces.forEach((piece, index) => {
      if (index) heading.appendChild(document.createElement('wbr'));
      heading.appendChild(document.createTextNode(piece));
    });
  });
  measure();

  /* ==================================================================
   *  光标：3D 笔触的扰动和文字的扰动共用同一份强度，范围各算各的
   * ================================================================== */
  const POINTER_REST = 0.42;          // 光标停住不动时保留的强度：悬停处始终有一圈缓慢起伏的扰动
  const POINTER_GAIN = 1.15;          // 光标移动带来的额外强度
  const POINTER_MAX = 1.55;           // 强度上限
  const TOUCH_PULSE = 0.8;            // 手指按下时直接给到的能量：触屏没有悬停，按一下就是一圈
  const TOUCH_LINGER_MS = 450;        // 手指抬起（或被滚动接管）后，扰动再停留多久才散去
  const pointer = {
    x: 0, y: 0, seen: false, lastTime: 0, energy: 0, strength: 0, vx: 0, vy: 0, sx: 0, sy: 0,
    touch: false, touching: false, releaseAt: 0
  };

  // 记录光标位置，并把移动的距离折算成能量、速度
  function trackPointer(event) {
    const now = performance.now();
    if (pointer.seen) {
      const dx = event.clientX - pointer.x, dy = event.clientY - pointer.y, elapsed = Math.max(8, now - pointer.lastTime) / 1000;
      pointer.energy = Math.min(1, pointer.energy + Math.hypot(dx, dy) / 110);
      pointer.vx = lerp(pointer.vx, dx / elapsed, 0.3);
      pointer.vy = lerp(pointer.vy, dy / elapsed, 0.3);
    }
    pointer.x = event.clientX; pointer.y = event.clientY; pointer.lastTime = now; pointer.seen = true;
  }
  window.addEventListener('pointermove', (event) => {
    const touch = event.pointerType === 'touch';
    if (touch && !pointer.touching) return;
    pointer.touch = touch;
    trackPointer(event);
  }, { passive: true });
  window.addEventListener('pointerdown', (event) => {
    if (event.pointerType !== 'touch') return;
    pointer.seen = false;                           // 新的一次触摸：不与上一次的位置连成一段位移
    pointer.touch = true; pointer.touching = true; pointer.releaseAt = 0;
    trackPointer(event);
    pointer.energy = Math.max(pointer.energy, TOUCH_PULSE);
  }, { passive: true });
  // 手指抬起，或浏览器把这次触摸接管成页面滚动（pointercancel）：扰动留一小会儿再散
  function releaseTouch(event) {
    if (event.pointerType !== 'touch') return;
    pointer.touching = false;
    pointer.releaseAt = performance.now() + TOUCH_LINGER_MS;
  }
  window.addEventListener('pointerup', releaseTouch, { passive: true });
  window.addEventListener('pointercancel', releaseTouch, { passive: true });
  root.addEventListener('pointerleave', (event) => { if (event.pointerType !== 'touch') pointer.seen = false; });   // 光标离开窗口，扰动随之散去

  /**
   * 每帧推进光标状态：移动积累的能量与速度逐渐衰减，强度平滑地趋近目标值。
   * sx / sy 是平滑后的归一化位置（-1 ~ 1），给镜头视差和文字的"转头"用；触摸不参与，否则每按一下镜头都会晃。
   */
  function updatePointer(dt) {
    if (pointer.releaseAt && performance.now() > pointer.releaseAt) { pointer.seen = false; pointer.releaseAt = 0; }
    pointer.energy *= Math.exp(-dt * 1.6);
    const fade = Math.exp(-dt * 5);
    pointer.vx *= fade; pointer.vy *= fade;
    const target = pointer.seen && !reducedMotion ? Math.min(POINTER_MAX, (pointer.touch ? 0 : POINTER_REST) + pointer.energy * POINTER_GAIN) : 0;
    pointer.strength += (target - pointer.strength) * damp(7, dt);
    const steering = pointer.seen && !pointer.touch;
    const nx = steering ? (pointer.x / viewport.w) * 2 - 1 : 0, ny = steering ? (pointer.y / viewport.h) * 2 - 1 : 0;
    pointer.sx += (nx - pointer.sx) * damp(3, dt);
    pointer.sy += (ny - pointer.sy) * damp(3, dt);
  }

  /* ==================================================================
   *  1b. 文字
   *  字标是一组可变字体的字母：平时是细的；扰动场经过时变粗变宽、被掀离纸面，
   *  身后留下几层只有描边的残影，一直排到它原来待的位置 —— 像一张多次曝光的照片。
   *  副标题和卡片标题逐字被掀起、倾斜。每个字都是一个独立的弹簧，场离开后弹回原位。
   *  纯 DOM 实现，不依赖 WebGL：没有 WebGL 的设备上，文字的这一套照样工作。
   * ================================================================== */
  const TEXT_FIELD_RATIO = 0.15;      // 文字扰动范围的半径占视口高度的比例
  const GLYPH_STIFFNESS = 120;        // 弹簧刚度
  const GLYPH_DAMPING = 13;           // 弹簧阻尼：略欠阻尼，回位时带一点过冲
  const GLYPH_DRAG = 0.028;           // 光标速度拖动字块的程度（秒）：像笔刷带着颜料走
  const GLYPH_PERSPECTIVE = 700;      // 平面字块各自的透视距离（像素）
  const GLYPH_AXES = 7;               // 每个字块的自由度：平移 x y z、旋转 x y z、变粗的程度
  const SWELL = 6;                    // "变粗的程度"（0 ~ 1）在自由度数组里的下标
  const ECHO_LAYERS = coarsePointer ? 3 : 5;      // 字标身后残影的层数
  const ECHO_REST = [-0.012, 0.01, -0.028];       // 静止时相邻两层残影的错位（x y z，相对字号）：朝左下，和场景里的光照方向一致
  const ECHO_ALPHA = 0.46;            // 最靠前一层残影的不透明度
  const ECHO_FALLOFF = 0.66;          // 每往后一层，不透明度乘上这个系数
  const SWELL_WEIGHT = 700;           // 被扰动到最强时的字重
  // 变粗会让字母的占位变宽：实测字重到 700 时，把字宽轴收窄约 9% 刚好抵消。
  // 这样被扰动的字母只是「吃墨变重」，整行不会被撑开，邻字和旁边的竖排文字都不会被挤到
  const SWELL_NARROW = 0.09;
  const WAVE_PERIOD = 7.5;            // 每隔这么久有一道"变粗"的波从字标上走过（秒）：没人碰的时候字标也是活的
  const WAVE_STEP = 0.045;            // 相邻两个字母之间，波晚到多少个周期
  const WAVE_PEAK = 0.5;              // 波峰处变粗的程度
  const ENTRY_FAILSAFE_MS = 3500;     // 帧循环迟迟没跑起来（脚本后半段出错、标签页在后台）时，字标直接显示
  const ENTRY_STAGGER = 0.07;         // 字标入场时相邻两个字母的间隔（秒）
  const PUNCTUATION = /[，。、；：！？）》」』”’,.!?;:]/;
  const CJK = /[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/;   // 中日韩文字与全角符号：逐字成块，字与字之间允许换行

  textFx = (function () {
    const idle = { measure: function () {}, update: function () {} };
    const wordmark = document.querySelector('.hero h1');
    // 头部脚本按"减少动态效果"的偏好决定是否打上 fx；没打就保持普通文字
    if (!root.classList.contains('fx') || !wordmark) return idle;
    root.setAttribute('data-fx', 'on');             // 告诉头部脚本：文字已被接管，不必回退到旧的入场动画

    const groups = [], panels = [];
    const heroStage = wordmark.parentNode;          // 字标和副标题共用的那块"舞台"
    let entryClock = -1, lastPose = '', lockedWidth = -1;

    /**
     * 一组字块：同一个元素里拆出来的字。
     * @param index   所在章节的序号，只有滚动到附近的章节才参与计算
     * @param gain    受扰动的幅度
     * @param kinetic 是否随扰动变粗（只有字标：它用的是可变字体，而且每行宽度是锁住的，变粗不会引起换行）
     */
    function makeGroup(index, gain, kinetic) {
      const group = { index: index, gain: gain, kinetic: kinetic, glyphs: [], awake: false };
      groups.push(group);
      return group;
    }

    const zeros = () => { const list = []; for (let i = 0; i < GLYPH_AXES; i++) list.push(0); return list; };

    // p / v / t：各自由度的当前值、速度、目标值
    function makeGlyph(el, group, solid) {
      const glyph = {
        el: el, solid: solid, cx: 0, cy: 0, size: 16, order: group.glyphs.length, seed: (group.glyphs.length * 0.618034 + groups.length * 0.271) % 1,
        p: zeros(), v: zeros(), t: zeros(), awake: false, delay: -1, restWeight: 300, restWidth: 100, weight: 0
      };
      group.glyphs.push(glyph);
      return glyph;
    }

    // 让一个字块立刻回到静止：清掉所有内联样式，之后不再参与每帧计算
    function settle(glyph) {
      for (let i = 0; i < GLYPH_AXES; i++) { glyph.p[i] = 0; glyph.v[i] = 0; }
      const style = glyph.el.style;
      style.transform = '';
      if (glyph.solid) { ['--ex', '--ey', '--ez', '--w', '--d'].forEach((name) => style.removeProperty(name)); glyph.weight = 0; }
      glyph.awake = false;
    }

    /**
     * 把一个元素里的文字拆成可以独立变换的字块。
     * 连续的英文、数字包进一个不换行的容器，单词不会被拆到两行；中文逐字成块；
     * 标点并进前一个字，避免落到行首。拆开的字块对读屏隐藏，另放一份完整文字供读屏朗读。
     */
    function splitText(container, group) {
      const label = document.createElement('span');
      label.className = 'sr';
      label.textContent = container.textContent;
      (function walk(node) {
        Array.prototype.slice.call(node.childNodes).forEach((child) => {
          if (child.nodeType === 1) { walk(child); return; }
          if (child.nodeType !== 3 || !child.nodeValue.trim()) return;
          const holder = document.createElement('span');
          holder.setAttribute('aria-hidden', 'true');
          let word = null, current = null;
          Array.from(child.nodeValue).forEach((char) => {
            if (/\s/.test(char)) { holder.appendChild(document.createTextNode(' ')); word = null; current = null; return; }
            if (current && PUNCTUATION.test(char)) { current.textContent = `${current.textContent}${char}`; return; }
            let parent = holder;
            if (CJK.test(char)) word = null;
            else {
              if (!word) { word = document.createElement('span'); word.className = 'gw'; holder.appendChild(word); }
              parent = word;
            }
            current = document.createElement('span');
            current.className = 'g';
            current.textContent = char;
            parent.appendChild(current);
            makeGlyph(current, group, false);
          });
          node.replaceChild(holder, child);
        });
      })(container);
      container.insertBefore(label, container.firstChild);
    }

    /**
     * 字标：每个字母由"几层残影 + 正面"叠成。残影只有描边，越靠后越淡，
     * 位置由样式变量 --ex / --ey / --ez（相邻两层的错位）乘上各自的层号 --k 得到，脚本只需要改那三个变量。
     */
    function buildWordmark(group) {
      wordmark.style.setProperty('--ex', `${ECHO_REST[0]}em`);
      wordmark.style.setProperty('--ey', `${ECHO_REST[1]}em`);
      wordmark.style.setProperty('--ez', `${ECHO_REST[2]}em`);
      Array.prototype.slice.call(wordmark.querySelectorAll('.c')).forEach((letter, index) => {
        const char = letter.textContent;
        letter.textContent = '';
        letter.classList.add('g');
        for (let layer = ECHO_LAYERS; layer >= 1; layer--) {
          const echo = document.createElement('i');
          echo.setAttribute('aria-hidden', 'true');
          echo.textContent = char;
          echo.style.setProperty('--k', String(layer));
          echo.style.opacity = (ECHO_ALPHA * Math.pow(ECHO_FALLOFF, layer - 1)).toFixed(3);
          letter.appendChild(echo);
        }
        const face = document.createElement('b');
        face.textContent = char;
        letter.appendChild(face);
        makeGlyph(letter, group, true).delay = 0.12 + index * ENTRY_STAGGER;
      });
    }

    const GAIN_WORDMARK = 1, GAIN_TAGLINE = 0.8, GAIN_TITLE = 0.7;
    const markGroup = makeGroup(0, GAIN_WORDMARK, true);
    buildWordmark(markGroup);
    // 参与扰动的只有标题这一级的大字。正文、链接、按钮保持不动：要读、要点的字必须是稳的
    const SPLIT_RULES = [
      { selector: '.hero .line', gain: GAIN_TAGLINE },
      { selector: '.panel h2, .outro h2', gain: GAIN_TITLE }
    ];
    sections.forEach((section, index) => {
      SPLIT_RULES.forEach((rule) => {
        Array.prototype.slice.call(section.querySelectorAll(rule.selector)).forEach((el) => splitText(el, makeGroup(index, rule.gain, false)));
      });
      const panel = section.querySelector('.panel');
      // 展签朝向画面中央：左侧的向右转，右侧的向左转
      if (panel) panels.push({ el: panel, index: index, base: section.classList.contains('ch--l') ? 5 : (section.classList.contains('ch--r') ? -5 : 0), tilt: '', nod: '' });
    });

    // 兜底：update 一直没被调用过，就不等入场动画了，字标直接显示
    setTimeout(() => {
      if (entryClock >= 0) return;
      markGroup.glyphs.forEach((glyph) => { glyph.delay = -1; settle(glyph); glyph.el.classList.add('on'); });
    }, ENTRY_FAILSAFE_MS);

    /**
     * 量出每个字块在文档里的中心位置，并把字标的宽度锁住。
     * @param force 字体刚换上来时传 true：字宽变了，字标的宽度要重新锁
     */
    function measureGlyphs(force) {
      if (force || lockedWidth !== viewport.w) {
        // 字标按"细"的状态定宽：字母变粗时只在自己那一行里往两边挤，不会把旁边的副标题推走
        lockedWidth = viewport.w;
        markGroup.glyphs.forEach(settle);
        wordmark.style.width = '';
        wordmark.style.width = `${wordmark.offsetWidth}px`;
        markGroup.glyphs.forEach((glyph) => {
          const row = getComputedStyle(glyph.el.parentNode);
          glyph.restWeight = parseFloat(row.getPropertyValue('--w')) || 300;
          glyph.restWidth = parseFloat(row.getPropertyValue('--d')) || 100;
        });
      }
      // 用 offset 链累加：它只反映排版位置，不受变换影响，量的时候不必先把字归位
      groups.forEach((group) => {
        const size = group.glyphs.length ? parseFloat(getComputedStyle(group.glyphs[0].el).fontSize) || 16 : 16;
        group.glyphs.forEach((glyph) => {
          let x = glyph.el.offsetWidth / 2, y = glyph.el.offsetHeight / 2;
          for (let node = glyph.el; node; node = node.offsetParent) { x += node.offsetLeft; y += node.offsetTop; }
          glyph.cx = x; glyph.cy = y; glyph.size = size;
        });
      });
    }

    function writeGlyph(glyph) {
      const p = glyph.p, style = glyph.el.style;
      // 字标的字母处在舞台的三维空间里，共用舞台的透视；其余字块各带各的透视
      style.transform = `${glyph.solid ? '' : `perspective(${GLYPH_PERSPECTIVE}px) `}translate3d(${p[0].toFixed(2)}px, ${p[1].toFixed(2)}px, ${p[2].toFixed(2)}px) rotateX(${p[3].toFixed(2)}deg) rotateY(${p[4].toFixed(2)}deg) rotateZ(${p[5].toFixed(2)}deg)`;
      if (!glyph.solid) return;
      // 残影把字母的位移均分成几段：最后一层正好留在字母原来的位置上，中间几层排在路上
      const size = glyph.size;
      style.setProperty('--ex', `${(ECHO_REST[0] * size - p[0] / ECHO_LAYERS).toFixed(2)}px`);
      style.setProperty('--ey', `${(ECHO_REST[1] * size - p[1] / ECHO_LAYERS).toFixed(2)}px`);
      style.setProperty('--ez', `${(ECHO_REST[2] * size - p[2] / ECHO_LAYERS).toFixed(2)}px`);
      // 字重每 4 个单位才改一次：改字重要重排这一行，没必要为看不出来的差别每帧都排
      const swell = clamp(p[SWELL], 0, 1), weight = Math.round(lerp(glyph.restWeight, SWELL_WEIGHT, swell) / 4) * 4;
      if (weight !== glyph.weight) {
        glyph.weight = weight;
        style.setProperty('--w', String(weight));
        style.setProperty('--d', (glyph.restWidth * (1 - SWELL_NARROW * swell)).toFixed(1));
      }
    }

    /**
     * 推进一个字块。扰动场的形状是一个鼓起的穹顶：
     *   抬升 —— 越靠近光标抬得越高（朝向观众）
     *   倾斜 —— 沿穹顶的坡面向外倒，中心和边缘是平的，半径中段最陡
     *   推开 —— 沿径向向外，像被透镜放大
     *   旋涡 —— 沿切向错开一点，并绕自身略微转动
     *   拖拽 —— 顺着光标的移动方向被带走一点
     *   变粗 —— 只有字标：越靠近光标字重越大
     * @param wave 自动走过的那道波在这个字块上的强度（0 表示没有）
     * @return 该字块是否仍在运动
     */
    function stepGlyph(glyph, strength, radius, px, py, time, dt, wave) {
      const dx = glyph.cx - px, dy = glyph.cy - py, distance = Math.hypot(dx, dy);
      const reach = strength > 0.002 && distance < radius;
      if (!reach && wave < 0.002 && !glyph.awake) return false;
      const t = glyph.t, size = glyph.size;
      for (let i = 0; i < GLYPH_AXES; i++) t[i] = 0;
      if (reach) {
        const ratio = distance / radius, field = smooth(1 - ratio) * strength;
        const ux = distance > 0.5 ? dx / distance : 0, uy = distance > 0.5 ? dy / distance : 0;
        const wobble = Math.sin(time * 2.3 + glyph.seed * 6.2832);
        // 字标主要靠变粗来回应光标，位移只是点缀：抬起、推开和拖拽都收着点，字才不会压到邻字
        const lift = glyph.solid ? 14 + size * 0.2 : 26 + size * 0.3, push = glyph.solid ? 4 + size * 0.02 : 8 + size * 0.07, whirl = glyph.solid ? 3 : 4 + size * 0.04;
        const slope = Math.sin(ratio * Math.PI) * strength * (glyph.solid ? 20 : 26), drag = field * GLYPH_DRAG * (glyph.solid ? 0.4 : 1);
        t[0] = ux * field * push - uy * field * field * whirl + pointer.vx * drag;
        t[1] = uy * field * push + ux * field * field * whirl + pointer.vy * drag;
        t[2] = field * lift * (1 + wobble * 0.18);
        t[3] = -uy * slope;
        t[4] = ux * slope;
        t[5] = field * ((glyph.seed - 0.5) * 2 * (glyph.solid ? 3 : 7) + 3 + wobble * 2);
        if (glyph.solid) t[SWELL] = Math.min(1, field);
      }
      if (wave > t[SWELL]) t[SWELL] = wave;
      t[2] += wave * size * 0.12;
      let motion = 0;
      for (let i = 0; i < GLYPH_AXES; i++) {
        glyph.v[i] += ((t[i] - glyph.p[i]) * GLYPH_STIFFNESS - glyph.v[i] * GLYPH_DAMPING) * dt;
        glyph.p[i] += glyph.v[i] * dt;
        // "变粗"的量纲是 0 ~ 1，放大后再和以像素、角度计的其它自由度一起判断是否停稳
        motion += (Math.abs(glyph.p[i]) + Math.abs(glyph.v[i]) * 0.05) * (i === SWELL ? 40 : 1);
      }
      if (!reach && wave < 0.002 && motion < 0.06) { settle(glyph); return false; }
      glyph.awake = true;
      writeGlyph(glyph);
      return true;
    }

    // 字标入场：每个字母先躺在后方（几乎是侧面朝前的一条线），到点后放开，由弹簧立起来；立起来的同时从粗变细
    function stepEntry(glyph) {
      if (glyph.delay < 0) return false;
      if (entryClock >= glyph.delay) {
        glyph.delay = -1;
        glyph.awake = true;
        glyph.p[SWELL] = 1;
        glyph.el.classList.add('on');
        if (debugShot) { for (let i = 0; i < GLYPH_AXES; i++) { glyph.p[i] = 0; glyph.v[i] = 0; } }   // 截图自检：直接是终态
        return false;
      }
      if (!glyph.awake) {
        glyph.p[1] = glyph.size * 0.45; glyph.p[2] = -glyph.size * 1.1; glyph.p[3] = -82;
        glyph.awake = true;
        writeGlyph(glyph);
      }
      return true;
    }

    /**
     * 每帧调用。
     * @param progress      真实滚动进度（不带阻尼）：文字跟着页面原生滚动，姿态也要跟得一样紧
     * @param fieldStrength 光标扰动场的强度；探索模式下传 0
     */
    function update(dt, time, progress, fieldStrength) {
      const radius = TEXT_FIELD_RATIO * viewport.h;
      const px = pointer.x + (window.scrollX || 0), py = pointer.y + (window.scrollY || root.scrollTop || 0);

      /* 首屏"舞台"（字标 + 副标题）的姿态：几乎正对观众，只随时间轻晃、跟着光标转一点头 ——
         角度很小，字是正的，但足够让身后的残影错开；页面滚走时向后仰倒、退远 */
      const leave = clamp(progress, 0, 1);
      if (leave < 0.99) {
        const turn = (viewport.narrow ? 2 : 3) + Math.sin(time * 0.5) * 1.4 + pointer.sx * 5;
        const nod = 1.5 + Math.cos(time * 0.4) - pointer.sy * 3.5 + leave * 40;
        const pose = `perspective(${viewport.narrow ? 800 : 1200}px) translateZ(${(-leave * 220).toFixed(1)}px) rotateX(${nod.toFixed(2)}deg) rotateY(${turn.toFixed(2)}deg)`;
        if (pose !== lastPose) { lastPose = pose; heroStage.style.transform = pose; }
      }

      // 字体到位（或等待超时）后才开始入场，避免先用后备字体立起来再换字形
      if (entryClock < 0 && (debugShot || root.classList.contains('ready'))) entryClock = debugShot ? 99 : 0;
      else if (entryClock >= 0) entryClock += dt;

      const wavePhase = time / WAVE_PERIOD;
      groups.forEach((group) => {
        const near = Math.abs(progress - group.index) < 0.75;
        if (!near && !group.awake) return;
        const strength = near ? fieldStrength * group.gain : 0;
        const waving = near && group.kinetic && !debugShot && entryClock > 2;       // 入场结束后才开始走波；截图自检时不走
        let awake = false;
        group.glyphs.forEach((glyph) => {
          const wave = waving ? WAVE_PEAK * Math.pow(Math.max(0, Math.sin((wavePhase - glyph.order * WAVE_STEP) * Math.PI * 2)), 10) : 0;
          if (stepEntry(glyph) || stepGlyph(glyph, strength, radius, px, py, time, dt, wave)) awake = true;
        });
        group.awake = awake;
      });

      /* 展签：朝画面中央侧着身子，并随光标轻微转动（窄屏不转，保证可读） */
      if (!viewport.narrow) {
        panels.forEach((panel) => {
          if (Math.abs(progress - panel.index) > 0.6) return;
          const tilt = `${(panel.base + pointer.sx * 3).toFixed(1)}deg`, nod = `${(3 - pointer.sy * 2.5).toFixed(1)}deg`;
          if (tilt !== panel.tilt) { panel.tilt = tilt; panel.el.style.setProperty('--ry', tilt); }
          if (nod !== panel.nod) { panel.nod = nod; panel.el.style.setProperty('--rx', nod); }
        });
      }
    }

    return { measure: measureGlyphs, update: update };
  })();
  textFx.measure();
  // 字体换上来之后字宽会变：重新锁字标的宽度，章节位置也重新量一次
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => { textFx.measure(true); measure(); });

  /* ==================================================================
   *  内容数据：由页面里的 #world-data 提供（Jekyll 按站点配置和文章生成）
   * ================================================================== */
  // 地标的"座位"：造型、在星球上的位置和镜头机位，按叙事顺序绕星球一圈。
  // 前四个给开源项目，按配置里的顺序入座；后两个固定是文章馆和关于。
  //   pol / az：座位在星球上的极角与方位角（度）
  //   shot：到站时的机位。dist / az / el 是镜头相对地标的距离、方位角、仰角（az 只写大小，朝哪边偏由展签在左还是在右决定）；
  //         focus 是注视点离地的高度；yaw 是把地标转到正上方之后再绕竖轴转多少，用来挑一个好看的朝向
  const PROJECT_SEATS = [
    { kind: 'slabs', pol: 42, az: 20, shot: { dist: 27, az: 28, el: 13, focus: 4.3, yaw: 0.5 } },
    { kind: 'frames', pol: 78, az: 75, shot: { dist: 27, az: 26, el: 9, focus: 4.4, yaw: -0.2 } },
    { kind: 'signs', pol: 118, az: 130, shot: { dist: 26, az: 18, el: 14, focus: 4.6, yaw: -0.6 } },
    { kind: 'cubes', pol: 140, az: -150, shot: { dist: 25, az: 28, el: 17, focus: 4.0, yaw: 0.9 } }
  ];
  const POSTS_SEAT = { kind: 'library', pol: 95, az: -95, shot: { dist: 27, az: 24, el: 18, focus: 4.4, yaw: -0.3 } };
  const ABOUT_SEAT = { kind: 'lighthouse', pol: 50, az: -60, shot: { dist: 30, az: 22, el: 7, focus: 5.6, yaw: 0.4 } };

  /**
   * 读取页面里的内容数据，并整理成后面直接能用的形状。
   * 项目最多取座位数那么多个；文章只保留"标题和地址都有"的条目。
   * @returns {{projects: Array<{name: string, desc: string, url: string}>, posts: Array<Array<string>>, firstYear: string, owner: {name: string, bio: string}}}
   * @throws {Error} 数据块不存在或不是合法 JSON —— 调用方据此退化为普通长页
   */
  function readWorldData() {
    const holder = byId('world-data');
    if (!holder) throw new Error('World data block (#world-data) not found');
    const data = JSON.parse(holder.textContent) || {};
    const owner = data.owner || {};
    return {
      projects: (Array.isArray(data.projects) ? data.projects : []).filter((project) => project && project.name && project.url).slice(0, PROJECT_SEATS.length),
      posts: (Array.isArray(data.posts) ? data.posts : []).filter((post) => Array.isArray(post) && post[0] && post[1]),
      firstYear: String(data.firstYear || ''),
      owner: { name: String(owner.name || ''), bio: String(owner.bio || '') }
    };
  }

  /* ==================================================================
   *  渲染器（失败则退化为普通长页）
   * ================================================================== */
  const canvas = byId('gl');
  let renderer = null, worldData = null;
  try {
    worldData = readWorldData();
    if (!window.THREE) throw new Error('three.js not loaded');
    // 自己创建上下文并关掉画布的 alpha 通道：笔触边缘用 alpha-to-coverage 抗锯齿时会写入小于 1 的 alpha，
    // three 默认创建的上下文带 alpha，那些像素会透出页面底色，在笔触边缘形成一圈亮线
    const attributes = { alpha: false, antialias: true, depth: true, stencil: false, powerPreference: 'high-performance' };
    const context = canvas.getContext('webgl2', attributes) || canvas.getContext('webgl', attributes);
    if (!context) throw new Error('WebGL context unavailable');
    renderer = new THREE.WebGLRenderer({ canvas: canvas, context: context });
  } catch (error) {
    console.error('3D world init failed, falling back to plain page', error);
    document.body.classList.add('nogl');
    sceneAvailable = false;
    window.addEventListener('resize', measure);
    let plainLast = performance.now(), plainTime = 0;
    (function plainLoop(now) {
      const stamp = now || plainLast, dt = Math.min(0.05, (stamp - plainLast) / 1000), plainProgress = scrollProgress();
      plainLast = stamp; plainTime += dt;
      updateStoryDom(plainProgress);
      updatePointer(dt);
      textFx.update(dt, plainTime, plainProgress, pointer.strength);
      requestAnimationFrame(plainLoop);
    })();
    return;
  }

  /* ---------------- 地标与纸页的内容：座位表 + 页面数据 ---------------- */
  const POSTS = worldData.posts;      // [标题, 地址]，由新到旧
  const LANDMARKS = worldData.projects.map((project, index) => Object.assign({
    id: `project-${index}`, label: project.name, tag: '开源项目', name: project.name, desc: project.desc || '',
    cta: project.url.indexOf('github.com') !== -1 ? '在 GitHub 打开' : '打开项目', url: project.url
  }, PROJECT_SEATS[index])).concat([
    Object.assign({
      id: 'posts', label: '文章馆', tag: '文章', name: '文章馆',
      desc: worldData.firstYear ? `${POSTS.length} 篇文章，从 ${worldData.firstYear} 年写起。` : `${POSTS.length} 篇文章。`,
      cta: '查看全部文章', url: '/posts/'
    }, POSTS_SEAT),
    Object.assign({
      id: 'about', label: '关于', tag: '关于', name: worldData.owner.name || '关于', desc: worldData.owner.bio,
      cta: '关于我', url: '/about/'
    }, ABOUT_SEAT)
  ]);

  /* ---------------- 常量 ---------------- */
  const PAPER = 0xF2F2EE, INK = 0x101012, BLUE = 0x0028C8, RED = 0xF03A0A, WHITE = 0xFBFBF8;
  const PLANET_RADIUS = 30;
  // 光标扰动笔触的范围（世界尺寸）= 光标落点到镜头的距离 × RIPPLE_REACH，并夹在上下限之间：
  // 近景里是一小圈，远景里大一些，但不会大到半个星球一起动。
  // 三个数是最初那一版（0.085 / 4 / 11）各放大 8%：试过更大的范围，观感上太满
  const RIPPLE_REACH = 0.0918, RIPPLE_MIN = 4.32, RIPPLE_MAX = 11.88;
  const SEA_LEVEL = -0.25;            // 噪声低于该值即为海
  const PLATEAU_HEIGHT = 0.45;        // 地标脚下台地的高度
  const LANDMARK_SCALE = 1.35;
  const EXPLORE_ALTITUDE = 4.2;       // 探索模式的飞行高度
  const EXPLORE_PLANE_SCALE = 1.05;
  const CRUISE_SPEED = 13;            // 探索模式巡航速度（单位/秒）
  const BOOST_FACTOR = 1.8;
  const TURN_RATE = 1.5;              // 最大转向角速度（弧度/秒）
  const BOUNCE_SPEED = 5;             // 撞到地标后的回弹速度
  const MAX_CHASE_RATE = 1.8;         // 叙事模式下纸飞机追目标点的最大角速度（弧度/秒）
  const NEAR_ANGLE = 0.26;            // 进入地标卡片范围的角距离
  const BLOCK_ANGLE = 0.1;            // 地标碰撞半径（角距离）
  const PICK_ANGLE = 0.058;           // 纸页拾取半径（角距离）
  const REVEAL_SECONDS = 2.8;         // 开场"一笔一笔画出来"的时长
  const STICK_RANGE = 64;             // 虚拟摇杆满偏的像素距离
  const CLOUD_HIDE_DISTANCE = 9;      // 云离镜头小于该距离时完全缩没
  const CLOUD_FADE_RANGE = 9;         // 之后在这段距离内恢复到正常大小

  // 画质分档：触屏或小屏设备用更少、更大的笔触和更小的阴影贴图
  const lowQuality = coarsePointer || Math.min(window.screen.width, window.screen.height) < 700;
  const DENSITY = lowQuality ? 0.62 : 1;
  const DAB_SIZE = lowQuality ? 1.26 : 1;
  const PLANET_DETAIL = lowQuality ? 12 : 16;
  const MAX_PIXEL_RATIO = lowQuality ? 1.5 : 2;
  const MIN_PIXEL_RATIO = lowQuality ? 1.25 : 1;   // 自适应降分辨率的下限
  const SLOW_FRAME_SECONDS = 0.026;                 // 平均帧耗时超过它就降一档
  const SHADOW_SIZE = lowQuality ? 1024 : 2048;

  const V3 = THREE.Vector3;
  const UP = new V3(0, 1, 0), AXIS_X = new V3(1, 0, 0), AXIS_Z = new V3(0, 0, 1);

  // 固定种子的伪随机，保证每次打开星球长得一样
  function seededRandom(seed) {
    let a = seed;
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const rand = seededRandom(20150820);
  const between = (lo, hi) => lo + rand() * (hi - lo);

  function directionFrom(polDeg, azDeg) {
    const p = polDeg * DEG, a = azDeg * DEG;
    return new V3(Math.sin(p) * Math.sin(a), Math.cos(p), -Math.sin(p) * Math.cos(a));
  }
  const angleBetween = (a, b) => Math.acos(clamp(a.dot(b), -1, 1));

  /* ---------------- 场景基础 ---------------- */
  let pixelRatio = Math.min(MAX_PIXEL_RATIO, window.devicePixelRatio || 1);
  renderer.setPixelRatio(pixelRatio);
  renderer.setClearColor(PAPER, 1);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = lowQuality ? THREE.PCFShadowMap : THREE.PCFSoftShadowMap;

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(42, 1, 1, 1700);       // 视角每帧会按宽窄屏重设，见 frame

  // 灯光固定在镜头坐标系里：转的是星球，所以受光和影子方向始终一致
  scene.add(new THREE.HemisphereLight(0xffffff, 0xc4c7d2, 0.5));
  const fill = new THREE.DirectionalLight(0xffffff, 0.22);
  fill.position.set(0.3, 0.4, 1);
  scene.add(fill);
  const sun = new THREE.DirectionalLight(0xffffff, 0.42);
  sun.position.set(16, PLANET_RADIUS + 38, 12);
  sun.target.position.set(0, PLANET_RADIUS, 0);
  sun.castShadow = true;
  sun.shadow.mapSize.set(SHADOW_SIZE, SHADOW_SIZE);
  sun.shadow.camera.left = -40; sun.shadow.camera.right = 40;
  sun.shadow.camera.top = 40; sun.shadow.camera.bottom = -40;
  sun.shadow.camera.near = 1; sun.shadow.camera.far = 112;
  sun.shadow.bias = -0.0006; sun.shadow.normalBias = 0.25;
  scene.add(sun, sun.target);
  const sunDirection = new V3().subVectors(sun.position, sun.target.position).normalize();

  const world = new THREE.Group();   // 星球及其上的一切。镜头不动，转的是它
  scene.add(world);

  /* ==================================================================
   *  2. 笔触系统
   * ================================================================== */
  // 各色系的"破色"：同一块颜色里每一笔的明度、冷暖都略有不同，这是油画看起来不平的关键
  const PAINT = {
    ink: (r) => { const v = 0.045 + r() * 0.075, cool = r() < 0.35 ? 0.05 + r() * 0.06 : 0.012; return [v * 0.92, v, v + cool]; },
    tree: (r) => { const roll = r(); if (roll < 0.25) return [0.03, 0.09, 0.2 + r() * 0.08]; if (roll < 0.4) return [0.05, 0.15 + r() * 0.04, 0.13]; const v = 0.045 + r() * 0.07; return [v * 0.92, v, v + 0.015]; },
    blue: (r) => { const roll = r(); if (roll < 0.1) return [0.22, 0.38, 0.93]; if (roll < 0.25) return [0.0, 0.07, 0.46 + r() * 0.1]; const v = 0.86 + r() * 0.2; return [0.01 * v, 0.157 * v, 0.784 * v]; },
    red: (r) => { const roll = r(); if (roll < 0.14) return [1.0, 0.45, 0.12]; if (roll < 0.28) return [0.74, 0.1, 0.05]; const v = 0.88 + r() * 0.16; return [0.94 * v, 0.23 * v, 0.04 * v]; },
    white: (r) => { const v = 0.9 + r() * 0.08, roll = r(); return roll < 0.25 ? [v, v * 0.97, v * 0.9] : (roll < 0.45 ? [v * 0.9, v * 0.93, v] : [v, v, v * 0.985]); }
  };

  const material = (color, paint) => {
    const mat = new THREE.MeshLambertMaterial({ color: color, flatShading: true });
    mat.userData.paint = paint;       // 该材质对应的笔触色系
    return mat;
  };
  const inkMat = material(INK, PAINT.ink), blueMat = material(BLUE, PAINT.blue), redMat = material(RED, PAINT.red), whiteMat = material(WHITE, PAINT.white);

  function mesh(geometry, mat, x, y, z) {
    const m = new THREE.Mesh(geometry, mat);
    m.position.set(x || 0, y || 0, z || 0);
    m.castShadow = true;
    return m;
  }
  const box = (w, h, d, mat, x, y, z) => mesh(new THREE.BoxGeometry(w, h, d), mat, x, y, z);

  const dabUniforms = {
    uRipple: { value: [new THREE.Vector4(0, 9999, 0, 0), new THREE.Vector4(0, 9999, 0, 0)] },  // xyz 位置，w 强度：0 = 纸飞机尾流，1 = 光标
    uRippleRadius: { value: new THREE.Vector2(5, 6) },
    uReveal: { value: 0 },
    uSunView: { value: new V3(0, 1, 0) },
    uTime: { value: 0 },
    uTwist: { value: 0 },                                // 光标处旋涡转过的角度（弧度）
    uTwistAxis: { value: new V3(0, 0, -1) }              // 旋涡的轴：从镜头指向光标落点的视线方向
  };

  const DAB_VERTEX_PARS = `
    uniform vec4 uRipple[2];
    uniform vec2 uRippleRadius;
    uniform float uReveal;
    uniform vec3 uSunView;
    uniform float uTime;
    uniform float uTwist;
    uniform vec3 uTwistAxis;
    varying vec2 vDabUv;
    varying float vDabSeed;
    varying float vDabLight;
  `;
  // 在四边形本地空间里做文章：+z 是笔触法线，x 是笔触走向
  const DAB_VERTEX_MAIN = `
    vDabUv = uv;
    vDabSeed = 0.5;
    vDabLight = 0.0;
    #ifdef USE_INSTANCING
      vec4 dabCenter = modelMatrix * instanceMatrix[3];
      // 用笔触自身的位置做随机种子：不需要额外的实例属性，且天然"钉"在世界里
      vDabSeed = fract(sin(dot(instanceMatrix[3].xyz, vec3(12.9898, 78.233, 37.719))) * 43758.5453);
      // 光线在"横跨笔毛"方向上的分量，片元里用它算厚涂的受光面
      vDabLight = dot(normalize((modelViewMatrix * vec4(instanceMatrix[1].xyz, 0.0)).xyz), uSunView);
      // 两处扰动各自按距离衰减：纸飞机的尾流，和光标周围的那一圈
      float wakePlane = uRipple[0].w * (1.0 - smoothstep(0.0, uRippleRadius.x, distance(dabCenter.xyz, uRipple[0].xyz)));
      float wakePointer = uRipple[1].w * (1.0 - smoothstep(0.0, uRippleRadius.y, distance(dabCenter.xyz, uRipple[1].xyz)));
      float wake = max(wakePlane, wakePointer);
      // 开场：自上而下、带随机地一笔笔出现
      float order = clamp(0.5 - dabCenter.y / 70.0, 0.0, 1.0) * 0.6 + vDabSeed * 0.4;
      float appear = smoothstep(0.0, 0.2, uReveal * 1.2 - order);
      // 打旋：每笔有自己固定的偏转方向，再叠一层随时间的缓慢摆动 —— 光标停住时这一圈仍然是"活"的
      float swirl = wake * (3.2 * (vDabSeed - 0.5) + 0.5 * sin(uTime * 1.9 + vDabSeed * 6.2832));
      float cs = cos(swirl), sn = sin(swirl);
      transformed.xy = mat2(cs, sn, -sn, cs) * transformed.xy;
      transformed.xy *= appear * (1.0 + min(wake, 1.3) * 0.35);
      // 掀起的高度跟着扰动范围走：远景里范围大，掀得也高，屏幕上看到的幅度才接近
      float lift = max(wakePlane * uRippleRadius.x * 0.154, min(wakePointer, 1.2) * (0.55 + uRippleRadius.y * 0.085));
      transformed.z += lift * (0.35 + vDabSeed * 0.9) * (1.0 + 0.3 * sin(uTime * 2.6 + vDabSeed * 12.0));
    #endif
  `;
  // 替换 three 的投影步骤，在世界空间里对整笔的位置再做一次"时空扭曲"：
  //   旋涡 —— 绕视线方向转过一个角度，越靠近光标转得越多
  //   透镜 —— 垂直于视线的方向上向外推开，像隔着一块放大镜
  // 两者都只动垂直于视线的分量，沿视线的深度不变，所以不会穿进星球里
  const DAB_LENS = 0.18;              // 透镜在中心处的放大量
  const DAB_VERTEX_PROJECT = `
    vec4 mvPosition = vec4(transformed, 1.0);
    #ifdef USE_INSTANCING
      mvPosition = instanceMatrix * mvPosition;
      vec4 dabWorld = modelMatrix * mvPosition;
      float dabWarp = min(wakePointer, 1.0);
      vec3 dabArm = dabWorld.xyz - uRipple[1].xyz;
      float dabAlong = dot(uTwistAxis, dabArm);
      vec3 dabAcross = dabArm - uTwistAxis * dabAlong;
      float dabTwist = dabWarp * dabWarp * uTwist;
      dabAcross = (dabAcross * cos(dabTwist) + cross(uTwistAxis, dabAcross) * sin(dabTwist)) * (1.0 + dabWarp * ${DAB_LENS.toFixed(2)});
      mvPosition = viewMatrix * vec4(uRipple[1].xyz + dabAcross + uTwistAxis * dabAlong, 1.0);
    #else
      mvPosition = modelViewMatrix * mvPosition;
    #endif
    gl_Position = projectionMatrix * mvPosition;
  `;
  const DAB_FRAGMENT_PARS = `
    uniform float uRelief;
    uniform float uStreak;
    varying vec2 vDabUv;
    varying float vDabSeed;
    varying float vDabLight;
    float dabHash(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
    float dabNoise(vec2 p) {
      vec2 i = floor(p), f = fract(p);
      f = f * f * (3.0 - 2.0 * f);
      return mix(mix(dabHash(i), dabHash(i + vec2(1.0, 0.0)), f.x), mix(dabHash(i + vec2(0.0, 1.0)), dabHash(i + vec2(1.0, 1.0)), f.x), f.y);
    }
  `;
  const DAB_FRAGMENT_MAIN = `
    vec2 dabP = vDabUv * 2.0 - 1.0;
    float dabSeed = vDabSeed * 61.0;
    // 沿笔触方向拉长的噪声 = 一根根笔毛留下的条纹
    float dabStreak = dabNoise(vec2(vDabUv.x * 2.2 + dabSeed, vDabUv.y * 13.0 + dabSeed * 3.1));
    float dabBody = dabNoise(vec2(vDabUv.x * 3.0 + dabSeed * 1.7, vDabUv.y * 2.0 - dabSeed));
    // 两端参差（笔毛先后离开画布），两侧略有起伏，四角收圆
    float dabEnd = abs(dabP.x) + (dabStreak - 0.5) * 0.5;
    float dabSide = abs(dabP.y) + (dabBody - 0.5) * 0.35 + pow(abs(dabP.x), 4.0) * 0.3;
    float dabEdge = max(dabEnd - 0.86, dabSide - 0.84);
    #ifdef DAB_SOFT_EDGE
      // 多重采样可用时，用 alpha-to-coverage 把笔触边缘抹平：不需要排序，也不需要混合
      float dabAlpha = clamp(0.5 - dabEdge / max(fwidth(dabEdge), 0.0001), 0.0, 1.0);
      if (dabAlpha <= 0.0) discard;
    #else
      if (dabEdge > 0.0) discard;
    #endif
    // 厚涂：条纹高度在横向上的坡度 × 光线分量，颜料棱的一侧受光、一侧背光
    float dabStreakB = dabNoise(vec2(vDabUv.x * 2.2 + dabSeed, (vDabUv.y + 0.035) * 13.0 + dabSeed * 3.1));
    diffuseColor.rgb *= 1.0 + (dabStreak - 0.5) * uStreak;
    diffuseColor.rgb = max(diffuseColor.rgb + (dabStreak - dabStreakB) * vDabLight * uRelief, 0.0);
  `;

  const DAB_FRAGMENT_ALPHA = `
    #ifdef DAB_SOFT_EDGE
      gl_FragColor.a = dabAlpha;
    #endif
  `;
  const multisampled = (function () { const gl = renderer.getContext(); return gl.getParameter(gl.SAMPLES) > 0; })();

  /**
   * 借用 three 自带材质的光照与阴影，只在着色器里插入笔触逻辑。
   * @param relief 厚涂起伏的强度  @param streak 笔毛条纹的明暗对比
   * @param side   单面笔触可以让背面的一半在光栅化前就被剔除，省掉它们的片元计算
   */
  function makeDabMaterial(Base, relief, streak, side) {
    const mat = new Base({ side: side });
    mat.extensions = { derivatives: true };          // WebGL1 下 fwidth 需要显式开启扩展
    if (multisampled) { mat.alphaToCoverage = true; mat.defines = { DAB_SOFT_EDGE: '' }; }
    mat.onBeforeCompile = function (shader) {
      shader.uniforms.uRipple = dabUniforms.uRipple;
      shader.uniforms.uRippleRadius = dabUniforms.uRippleRadius;
      shader.uniforms.uReveal = dabUniforms.uReveal;
      shader.uniforms.uSunView = dabUniforms.uSunView;
      shader.uniforms.uTime = dabUniforms.uTime;
      shader.uniforms.uTwist = dabUniforms.uTwist;
      shader.uniforms.uTwistAxis = dabUniforms.uTwistAxis;
      shader.uniforms.uRelief = { value: relief };
      shader.uniforms.uStreak = { value: streak };
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', `#include <common>\n${DAB_VERTEX_PARS}`)
        .replace('#include <begin_vertex>', `#include <begin_vertex>\n${DAB_VERTEX_MAIN}`)
        .replace('#include <project_vertex>', DAB_VERTEX_PROJECT);
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', `#include <common>\n${DAB_FRAGMENT_PARS}`)
        .replace('#include <color_fragment>', `#include <color_fragment>\n${DAB_FRAGMENT_MAIN}`)
        .replace('#include <output_fragment>', `#include <output_fragment>\n${DAB_FRAGMENT_ALPHA}`);
    };
    return mat;
  }
  const dabMaterial = makeDabMaterial(THREE.MeshLambertMaterial, 0.5, 0.22, THREE.FrontSide);        // 贴在表面上的受光笔触
  const dabRibbonMaterial = makeDabMaterial(THREE.MeshLambertMaterial, 0.5, 0.22, THREE.DoubleSide); // 悬空的受光笔触（轨道环），两面都要看得见
  const dabFlatMaterial = makeDabMaterial(THREE.MeshBasicMaterial, 0.12, 0.2, THREE.DoubleSide);     // 不受光的笔触（尾迹、灯塔的光）
  const dabSkyMaterial = makeDabMaterial(THREE.MeshBasicMaterial, 0.012, 0.03, THREE.FrontSide);     // 天空：几乎只剩笔触的轮廓
  const dabGeometry = new THREE.PlaneGeometry(1, 1);

  // 一批笔触：攒够后一次性建成 InstancedMesh
  let dabTotal = 0;                // 全场景笔触总数（调试统计用）
  function DabBatch() { this.matrices = []; this.colors = []; this.count = 0; }
  /**
   * 追加一笔。
   * @param p 落笔位置  @param n 表面法线  @param d 笔触走向（需与法线垂直）
   * @param length/width 笔触长宽  @param lift 离开表面的高度：每笔不同，重叠时先后顺序才稳定、不闪
   */
  DabBatch.prototype.add = function (p, n, d, length, width, lift, r, g, b) {
    const yx = n.y * d.z - n.z * d.y, yy = n.z * d.x - n.x * d.z, yz = n.x * d.y - n.y * d.x;
    this.matrices.push(
      d.x * length, d.y * length, d.z * length, 0,
      yx * width, yy * width, yz * width, 0,
      n.x, n.y, n.z, 0,
      p.x + n.x * lift, p.y + n.y * lift, p.z + n.z * lift, 1
    );
    this.colors.push(r, g, b);
    this.count++;
  };
  DabBatch.prototype.build = function (mat) {
    const dabs = new THREE.InstancedMesh(dabGeometry, mat || dabMaterial, Math.max(1, this.count));
    dabs.count = this.count;
    dabTotal += this.count;
    dabs.instanceMatrix.array.set(this.matrices);
    dabs.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(this.count ? this.colors : [1, 1, 1]), 3);
    dabs.frustumCulled = false;       // 实例分布在整个星球上，基础几何体的包围球没有意义
    dabs.receiveShadow = true;
    dabs.raycast = function () {};    // 笔触不参与拾取
    return dabs;
  };

  const _a = new V3(), _b = new V3(), _c = new V3(), _e1 = new V3(), _e2 = new V3(), _e3 = new V3();
  const _n = new V3(), _p = new V3(), _d = new V3(), _s = new V3();

  const span = { forward: 0, backward: 0 };
  // 从 point 沿 ±direction 走到包围盒边界的距离，用来把笔触"收"在零件轮廓内
  function spanInsideBox(point, direction, bounds) {
    let forward = Infinity, backward = Infinity;
    for (let axis = 0; axis < 3; axis++) {
      const d = direction.getComponent(axis);
      if (Math.abs(d) < 1e-5) continue;
      const toMax = (bounds.max.getComponent(axis) - point.getComponent(axis)) / d;
      const toMin = (bounds.min.getComponent(axis) - point.getComponent(axis)) / d;
      forward = Math.min(forward, Math.max(toMax, toMin));
      backward = Math.min(backward, -Math.min(toMax, toMin));
    }
    span.forward = Math.max(0, forward); span.backward = Math.max(0, backward);
    return span;
  }

  /**
   * 在任意几何体表面按面积均匀撒笔触。
   * @param matrix 可选：把几何体变换到批次所在坐标系（静态物体合批用）
   * @param opts density 覆盖倍数；lenMin/lenMax/widMin/widMax 笔触尺寸；color(rand, normal) 取色；jitter 走向抖动弧度；
   *             contain 笔触最多探出包围盒多远（不传则不限制，仅对未变换的几何体有效）
   */
  function paintGeometry(batch, geometry, matrix, opts) {
    const position = geometry.attributes.position, index = geometry.index;
    const triangles = (index ? index.count : position.count) / 3;
    const points = [];
    for (let i = 0; i < position.count; i++) {
      const v = new V3().fromBufferAttribute(position, i);
      if (matrix) v.applyMatrix4(matrix);
      points.push(v);
    }
    const corner = (t, k) => points[index ? index.getX(t * 3 + k) : t * 3 + k];
    const cumulative = new Float32Array(triangles);
    let total = 0;
    for (let t = 0; t < triangles; t++) {
      _e1.subVectors(corner(t, 1), corner(t, 0)); _e2.subVectors(corner(t, 2), corner(t, 0));
      total += _n.crossVectors(_e1, _e2).length() * 0.5;
      cumulative[t] = total;
    }
    if (total <= 0) return;
    const meanArea = ((opts.lenMin + opts.lenMax) / 2) * ((opts.widMin + opts.widMax) / 2) * 0.6;
    const count = Math.max(opts.minCount || 4, Math.round((total * opts.density * DENSITY) / meanArea));
    const jitter = opts.jitter === undefined ? 0.5 : opts.jitter;
    for (let s = 0; s < count; s++) {
      // 按面积加权挑一个三角形（二分查找累计面积）
      const target = rand() * total;
      let lo = 0, hi = triangles - 1;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (cumulative[mid] < target) lo = mid + 1; else hi = mid; }
      _a.copy(corner(lo, 0)); _b.copy(corner(lo, 1)); _c.copy(corner(lo, 2));
      _e1.subVectors(_b, _a); _e2.subVectors(_c, _a); _e3.subVectors(_c, _b);
      let u = rand(), w = rand();
      if (u + w > 1) { u = 1 - u; w = 1 - w; }
      _p.copy(_a).addScaledVector(_e1, u).addScaledVector(_e2, w);
      _n.crossVectors(_e1, _e2).normalize();
      // 走向取三角形的"中等长度边"：对方盒的面就是沿长边，对柱面就是沿母线
      const l1 = _e1.lengthSq(), l2 = _e2.lengthSq(), l3 = _e3.lengthSq();
      const middle = (l1 >= l2) === (l1 <= l3) ? _e1 : ((l2 >= l1) === (l2 <= l3) ? _e2 : _e3);
      _d.copy(middle).normalize();
      const angle = (rand() - 0.5) * jitter;
      _s.crossVectors(_n, _d);
      _d.multiplyScalar(Math.cos(angle)).addScaledVector(_s, Math.sin(angle));
      let length = between(opts.lenMin, opts.lenMax) * DAB_SIZE, width = between(opts.widMin, opts.widMax) * DAB_SIZE;
      if (opts.contain !== undefined) {
        // 两个方向上都把笔触裁到"轮廓 + 一点探出"：形状保持清楚，边缘仍有手绘的参差
        spanInsideBox(_p, _d, geometry.boundingBox);
        const ahead = Math.min(length / 2, span.forward + opts.contain), behind = Math.min(length / 2, span.backward + opts.contain);
        _p.addScaledVector(_d, (ahead - behind) / 2); length = ahead + behind;
        _s.crossVectors(_n, _d);
        spanInsideBox(_p, _s, geometry.boundingBox);
        const over = Math.min(width / 2, span.forward + opts.contain), under = Math.min(width / 2, span.backward + opts.contain);
        _p.addScaledVector(_s, (over - under) / 2); width = over + under;
      }
      const color = opts.color(rand, _n);
      batch.add(_p, _n, _d, length, width, between(opts.liftMin || 0.012, opts.liftMax || 0.05), color[0], color[1], color[2]);
    }
  }

  const _size = new V3();
  // 给一个会动的零件单独刷一层笔触：笔触是零件的子物体，跟着它一起转
  function paintPart(part) {
    const geometry = part.geometry;
    if (!geometry.boundingBox) geometry.computeBoundingBox();
    const dims = geometry.boundingBox.getSize(_size).toArray().sort((a, b) => a - b);
    // 笔触尺寸跟着零件走：长度不超过最长边，宽度不超过中间那条边（细杆上就是细笔）
    const lengthMax = Math.min(part.userData.strokeMax || 1.7, dims[2] * 0.85), widthMax = clamp(dims[1], 0.14, 0.46);
    const batch = new DabBatch();
    paintGeometry(batch, geometry, null, {
      density: 2.6, lenMin: lengthMax * 0.5, lenMax: lengthMax, widMin: widthMax * 0.6, widMax: widthMax,
      color: part.material.userData.paint, minCount: 6, contain: 0.09
    });
    part.add(batch.build());
  }
  function paintGroup(group) {
    const parts = [];
    group.traverse((object) => { if (object.isMesh && object.material.userData && object.material.userData.paint) parts.push(object); });
    parts.forEach(paintPart);
  }

  /* ==================================================================
   *  3. 小行星
   * ================================================================== */
  LANDMARKS.forEach((lm) => {
    lm.dir = directionFrom(lm.pol, lm.az);
    lm.quat = new THREE.Quaternion().setFromUnitVectors(UP, lm.dir);   // 地标在星球上的姿态
    lm.inverse = lm.quat.clone().invert();                              // 把该地标转到正上方的星球朝向
  });
  const LANDMARK_DIRS = LANDMARKS.map((lm) => lm.dir);
  const SITES = LANDMARK_DIRS.concat([UP.clone()]);

  // 地形标量场：噪声叠加，地标与起点附近强制抬高成陆地
  let siteFlatness = 0;
  function terrainField(d) {
    const x = d.x * 3.1, y = d.y * 3.1, z = d.z * 3.1;
    let f = Math.sin(x * 1.7 + 0.4) * Math.cos(y * 1.9 + 1.1) + 0.8 * Math.sin(z * 2.3 + x * 1.3 + 2.0)
          + 0.5 * Math.cos(y * 3.7 - z * 2.9 + 0.6) + 0.3 * Math.sin(x * 5.3 + y * 4.1 + z * 3.3);
    let flat = 0;
    for (let i = 0; i < SITES.length; i++) {
      const a = angleBetween(d, SITES[i]);
      f += 2.4 * Math.exp(-(a * a) / 0.04);
      flat = Math.max(flat, Math.exp(-(a * a) / 0.017));
    }
    siteFlatness = flat;
    return f;
  }
  function terrainHeight(d) {
    const f = terrainField(d);
    const h = f > SEA_LEVEL ? Math.min(1.4, (f - SEA_LEVEL) * 0.7) : 0;
    const blended = h * (1 - siteFlatness) + PLATEAU_HEIGHT * siteFlatness;
    // 台地权重在远处只剩 1e-30 量级的残余，必须归零，否则没有一个顶点恰好落在海平面上
    return blended < 0.02 ? 0 : blended;
  }

  function seaColor(depth) {
    const roll = rand();
    if (roll < 0.07) return [0.36 + rand() * 0.16, 0.5 + rand() * 0.14, 0.94];     // 浅色高光
    if (roll < 0.14) return [0.17, 0.1, 0.6 + rand() * 0.14];                       // 偏紫的深色
    const v = 1 - depth * 0.45 + (rand() - 0.5) * 0.18, shallow = 1 - depth;
    return [0.02 * v, (0.15 + shallow * 0.13) * v, (0.78 + shallow * 0.1) * v];
  }
  function shoreColor() {
    const roll = rand(), v = 0.93 + rand() * 0.06;
    if (roll < 0.55) return [0.96 * v, 0.97 * v, v];                                 // 浪花
    if (roll < 0.85) return [0.7 * v, 0.72 * v, 0.83 * v];                           // 湿沙的冷灰
    return [0.56, 0.68, 0.95];
  }
  function landColor(height) {
    const roll = rand(), v = 0.9 + rand() * 0.08 - Math.min(1, height / 1.4) * 0.05;
    if (roll < 0.5) return [v, v, v * 0.975];
    if (roll < 0.76) return [v * 1.01, v * 0.975, v * 0.9];                          // 暖白
    if (roll < 0.95) return [v * 0.87, v * 0.9, v * 0.96];                           // 冷灰
    return [0.9, 0.84, 0.7];                                                         // 少量赭黄提神
  }

  (function buildPlanet() {
    const geo = new THREE.IcosahedronGeometry(1, PLANET_DETAIL);
    const pos = geo.attributes.position, count = pos.count;
    const heights = new Float32Array(count), colors = new Float32Array(count * 3);
    const v = new V3();
    for (let i = 0; i < count; i++) {
      v.fromBufferAttribute(pos, i).normalize();
      // 量化到 1e-5，避免相邻面共享顶点因浮点误差得到不同高度而开缝
      v.set(Math.round(v.x * 1e5) / 1e5, Math.round(v.y * 1e5) / 1e5, Math.round(v.z * 1e5) / 1e5).normalize();
      const h = terrainHeight(v);
      heights[i] = h;
      v.multiplyScalar(PLANET_RADIUS + h);
      pos.setXYZ(i, v.x, v.y, v.z);
    }

    const batch = new DabBatch();
    const a = new V3(), b = new V3(), c = new V3(), e1 = new V3(), e2 = new V3(), n = new V3(), center = new V3();
    const t1 = new V3(), t2 = new V3(), probe = new V3(), flow = new V3(), side = new V3(), dir = new V3(), p = new V3();
    for (let f = 0; f < count; f += 3) {
      a.fromBufferAttribute(pos, f); b.fromBufferAttribute(pos, f + 1); c.fromBufferAttribute(pos, f + 2);
      e1.subVectors(b, a); e2.subVectors(c, a);
      n.crossVectors(e1, e2);
      const area = n.length() * 0.5;
      n.normalize();
      center.copy(a).add(b).add(c).normalize();
      if (n.dot(center) < 0) n.negate();
      const hi = Math.max(heights[f], heights[f + 1], heights[f + 2]);
      const lo = Math.min(heights[f], heights[f + 1], heights[f + 2]);
      const kind = hi === 0 ? 'sea' : (lo === 0 ? 'shore' : 'land');
      const field = terrainField(center);

      // 底色 = 油画的"底稿"：比笔触略暗，笔触缝隙里露出来才有层次
      const under = kind === 'sea' ? [0.0, 0.11, 0.58] : (kind === 'shore' ? [0.7, 0.71, 0.76] : [0.83, 0.83, 0.81]);
      for (let k = 0; k < 3; k++) { colors[(f + k) * 3] = under[0]; colors[(f + k) * 3 + 1] = under[1]; colors[(f + k) * 3 + 2] = under[2]; }

      // 笔触沿等高线走：海面的笔触绕着海岸线，陆地的笔触绕着山坡
      t1.crossVectors(Math.abs(center.y) > 0.95 ? AXIS_X : UP, center).normalize();
      t2.crossVectors(center, t1);
      const g1 = terrainField(probe.copy(center).addScaledVector(t1, 0.03).normalize()) - field;
      const g2 = terrainField(probe.copy(center).addScaledVector(t2, 0.03).normalize()) - field;
      flow.copy(t1).multiplyScalar(-g2).addScaledVector(t2, g1);
      if (flow.lengthSq() < 1e-8) flow.copy(t1);
      flow.addScaledVector(n, -flow.dot(n)).normalize();
      side.crossVectors(n, flow);

      const want = area * (kind === 'sea' ? 1.8 : 2.4) * DENSITY;
      const strokes = Math.floor(want) + (rand() < want % 1 ? 1 : 0);
      const depth = clamp((SEA_LEVEL - field) / 1.2, 0, 1);
      for (let k = 0; k < strokes; k++) {
        let u = rand(), w = rand();
        if (u + w > 1) { u = 1 - u; w = 1 - w; }
        p.copy(a).addScaledVector(e1, u).addScaledVector(e2, w);
        const angle = (rand() - 0.5) * (kind === 'sea' ? 0.5 : 0.9);
        dir.copy(flow).multiplyScalar(Math.cos(angle)).addScaledVector(side, Math.sin(angle));
        let color, length, width;
        if (kind === 'sea') { color = seaColor(depth); length = between(2.3, 3.4); width = between(0.7, 1.0); }
        else if (kind === 'shore') { color = shoreColor(); length = between(1.4, 2.1); width = between(0.5, 0.75); }
        else { color = landColor(lo); length = between(1.6, 2.4); width = between(0.55, 0.85); }
        batch.add(p, n, dir, length * DAB_SIZE, width * DAB_SIZE, between(0.03, 0.13), color[0], color[1], color[2]);
      }
    }
    geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    geo.computeVertexNormals();
    const planet = new THREE.Mesh(geo, new THREE.MeshLambertMaterial({ vertexColors: true, flatShading: true }));
    planet.receiveShadow = true;
    world.add(planet, batch.build());
  })();

  // 把物体立在星球表面：本地 +Y 对齐法线
  function placeOnPlanet(object, dir, altitude) {
    object.position.copy(dir).multiplyScalar(PLANET_RADIUS + altitude);
    object.quaternion.setFromUnitVectors(UP, dir);
    world.add(object);
  }

  /* ---------------- 树：锥体打底投影，每棵树绕一圈刷几笔 ---------------- */
  (function buildTrees() {
    const CANDIDATES = lowQuality ? 1800 : 2600, STROKES_PER_TREE = lowQuality ? 3 : 4;
    const SLOPE_COS = 0.963, SLOPE_SIN = 0.269;   // 锥面的倾角
    const list = [];
    for (let i = 0; i < CANDIDATES; i++) {
      const y = 1 - (2 * (i + 0.5)) / CANDIDATES, r = Math.sqrt(1 - y * y), phi = i * 2.399963 + rand() * 0.6;
      const d = new V3(r * Math.cos(phi), y, r * Math.sin(phi)).normalize();
      const h = terrainHeight(d);
      if (h < 0.25) continue;                                                           // 海里和岸边不长树
      if (Math.sin(d.x * 9 + d.z * 7) + Math.cos(d.y * 11 - d.x * 5) < 0.35) continue;  // 成片分布，留出空地
      if (SITES.some((s) => angleBetween(d, s) < 0.19)) continue;                       // 地标周围留白
      list.push({ d: d, h: h, s: 0.55 + rand() * 0.6 });
    }
    const trees = new THREE.InstancedMesh(new THREE.ConeGeometry(0.42, 1.5, 5), inkMat, Math.max(1, list.length));
    trees.count = list.length;
    const batch = new DabBatch(), dummy = new THREE.Object3D(), p = new V3(), n = new V3(), d = new V3();
    list.forEach((tree, i) => {
      dummy.position.copy(tree.d).multiplyScalar(PLANET_RADIUS + tree.h + 0.72 * tree.s);
      dummy.quaternion.setFromUnitVectors(UP, tree.d);
      dummy.rotateY(rand() * 6.28);
      dummy.scale.setScalar(tree.s);
      dummy.updateMatrix();
      trees.setMatrixAt(i, dummy.matrix);
      for (let k = 0; k < STROKES_PER_TREE; k++) {
        const phi = (k / STROKES_PER_TREE) * 6.283 + rand() * 1.2, cos = Math.cos(phi), sin = Math.sin(phi);
        p.set(cos * 0.24, -0.1 + rand() * 0.2, sin * 0.24).applyMatrix4(dummy.matrix);
        n.set(cos * SLOPE_COS, SLOPE_SIN, sin * SLOPE_COS).transformDirection(dummy.matrix);
        d.set(-cos * SLOPE_SIN, SLOPE_COS, -sin * SLOPE_SIN).transformDirection(dummy.matrix);
        const color = PAINT.tree(rand);
        batch.add(p, n, d, 1.6 * tree.s * DAB_SIZE, between(0.42, 0.64) * tree.s * DAB_SIZE, between(0.02, 0.07), color[0], color[1], color[2]);
      }
    });
    trees.castShadow = true;
    trees.frustumCulled = false;
    world.add(trees, batch.build());
  })();

  /* ---------------- 天空：一层很淡的大笔触，像没涂匀的画布底色 ---------------- */
  (function buildSky() {
    const COUNT = lowQuality ? 380 : 560, SKY_RADIUS = 540;
    const batch = new DabBatch(), d = new V3(), n = new V3(), t = new V3(), s = new V3(), p = new V3();
    for (let i = 0; i < COUNT; i++) {
      d.set(rand() * 2 - 1, rand() * 2 - 1, rand() * 2 - 1).normalize();
      n.copy(d).negate();
      t.crossVectors(Math.abs(d.y) > 0.9 ? AXIS_X : UP, d).normalize();
      s.crossVectors(n, t);
      const angle = (rand() - 0.5) * 0.9;
      t.multiplyScalar(Math.cos(angle)).addScaledVector(s, Math.sin(angle));
      p.copy(d).multiplyScalar(SKY_RADIUS);
      const roll = rand(), v = 0.944 + (rand() - 0.5) * 0.022;
      const color = roll < 0.16 ? [v * 1.006, v, v * 0.972] : (roll < 0.32 ? [v * 0.972, v * 0.984, v * 1.004] : [v, v, v * 0.985]);
      batch.add(p, n, t, between(170, 250), between(48, 76), rand() * 6, color[0], color[1], color[2]);
    }
    world.add(batch.build(dabSkyMaterial));
  })();

  /* ---------------- 轨道环：一圈扭转的蓝色笔触，外加一颗红色卫星 ---------------- */
  const moonPivot = new THREE.Group();
  (function buildOrbit() {
    const COUNT = lowQuality ? 150 : 230, ORBIT_RADIUS = PLANET_RADIUS + 13;
    const orbit = new THREE.Group(), batch = new DabBatch();
    const p = new V3(), radial = new V3(), tangent = new V3(), n = new V3();
    for (let i = 0; i < COUNT; i++) {
      const a = (i / COUNT) * 6.2832 + rand() * 0.02, twist = a * 3 + rand() * 0.5;
      radial.set(Math.cos(a), Math.sin(a), 0);
      tangent.set(-Math.sin(a), Math.cos(a), 0);
      n.copy(radial).multiplyScalar(Math.cos(twist)).addScaledVector(AXIS_Z, Math.sin(twist));
      p.copy(radial).multiplyScalar(ORBIT_RADIUS + (rand() - 0.5) * 0.5);
      const color = rand() < 0.12 ? PAINT.white(rand) : PAINT.blue(rand);
      batch.add(p, n, tangent, between(2.6, 3.8), between(0.4, 0.8), rand() * 0.2, color[0], color[1], color[2]);
    }
    const moon = mesh(new THREE.IcosahedronGeometry(1.0, 1), redMat, ORBIT_RADIUS, 0, 0);
    moonPivot.add(moon);
    paintPart(moon);
    orbit.rotation.set(1.05, 0, 0.5);
    orbit.add(batch.build(dabRibbonMaterial), moonPivot);
    world.add(orbit);
  })();

  /* ---------------- 云：避开地标上空，各自在原地小幅来回漂 ---------------- */
  const clouds = [];
  (function buildClouds() {
    const CLOUD_COUNT = 11, CLEARANCE = 0.36, puffGeometry = new THREE.IcosahedronGeometry(1, 0);
    for (let i = 0; i < CLOUD_COUNT; i++) {
      const d = new V3();
      for (let guard = 0; guard < 40; guard++) {
        d.set(rand() * 2 - 1, rand() * 2 - 1, rand() * 2 - 1).normalize();
        if (!LANDMARK_DIRS.some((site) => angleBetween(d, site) < CLEARANCE)) break;
      }
      const pivot = new THREE.Group(), cloud = new THREE.Group(), batch = new DabBatch(), puffs = 3 + Math.floor(rand() * 2);
      cloud.position.copy(d).multiplyScalar(PLANET_RADIUS + 6.2 + rand() * 1.6);
      cloud.quaternion.setFromUnitVectors(UP, d);
      cloud.rotateY(rand() * 6.28);
      for (let k = 0; k < puffs; k++) {
        const puff = mesh(puffGeometry, whiteMat, (k - (puffs - 1) / 2) * 1.15, rand() * 0.3, (rand() - 0.5) * 0.7);
        puff.scale.set(0.9 + rand() * 0.6, 0.55 + rand() * 0.25, 0.8 + rand() * 0.4);
        puff.rotation.set(rand() * 3, rand() * 3, rand() * 3);
        puff.updateMatrix();
        cloud.add(puff);
        // 云的本地 +Y 就是"上"：朝下的面刷蓝灰，其余刷白
        paintGeometry(batch, puffGeometry, puff.matrix, {
          density: 2.2, lenMin: 0.9, lenMax: 1.5, widMin: 0.45, widMax: 0.75, minCount: 8, jitter: 1.4,
          color: (r, normal) => (normal.y < -0.15 ? [0.7, 0.74, 0.86] : PAINT.white(r))
        });
      }
      cloud.add(batch.build());
      pivot.add(cloud);
      world.add(pivot);
      clouds.push({ pivot: pivot, body: cloud, phase: rand() * 6.28, rate: 0.1 + rand() * 0.08 });
    }
  })();

  /* ---------------- 地标：每个项目一座会动的纪念物，造型取自项目本身的含义 ---------------- */
  const builders = {
    // 文章馆：一摞书 + 悬浮的纸页
    library: function (g) {
      const mats = [inkMat, blueMat, inkMat, whiteMat, inkMat, blueMat, inkMat];
      let y = 0;
      mats.forEach((m, i) => {
        const h = 0.42 + rand() * 0.22, b = box(2.5 + rand() * 0.7, h, 1.8 + rand() * 0.4, m, (rand() - 0.5) * 0.3, y + h / 2, (rand() - 0.5) * 0.3);
        b.rotation.y = (rand() - 0.5) * 0.7 + (i % 2 ? 0.2 : -0.2);
        g.add(b); y += h + 0.03;
      });
      const page = box(1.1, 1.5, 0.06, redMat, 0, y + 1.7, 0);
      g.add(page);
      return function (dt, t, k) { page.rotation.y += dt * (1.2 + k * 5); page.position.y = y + 1.7 + Math.sin(t * 1.8) * 0.18; };
    },
    // MVPArms：M / V / P 三层板，各自反向旋转
    slabs: function (g) {
      const slabs = [box(3.5, 0.8, 3.5, inkMat, 0, 1.0, 0), box(3.0, 0.8, 3.0, blueMat, 0, 2.35, 0), box(2.5, 0.8, 2.5, inkMat, 0, 3.7, 0)];
      const cap = box(0.95, 0.95, 0.95, redMat, 0, 5.05, 0);
      slabs.forEach((s) => g.add(s)); g.add(cap);
      return function (dt, t, k) {
        slabs.forEach((s, i) => { s.rotation.y += dt * (i % 2 ? -1 : 1) * (0.35 + k * 1.6); });
        cap.rotation.y -= dt * 1.4; cap.rotation.x += dt * 0.9; cap.position.y = 5.05 + Math.sin(t * 2.1) * 0.15;
      };
    },
    // AndroidAutoSize：同一比例、不同尺寸的屏幕框，呼吸式缩放
    frames: function (g) {
      const sizes = [[1.2, 2.0], [1.9, 3.15], [2.6, 4.3], [3.3, 5.45]], mats = [redMat, inkMat, blueMat, inkMat], frames = [];
      sizes.forEach((s, i) => {
        const w = s[0], h = s[1], bar = 0.24, f = new THREE.Group(), m = mats[i];
        f.add(box(bar, h, bar, m, -w / 2 + bar / 2, h / 2, 0), box(bar, h, bar, m, w / 2 - bar / 2, h / 2, 0), box(w, bar, bar, m, 0, bar / 2, 0), box(w, bar, bar, m, 0, h - bar / 2, 0));
        f.position.set(0, 0.1, (1.5 - i) * 0.72);
        g.add(f); frames.push(f);
      });
      return function (dt, t, k) {
        frames.forEach((f, i) => { const s = 1 + Math.sin(t * 1.5 - i * 0.8) * (0.05 + k * 0.1); f.scale.set(s, s, 1); });
      };
    },
    // RetrofitUrlManager：一根杆上三块路牌，每隔一阵各自改朝向 —— 运行时切换 BaseUrl
    signs: function (g) {
      g.add(mesh(new THREE.CylinderGeometry(0.13, 0.16, 5.6, 8), inkMat, 0, 2.8, 0));
      const shape = new THREE.Shape();
      shape.moveTo(0, -0.34); shape.lineTo(1.75, -0.34); shape.lineTo(2.25, 0); shape.lineTo(1.75, 0.34); shape.lineTo(0, 0.34); shape.closePath();
      const geo = new THREE.ExtrudeGeometry(shape, { depth: 0.14, bevelEnabled: false });
      geo.translate(0.1, 0, -0.07);
      const signs = [[5.0, blueMat], [4.05, inkMat], [3.1, redMat]].map((cfg, i) => {
        const s = mesh(geo, cfg[1], 0, cfg[0], 0);
        s.userData = { target: i * 2.1, clock: i * 0.9, strokeMax: 0.8 };
        s.rotation.y = s.userData.target;
        g.add(s); return s;
      });
      return function (dt, t, k) {
        signs.forEach((s) => {
          s.userData.clock += dt * (1 + k * 1.5);
          if (s.userData.clock > 2.6) { s.userData.clock = 0; s.userData.target += (1.2 + rand() * 2.4) * (rand() > 0.5 ? 1 : -1); }
          s.rotation.y += (s.userData.target - s.rotation.y) * Math.min(1, dt * 5);
        });
      };
    },
    // ArmsComponent：八个模块拆开再合上 —— 组件化
    cubes: function (g) {
      const cluster = new THREE.Group(), cubes = [];
      cluster.position.y = 2.9;
      for (let i = 0; i < 8; i++) {
        const off = new V3(i & 1 ? 0.62 : -0.62, i & 2 ? 0.62 : -0.62, i & 4 ? 0.62 : -0.62);
        const c = box(1.14, 1.14, 1.14, i === 5 ? redMat : (i % 3 === 0 ? blueMat : inkMat), off.x, off.y, off.z);
        c.userData.off = off; cluster.add(c); cubes.push(c);
      }
      g.add(cluster);
      return function (dt, t, k) {
        const wave = 0.5 + 0.5 * Math.sin(t * 0.9), spread = 1 + wave * wave * (0.9 + k * 0.5);
        cubes.forEach((c) => { c.position.copy(c.userData.off).multiplyScalar(spread); c.rotation.set(wave * 0.6, wave * 0.6, 0); });
        cluster.rotation.y += dt * (0.3 + k * 0.9);
      };
    },
    // 关于：灯塔，顶上几笔红色的光缓慢扫过
    lighthouse: function (g) {
      const bands = [[1.15, 0.98, whiteMat], [0.98, 0.84, inkMat], [0.84, 0.72, whiteMat], [0.72, 0.62, inkMat]];
      bands.forEach((b, i) => g.add(mesh(new THREE.CylinderGeometry(b[1], b[0], 1.2, 10), b[2], 0, 0.6 + i * 1.2, 0)));
      g.add(mesh(new THREE.CylinderGeometry(0.95, 0.95, 0.16, 10), inkMat, 0, 4.88, 0));
      g.add(mesh(new THREE.IcosahedronGeometry(0.5, 1), new THREE.MeshBasicMaterial({ color: RED }), 0, 5.45, 0));
      g.add(mesh(new THREE.ConeGeometry(0.8, 0.9, 10), inkMat, 0, 6.4, 0));
      // 光束不用半透明锥体，而是几笔竖立的长笔触，转到侧面时自然变细
      const rays = new THREE.Group(), batch = new DabBatch(), p = new V3(), n = new V3(), d = new V3();
      [0, Math.PI].forEach((base) => {
        for (let i = 0; i < 4; i++) {
          const a = base + (i - 1.5) * 0.09, reach = 2.2 + i * 0.5;
          d.set(Math.cos(a), (i - 1.5) * 0.05, Math.sin(a)).normalize();
          n.set(-Math.sin(a), 0, Math.cos(a));
          p.copy(d).multiplyScalar(reach + 1.2);
          const color = i % 2 ? [1.0, 0.5, 0.16] : [0.96, 0.26, 0.06];
          batch.add(p, n, d, reach * 2, between(0.22, 0.4), 0, color[0], color[1], color[2]);
        }
      });
      rays.position.y = 5.45;
      rays.add(batch.build(dabFlatMaterial));
      g.add(rays);
      return function (dt, t, k) { rays.rotation.y += dt * (0.55 + k * 1.3); };
    }
  };

  const labelLayer = byId('labels');
  LANDMARKS.forEach((lm, index) => {
    const group = new THREE.Group();
    lm.update = builders[lm.kind](group);
    paintGroup(group);
    // 探索模式下，进入范围时在地面扩散的红色圆环
    lm.ring = new THREE.Mesh(new THREE.RingGeometry(3.0, 3.22, 56), new THREE.MeshBasicMaterial({ color: RED, transparent: true, opacity: 0, side: THREE.DoubleSide, depthWrite: false }));
    lm.ring.rotation.x = -Math.PI / 2; lm.ring.position.y = 0.16;
    lm.ring.raycast = function () {};
    group.add(lm.ring);
    group.scale.setScalar(LANDMARK_SCALE);
    placeOnPlanet(group, lm.dir, PLATEAU_HEIGHT);
    lm.group = group;
    lm.near = 0;                                     // 0~1，平滑后的"活跃程度"
    lm.anchor = lm.dir.clone().multiplyScalar(PLANET_RADIUS + PLATEAU_HEIGHT + 7.2 * LANDMARK_SCALE);
    lm.el = document.createElement('span');
    lm.el.textContent = `${pad2(index + 1)} ${lm.label}`;
    labelLayer.appendChild(lm.el);
  });
  const landmarkById = (id) => LANDMARKS.find((lm) => lm.id === id);

  /* ---------------- 纸页：每篇文章一张，均匀撒在星球上，探索模式里飞过即拾取 ---------------- */
  const pageGeometry = new THREE.BoxGeometry(0.95, 1.25, 0.07);
  const pages = POSTS.map((post, i) => {
    const y = 1 - (2 * (i + 0.5)) / POSTS.length, r = Math.sqrt(1 - y * y), phi = i * 2.399963 + 0.8;
    const dir = new V3(r * Math.cos(phi), y, r * Math.sin(phi)).normalize();
    // 落在地标碰撞圈里的纸页往外推，保证都拿得到
    for (let guard = 0; guard < 8; guard++) {
      const hit = LANDMARKS.find((lm) => angleBetween(dir, lm.dir) < 0.2);
      if (!hit) break;
      dir.add(dir.clone().sub(hit.dir).multiplyScalar(0.6)).normalize();
    }
    const holder = new THREE.Group(), sheet = mesh(pageGeometry, redMat, 0, 0, 0);
    holder.add(sheet);
    placeOnPlanet(holder, dir, EXPLORE_ALTITUDE);
    return { title: post[0], url: post[1], dir: dir, holder: holder, sheet: sheet, taken: false, pop: 0, phase: rand() * 6.28 };
  });

  /* ==================================================================
   *  4. 纸飞机（始终用星球本地坐标：位置方向 planeP + 机头朝向 planeH）
   * ================================================================== */
  const plane = new THREE.Group();
  (function buildPlane() {
    const nose = [0, 0, -1.25], left = [-0.95, 0.14, 0.85], right = [0.95, 0.14, 0.85], back = [0, 0.14, 0.85], keel = [0, -0.34, 0.7];
    const tris = [nose, left, back, nose, back, right, nose, back, keel];
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(tris.flat()), 3));
    geo.computeVertexNormals();
    // 纸做的东西保持平涂：在一片笔触里它是唯一干净的形状，视线自然落在它身上
    const body = new THREE.Mesh(geo, new THREE.MeshLambertMaterial({ color: RED, emissive: RED, emissiveIntensity: 0.4, side: THREE.DoubleSide, flatShading: true }));
    body.castShadow = true;
    plane.add(body);
    world.add(plane);
  })();
  const planeP = new V3(0, 1, 0), planeH = new V3(0, 0, -1), prevP = new V3(), prevH = new V3();
  const planeQuat = new THREE.Quaternion();
  let planeAltitude = 9, planeScale = 3, planeBank = 0, planeSpeed = 0;

  // 尾迹：飞机身后留下的红色小笔触（对象池，循环复用）
  const TRAIL_COUNT = 56, TRAIL_LIFE = 1.5;
  const trail = new THREE.InstancedMesh(dabGeometry, dabFlatMaterial, TRAIL_COUNT);
  trail.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(TRAIL_COUNT * 3), 3);
  trail.frustumCulled = false; trail.raycast = function () {};
  const trailDots = [];
  const ZERO_MATRIX = new THREE.Matrix4().makeScale(0, 0, 0);
  for (let i = 0; i < TRAIL_COUNT; i++) {
    const color = PAINT.red(rand);
    trail.setColorAt(i, new THREE.Color(color[0], color[1], color[2]));
    trail.setMatrixAt(i, ZERO_MATRIX);
    trailDots.push({ age: TRAIL_LIFE, p: new V3(), n: new V3(), d: new V3(), size: 1 });
  }
  world.add(trail);
  let trailCursor = 0, trailClock = 0;

  // 拾取纸页时迸出的红色碎片（对象池）
  const SPARK_COUNT = 42, SPARK_LIFE = 0.8, SPARKS_PER_PICK = 14;
  const sparkGeometry = new THREE.BoxGeometry(0.24, 0.24, 0.24), sparkMaterial = new THREE.MeshBasicMaterial({ color: RED }), sparks = [];
  for (let i = 0; i < SPARK_COUNT; i++) {
    const spark = new THREE.Mesh(sparkGeometry, sparkMaterial);
    spark.visible = false; spark.userData = { age: SPARK_LIFE, velocity: new V3() };
    world.add(spark); sparks.push(spark);
  }
  let sparkCursor = 0;
  function burst(dir) {
    for (let i = 0; i < SPARKS_PER_PICK; i++) {
      const spark = sparks[sparkCursor]; sparkCursor = (sparkCursor + 1) % SPARK_COUNT;
      spark.position.copy(dir).multiplyScalar(PLANET_RADIUS + EXPLORE_ALTITUDE);
      spark.userData.velocity.set(rand() - 0.5, rand() - 0.5, rand() - 0.5).normalize().multiplyScalar(5 + rand() * 5).addScaledVector(dir, 4);
      spark.userData.age = 0; spark.visible = true;
    }
  }

  /* ==================================================================
   *  章节：每一章 = 星球朝向 + 镜头机位 + 纸飞机的盘旋参数
   * ================================================================== */
  // 每一章对应页面里的一个 [data-ch] 章节，顺序以页面为准。data-ch 对得上地标的是近景：
  // 机位取那个座位的 shot，主体偏向展签的另一侧（side：1 右 / -1 左）；对不上的（开场、尾声）是远景
  const CHAPTERS = sections.map((section, index) => {
    const id = section.getAttribute('data-ch'), lm = landmarkById(id) || null;
    if (!lm) return { id: id, index: index, far: true, lm: null };
    const side = section.classList.contains('ch--r') ? -1 : 1;
    return Object.assign({ id: id, index: index, far: false, lm: lm, side: side }, lm.shot, { az: lm.shot.az * side });
  });

  const yawQuat = new THREE.Quaternion();
  let spin = 0;     // 远景章节里星球的自转角

  // 该章节下星球的朝向：地标章节把地标转到正上方并摆正；远景章节缓慢自转
  function chapterOrientation(chapter, out) {
    if (chapter.lm) return out.setFromAxisAngle(UP, chapter.yaw || 0).multiply(chapter.lm.inverse);
    return out.setFromAxisAngle(UP, spin + (chapter.id === 'outro' ? 2.3 : 0));
  }

  const WIDE_FOV = 42, NARROW_FOV = 46;                // 镜头的纵向视角（度）：窄屏略广一点
  const NARROW_TAN = Math.tan((NARROW_FOV / 2) * DEG);
  /* 窄屏取景。文字块贴着"可见区域"的底部排，画布却是按最大视口高度铺的：手机浏览器的工具栏一出来，
     可见区域矮一截，文字块跟着上移。主体如果按画布高度的固定比例摆，就会被文字压住。
     所以窄屏不用固定比例，而是每次按那块空地（measure 里量出的 frames）的实际位置和高度来算机位 */
  const NARROW_MIN_ROOM = 120;                         // 空地再矮也按这个高度取景：文字几乎占满一屏时，主体宁可被压住一部分，也不缩成一个点
  const NARROW_FAR_DIRECTION = new V3(0, 0.5, 5.7).normalize();   // 远景的机位方向：略微俯视
  const FAR_CLEAR_RADIUS = PLANET_RADIUS * 1.13;       // 远景里要完整露出来的范围：星球连同地表上的树和大半截地标
  const FAR_WIDTH_FILL = 1.02;                         // 上面那个范围的直径最多占屏宽的比例（略大于 1：星球本体刚好不碰屏幕边）
  const LANDMARK_HEADROOM = 2.2, LANDMARK_FOOTROOM = 0.4;   // 近景里地标头顶、脚下各多留的余量（世界尺寸）：头顶要容下绕飞的纸飞机
  const room = { top: 0, height: 0 };

  /**
   * 该章节在窄屏下留给主体的空地：上沿离画布顶的距离、高度（CSS 像素）。结果写进 out，避免每帧分配。
   * 画布和可见区域的上沿是对齐的，所以章节里量到的位置可以直接当画布上的位置用。
   */
  function narrowRoom(chapter, out) {
    const frame = frames[chapter.index];
    out.top = frame ? frame.top : 0;
    out.height = Math.max(NARROW_MIN_ROOM, frame ? frame.bottom - frame.top : bufferH * 0.5);
    return out;
  }

  // 该章节的机位。ox/oy 是把整个画面平移的比例（给文字卡片让位），用 setViewOffset 实现，不改变透视
  function chapterPose(chapter, out) {
    const narrow = viewport.narrow;
    if (chapter.far) {
      const hero = chapter.id === 'hero';
      out.look.set(0, 0, 0);
      if (narrow) {
        narrowRoom(chapter, room);
        // 星球在画面上的半径：不超过空地的高，也不超过屏宽。由半径反推镜头要退多远
        const radius = Math.min(room.height, viewport.w * FAR_WIDTH_FILL) / 2;
        const spread = (2 * radius * NARROW_TAN) / bufferH;          // 这个半径对应的视线张角的正切
        out.pos.copy(NARROW_FAR_DIRECTION).multiplyScalar(FAR_CLEAR_RADIUS * Math.sqrt(1 + 1 / (spread * spread)));
        out.ox = 0; out.oy = 0.5 - (room.top + room.height / 2) / bufferH;   // 球心放在空地正中
      } else { out.pos.set(0, PLANET_RADIUS * 0.55, PLANET_RADIUS * (hero ? 3.9 : 4.9)); out.ox = hero ? 0.2 : 0; out.oy = hero ? 0 : 0.17; }
      return out;
    }
    const az = chapter.az * DEG * (narrow ? 0.6 : 1), el = chapter.el * DEG;
    let dist = chapter.dist * (narrow ? 1.5 : 1);
    out.ox = narrow ? 0 : chapter.side * 0.19;
    out.oy = 0.02;
    if (narrow) {
      narrowRoom(chapter, room);
      // 地标从脚到顶（连同余量）要占的世界高度。空地放得下就用调好的距离，放不下把镜头往后拉
      const below = chapter.focus + LANDMARK_FOOTROOM, span = below + chapter.focus + LANDMARK_HEADROOM;
      const pixelsAtUnitDistance = bufferH / (2 * NARROW_TAN);       // 距离为 1 时，一个世界单位在画面上是多少像素
      dist = Math.max(dist, (span * pixelsAtUnitDistance) / room.height);
      // 地标的脚踩在空地的下沿，紧挨着展签
      out.oy = 0.5 - (room.top + room.height - (below * pixelsAtUnitDistance) / dist) / bufferH;
    }
    out.look.set(0, PLANET_RADIUS + PLATEAU_HEIGHT + chapter.focus, 0);
    out.pos.set(Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el)).multiplyScalar(dist).add(out.look);
    return out;
  }

  // 该章节里纸飞机盘旋的圆心、角半径、高度、大小、线速度
  function chapterFlight(chapter, out) {
    if (chapter.lm) { out.center = chapter.lm.dir; out.rho = 0.21; out.altitude = 4.8; out.scale = 1.3; out.speed = 6.5; }
    else { out.center = UP; out.rho = 1.05; out.altitude = 9; out.scale = viewport.narrow ? 4.4 : 3.4; out.speed = 13; }
    return out;
  }

  const makePose = () => ({ pos: new V3(), look: new V3(), ox: 0, oy: 0 });
  function mixPose(a, b, t, out) {
    out.pos.lerpVectors(a.pos, b.pos, t); out.look.lerpVectors(a.look, b.look, t);
    out.ox = lerp(a.ox, b.ox, t); out.oy = lerp(a.oy, b.oy, t);
    return out;
  }
  const gamePose = makePose();
  function fitGamePose() {
    // 竖屏的水平视野很窄，追尾镜头要退得更远才能把地标收进画面
    gamePose.pos.set(0, PLANET_RADIUS + (viewport.narrow ? 19 : 12.5), viewport.narrow ? 31 : 20);
    gamePose.look.set(0, PLANET_RADIUS + 1.5, -10);
  }

  /* ==================================================================
   *  探索模式：输入与 HUD
   * ================================================================== */
  const keys = new Set();
  const stick = { active: false, x0: 0, y0: 0, steer: 0, el: byId('stick') };
  const GAME_KEYS = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'KeyW', 'KeyA', 'KeyS', 'KeyD', 'Space', 'ShiftLeft', 'ShiftRight'];
  let exploring = false, exploreBlend = 0, speed = 0, turn = 0, moved = false;
  let activeLandmark = null, collected = 0, toastTimer = 0;
  const card = byId('card'), toast = byId('toast'), radar = byId('radar'), radarCtx = radar.getContext('2d');

  byId('hint').textContent = coarsePointer ? '按住屏幕飞行 · 左右拖动转向' : 'W A S D / 方向键飞行 · Shift 加速 · 按住鼠标拖动也行';

  function showCard(lm) {
    if (lm) {
      byId('cardK').textContent = `${pad2(LANDMARKS.indexOf(lm) + 1)} / ${lm.tag}`;
      byId('cardN').textContent = lm.name.replace(/([a-z])([A-Z])/g, '$1\u200B$2');   // 驼峰处插入零宽空格，长名字不会从单词中间断开
      byId('cardD').textContent = lm.desc;
      byId('cardA').textContent = `${lm.cta} ↗`;
      byId('cardA').href = lm.url;
    }
    card.classList.toggle('on', !!lm);
  }

  function showToast(kicker, text, url) {
    byId('toastK').textContent = kicker;
    byId('toastA').textContent = text;
    byId('toastA').href = url;
    toast.classList.add('on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove('on'), 5200);
  }

  function setExplore(on) {
    if (exploring === on) return;
    exploring = on;
    document.body.classList.toggle('explore', on);
    root.classList.toggle('lock', on);            // 探索时锁住页面滚动，退出后回到原来的章节
    keys.clear(); stick.active = false; stick.el.classList.remove('on');
    speed = 0; turn = 0;
    // 让触发按钮失焦：否则空格（加速键）会再次"点击"仍持有焦点的按钮
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    if (!on) {
      activeLandmark = null; showCard(null);
      toast.classList.remove('on');
      LANDMARKS.forEach((lm) => lm.el.classList.remove('on', 'act'));
    }
  }
  ['flyTop', 'flyOutro'].forEach((id) => byId(id).addEventListener('click', () => setExplore(true)));
  byId('flyExit').addEventListener('click', () => setExplore(false));

  window.addEventListener('keydown', (event) => {
    if (!exploring) return;
    if (event.code === 'Escape') { setExplore(false); return; }
    if (GAME_KEYS.indexOf(event.code) >= 0) { keys.add(event.code); event.preventDefault(); }
    // 焦点不在链接或按钮上时，Enter 打开当前地标
    const focused = document.activeElement ? document.activeElement.tagName : '';
    if (event.code === 'Enter' && activeLandmark && focused !== 'A' && focused !== 'BUTTON') byId('cardA').click();
  });
  window.addEventListener('keyup', (event) => keys.delete(event.code));
  window.addEventListener('blur', () => { keys.clear(); stick.active = false; stick.el.classList.remove('on'); });

  // 虚拟摇杆：按下的位置就是摇杆中心，按住即前进，左右偏移即转向
  canvas.addEventListener('pointerdown', (event) => {
    if (!exploring) return;
    stick.active = true; stick.x0 = event.clientX; stick.y0 = event.clientY; stick.steer = 0;
    stick.el.style.transform = `translate(${event.clientX}px, ${event.clientY}px)`;
    stick.el.firstElementChild.style.transform = 'translate(0px, 0px)';
    stick.el.classList.add('on');
    try { canvas.setPointerCapture(event.pointerId); } catch (error) { /* 指针已释放时忽略 */ }
  });
  canvas.addEventListener('pointermove', (event) => {
    if (!stick.active) return;
    const dx = clamp(event.clientX - stick.x0, -STICK_RANGE, STICK_RANGE), dy = clamp(event.clientY - stick.y0, -STICK_RANGE, STICK_RANGE);
    stick.steer = -dx / STICK_RANGE;
    stick.el.firstElementChild.style.transform = `translate(${dx * 0.6}px, ${dy * 0.6}px)`;
  });
  ['pointerup', 'pointercancel'].forEach((name) => canvas.addEventListener(name, () => { stick.active = false; stick.el.classList.remove('on'); }));

  /* ==================================================================
   *  5. 每帧
   * ================================================================== */
  const qA = new THREE.Quaternion(), qB = new THREE.Quaternion(), qNarrative = new THREE.Quaternion(), qFollow = new THREE.Quaternion(), qRoll = new THREE.Quaternion();
  const poseA = makePose(), poseB = makePose(), poseNarrative = makePose(), pose = makePose();
  const flightA = {}, flightB = {};
  const orbitCenter = new V3(0, 1, 0), orbitA = new V3(1, 0, 0), orbitB = new V3(), orbitTarget = new V3();
  const basis = new THREE.Matrix4(), right = new V3(), negH = new V3();
  const tmp = new V3(), tmp2 = new V3(), projected = new V3(), camOffset = new V3(), camRight = new V3(), hit = new V3();
  const raycaster = new THREE.Raycaster(), pointerNdc = new THREE.Vector2();
  let orbitPhase = 0, progress = scrollProgress(), last = performance.now(), time = 0, reveal = 0, snapFrames = debugShot ? 8 : 1;
  let perfFrames = 0, perfTime = 0, bufferW = 0, bufferH = 0, planeReady = false;

  function resize() {
    measure();
    const w = canvas.clientWidth || viewport.w, h = canvas.clientHeight || viewport.h;
    // 手机地址栏伸缩只改变一点高度，不值得重建缓冲；宽度变了或高度变化明显才重设
    if (w !== bufferW || Math.abs(h - bufferH) > 120) { bufferW = w; bufferH = h; renderer.setSize(w, h, false); }
    fitGamePose();
  }
  window.addEventListener('resize', resize);
  resize();

  // 叙事模式：纸飞机追着"绕圆心盘旋的目标点"飞。圆心随章节在地标之间移动
  function updateNarrativePlane(dt, flight) {
    // 盘旋平面的参考切向用平行移动维护，圆心怎么走都不会出现奇点
    orbitA.addScaledVector(orbitCenter, -orbitA.dot(orbitCenter)).normalize();
    orbitB.crossVectors(orbitCenter, orbitA);
    orbitPhase += (dt * flight.speed) / (Math.sin(flight.rho) * (PLANET_RADIUS + flight.altitude));
    orbitTarget.copy(orbitCenter).multiplyScalar(Math.cos(flight.rho))
      .addScaledVector(orbitA, Math.cos(orbitPhase) * Math.sin(flight.rho))
      .addScaledVector(orbitB, Math.sin(orbitPhase) * Math.sin(flight.rho));
    if (!planeReady) { planeP.copy(orbitTarget); planeH.copy(orbitB); planeReady = true; }
    // 沿大圆朝目标点转过去，角速度封顶：退出探索或跨章节跳转时是"飞"回去而不是瞬移
    const stepAngle = Math.min(angleBetween(planeP, orbitTarget) * damp(4.5, dt), MAX_CHASE_RATE * dt);
    tmp.copy(orbitTarget).addScaledVector(planeP, -planeP.dot(orbitTarget));
    if (stepAngle > 1e-6 && tmp.lengthSq() > 1e-10) planeP.multiplyScalar(Math.cos(stepAngle)).addScaledVector(tmp.normalize(), Math.sin(stepAngle)).normalize();
  }

  // 探索模式：在星球本地坐标里直接积分。前进 = planeP 朝 planeH 转；转向 = planeH 绕 planeP 转
  function updateExplorePlane(dt) {
    let throttle = 0, steer = 0;
    if (keys.has('KeyW') || keys.has('ArrowUp')) throttle = 1;
    if (keys.has('KeyS') || keys.has('ArrowDown')) throttle = -0.5;
    if (keys.has('KeyA') || keys.has('ArrowLeft')) steer += 1;
    if (keys.has('KeyD') || keys.has('ArrowRight')) steer -= 1;
    if (stick.active) { throttle = 1; if (Math.abs(stick.steer) > 0.1) steer = clamp(stick.steer * 1.3, -1, 1); }
    const boost = keys.has('ShiftLeft') || keys.has('ShiftRight') || keys.has('Space') ? BOOST_FACTOR : 1;
    speed += (throttle * CRUISE_SPEED * boost - speed) * Math.min(1, dt * 2.4);
    turn += (steer * TURN_RATE - turn) * Math.min(1, dt * 5);
    if (!moved && (throttle || steer)) { moved = true; document.body.classList.add('moved'); }

    // 转向：机头绕当前位置的法线旋转（左转为正）
    tmp.crossVectors(planeP, planeH);
    planeH.multiplyScalar(Math.cos(turn * dt)).addScaledVector(tmp, Math.sin(turn * dt)).normalize();
    // 前进：位置沿机头方向在球面上走过一个角度
    const step = (speed * dt) / (PLANET_RADIUS + EXPLORE_ALTITUDE);
    tmp.copy(planeP).multiplyScalar(Math.cos(step)).addScaledVector(planeH, Math.sin(step));
    // 撞到地标：这一步不走，并给一个反向速度弹开（转向保留，方便绕开）
    if (LANDMARKS.some((lm) => angleBetween(tmp, lm.dir) < BLOCK_ANGLE)) { speed = -Math.sign(speed || 1) * BOUNCE_SPEED; return boost > 1; }
    tmp2.copy(planeH).multiplyScalar(Math.cos(step)).addScaledVector(planeP, -Math.sin(step));
    planeP.copy(tmp).normalize();
    planeH.copy(tmp2);
    return boost > 1 && throttle > 0;
  }

  function updateLandmarks(dt, blend, focusLandmark, hovering) {
    let nearest = null, nearestAngle = NEAR_ANGLE;
    if (exploring) LANDMARKS.forEach((lm) => { const a = angleBetween(planeP, lm.dir); if (a < nearestAngle) { nearest = lm; nearestAngle = a; } });
    const showLabels = exploring && blend > 0.6;
    LANDMARKS.forEach((lm) => {
      const target = exploring ? (lm === nearest ? 1 : 0) : (lm === focusLandmark ? (hovering ? 1 : 0.3) : 0);
      lm.near += (target - lm.near) * Math.min(1, dt * 3);
      lm.update(dt, time, lm.near);
      const pulse = (time * 0.6) % 1;
      lm.ring.scale.setScalar(1 + pulse * 0.9);
      lm.ring.material.opacity = exploring ? lm.near * (1 - pulse) * 0.9 : 0;
      // 标签：只在探索模式显示，且只显示地平线以内的地标
      let visible = false;
      if (showLabels) {
        tmp.copy(lm.dir).applyQuaternion(world.quaternion);
        if (tmp.y > 0.42) {
          projected.copy(lm.anchor).applyQuaternion(world.quaternion).project(camera);
          if (projected.z < 1) {
            visible = true;
            const x = (projected.x * 0.5 + 0.5) * bufferW, y = (-projected.y * 0.5 + 0.5) * bufferH;
            lm.el.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px) translate(-50%, -100%)`;
          }
        }
      }
      lm.el.classList.toggle('on', visible);
      lm.el.classList.toggle('act', visible && lm === nearest);
    });
    if (exploring && nearest !== activeLandmark) { activeLandmark = nearest; showCard(nearest); }
  }

  function updatePages(dt) {
    pages.forEach((page) => {
      if (page.taken && page.pop >= 1) return;
      page.sheet.rotation.y += dt * (page.taken ? 14 : 1.6);
      page.sheet.position.y = Math.sin(time * 2 + page.phase) * 0.22;
      if (page.taken) {
        page.pop = Math.min(1, page.pop + dt * 2.2);
        page.holder.scale.setScalar(1 + page.pop * 1.4);
        page.sheet.position.y += page.pop * 3;
        if (page.pop >= 1) page.holder.visible = false;
        return;
      }
      if (!exploring || angleBetween(planeP, page.dir) >= PICK_ANGLE) return;
      page.taken = true; collected++;
      if (!reducedMotion) burst(page.dir);
      byId('countN').textContent = pad2(collected);
      showToast(collected === POSTS.length ? `${POSTS.length} 篇全部拾取 · 最后一篇` : `拾取文章 ${pad2(collected)}/${pad2(POSTS.length)}`, page.title, page.url);
    });
  }

  function updateTrail(dt) {
    trailClock += dt;
    if (planeSpeed > 3 && trailClock > 0.05 && !reducedMotion) {
      trailClock = 0;
      const dot = trailDots[trailCursor];
      // 一笔朝上、一笔侧立，交替着留：无论镜头从上方还是侧面看都有可见的笔触
      const flat = trailCursor % 2 === 0;
      trailCursor = (trailCursor + 1) % TRAIL_COUNT;
      dot.age = 0; dot.size = planeScale;
      dot.p.copy(planeP).multiplyScalar(PLANET_RADIUS + planeAltitude - 0.05 * planeScale).addScaledVector(planeH, -1.0 * planeScale);
      dot.d.copy(planeH);
      if (flat) dot.n.copy(planeP); else dot.n.crossVectors(planeP, planeH).normalize();
    }
    for (let i = 0; i < TRAIL_COUNT; i++) {
      const dot = trailDots[i];
      if (dot.age >= TRAIL_LIFE) continue;
      dot.age += dt;
      const life = Math.max(0, 1 - dot.age / TRAIL_LIFE), length = 1.2 * dot.size * life, width = 0.34 * dot.size * life;
      if (life <= 0) { trail.setMatrixAt(i, ZERO_MATRIX); continue; }
      const n = dot.n, d = dot.d, p = dot.p;
      basis.set(
        d.x * length, (n.y * d.z - n.z * d.y) * width, n.x, p.x,
        d.y * length, (n.z * d.x - n.x * d.z) * width, n.y, p.y,
        d.z * length, (n.x * d.y - n.y * d.x) * width, n.z, p.z,
        0, 0, 0, 1
      );
      trail.setMatrixAt(i, basis);
    }
    trail.instanceMatrix.needsUpdate = true;
    sparks.forEach((spark) => {
      if (!spark.visible) return;
      spark.userData.age += dt;
      const life = 1 - spark.userData.age / SPARK_LIFE;
      if (life <= 0) { spark.visible = false; return; }
      spark.position.addScaledVector(spark.userData.velocity, dt);
      spark.rotation.x += dt * 9; spark.rotation.y += dt * 7;
      spark.scale.setScalar(life);
    });
  }

  // 小地图：以玩家为圆心的等距方位投影，正上方 = 机头方向
  function drawRadar() {
    const size = radar.width, c = size / 2, radius = c - 6, ctx = radarCtx;
    ctx.clearRect(0, 0, size, size);
    ctx.fillStyle = 'rgba(242,242,238,0.92)'; ctx.strokeStyle = '#0D0D0F'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.arc(c, c, radius, 0, 6.2832); ctx.fill(); ctx.stroke();
    ctx.lineWidth = 1; ctx.strokeStyle = 'rgba(13,13,15,0.25)';
    ctx.beginPath(); ctx.arc(c, c, radius / 2, 0, 6.2832); ctx.stroke();
    const plot = (dir, draw) => {
      tmp.copy(dir).applyQuaternion(qFollow);
      const a = angleBetween(tmp, UP), len = Math.hypot(tmp.x, tmp.z) || 1, d = (a / Math.PI) * radius;
      draw(c + (tmp.x / len) * d, c + (tmp.z / len) * d);
    };
    ctx.fillStyle = '#D42F00';
    pages.forEach((page) => { if (!page.taken) plot(page.dir, (x, y) => { ctx.fillRect(x - 2.5, y - 2.5, 5, 5); }); });
    LANDMARKS.forEach((lm) => plot(lm.dir, (x, y) => {
      ctx.fillStyle = lm === activeLandmark ? '#D42F00' : '#0028C8';
      ctx.beginPath(); ctx.arc(x, y, 6.5, 0, 6.2832); ctx.fill();
    }));
    ctx.fillStyle = '#0D0D0F';
    ctx.beginPath(); ctx.moveTo(c, c - 11); ctx.lineTo(c + 7, c + 8); ctx.lineTo(c, c + 4); ctx.lineTo(c - 7, c + 8); ctx.closePath(); ctx.fill();
  }

  function frame(now) {
    requestAnimationFrame(frame);
    const rawDt = (now - last) / 1000, dt = Math.min(0.05, rawDt);
    last = now;
    if (document.hidden) return;
    time += dt;
    if (!reducedMotion) spin += dt * 0.1;

    /* ---- 滚动进度：原生滚动负责文字，3D 用阻尼后的进度跟随，手感更"重" ---- */
    const target = scrollProgress();
    if (snapFrames > 0 || reducedMotion) { progress = target; snapFrames--; } else progress += (target - progress) * damp(5.5, dt);
    updateStoryDom(progress);
    updatePointer(dt);
    textFx.update(dt, time, target, exploring ? 0 : pointer.strength);
    const index = Math.min(CHAPTERS.length - 2, Math.floor(progress)), local = clamp(progress - index, 0, 1);
    const eased = smooth(clamp((local - 0.08) / 0.84, 0, 1));    // 两头留一小段停顿，到站时画面是稳的
    const from = CHAPTERS[index], to = CHAPTERS[index + 1];

    chapterOrientation(from, qA); chapterOrientation(to, qB);
    qNarrative.slerpQuaternions(qA, qB, eased);
    mixPose(chapterPose(from, poseA), chapterPose(to, poseB), eased, poseNarrative);
    chapterFlight(from, flightA); chapterFlight(to, flightB);

    /* ---- 探索模式混合系数 ---- */
    exploreBlend += ((exploring ? 1 : 0) - exploreBlend) * damp(3.2, dt);
    if (Math.abs((exploring ? 1 : 0) - exploreBlend) < 0.002) exploreBlend = exploring ? 1 : 0;
    const blend = smooth(exploreBlend);

    /* ---- 纸飞机 ---- */
    prevP.copy(planeP); prevH.copy(planeH);
    let boosting = false;
    if (exploring) {
      boosting = updateExplorePlane(dt);
    } else {
      orbitCenter.copy(flightA.center).lerp(flightB.center, eased).normalize();
      updateNarrativePlane(dt, {
        rho: lerp(flightA.rho, flightB.rho, eased), altitude: lerp(flightA.altitude, flightB.altitude, eased), speed: lerp(flightA.speed, flightB.speed, eased)
      });
      // 机头朝向跟随实际位移方向
      tmp.subVectors(planeP, prevP);
      tmp.addScaledVector(planeP, -tmp.dot(planeP));
      if (tmp.lengthSq() > 1e-10) planeH.lerp(tmp.normalize(), damp(7, dt));
    }
    planeH.addScaledVector(planeP, -planeH.dot(planeP)).normalize();
    const narrativeAltitude = lerp(flightA.altitude, flightB.altitude, eased), narrativeScale = lerp(flightA.scale, flightB.scale, eased);
    planeAltitude = lerp(narrativeAltitude, EXPLORE_ALTITUDE, blend);
    planeScale = lerp(narrativeScale, EXPLORE_PLANE_SCALE, blend);
    if (dt > 0) {
      planeSpeed = (tmp.subVectors(planeP, prevP).length() * (PLANET_RADIUS + planeAltitude)) / dt;
      // 带符号的转向角速度（左转为正），用来算侧倾
      const turnRate = tmp.crossVectors(prevH, planeH).dot(planeP) / dt;
      planeBank += (clamp(turnRate * 0.42, -0.9, 0.9) - planeBank) * Math.min(1, dt * 4);
    }
    // 本地基：右 = 机头 × 法线，上 = 法线，后 = -机头
    right.crossVectors(planeH, planeP);
    negH.copy(planeH).negate();
    basis.makeBasis(right, planeP, negH);
    planeQuat.setFromRotationMatrix(basis);
    qFollow.copy(planeQuat).invert();              // 追尾视角：把飞机转到正上方、机头朝屏幕里
    plane.position.copy(planeP).multiplyScalar(PLANET_RADIUS + planeAltitude + Math.sin(time * 2.2) * 0.12 * planeScale);
    plane.quaternion.copy(planeQuat).multiply(qRoll.setFromAxisAngle(AXIS_Z, planeBank));
    plane.scale.setScalar(planeScale);

    /* ---- 星球朝向与镜头 ---- */
    world.quaternion.slerpQuaternions(qNarrative, qFollow, blend);
    mixPose(poseNarrative, gamePose, blend, pose);
    const parallax = reducedMotion ? 0 : 1 - blend;
    camOffset.subVectors(pose.pos, pose.look);
    camOffset.applyAxisAngle(UP, (Math.sin(time * 0.3) * 0.045 - pointer.sx * 0.07) * parallax);
    camRight.crossVectors(UP, camOffset).normalize();
    camOffset.applyAxisAngle(camRight, pointer.sy * 0.035 * parallax);
    camera.position.copy(pose.look).add(camOffset);
    camera.lookAt(pose.look);
    camera.fov += ((viewport.narrow ? NARROW_FOV : WIDE_FOV) + (boosting ? 8 : 0) - camera.fov) * Math.min(1, dt * 3);
    camera.setViewOffset(bufferW, bufferH, -pose.ox * bufferW, pose.oy * bufferH, bufferW, bufferH);
    camera.updateMatrixWorld();
    dabUniforms.uSunView.value.copy(sunDirection).transformDirection(camera.matrixWorldInverse);

    /* ---- 笔触扰动：纸飞机飞过的地面 + 光标扫过的地方 ---- */
    const ripple = dabUniforms.uRipple.value, radii = dabUniforms.uRippleRadius.value;
    tmp.copy(planeP).multiplyScalar(PLANET_RADIUS + 0.5).applyQuaternion(world.quaternion);
    ripple[0].set(tmp.x, tmp.y, tmp.z, reducedMotion ? 0 : 0.45 + Math.min(0.45, planeSpeed / 24));
    radii.x = 3.0 + planeScale * 1.2;
    let hovering = false, pointerStrength = 0;
    const focusIndex = Math.round(progress), focusLandmark = !exploring && Math.abs(progress - focusIndex) < 0.3 ? CHAPTERS[focusIndex].lm : null;
    if (pointer.strength > 0.01 && !exploring) {
      // 画布按最大视口高度铺满，可能比可见区域高，所以按画布自身尺寸归一化
      raycaster.setFromCamera(pointerNdc.set((pointer.x / bufferW) * 2 - 1, 1 - (pointer.y / bufferH) * 2), camera);
      const origin = raycaster.ray.origin, direction = raycaster.ray.direction;
      const hits = focusLandmark && !coarsePointer ? raycaster.intersectObject(focusLandmark.group, true) : [];
      let distance = 0;
      if (hits.length) {
        // 光标压在当前地标上：扰动中心就是命中点，地标动画同时加速
        hovering = true; hit.copy(hits[0].point); distance = hits[0].distance;
      } else {
        // 否则与星球求交；打不到球面时取射线离球心最近的那一点 ——
        // 光标划出星球边缘时扰动中心连续地滑出去，星球上的扰动是渐渐退掉的，不会跳变
        const shell = PLANET_RADIUS + 0.6, half = origin.dot(direction), closestSq = origin.lengthSq() - half * half;
        distance = closestSq < shell * shell ? -half - Math.sqrt(shell * shell - closestSq) : -half;
        hit.copy(direction).multiplyScalar(distance).add(origin);
      }
      pointerStrength = pointer.strength;
      radii.y = clamp(distance * RIPPLE_REACH, RIPPLE_MIN, RIPPLE_MAX);
      dabUniforms.uTwistAxis.value.copy(direction);
    }
    if (debugShot.slice(-1) === 'r') { hit.set(0, PLANET_RADIUS, 3); pointerStrength = 1; radii.y = 9; }   // 调试：强制在星球顶部制造一处扰动
    dabUniforms.uTime.value = time;
    dabUniforms.uTwist.value = 0.7 + Math.sin(time * 0.9) * 0.2;
    ripple[1].set(hit.x, hit.y, hit.z, pointerStrength);

    /* ---- 开场：一笔一笔画出来 ---- */
    reveal = Math.min(1, reveal + dt / REVEAL_SECONDS);
    dabUniforms.uReveal.value = debugShot === 'reveal' ? 0.5 : ((reducedMotion || debugShot) ? 1 : reveal);

    updateLandmarks(dt, blend, focusLandmark, hovering);
    updatePages(dt);
    updateTrail(dt);
    moonPivot.rotation.z += dt * 0.25;
    clouds.forEach((cloud) => {
      cloud.pivot.rotation.y = Math.sin(time * cloud.rate + cloud.phase) * 0.07;
      // 云离镜头太近时缩小：否则几笔巨大的笔触会糊住整个画面
      tmp.copy(cloud.body.position).applyAxisAngle(UP, cloud.pivot.rotation.y).applyQuaternion(world.quaternion);
      const closeness = clamp((tmp.distanceTo(camera.position) - CLOUD_HIDE_DISTANCE) / CLOUD_FADE_RANGE, 0, 1);
      cloud.body.scale.setScalar(Math.max(0.001, smooth(closeness)));
    });
    if (blend > 0.5) drawRadar();
    renderer.render(scene, camera);
    if (debugShot) root.dataset.stats = `dabs=${dabTotal} calls=${renderer.info.render.calls} triangles=${renderer.info.render.triangles} programs=${renderer.info.programs.length} msaa=${multisampled}`;

    /* ---- 自适应分辨率：持续掉帧就降一档像素比 ---- */
    if (!debugShot && rawDt < 0.25) {
      perfFrames++; perfTime += rawDt;
      if (perfFrames >= 90) {
        if (perfTime / perfFrames > SLOW_FRAME_SECONDS && pixelRatio > MIN_PIXEL_RATIO) {
          pixelRatio = Math.max(MIN_PIXEL_RATIO, pixelRatio - 0.25);
          renderer.setPixelRatio(pixelRatio);        // 内部会按新像素比重设缓冲尺寸，不改 CSS 尺寸
        }
        perfFrames = 0; perfTime = 0;
      }
    }
  }

  /* ---------------- 调试入口（截图自检用） ---------------- */
  if (debugShot) {
    // 截图时关掉所有 CSS 动画，画面直接是终态
    window.__world = { renderer: renderer, scene: scene };
    const still = document.createElement('style');
    still.textContent = '*,*::before,*::after{animation:none!important;transition:none!important}';
    document.head.appendChild(still);
    if (debugShot.slice(-1) === 't') { pointer.x = viewport.w * 0.2; pointer.y = viewport.h * 0.5; pointer.seen = true; }   // 调试：光标停在左侧文字上
    const chapterProgress = parseFloat(debugShot);
    if (!isNaN(chapterProgress)) {
      // 只保留目标章节，文档只有一屏高，等价于"滚动到该章节"
      forcedProgress = clamp(chapterProgress, 0, sections.length - 1);
      sections.forEach((el, i) => { if (i !== Math.round(forcedProgress)) el.style.display = 'none'; });
      progress = forcedProgress;
    }
    if (debugShot === 'explore' || debugShot === 'near') {
      setExplore(true); exploreBlend = 1; planeReady = true;
      const lm = LANDMARKS[0];
      // near：停在第一个地标前方不远处，机头正对它
      const away = debugShot === 'near' ? 0.19 : 0.5;
      planeP.copy(lm.dir).multiplyScalar(Math.cos(away)).addScaledVector(UP, Math.sin(away) * 1.2).normalize();
      planeH.subVectors(lm.dir, planeP);
    }
  }
  requestAnimationFrame(frame);
})();
