'use strict';
/* 画面。写真を撮る/選ぶ → 四隅を自動で選ぶ(指でも直せる) → 補正 → 2枚目で反射を補う → 保存。
   写真は端末の外へ送らない。 */
(() => {
  const MAX_SIDE = 3000; // スマホのメモリ不足を避けるため、大きすぎる写真は縮める
  const BEYOND = 0.12;   // 点を写真の外へ出せる量(横幅に対する割合)。白板の角が写っていない写真のため
  const GRAB = 32;       // 点をつかめる距離(画面のpx)。指で触れる大きさ
  const $ = id => document.getElementById(id);
  const view = $('view'), ctx = view.getContext('2d');
  const inputs = [$('camera'), $('album')];
  // 講義中は席を立てない。反射は横長の帯なので、スマホの高さを変えるとずれやすい
  const HINT = '座ったまま、スマホの高さを変えて(頭の上や机の近く)もう1枚撮り、「2枚目で補う」を押してください';

  let photo = null;     // { canvas, data, name }
  let result = null;    // { views: [{ name, canvas, blob, text }], suffix }
  let first = null;     // 2枚目の四隅を直している間だけ、1枚目の { photo, points, result }
  let shown = 0;        // 表示中の views の番号
  let points = [];      // 写真の座標。4点そろったら 左上, 右上, 右下, 左下。写真の外に出ることもある
  let room = null;      // 写真の外に出た点も見えるように、まわりに空けた幅(写真のpx)
  let dragging = -1, showingResult = false, busy = true;

  const say = text => { $('status').textContent = text; };

  function refresh() {
    inputs.forEach(i => { i.disabled = busy; });
    $('auto').disabled = busy || !photo;
    $('manual').disabled = busy || !points.length;
    $('run').disabled = busy || points.length !== 4;
    $('run').textContent = first ? '重ねる' : '補正する';
    $('second').disabled = busy || !result || !!first;
    $('toggle').disabled = busy || !(result || first);
    $('toggle').textContent = first ? '1枚目に戻る' : showingResult ? (result.views[shown + 1] || { name: '元の写真' }).name
      : result ? result.views[0].name : '補正後';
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
    if (first) { await combine(c); return; }
    const out = Board.correct(photo.data, c), glare = Fill.glareShare(photo.data, c);
    show([await viewOf('補正後', out, (glare < 0.005 ? '補正しました。目立つ反射はありません'
      : `補正しました。反射が約${percent(glare)}あります。${HINT}`) + (c.some(beyond) ? '。灰色は、写真に写っていない所です' : ''))], '補正');
  }

  const beyond = p => p.x < -1 || p.y < -1 || p.x > photo.canvas.width || p.y > photo.canvas.height;

  const percent = v => (v * 100).toFixed(v < 0.1 ? 1 : 0) + '%';

  /** 共有画面はボタンを押した直後しか開けないので、保存用のデータを先に作っておく。 */
  async function viewOf(name, image, text) {
    const canvas = canvasOf(image.width, image.height);
    canvas.getContext('2d').putImageData(image, 0, 0);
    const blob = await new Promise(r => canvas.toBlob(r, 'image/png'));
    if (!blob) throw new Error('画像を作れませんでした');
    return { name, canvas, blob, text };
  }

  function show(views, suffix) {
    result = { views, suffix };
    shown = 0;
    showingResult = true;
    say(views[0].text);
  }

  /** 2枚目を読み込み、四隅を探して1枚目に重ねる。四隅が見つからなくても、書かれた文字から位置を探す。
   *  それでも合わなければ、2枚目の四隅を手で直してもらう。 */
  async function addSecond(file) {
    const keep = { photo, points, result };
    await load(file); // 開けない写真なら、ここで止まって1枚目のまま残る
    first = keep;
    detect();
    await combine(points.length === 4 ? points : null);
  }

  async function combine(corners) {
    const r = Fill.combine(first.photo.data, Board.sortCorners(first.points), photo.data, corners);
    if (!r) {
      showingResult = false;
      say(`2枚の位置が合いません。1枚目と同じ範囲になるように四隅を${points.length ? '直して' : 'タップして'}「重ねる」を押すか、撮り直してください`);
      return;
    }
    // 保存するのはふつう完成版なので、色のない画像を先に見せる。残った反射は、文と「色分け」で知らせる
    const gray = r.missing > 0.001 ? '灰色=2枚とも写っていない所' : '';
    const plain = r.glare < 0.005 ? '1枚目に目立つ反射はありません'
      : `反射${percent(r.glare)}のうち、${percent(r.done / r.glare)}を補えました(残り${percent(r.left)})。場所は「色分け」で確かめられます`;
    const views = [await viewOf('色なし', r.filled, plain + (gray && `。${gray}`)),
      await viewOf('色分け', r.marked, `確認用の画像です。緑=補えた所、オレンジの斜線=残った反射${gray && `、${gray}`}`)];
    ({ photo, points } = first);
    first = null;
    show(views, '補完');
  }

  function backToFirst() {
    ({ photo, points, result } = first);
    first = null;
    shown = 0;
    showingResult = true;
    say(result.views[0].text);
  }

  async function save() {
    const { blob } = result.views[shown], name = `${photo.name}_${result.suffix}.png`, file = new File([blob], name, { type: 'image/png' });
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
    const a = document.createElement('a'), url = URL.createObjectURL(blob);
    a.href = url;
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    say(name + ' をダウンロードしました');
  }

  // ---- 表示 ----

  function layout(canvas) {
    const w = view.clientWidth, h = view.clientHeight, pad = showingResult ? 0 : 12;
    if (dragging < 0 || !room) room = roomFor(canvas); // 動かしている間に広さが変わると、点が指からずれる
    const r = showingResult ? { l: 0, t: 0, r: 0, b: 0 } : room, cw = canvas.width + r.l + r.r, ch = canvas.height + r.t + r.b;
    const s = Math.min((w - pad * 2) / cw, (h - pad * 2) / ch);
    return { s, x: (w - cw * s) / 2 + r.l * s, y: (h - ch * s) / 2 + r.t * s };
  }

  function roomFor({ width, height }) {
    const most = v => Math.max(0, ...points.map(v));
    return { l: most(p => -p.x), t: most(p => -p.y), r: most(p => p.x - width), b: most(p => p.y - height) };
  }

  function draw() {
    const w = view.clientWidth, h = view.clientHeight, d = window.devicePixelRatio || 1;
    if (view.width !== Math.round(w * d) || view.height !== Math.round(h * d)) {
      view.width = Math.round(w * d);
      view.height = Math.round(h * d);
    }
    ctx.setTransform(d, 0, 0, d, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const image = showingResult ? result.views[shown].canvas : photo && photo.canvas;
    if (!image) return;
    const l = layout(image);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(image, l.x, l.y, image.width * l.s, image.height * l.s);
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

  function clamp(p) {
    const { width, height } = photo.canvas, m = BEYOND * width;
    return { x: Math.max(-m, Math.min(width - 1 + m, p.x)), y: Math.max(-m, Math.min(height - 1 + m, p.y)) };
  }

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
      if (file) work('写真を読み込み、四隅を探しています…', async () => { await load(file); first = null; detect(); });
    });
  }
  $('second').addEventListener('change', () => {
    const input = $('second'), file = input.files[0];
    input.value = '';
    if (file) work('2枚目を読み込み、1枚目に重ねています…(数秒かかります)', () => addSecond(file));
  });
  $('auto').addEventListener('click', () => work('四隅を探しています…', detect));
  $('manual').addEventListener('click', () => { setPoints([]); showingResult = false; say(guide()); refresh(); });
  $('run').addEventListener('click', () => work(first ? '重ねています…(数秒かかります)' : '補正中…', correct));
  $('toggle').addEventListener('click', () => {
    if (first) {
      backToFirst();
    } else {
      if (!showingResult) { showingResult = true; shown = 0; }
      else if (shown + 1 < result.views.length) shown++;
      else { showingResult = false; shown = 0; }
      say(showingResult ? result.views[shown].text : guide());
    }
    refresh();
  });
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
