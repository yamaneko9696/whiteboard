'use strict';
/* 画像処理。Java版 BoardProcessor.java を移したもの。色の順番だけ違う(Java は BGR、こちらは RGB)。 */
const Board = (() => {
  const USUAL_F = 1.3;       // 焦点距離のふつうの値(写真の長い辺を 1 とする)。iPhone の 1〜2.5倍の間
  const PULL = 3e-5;         // ふつうの値へ寄せる強さ
  const EMPTY = 205;         // 写真に写っていない所を塗る灰色
  const OUTPUT_WIDTH = 2000; // 文字を消すカーネル(13px)などの値が、この幅を前提にしている

  const clip01 = v => Math.max(0, Math.min(1, v));
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const luma = (r, g, b) => 0.299 * r + 0.587 * g + 0.114 * b;
  const auto = () => new cv.Size(0, 0);

  /**
   * 白板の本当の縦横比(横 / 縦)。写真の辺の長さの比だと、斜めから撮った板は幅がつぶれてしまう。
   * 向かい合う辺の縮み方から、カメラの焦点距離と板の傾きを求めて計算する(Zhang & He, 2007)。
   * レンズの中心が写真の中心にあることが前提なので、大きく切り抜いた写真では少しずれる。
   */
  function aspect(c, width, height) {
    const sides = Math.max(dist(c[0], c[1]), dist(c[3], c[2])) / Math.max(dist(c[0], c[3]), dist(c[1], c[2]));
    const s = Math.max(width, height), v = c.map(p => [(p.x - width / 2) / s, (p.y - height / 2) / s, 1]);
    const [lt, rt, rb, lb] = v; // 写真の中心を原点、長い辺を 1 とした座標
    const across = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    const diagonal = across(lt, rb);
    const kx = dot(diagonal, lb) / dot(across(rt, rb), lb), ky = dot(diagonal, rt) / dot(across(lb, rb), rt);
    const nx = rt.map((q, i) => kx * q - lt[i]), ny = lb.map((q, i) => ky * q - lt[i]); // 板の横と縦の向き
    // 2つの向きが直角になるように、焦点距離 f を決める。ただし、板が横だけ、縦だけに傾いた写真では、
    // 角の少しのずれで f が大きく変わる。そこで、よくある f に少し寄せておく(手がかりが強いほど、寄せ方は弱くなる)
    const a = nx[0] * ny[0] + nx[1] * ny[1], b = nx[2] * ny[2], usual = 1 / (USUAL_F * USUAL_F);
    const g = (usual * PULL - a * b) / (PULL + a * a); // 1 / f^2
    const f = Math.max(0.5, Math.min(4, g > 0 ? 1 / Math.sqrt(g) : 4));
    const length = n => Math.hypot(n[0] / f, n[1] / f, n[2]);
    const ratio = length(nx) / length(ny);
    if (!Number.isFinite(ratio)) return sides;
    return Math.max(sides / 3, Math.min(sides * 3, ratio)); // 点の選びまちがいで、極端な形にならないように
  }

  /** 正面向きにした画像の大きさ。四隅は 左上, 右上, 右下, 左下、width と height は写真の大きさ。 */
  function outputSize(c, width, height) {
    return { width: OUTPUT_WIDTH, height: Math.max(100, Math.min(4000, Math.round(OUTPUT_WIDTH / aspect(c, width, height)))) };
  }

  /** 射影変換で正面向きにする。四隅が写真の外にあるときは、写真の端の色で埋めておく(inside で見分ける)。 */
  function rectify(im, c, size) {
    return warp(im, c, size, cv.INTER_CUBIC, cv.BORDER_REPLICATE);
  }

  /** 正面向きの画像の各点が、写真に写っているか(1 / 0)。 */
  function inside(width, height, c, size) {
    const m = new cv.Mat(height, width, cv.CV_8U, new cv.Scalar(0)), e = 2;
    const core = m.roi(new cv.Rect(e, e, width - 2 * e, height - 2 * e)); // 端の数pxは色がにじむので使わない
    core.setTo(new cv.Scalar(1));
    const out = warp(m, c, size, cv.INTER_NEAREST, cv.BORDER_CONSTANT);
    try { return new Uint8Array(out.data); } finally { core.delete(); m.delete(); out.delete(); }
  }

  function warp(im, c, size, how, border) {
    const m = perspective(c, frame(size)), out = new cv.Mat();
    cv.warpPerspective(im, out, m, new cv.Size(size.width, size.height), how, border, new cv.Scalar());
    m.delete();
    return out;
  }

  const frame = ({ width: w, height: h }) => [{ x: 0, y: 0 }, { x: w - 1, y: 0 }, { x: w - 1, y: h - 1 }, { x: 0, y: h - 1 }];

  /** 4点 from を 4点 to へ移す射影変換。 */
  function perspective(from, to) {
    const [p, q] = [from, to].map(c => cv.matFromArray(4, 1, cv.CV_32FC2, c.flatMap(v => [v.x, v.y])));
    try { return cv.getPerspectiveTransform(p, q); } finally { p.delete(); q.delete(); }
  }

  /** 正面向きの画像の座標から、写真の座標へ戻す変換(9個の数)。 */
  function toPhoto(c, size) {
    const m = perspective(frame(size), c);
    try { return Array.from(m.data64F); } finally { m.delete(); }
  }

  /** 細い線(文字)を消して、背景の明るさだけを推定する。 */
  function background(im) {
    const k = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(13, 13)), out = new cv.Mat();
    cv.morphologyEx(im, out, cv.MORPH_CLOSE, k);
    cv.GaussianBlur(out, out, auto(), 2);
    k.delete();
    return out;
  }

  /** 白黒にした画像を gray に入れ、その背景の明るさを返す。 */
  function backgroundOf(rgb, gray) {
    cv.cvtColor(rgb, gray, cv.COLOR_RGB2GRAY);
    return background(gray);
  }

  /** 色味(各色と明るさの差)。写真のざらつきを拾わないように少しぼかす。 */
  function tint(s, b, rows, cols) {
    const m = new cv.Mat(rows, cols, cv.CV_32FC3), d = m.data32F;
    for (let i = 0; i < d.length; i += 3) {
      const r0 = clip01(s[i] / Math.max(b[i], 1));
      const g0 = clip01(s[i + 1] / Math.max(b[i + 1], 1));
      const b0 = clip01(s[i + 2] / Math.max(b[i + 2], 1));
      const y = luma(r0, g0, b0);
      d[i] = r0 - y; d[i + 1] = g0 - y; d[i + 2] = b0 - y;
    }
    cv.GaussianBlur(m, m, auto(), 1.5);
    const out = new Float32Array(m.data32F); // OpenCV のメモリは後で動くことがあるので写しておく
    m.delete();
    return out;
  }

  /** flatten と同じ結果を、mask が 0 でない所だけ計算する。画像を小さく分け、要る所だけ処理して時間を減らす。 */
  function flattenWhere(im, mask) {
    const w = im.cols, h = im.rows, tile = 250, edge = 32; // edge は、背景を求めるときに周りを見る広さ
    const out = new ImageData(w, h);
    for (let y0 = 0; y0 < h; y0 += tile) for (let x0 = 0; x0 < w; x0 += tile) {
      const x1 = Math.min(w, x0 + tile), y1 = Math.min(h, y0 + tile);
      let used = false;
      for (let y = y0; y < y1 && !used; y++) for (let x = x0; x < x1; x++) if (mask[y * w + x]) { used = true; break; }
      if (!used) continue;
      const l = Math.max(0, x0 - edge), t = Math.max(0, y0 - edge), r = Math.min(w, x1 + edge), b = Math.min(h, y1 + edge);
      const view = im.roi(new cv.Rect(l, t, r - l, b - t)), part = view.clone(); // roi のままだと、行が続いていない
      const done = flatten(part);
      view.delete(); part.delete();
      for (let y = y0; y < y1; y++) {
        const from = ((y - t) * (r - l) + x0 - l) * 4;
        out.data.set(done.data.subarray(from, from + (x1 - x0) * 4), (y * w + x0) * 4);
      }
    }
    return out;
  }

  /** 写真 / 背景 で明るさのむらを消し、反射の中ほど文字を濃くする。色のある線は、濃くせず色味を残す。 */
  function flatten(im) {
    const bg = background(im), bgGray = new cv.Mat(), smooth = new cv.Mat();
    cv.cvtColor(bg, bgGray, cv.COLOR_RGB2GRAY);
    cv.GaussianBlur(im, smooth, auto(), 0.6);
    const s = new Uint8Array(smooth.data), b = new Uint8Array(bg.data), g = new Uint8Array(bgGray.data);
    const rows = im.rows, cols = im.cols;
    bg.delete(); bgGray.delete(); smooth.delete();

    const t = tint(s, b, rows, cols);
    const out = new ImageData(cols, rows), o = out.data;
    for (let p = 0; p < g.length; p++) {
      const i = p * 3, glare = clip01((g[p] - 190) / 50); // 0 = 反射なし, 1 = 強い反射
      const power = 1.7 + 2.3 * glare, lift = 0.012 + 0.012 * glare;
      const r0 = clip01(s[i] / Math.max(b[i], 1) + lift);
      const r1 = clip01(s[i + 1] / Math.max(b[i + 1], 1) + lift);
      const r2 = clip01(s[i + 2] / Math.max(b[i + 2], 1) + lift);
      const t0 = t[i], t1 = t[i + 1], t2 = t[i + 2];
      const spread = Math.max(t0, t1, t2) - Math.min(t0, t1, t2);
      // 0 = 黒い線や背景, 1 = 赤や青の線。緑寄りの色味は写真のノイズに多いので使わない
      const colored = t1 >= Math.max(t0, t2) ? 0 : clip01((spread - 0.03) / 0.04);
      const light = colored > 0 ? Math.pow(luma(r0, r1, r2), 0.8) : 0;
      const mix = (r, c) => {
        const black = Math.pow(r, power);
        return Math.trunc(246 * (black + (clip01(light + 7 * c) - black) * colored));
      };
      const q = p * 4;
      o[q] = mix(r0, t0); o[q + 1] = mix(r1, t1); o[q + 2] = mix(r2, t2); o[q + 3] = 255;
    }
    return out;
  }

  /** ImageData と四隅から、補正後の ImageData を作る。 */
  function correct(imageData, corners) {
    const size = outputSize(corners, imageData.width, imageData.height), im = toRgb(imageData), flat = rectify(im, corners, size);
    im.delete();
    try {
      return blank(flatten(flat), inside(imageData.width, imageData.height, corners, size));
    } finally {
      flat.delete();
    }
  }

  /** seen が 0 の所(写真に写っていない所)を灰色で塗る。何も書かれていない所と見分けるため。 */
  function blank(image, seen) {
    for (let i = 0; i < seen.length; i++) if (!seen[i]) image.data.fill(EMPTY, i * 4, i * 4 + 3);
    return image;
  }

  function toRgb(imageData) {
    const rgba = cv.matFromImageData(imageData), rgb = new cv.Mat();
    cv.cvtColor(rgba, rgb, cv.COLOR_RGBA2RGB);
    rgba.delete();
    return rgb;
  }

  /** どの順で選ばれた4点でも、左上, 右上, 右下, 左下 の順に並べる。 */
  function sortCorners(pts) {
    const cx = pts.reduce((a, p) => a + p.x, 0) / pts.length, cy = pts.reduce((a, p) => a + p.y, 0) / pts.length;
    const s = [...pts].sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));
    let first = 0;
    s.forEach((p, i) => { if (p.x + p.y < s[first].x + s[first].y) first = i; });
    return s.map((_, i) => s[(first + i) % s.length]);
  }

  /** へこみや重なりがなく、つぶれていない四角形か。sortCorners の後の4点を渡す。 */
  function isUsable(c) {
    return c.length === 4 && c.every((a, i) => {
      const b = c[(i + 1) % 4], d = c[(i + 2) % 4];
      return dist(a, b) >= 20 && (b.x - a.x) * (d.y - b.y) - (b.y - a.y) * (d.x - b.x) >= 400;
    });
  }

  return { aspect, outputSize, rectify, toPhoto, inside, blank, backgroundOf, flatten, flattenWhere, correct, toRgb, sortCorners, isUsable };
})();
