'use strict';
/* 画面。写真を撮る/選ぶ → 四隅を自動で選ぶ(指でも直せる) → 補正 → 保存。写真は端末の外へ送らない。 */
(() => {
  const MAX_SIDE = 3000; // スマホのメモリ不足を避けるため、大きすぎる写真は縮める
  const GRAB = 32;       // 点をつかめる距離(画面のpx)。指で触れる大きさ
  const $ = id => document.getElementById(id);
  const view = $('view'), ctx = view.getContext('2d');
  const inputs = [$('camera'), $('album')];

  let photo = null;     // { canvas, data, name }
  let result = null;    // { canvas, blob }
  let points = [];      // 写真の座標。4点そろったら 左上, 右上, 右下, 左下
  let dragging = -1, showingResult = false, busy = true;

  const say = text => { $('status').textContent = text; };

  function refresh() {
    inputs.forEach(i => { i.disabled = busy; });
    $('auto').disabled = busy || !photo;
    $('manual').disabled = busy || !points.length;
    $('run').disabled = busy || points.length !== 4;
    $('toggle').disabled = busy || !result;
    $('toggle').textContent = showingResult ? '元の写真' : '補正後';
    $('save').disabled = busy || !result;
    draw();
  }

  function guide() {
    if (points.length < 4) return `白板の四隅をタップしてください(${points.length} / 4)。順番は自由です`;
    if (!Board.isUsable(Board.sortCorners(points))) return '四角形になっていません。点を動かして直してください';
    return '点は指で動かせます。よければ「補正する」を押してください';
  }

  /** 重い処理の前に、画面の表示を先に更新する。 */
  async function work(message, task) {
    busy = true;
    say(message);
    refresh();
    await new Promise(r => setTimeout(r, 50));
    try {
      await task();
    } catch (e) {
      console.error(e);
      say('失敗しました: ' + (e && e.message || e));
    } finally {
      busy = false;
      refresh();
    }
  }

  function canvasOf(width, height) {
    const c = document.createElement('canvas');
    c.width = width;
    c.height = height;
    return c;
  }

  async function load(file) {
    const url = URL.createObjectURL(file), img = new Image();
    try {
      img.src = url;
      await img.decode().catch(() => { throw new Error('この写真は開けません'); });
      const s = Math.min(1, MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
      const canvas = canvasOf(Math.round(img.naturalWidth * s), Math.round(img.naturalHeight * s));
      const c = canvas.getContext('2d', { willReadFrequently: true });
      c.drawImage(img, 0, 0, canvas.width, canvas.height);
      photo = { canvas, data: c.getImageData(0, 0, canvas.width, canvas.height), name: file.name.replace(/\.[^.]*$/, '') };
    } finally {
      URL.revokeObjectURL(url);
    }
    setPoints([]);
    showingResult = false;
  }

  function setPoints(p) {
    points = p;
    result = null; // 四隅が変わったら、前の補正結果は古い
  }

  function detect() {
    const c = Detector.detect(photo.data);
    const ok = c && Board.isUsable(Board.sortCorners(c));
    setPoints(ok ? Board.sortCorners(c) : []);
    showingResult = false;
    say(ok ? '四隅を自動で選びました。ずれていたら点を指で動かし、「補正する」を押してください'
      : '四隅を見つけられませんでした。白板の四隅をタップしてください');
  }

  async function correct() {
    const c = Board.sortCorners(points);
    if (!Board.isUsable(c)) { say(guide()); return; }
    const out = Board.correct(photo.data, c), canvas = canvasOf(out.width, out.height);
    canvas.getContext('2d').putImageData(out, 0, 0);
    // 共有画面はボタンを押した直後しか開けないので、保存用のデータを先に作っておく
    const blob = await new Promise(r => canvas.toBlob(r, 'image/png'));
    if (!blob) throw new Error('画像を作れませんでした');
    result = { canvas, blob };
    showingResult = true;
    say(`補正後(${out.width}×${out.height})。反射で完全に消えた文字は戻りません`);
  }

  async function save() {
    const name = photo.name + '_補正.png', file = new File([result.blob], name, { type: 'image/png' });
    const touch = matchMedia('(pointer: coarse)').matches;
    if (touch && navigator.canShare && navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({ files: [file] });
        say('共有画面を閉じました');
      } catch (e) {
        say(e.name === 'AbortError' ? '保存をやめました' : '保存できませんでした: ' + e.message);
      }
      return;
    }
    const a = document.createElement('a'), url = URL.createObjectURL(result.blob);
    a.href = url;
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    say(name + ' をダウンロードしました');
  }

  // ---- 表示 ----

  function layout(canvas) {
    const w = view.clientWidth, h = view.clientHeight, pad = showingResult ? 0 : 12;
    const s = Math.min((w - pad * 2) / canvas.width, (h - pad * 2) / canvas.height);
    return { s, x: (w - canvas.width * s) / 2, y: (h - canvas.height * s) / 2 };
  }

  function draw() {
    const w = view.clientWidth, h = view.clientHeight, d = window.devicePixelRatio || 1;
    if (view.width !== Math.round(w * d) || view.height !== Math.round(h * d)) {
      view.width = Math.round(w * d);
      view.height = Math.round(h * d);
    }
    ctx.setTransform(d, 0, 0, d, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const shown = showingResult ? result.canvas : photo && photo.canvas;
    if (!shown) return;
    const l = layout(shown);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(shown, l.x, l.y, shown.width * l.s, shown.height * l.s);
    if (showingResult) return;
    const scr = points.map(p => ({ x: l.x + p.x * l.s, y: l.y + p.y * l.s }));
    outline(scr);
    scr.forEach(p => ring(p, 9));
    if (dragging >= 0) loupe(points[dragging], scr[dragging], w);
  }

  function twoTone(path) {
    for (const [color, width] of [['#000', 5], ['#ffe000', 2.5]]) {
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.beginPath();
      path();
      ctx.stroke();
    }
  }

  function outline(p) {
    if (p.length < 2) return;
    twoTone(() => {
      p.forEach((q, i) => i ? ctx.lineTo(q.x, q.y) : ctx.moveTo(q.x, q.y));
      if (p.length === 4) ctx.closePath();
    });
  }

  const ring = (p, r) => twoTone(() => ctx.arc(p.x, p.y, r, 0, Math.PI * 2));

  /** 指で隠れる場所を、上の隅に拡大して見せる。 */
  function loupe(p, at, w) {
    const r = 60, zoom = 1.2, cx = at.x < w / 2 ? w - r - 8 : r + 8, cy = r + 8;
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fillStyle = '#3a3a3c';
    ctx.fill();
    ctx.clip();
    ctx.drawImage(photo.canvas, cx - p.x * zoom, cy - p.y * zoom, photo.canvas.width * zoom, photo.canvas.height * zoom);
    ctx.restore();
    ring({ x: cx, y: cy }, r);
    twoTone(() => { ctx.moveTo(cx - 12, cy); ctx.lineTo(cx + 12, cy); ctx.moveTo(cx, cy - 12); ctx.lineTo(cx, cy + 12); });
  }

  // ---- 指・マウス ----

  function toPhoto(e) {
    const b = view.getBoundingClientRect(), l = layout(photo.canvas);
    return { x: (e.clientX - b.left - l.x) / l.s, y: (e.clientY - b.top - l.y) / l.s, s: l.s };
  }

  const clamp = p => ({
    x: Math.max(0, Math.min(photo.canvas.width - 1, p.x)),
    y: Math.max(0, Math.min(photo.canvas.height - 1, p.y)),
  });

  view.addEventListener('pointerdown', e => {
    if (busy || !photo || showingResult || dragging >= 0 || e.button !== 0) return;
    const p = toPhoto(e), d = points.map(q => Math.hypot(q.x - p.x, q.y - p.y) * p.s);
    const near = d.indexOf(Math.min(...d));
    if (near >= 0 && d[near] <= GRAB) {
      dragging = near;
    } else if (points.length < 4) {
      const added = clamp(p);
      setPoints([...points, added]);
      if (points.length === 4) points = Board.sortCorners(points);
      dragging = points.indexOf(added);
    } else {
      return;
    }
    view.setPointerCapture(e.pointerId);
    say(guide());
    refresh();
  });
  view.addEventListener('pointermove', e => {
    if (dragging < 0) return;
    const moved = [...points];
    moved[dragging] = clamp(toPhoto(e));
    setPoints(moved);
    refresh();
  });
  const release = () => {
    if (dragging < 0) return;
    dragging = -1;
    if (points.length === 4) points = Board.sortCorners(points);
    say(guide());
    refresh();
  };
  view.addEventListener('pointerup', release);
  view.addEventListener('pointercancel', release);

  // ---- ボタン ----

  for (const input of inputs) {
    input.addEventListener('change', () => {
      const file = input.files[0];
      input.value = ''; // 同じ写真をもう一度選べるように
      if (file) work('写真を読み込み、四隅を探しています…', async () => { await load(file); detect(); });
    });
  }
  $('auto').addEventListener('click', () => work('四隅を探しています…', detect));
  $('manual').addEventListener('click', () => { setPoints([]); showingResult = false; say(guide()); refresh(); });
  $('run').addEventListener('click', () => work('補正中…', correct));
  $('toggle').addEventListener('click', () => { showingResult = !showingResult; say(showingResult ? '補正後の画像です' : guide()); refresh(); });
  $('save').addEventListener('click', save);
  new ResizeObserver(draw).observe(view);

  // ---- OpenCV の準備 ----

  async function start() {
    if (typeof cv === 'undefined') throw new Error('lib/opencv.js がありません');
    if (typeof cv.then === 'function') {
      // cv 自身が then を持つので、await cv と書くと永久に終わらない。then を外してから渡す
      await new Promise(r => cv.then(m => { delete m.then; window.cv = m; r(); }));
    } else if (!cv.Mat) {
      await new Promise(r => { cv.onRuntimeInitialized = r; });
    }
    busy = false;
    say('写真を撮るか、選んでください。写真は外部に送られません');
    refresh();
  }
  start().catch(e => say('準備に失敗しました: ' + e.message));
})();
