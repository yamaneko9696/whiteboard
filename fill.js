'use strict';
/* 2枚目での補完。whiteboard_prototype.py の align / fill を移し、次を足したもの。
   - 四隅が多少ずれていても合うように、粗い位置合わせを先に行う
   - 上下の板は前後にずれていて、写真の高さを変えると動き方もちがう。境目を探し、板ごとに位置を合わせる
   - 1枚目に写っていない所も、2枚目に写っていれば補う
   - 反射は、決まった明るさではなく「上下より明るい横長の帯」として探す
   埋められない場所は、推測で書き足さず、色と斜線で知らせる。 */
const Fill = (() => {
  const GLARE_RISE = 20;   // 上下の板よりこれだけ明るければ反射とみなす
  const BAND = 200;        // 反射の帯の太さの上限(px)
  const BAND_LENGTH = 160; // 反射の帯の長さの下限(px)。文字の周りの明るい所を反射と間違えないため
  const MIN_AGREE = 0.35;  // 文字のある区画のうち、2枚で一致すべき割合。下回れば別の板書とみなす
  const INK = 0.05;        // これより濃ければ、1枚目に文字が見えているとみなす
  const MAX_ERROR = 3;     // 位置合わせの残り誤差の上限(px)。超えたら合成しない
  const W = 2000;

  const clip01 = v => Math.max(0, Math.min(1, v));
  const size = (w, h) => new cv.Size(w, h);

  /** 使い終わった Mat をまとめて消す。OpenCV.js は自動では消してくれない。 */
  function scope(task) {
    const used = [], keep = m => { used.push(m); return m; };
    try { return task(keep); } finally { used.forEach(m => m.delete()); }
  }

  /** 文字の濃さ(少しぼかしたもの)と、背景の明るさ。seen が 0 の所(写真の外)には、文字がないとみなす。 */
  function inkAndBackground(rgb, seen) {
    return scope(keep => {
      const y = keep(new cv.Mat()), bg = keep(Board.backgroundOf(rgb, y));
      const ink = new cv.Mat(rgb.rows, rgb.cols, cv.CV_32F), d = ink.data32F, a = y.data, b = bg.data;
      for (let i = 0; i < d.length; i++) d[i] = seen && !seen[i] ? 0 : Math.max(0, Math.min(0.35, 1 - a[i] / Math.max(b[i], 1)));
      cv.GaussianBlur(ink, ink, size(0, 0), 2);
      return { ink, bg: new Uint8Array(bg.data) };
    });
  }

  /** 縦にも横にも濃さの変わる区画か。直線だけの区画は、線に沿った向きのずれがわからない。 */
  function isCorner(t) {
    return scope(keep => {
      const c = keep(t.clone()), d = c.data32F, w = c.cols; // roi のままだと、行が続いていない
      let xx = 0, yy = 0, xy = 0;
      for (let y = 1; y < c.rows - 1; y += 2) for (let x = 1, i = y * w + 1; x < w - 1; x += 2, i += 2) {
        const gx = d[i + 1] - d[i - 1], gy = d[i + w] - d[i - w];
        xx += gx * gx; yy += gy * gy; xy += gx * gy;
      }
      const t2 = (xx + yy) / 2, r = Math.hypot((xx - yy) / 2, xy);
      return t2 - r > 0.12 * (t2 + r);
    });
  }

  /** 山の頂上の、1px より細かい位置。 */
  const peak = (a, b, c) => { const d = a - 2 * b + c; return d < 0 ? 0.5 * (a - c) / d : 0; };

  /** 小さな区画ごとに、文字の濃さの似た場所を探す。 */
  function matchBlocks(ref, mov, { hw, hh, stepX, stepY, reach }) {
    const w = ref.cols, h = ref.rows, pairs = [];
    pairs.blocks = []; // 調べた区画。対応が見つからなかったものも含む
    const mean = new cv.Mat(), dev = new cv.Mat(), score = new cv.Mat();
    for (let cy = hh; cy + hh <= h; cy += stepY) for (let cx = hw; cx + hw <= w; cx += stepX) {
      const t = ref.roi(new cv.Rect(cx - hw, cy - hh, hw * 2, hh * 2));
      cv.meanStdDev(t, mean, dev);
      if (dev.data64F[0] >= 0.012 && isCorner(t)) { // 文字がない区画は使わない
        pairs.blocks.push({ x: cx, y: cy });
        const x0 = Math.max(cx - hw - reach, 0), x1 = Math.min(cx + hw + reach, w);
        const y0 = Math.max(cy - hh - reach, 0), y1 = Math.min(cy + hh + reach, h);
        const area = mov.roi(new cv.Rect(x0, y0, x1 - x0, y1 - y0));
        cv.matchTemplate(area, t, score, cv.TM_CCOEFF_NORMED);
        const { maxVal, maxLoc: { x: px, y: py } } = cv.minMaxLoc(score);
        // 探す範囲の端で一致した区画は、本当の位置がその外かもしれないので使わない
        if (maxVal > 0.6 && px > 0 && py > 0 && px < score.cols - 1 && py < score.rows - 1) {
          const s = score.data32F, i = py * score.cols + px;
          pairs.push({
            x: cx, y: cy, score: maxVal,
            u: x0 + px + peak(s[i - 1], s[i], s[i + 1]) + hw,
            v: y0 + py + peak(s[i - score.cols], s[i], s[i + score.cols]) + hh,
          });
        }
        area.delete();
      }
      t.delete();
    }
    mean.delete(); dev.delete(); score.delete();
    return pairs;
  }

  function homography(pairs, limit) {
    if (pairs.length < 12) return null;
    return scope(keep => {
      const p = keep(cv.matFromArray(pairs.length, 1, cv.CV_32FC2, pairs.flatMap(q => [q.x, q.y])));
      const q = keep(cv.matFromArray(pairs.length, 1, cv.CV_32FC2, pairs.flatMap(r => [r.u, r.v])));
      const m = keep(cv.findHomography(p, q, cv.RANSAC, limit));
      return m.rows === 3 ? Array.from(m.data64F) : null;
    });
  }

  function apply(m, x, y) {
    const d = m[6] * x + m[7] * y + m[8];
    return [(m[0] * x + m[1] * y + m[2]) / d, (m[3] * x + m[4] * y + m[5]) / d];
  }

  const gap = (m, p) => { const [u, v] = apply(m, p.x, p.y); return Math.hypot(u - p.u, v - p.v); };

  const features = (x, y) => [1, x, y, x * x, x * y, y * y, x * x * x, x * x * y];

  /** 最小二乗。各行の features に対する係数を2組(横ずれ, 縦ずれ)返す。 */
  function leastSquares(rows, targets) {
    const n = 8, a = Array.from({ length: n }, () => new Float64Array(n + 2));
    rows.forEach((f, k) => {
      for (let i = 0; i < n; i++) {
        for (let j = 0; j < n; j++) a[i][j] += f[i] * f[j];
        a[i][n] += f[i] * targets[k][0];
        a[i][n + 1] += f[i] * targets[k][1];
      }
    });
    for (let i = 0; i < n; i++) a[i][i] += 1e-3; // 文字が片側に寄っていても暴れないように
    for (let i = 0; i < n; i++) {
      let p = i;
      for (let r = i + 1; r < n; r++) if (Math.abs(a[r][i]) > Math.abs(a[p][i])) p = r;
      [a[i], a[p]] = [a[p], a[i]];
      for (let r = 0; r < n; r++) {
        if (r === i) continue;
        const f = a[r][i] / a[i][i];
        for (let c = i; c < n + 2; c++) a[r][c] -= f * a[i][c];
      }
    }
    return [0, 1].map(t => a.map((row, i) => row[n + t] / row[i]));
  }

  const median = v => [...v].sort((p, q) => p - q)[v.length >> 1];

  /** second を base に重ねる対応を求める: 粗い位置合わせ → ホモグラフィ + 3次までのなめらかなずれ。 */
  function align(base, second) {
    const w = base.cols, h = base.rows;
    const coarse = scope(keep => {
      const a = keep(new cv.Mat()), b = keep(new cv.Mat()), s = size(w / 4, Math.round(h / 4));
      cv.resize(base, a, s, 0, 0, cv.INTER_AREA);
      cv.resize(second, b, s, 0, 0, cv.INTER_AREA);
      const pairs = matchBlocks(a, b, { hw: 30, hh: 18, stepX: 24, stepY: 18, reach: 50 })
        .map(p => ({ x: p.x * 4, y: p.y * 4, u: p.u * 4, v: p.v * 4 }));
      const one = homography(pairs, 12);
      if (!one) return [];
      // 横へ大きく動いて撮ると、上下の板は別々に大きくずれる。1つ目に合わなかった区画から、もう1枚の板の動きを探す
      const rest = pairs.filter(p => gap(one, p) > 12), two = homography(rest, 12);
      return two && rest.filter(p => gap(two, p) < 12).length >= 20 ? [one, two] : [one];
    });
    if (!coarse.length) return null;

    // 粗い位置合わせがずれていると、一部の区画の対応を見落とす。求まった動きを出発点にして、もう一度探す
    let fit = refine(base, second, coarse);
    for (let k = 0; k < 2 && fit && fit.agree < 0.92; k++) {
      const next = refine(base, second, fit.panels.map(p => p.m));
      if (!next || next.agree < fit.agree + 0.02) break;
      fit = next;
    }
    return fit && fit.agree >= MIN_AGREE ? fit : null;
  }

  /** だいたいの動き(guesses)のまわりを細かく調べて、板ごとの対応を求める。 */
  function refine(base, second, guesses) {
    const w = base.cols, h = base.rows;
    return scope(keep => {
      const k = Math.max(1, Math.sqrt(h / 560)); // 縦に長い画像でも、区画の数が増えすぎないように
      const best = new Map(); // 区画ごとに、いちばんよく似ていた対応
      let blocks;
      for (const guess of guesses) {
        const m0 = keep(cv.matFromArray(3, 3, cv.CV_64F, guess)), moved = keep(new cv.Mat());
        cv.warpPerspective(second, moved, m0, size(w, h), cv.INTER_LINEAR | cv.WARP_INVERSE_MAP);
        const found = matchBlocks(base, moved, { hw: 50, hh: 28, stepX: Math.round(50 * k), stepY: Math.round(35 * k), reach: 24 });
        blocks = found.blocks;
        for (const p of found) {
          const key = p.y * w + p.x, [u, v] = apply(guess, p.u, p.v);
          if (!best.has(key) || best.get(key).score < p.score) best.set(key, { ...p, u, v });
        }
      }
      const pairs = [...best.values()];
      const whole = fitPanel(pairs, w, h);
      if (!whole) return null;
      const others = guesses.length > 1 && fitPanel(pairs.filter(p => whole.miss(p) > 5), w, h);
      const cut = others && findStep(pairs, base, whole, others) || findCut(pairs, base, whole);
      const above = cut && fitPanel(pairs.filter(p => p.y < cut.at(p.x)), w, h);
      const below = cut && fitPanel(pairs.filter(p => p.y >= cut.at(p.x)), w, h);
      const panels = above && below ? [above, below] : [whole];
      const matched = pairs.map(p => ({ x: p.x, y: p.y, miss: panels[above && below && p.y >= cut.at(p.x) ? 1 : 0].miss(p) })).filter(p => p.miss < 10);
      const miss = matched.map(p => p.miss), tested = blocks.length;
      if (miss.length < 12 || miss.length < tested * MIN_AGREE * 0.7) return null; // 少し足りないだけなら、探し直すと合うことがある
      const error = median(miss);
      return error > MAX_ERROR ? null : { panels, cut: above && below ? cut : null, error, agree: miss.length / tested,
        blocks, matched: matched.filter(p => p.miss < 4) };
    });
  }

  /** 場所ごとの、2枚の文字が一致している度合い(0 か 1 に近い値)。片方の板だけ書きかえられていたら、そこは2枚目で補わない。
   *  どちらかの写真で反射している区画(hidden)は、文字が同じでも一致しないので、数えない。 */
  function trustMap(fit, hidden, w, h) {
    const cell = 40, cols = Math.ceil(w / cell), rows = Math.ceil(h / cell), reach = 2 * 200 * 200, map = new Float32Array(cols * rows);
    const [blocks, matched] = [fit.blocks, fit.matched].map(v => v.filter(p => !hidden(p)));
    const near = (list, x, y) => list.reduce((s, p) => s + Math.exp(-((p.x - x) ** 2 + 2 * (p.y - y) ** 2) / reach), 0);
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
      const x = (c + 0.5) * cell, y = (r + 0.5) * cell;
      map[r * cols + c] = clip01((near(matched, x, y) / Math.max(near(blocks, x, y), 1e-9) - 0.35) / 0.15);
    }
    return (x, y) => map[Math.floor(y / cell) * cols + Math.floor(x / cell)];
  }

  /** ひとつの板の対応: ホモグラフィ + 3次までのなめらかなずれ。 */
  function fitPanel(pairs, w, h) {
    const m = homography(pairs, 4);
    if (!m) return null;
    const f = p => features(p.x / (w / 2) - 1, p.y / (h / 2) - 1);
    const err = p => { const [u, v] = apply(m, p.x, p.y); return [p.u - u, p.v - v]; };
    const dot = (q, r) => q.reduce((s, v, i) => s + v * r[i], 0);
    let good = pairs.filter(p => Math.hypot(...err(p)) < 10), c = null;
    const miss = p => { const e = err(p), g = f(p); return Math.hypot(e[0] - dot(g, c[0]), e[1] - dot(g, c[1])); };
    for (let k = 0; k < 2; k++) {
      if (good.length < 12) return null;
      c = leastSquares(good.map(f), good.map(err));
      const limit = Math.max(1.5, 3 * median(good.map(miss)));
      good = good.filter(p => miss(p) < limit); // まちがった対応に引っぱられないよう、外れたものを除いてやり直す
    }
    return { m, c, miss, err, f };
  }

  /** 上下の板の境目(少し傾いてもよい横線)を探す。板が1枚なら null。 */
  function findCut(pairs, ink, whole) {
    const w = ink.cols, h = ink.rows, use = pairs.filter(p => whole.miss(p) < 12);
    if (use.length < 60) return null;
    const cost = side => {
      let on = side, c;
      const g = side.map(whole.f), e = side.map(whole.err);
      const miss = i => Math.hypot(...[0, 1].map(t => e[i][t] - g[i].reduce((s, v, k) => s + v * c[t][k], 0)));
      let index = on.map((_, i) => i);
      for (let k = 0; k < 2; k++) {
        c = leastSquares(index.map(i => g[i]), index.map(i => e[i]));
        index = index.filter(i => miss(i) < 4);
        if (index.length < 12) return Infinity;
      }
      return side.reduce((s, _, i) => s + Math.min(9, miss(i) ** 2), 0);
    };
    const tries = [];
    for (let y = 0.15 * h; y <= 0.85 * h; y += 24) for (const a of [-0.05, -0.025, 0, 0.025, 0.05]) {
      const at = line(y, a, w), up = use.filter(p => p.y < at(p.x)), down = use.filter(p => p.y >= at(p.x));
      if (up.length >= 25 && down.length >= 25) tries.push({ y, a, cost: cost(up) + cost(down) });
    }
    const one = cost(use), best = Math.min(...tries.map(t => t.cost));
    if (!(best < 0.7 * one)) return null; // 分けてもあまり良くならないなら、板は1枚とみなす
    return snap(ink, tries.filter(t => t.cost < best + 0.15 * (one - best)));
  }

  const line = (y, a, w) => x => y + a * (x - w / 2);

  /** 2つの動き(p, q)がもうわかっているとき、どこから上が一方で、下がもう一方かを探す。はっきり分かれなければ null。 */
  function findStep(pairs, ink, p, q) {
    const w = ink.cols, h = ink.rows, cost = pairs.map(r => [p, q].map(f => Math.min(9, f.miss(r) ** 2))), tries = [];
    for (let y = 0.1 * h; y <= 0.9 * h; y += 12) for (const a of [-0.05, -0.025, 0, 0.025, 0.05]) {
      const at = line(y, a, w);
      let pq = 0, qp = 0;
      pairs.forEach((r, i) => { const up = r.y < at(r.x) ? 0 : 1; pq += cost[i][up]; qp += cost[i][1 - up]; });
      tries.push({ y, a, cost: Math.min(pq, qp) });
    }
    const one = Math.min(...[0, 1].map(t => cost.reduce((s, c) => s + c[t], 0))), best = Math.min(...tries.map(t => t.cost));
    return best < 0.7 * one ? snap(ink, tries.filter(t => t.cost < best + 0.05 * (one - best))) : null;
  }

  /** 文字のない所では境目を決められない。同じくらい良い範囲(near)の中で、端から端まで続く線を境目とする。 */
  function snap(ink, near) {
    const w = ink.cols, h = ink.rows, d = ink.data32F;
    const y0 = Math.min(...near.map(t => t.y)) - 24, y1 = Math.max(...near.map(t => t.y)) + 24;
    let top = -1, cut = null;
    for (let y = y0; y <= y1; y += 2) for (let a = -0.05; a <= 0.0501; a += 0.0025) {
      const at = line(y, a, w);
      let sum = 0;
      for (let x = 10; x < w; x += 20) sum += Math.min(0.1, d[Math.max(0, Math.min(h - 1, Math.round(at(x)))) * w + x] || 0);
      if (sum > top) { top = sum; cut = { y, a, at }; }
    }
    return cut;
  }

  /** 2枚目の写真(photo)を base の位置へ動かす。back は、正面向きにした2枚目の座標から写真の座標へ戻す変換。
   *  正面向きの画像ではなく元の写真から取るので、2枚目の四隅が内側にずれていても、写っている所は使える。
   *  写っていない所は valid が 0。 */
  function move(photo, back, w, h, { panels, cut }) {
    return scope(keep => {
      const mx = keep(new cv.Mat(h, w, cv.CV_32F)), my = keep(new cv.Mat(h, w, cv.CV_32F));
      const valid = new Uint8Array(w * h), a = mx.data32F, b = my.data32F;
      for (let y = 0, i = 0; y < h; y++) {
        const fy = y / (h / 2) - 1;
        for (let x = 0; x < w; x++, i++) {
          const { m, c } = panels[cut && y >= cut.at(x) ? 1 : 0];
          const fx = x / (w / 2) - 1, d = m[6] * x + m[7] * y + m[8], xx = fx * fx;
          const e = k => k[0] + k[1] * fx + k[2] * fy + k[3] * xx + k[4] * fx * fy + k[5] * fy * fy + k[6] * xx * fx + k[7] * xx * fy;
          const u = (m[0] * x + m[1] * y + m[2]) / d + e(c[0]), v = (m[3] * x + m[4] * y + m[5]) / d + e(c[1]);
          const z = back[6] * u + back[7] * v + back[8];
          a[i] = (back[0] * u + back[1] * v + back[2]) / z;
          b[i] = (back[3] * u + back[4] * v + back[5]) / z;
          valid[i] = a[i] >= 2 && b[i] >= 2 && a[i] <= photo.cols - 3 && b[i] <= photo.rows - 3 ? 1 : 0;
        }
      }
      const out = new cv.Mat();
      cv.remap(photo, out, mx, my, cv.INTER_CUBIC, cv.BORDER_REPLICATE);
      return { out, valid, fine: detail((x, y) => [a[y * w + x], b[y * w + x]], w, h) };
    });
  }

  /** 画像の 1px が、元の写真の何px 分にあたるか(40px のます目ごと)。小さいほど、小さく写ったものを引き伸ばしている。 */
  function detail(at, w, h) {
    const cell = 40, cols = Math.ceil(w / cell), map = [];
    for (let y = 0; y < h; y += cell) for (let x = 0; x < w; x += cell) {
      const x0 = Math.min(x, w - 9), y0 = Math.min(y, h - 9), [u, v] = at(x0, y0), [ux, vx] = at(x0 + 8, y0), [uy, vy] = at(x0, y0 + 8);
      map.push(Math.min(Math.hypot(ux - u, vx - v), Math.hypot(uy - u, vy - v)) / 8);
    }
    return (x, y) => map[Math.floor(y / cell) * cols + Math.floor(x / cell)];
  }

  function blurred(values, w, h, sigma) {
    return scope(keep => {
      const m = keep(new cv.Mat(h, w, cv.CV_32F));
      m.data32F.set(values);
      cv.GaussianBlur(m, m, size(0, 0), sigma);
      return new Float32Array(m.data32F);
    });
  }

  /** 反射の帯。0〜1。 */
  function glareMap(bg, w, h) {
    const mid = middle(bg);
    const rise = scope(keep => {
      const full = keep(new cv.Mat(h, w, cv.CV_8U)), small = keep(new cv.Mat()), low = keep(new cv.Mat());
      full.data.set(bg);
      cv.resize(full, small, size(w / 4, Math.round(h / 4)), 0, 0, cv.INTER_AREA);
      const k = keep(cv.Mat.ones(BAND / 4 + 1, 1, cv.CV_8U));
      cv.morphologyEx(small, low, cv.MORPH_OPEN, k);
      cv.GaussianBlur(low, low, size(0, 0), 3);
      cv.resize(low, full, size(w, h), 0, 0, cv.INTER_LINEAR);
      const over = full.data;
      for (let i = 0; i < over.length; i++) over[i] = bg[i] - over[i] > GLARE_RISE && bg[i] > mid ? 255 : 0;
      cv.resize(full, small, size(w / 4, Math.round(h / 4)), 0, 0, cv.INTER_AREA);
      cv.threshold(small, small, 127, 255, cv.THRESH_BINARY);
      const band = keep(cv.Mat.ones(5, BAND_LENGTH / 4 + 1, cv.CV_8U)); // 太さ20px以上、長さ160px以上の帯だけ残す
      cv.morphologyEx(small, small, cv.MORPH_OPEN, band);
      cv.resize(small, full, size(w, h), 0, 0, cv.INTER_LINEAR);
      return Float32Array.from(full.data, v => v > 127 ? 1 : 0);
    });
    return blurred(rise, w, h, 6);
  }

  function middle(bytes) {
    const n = new Uint32Array(256);
    for (const v of bytes) n[v]++;
    let sum = 0, v = 0;
    while ((sum += n[v]) < bytes.length / 2) v++;
    return v;
  }

  /**
   * base の反射した所のうち、second のほうが反射の弱い所だけを second で補う。
   * base に写っていない所も、second に写っていれば補う。
   * @return { filled, marked, glare, done, left, missing, error } 割合は 0〜1(画像全体に対して)。
   *   missing は、2枚のどちらにも写っていない所。位置が合わなければ null
   */
  function combine(baseData, baseCorners, secondData, secondCorners) {
    const s = Board.outputSize(baseCorners, baseData.width, baseData.height), w = s.width, h = s.height;
    return scope(keep => {
      const a = keep(Board.toRgb(baseData)), b = keep(Board.toRgb(secondData)), base = keep(Board.rectify(a, baseCorners, s));
      const seenA = Board.inside(baseData.width, baseData.height, baseCorners, s), ia = inkAndBackground(base, seenA);
      keep(ia.ink);

      const tryWith = c => c && Board.isUsable(c) ? scope(own => {
        const raw = own(Board.rectify(b, c, s)), ib = inkAndBackground(raw, Board.inside(secondData.width, secondData.height, c, s));
        own(ib.ink);
        const found = align(ia.ink, ib.ink);
        return found && { ...found, corners: c };
      }) : null;
      let fit = tryWith(secondCorners);
      if (!fit || fit.agree < 0.9) { // 2枚目の四隅がずれているのかもしれないので、文字から探した位置でも試し、よく合うほうを使う
        const other = tryWith(locate(baseData, baseCorners, secondData));
        if (other && (!fit || other.agree > fit.agree)) fit = other;
      }
      if (!fit) return null;
      const { out, valid, fine } = move(b, Board.toPhoto(fit.corners, s), w, h, fit);
      const second = keep(out), im = inkAndBackground(second);
      keep(im.ink);

      const ratio = middle(ia.bg) / Math.max(1, middle(im.bg)); // 2枚の明るさをそろえる
      const gain = blurred(Float32Array.from(ia.bg, (v, i) => v - im.bg[i] * ratio), w, h, 5);
      const glare = glareMap(ia.bg, w, h).map((v, i) => seenA[i] ? v : 0), glareB = glareMap(im.bg, w, h);
      const trust = trustMap(fit, p => [-25, 0, 25].some(dx => [-20, 0, 20].some(dy => {
        const i = (p.y + dy) * w + p.x + dx;
        return glare[i] > 0.2 || glareB[i] > 0.2 || !valid[i];
      })), w, h);
      const outside = blurred(Float32Array.from(seenA, v => 1 - v), w, h, 4); // 写真の端で、境目が目立たないように
      // 1枚目に見えている文字が2枚目にないなら、書き足された所なので、2枚目で上書きしない。
      // 反射の中のざらつきは文字ではないので、反射が強いほど、濃いものだけを文字とみなす
      const inkA = ia.ink.data32F, inkB = im.ink.data32F;
      const lost = blurred(Float32Array.from(inkA, (v, i) => v > INK + 0.05 * glare[i] && inkB[i] < v * 0.4 ? 1 : 0), w, h, 6);
      const toA = Board.toPhoto(baseCorners, s), fineA = detail((x, y) => apply(toA, x, y), w, h);
      const mixes = new Float32Array(w * h);
      for (let i = 0; i < mixes.length; i++) {
        // 2枚目に小さくしか写っていない所(斜めから撮った板の遠い側)は、ぼやけた文字になるので使わない
        const x = i % w, y = Math.floor(i / w), small = fine(x, y) < 0.3 && fine(x, y) < 0.6 * fineA(x, y);
        const shine = small ? 0 : clip01((glare[i] - 0.2) / 0.4) * clip01((gain[i] - 6) / 14) * clip01(2 - lost[i] * 8);
        valid[i] = valid[i] && trust(i % w, Math.floor(i / w)) > 0.5 ? 1 : 0;
        mixes[i] = valid[i] * Math.max(shine, seenA[i] ? clip01(outside[i] * 2) : 1);
      }
      const filled = Board.flatten(base), other = Board.flattenWhere(second, mixes).data, o = filled.data;
      const marked = new ImageData(w, h), k = marked.data;
      let nGlare = 0, nDone = 0, nMissing = 0;
      for (let i = 0; i < glare.length; i++) {
        const mix = mixes[i], q = i * 4, bad = glare[i] > 0.4, done = bad && mix > 0.5;
        if (!seenA[i] && !valid[i]) nMissing++;
        if (bad) nGlare++;
        if (done) nDone++;
        const stripe = bad && !done && ((i % w) + Math.floor(i / w)) % 24 < 5;
        const tint = done || !seenA[i] && valid[i] ? [0.80, 1, 0.85] : stripe ? [1, 0.65, 0.25] : bad ? [1, 0.90, 0.62] : [1, 1, 1];
        for (let c = 0; c < 3; c++) {
          o[q + c] = o[q + c] * (1 - mix) + other[q + c] * mix;
          k[q + c] = o[q + c] * tint[c];
        }
        k[q + 3] = 255;
      }
      const n = glare.length, known = seenA.map((v, i) => v | valid[i]);
      Board.blank(filled, known);
      Board.blank(marked, known);
      return { filled, marked, glare: nGlare / n, done: nDone / n, left: (nGlare - nDone) / n, missing: nMissing / n, error: fit.error, agree: fit.agree };
    });
  }

  /** 1枚目の四隅が、2枚目のどこに写っているかを、書かれた文字や枠の特徴点から探す。
   *  2枚目の四隅を自動で選べなかったり、上下の板の片方だけを選んだりしたときに使う。見つからなければ null */
  function locate(baseData, corners, secondData) {
    return scope(keep => {
      const look = (data, area) => {
        const scale = 1000 / Math.max(data.width, data.height), rgba = keep(cv.matFromImageData(data));
        const gray = keep(new cv.Mat()), im = keep(new cv.Mat()), mask = keep(new cv.Mat());
        cv.cvtColor(rgba, gray, cv.COLOR_RGBA2GRAY);
        cv.resize(gray, im, size(Math.round(data.width * scale), Math.round(data.height * scale)), 0, 0, cv.INTER_AREA);
        if (area) {
          mask.create(im.rows, im.cols, cv.CV_8U);
          mask.setTo(new cv.Scalar(0));
          const poly = keep(cv.matFromArray(4, 1, cv.CV_32SC2, area.flatMap(p => [Math.round(p.x * scale), Math.round(p.y * scale)])));
          cv.fillConvexPoly(mask, poly, new cv.Scalar(255));
        }
        const orb = keep(new cv.ORB(3000)), points = keep(new cv.KeyPointVector()), marks = keep(new cv.Mat());
        orb.detectAndCompute(im, mask, points, marks);
        return { scale, points, marks };
      };
      const a = look(baseData, corners), b = look(secondData, null);
      if (a.marks.rows < 20 || b.marks.rows < 20) return null;
      const matcher = keep(new cv.BFMatcher(cv.NORM_HAMMING, false)), found = keep(new cv.DMatchVectorVector()), pairs = [];
      matcher.knnMatch(a.marks, b.marks, found, 2);
      for (let i = 0; i < found.size(); i++) {
        const two = found.get(i);
        if (two.size() === 2) {
          const m = two.get(0), n = two.get(1);
          if (m.distance < 0.75 * n.distance) {
            const p = a.points.get(m.queryIdx).pt, q = b.points.get(m.trainIdx).pt;
            pairs.push({ x: p.x / a.scale, y: p.y / a.scale, u: q.x / b.scale, v: q.y / b.scale });
          }
        }
        two.delete();
      }
      const limit = 6 / a.scale, m = homography(pairs, limit);
      const near = m && pairs.filter(p => { const [u, v] = apply(m, p.x, p.y); return Math.hypot(u - p.u, v - p.v) < limit; });
      if (!m || near.length < 25) return null;
      return corners.map(c => { const [x, y] = apply(m, c.x, c.y); return { x, y }; });
    });
  }

  /** 補正する範囲のうち、反射の帯が占める割合(0〜1)。 */
  function glareShare(data, corners) {
    return scope(keep => {
      const s = Board.outputSize(corners, data.width, data.height), im = keep(Board.toRgb(data)), flat = keep(Board.rectify(im, corners, s));
      const bg = keep(Board.backgroundOf(flat, keep(new cv.Mat())));
      const map = glareMap(new Uint8Array(bg.data), s.width, s.height), seen = Board.inside(data.width, data.height, corners, s);
      let n = 0;
      map.forEach((v, i) => { if (v > 0.4 && seen[i]) n++; });
      return n / map.length;
    });
  }

  return { combine, locate, glareShare };
})();
