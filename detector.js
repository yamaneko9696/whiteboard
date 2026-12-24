'use strict';
/* 白板の四隅を自動で探す。Java版 CornerDetector.java を移したもの。
   枠のまっすぐな線を集め、「内側が明るく外側が暗い」線で4辺が囲まれた、大きな四角形を選ぶ。 */
const Detector = (() => {
  const WORK = 800;            // 縮小した長辺(px)。以下の値はこの大きさが前提
  const KEEP = 22;             // 各辺で残す線の候補数
  const BORDER_SUPPORT = 0.45; // 写真の端を辺として使うときの点数
  const AREA_WEIGHT = 2.4;     // 大きいほど、1段だけより上下2段をまとめて選ぶ
  const OUT = 0.08;            // 写真の外へはみ出してよい量(横幅に対する割合)。角だけ写っていない写真のため
  const REFINE = 10;           // 選んだ辺を、前後どれだけ動かして合わせ直すか
  const ENDING = 0.5;          // 上と下の辺の外側が、板でない(暗い)ときの点数
  const PAST_END = 1;          // 壁まで含めたときに引く点数
  // 探し方。slope: 上下の辺の傾きの上限, width: 板の幅の下限, support: 辺の線が見えている割合の下限, borders: 写真の端を使ってよい辺の数, split: 横に並んだ板を分けるか
  const USUAL = { slope: 0.6, width: 0.4, support: 0.35, borders: 2, keep: KEEP, inward: 0.05 };
  const STEEP = { slope: 1.2, width: 0.22, support: 0.6, borders: 0, keep: 40, inward: 0.1, split: true };
  const TOP = 0, RIGHT = 1, BOTTOM = 2, LEFT = 3;

  /** @return {左上, 右上, 右下, 左下} の配列。見つからなければ null */
  function detect(imageData) {
    const { width, height } = imageData, s = WORK / Math.max(width, height);
    const rgba = cv.matFromImageData(imageData), gray = new cv.Mat(), small = new cv.Mat();
    const edges = new cv.Mat(), found = new cv.Mat();
    try {
      cv.cvtColor(rgba, gray, cv.COLOR_RGBA2GRAY);
      cv.resize(gray, small, new cv.Size(Math.round(width * s), Math.round(height * s)), 0, 0, cv.INTER_AREA);
      cv.GaussianBlur(small, small, new cv.Size(0, 0), 0.8);
      cv.Canny(small, edges, 30, 90);
      cv.HoughLinesP(edges, found, 1, Math.PI / 360, 50, 70, 12);
      const pixels = new Uint8Array(small.data), lines = new Int32Array(found.data32S);
      const usual = search(pixels, small.cols, small.rows, lines, USUAL);
      // 辺が2つも写真の端になったなら、選びそこねたのかもしれない。強く斜めから撮った板として、探し直してみる
      const steep = !usual || usual.borders >= 2 ? search(pixels, small.cols, small.rows, lines, STEEP) : null;
      const c = (steep || usual || { corners: null }).corners;
      return c && c.map(p => ({ x: p.x / s, y: p.y / s })); // 写真の外に出ることもある
    } finally {
      for (const m of [rgba, gray, small, edges, found]) m.delete();
    }
  }

  // 直線は、横向きなら y = a*x + b、縦向きなら x = a*y + b
  function search(gray, w, h, segments, how) {
    const at = (x, y) => gray[Math.max(0, Math.min(h - 1, y)) * w + Math.max(0, Math.min(w - 1, x))];

    /** この点のすぐ近くに、内側が明るく外側が暗い境目があるか。 */
    function edge(x, y, side) {
      const ix = side === LEFT ? 1 : side === RIGHT ? -1 : 0, iy = side === TOP ? 1 : side === BOTTOM ? -1 : 0;
      const px = Math.round(x), py = Math.round(y);
      for (let o = -2; o <= 2; o++) {
        const cx = px + ix * o, cy = py + iy * o;
        if (at(cx + 2 * ix, cy + 2 * iy) - at(cx - 2 * ix, cy - 2 * iy) > 18) return true;
      }
      return false;
    }

    const inPhoto = (x, y) => x >= 3 && y >= 3 && x <= w - 4 && y <= h - 4;

    /** 辺のうち、枠の線が見えている割合。写真の外に出ている部分は、見えないだけなので数えない。
     *  ただし、縦の辺が半分も写っていなければ、となりの板の線かもしれないので使わない。 */
    function support(p, q, side, line) {
      if (line.border) return BORDER_SUPPORT;
      const n = 50;
      let hit = 0, seen = 0;
      for (let i = 0; i < n; i++) {
        const f = (i + 0.5) / n, x = p.x + (q.x - p.x) * f, y = p.y + (q.y - p.y) * f;
        if (!inPhoto(x, y)) continue;
        seen++;
        if (edge(x, y, side)) hit++;
      }
      return seen < (side === LEFT || side === RIGHT ? 0.5 : 0.3) * n ? 0 : hit / seen;
    }

    function candidates(side) {
      const flat = side === TOP || side === BOTTOM, n = flat ? w : h, all = [];
      for (let i = 0; i < segments.length; i += 4) {
        const [x0, y0, x1, y1] = segments.subarray(i, i + 4), dx = x1 - x0, dy = y1 - y0;
        if (flat ? Math.abs(dy) > how.slope * Math.abs(dx) : Math.abs(dx) > 0.5 * Math.abs(dy)) continue;
        const a = flat ? dy / dx : dx / dy, b = flat ? y0 - a * x0 : x0 - a * y0;
        let score = 0;
        for (let k = 0; k < n; k += 6) if (flat ? edge(k, a * k + b, side) : edge(a * k + b, k, side)) score++;
        all.push({ a, b, score, border: false });
      }
      all.sort((p, q) => q.score - p.score);
      const keep = [];
      for (const l of all) {
        if (!keep.some(k => Math.abs(l.b - k.b) < 4 && Math.abs(l.a * n + l.b - k.a * n - k.b) < 4)) keep.push(l);
        if (keep.length === how.keep) break;
      }
      keep.push({ a: 0, b: side === TOP || side === LEFT ? 0 : (flat ? h : w) - 1, score: 0, border: true });
      return keep;
    }

    const outside = p => {
      const m = OUT * w;
      return p.x < -m || p.y < -m || p.x > w - 1 + m || p.y > h - 1 + m;
    };

    /** 上や下の辺の候補が、板の終わり(その外は天井や壁)か、上下の板の境目か。1 = 外がずっと暗い, 0 = 外も同じ明るさ。 */
    function ending(line, side) {
      const mean = (x, y, from, to) => {
        let sum = 0, n = 0;
        for (let o = from; o <= to; o += 5) {
          const yy = Math.round(y + (side === TOP ? o : -o));
          if (inPhoto(x, yy)) { sum += at(x, yy); n++; }
        }
        return n > 2 ? sum / n : null;
      };
      const sum = [0], seen = [0];
      for (let x = 0; x < w; x += 4) {
        const y = line.a * x + line.b, o = mean(x, y, -45, -25), ok = o !== null && inPhoto(x, y);
        const i = Math.min(mean(x, y, 8, 28) ?? 255, mean(x, y, 60, 90) ?? 255); // 反射の帯のふちを、板の終わりと間違えないように、少し奥の明るさも見る
        sum.push(sum[sum.length - 1] + (ok ? Math.max(0, Math.min(1, (1 - o / Math.max(i, 1)) / 0.2)) : 0));
        seen.push(seen[seen.length - 1] + (ok ? 1 : 0));
      }
      return (x0, x1) => {
        const i = Math.max(0, Math.min(sum.length - 1, Math.round(x0 / 4))), j = Math.max(0, Math.min(sum.length - 1, Math.round(x1 / 4)));
        const n = seen[j] - seen[i];
        return n < 0.25 * (j - i) || n < 10 ? 0.5 : (sum[j] - sum[i]) / n; // 外側が写っていなければ、わからない
      };
    }

    const sides = [TOP, RIGHT, BOTTOM, LEFT].map(candidates);
    for (const l of sides[BOTTOM]) {
      l.ending = l.border ? () => 0.5 : ending(l, BOTTOM);
      l.wall = !l.border && l.score > 0.55 * w / 6 && l.ending(0.15 * w, 0.85 * w) > 0.75; // 板はここで終わっている
    }
    for (const l of sides[TOP]) l.ending = l.border ? () => 0.5 : ending(l, TOP);
    const middle = l => l.a * w / 2 + l.b;
    let best = null, bestScore = 0;
    for (const t of sides[TOP]) for (const b of sides[BOTTOM]) {
      if (b.a * w / 2 + b.b - t.a * w / 2 - t.b < 0.3 * h) continue;
      // 板の終わりの線が間にあるなら、壁まで含めてしまっている
      const y0 = middle(t) + 0.06 * h, y1 = middle(b) - 0.06 * h;
      const past = sides[BOTTOM].some(l => l.wall && middle(l) > y0 && middle(l) < y1) ? PAST_END : 0;
      for (const l of sides[LEFT]) {
        const tl = cross(t, l), bl = cross(b, l);
        if (outside(tl) || outside(bl) || bl.y - tl.y < 0.25 * h) continue;
        const sl = support(tl, bl, LEFT, l);
        if (sl < how.support) continue;
        for (const r of sides[RIGHT]) {
          if (t.border + r.border + b.border + l.border > how.borders) continue; // 写真の端ばかりでは、白板を見つけたことにならない
          const tr = cross(t, r), br = cross(b, r);
          if (outside(tr) || outside(br) || br.y - tr.y < 0.2 * h) continue;
          if (tr.x - tl.x < how.width * w || br.x - bl.x < how.width * w) continue;
          const st = support(tl, tr, TOP, t), sb = support(bl, br, BOTTOM, b), sr = support(tr, br, RIGHT, r);
          if (Math.min(st, sb, sr) < how.support) continue;
          const score = st + sb + sl + sr + AREA_WEIGHT * area(tl, tr, br, bl) / (w * h)
            + ENDING * (b.ending(bl.x, br.x) + Math.min(0.5, t.ending(tl.x, tr.x))) - past;
          if (score > bestScore) { bestScore = score; best = [t, r, b, l]; }
        }
      }
    }
    if (!best) return null;
    if (how.split) best = split(best);

    /** 横に並んだ2枚の白板をまとめて選んでいたら、間の縦の枠で分けて、大きく写っているほうを選ぶ。
     *  枠は、左の板の右の辺と、右の板の左の辺が、少し離れて上から下まで並んだものとして探す(手書きの縦線は細いので当てはまらない)。 */
    function split(whole) {
      const [t, r, b, l] = whole, x = (steep, flat) => cross(flat, steep).x;
      let best = whole, most = 1.1;
      for (const e of sides[RIGHT]) for (const s of sides[LEFT]) {
        if (e.border || s.border) continue;
        const gaps = [t, b].map(f => x(s, f) - x(e, f));
        if (Math.min(...gaps) < 0.008 * w || Math.max(...gaps) > 0.05 * w) continue;
        if ([t, b].some(f => x(e, f) - x(l, f) < 0.06 * w || x(r, f) - x(s, f) < 0.06 * w)) continue;
        const both = [support(cross(t, e), cross(b, e), RIGHT, e), support(cross(t, s), cross(b, s), LEFT, s)];
        if (Math.min(...both) < 0.45 || both[0] + both[1] <= most) continue;
        most = both[0] + both[1];
        const near = [t, e, b, l], far = [t, r, b, s];
        best = area(...corners(near)) >= area(...corners(far)) ? near : far;
      }
      return best;
    }

    const smooth = (x, y) => {
      const ix = Math.floor(x), iy = Math.floor(y), fx = x - ix, fy = y - iy;
      return (at(ix, iy) * (1 - fx) + at(ix + 1, iy) * fx) * (1 - fy) + (at(ix, iy + 1) * (1 - fx) + at(ix + 1, iy + 1) * fx) * fy;
    };

    /** 短い線分から延ばした辺は、端へ行くほどずれる。辺全体の境目の点に合うように、傾きと位置を直す。 */
    function refine(line, side) {
      if (line.border) return line;
      const from = corners(best)[side], to = corners(best)[(side + 1) % 4], n = 80, R = REFINE;
      const flat = side === TOP || side === BOTTOM, sign = side === TOP || side === LEFT ? 1 : -1; // 内側へ向かう向き
      const spots = [];
      for (let i = 0; i < n; i++) {
        const f = (i + 0.5) / n, x = from.x + (to.x - from.x) * f, y = from.y + (to.y - from.y) * f;
        const u = flat ? x : y, v = line.a * u + line.b, rise = o => {
          const c = v + sign * o;
          return flat ? smooth(u, c + 2 * sign) - smooth(u, c - 2 * sign) : smooth(c + 2 * sign, u) - smooth(c - 2 * sign, u);
        };
        if (!inPhoto(flat ? u : v, flat ? v : u)) continue;
        const r = [];
        for (let o = -R - 1; o <= R + 1; o++) r.push(rise(o));
        for (let o = 1; o < r.length - 1; o++) if (r[o] > 12 && r[o] >= r[o - 1] && r[o] > r[o + 1]) {
          const bend = r[o - 1] - 2 * r[o] + r[o + 1];
          spots.push({ f, u, o: o - R - 1 + (bend ? 0.5 * (r[o - 1] - r[o + 1]) / bend : 0) });
        }
      }
      const tries = [];
      for (let p = -R; p <= R; p++) for (let q = -R; q <= R; q++) {
        let hit = 0;
        for (const s of spots) if (Math.abs(p + (q - p) * s.f - s.o) < 1.2) hit++;
        tries.push([p, q, hit]);
      }
      const top = Math.max(...tries.map(t => t[2]));
      if (top < 15) return line;
      // 枠には平行な線が何本もある。見え方が同じくらいなら、内側(板との境目)を選ぶ
      const pick = tries.filter(t => t[2] >= 0.85 * top).reduce((a, t) => t[0] + t[1] > a[0] + a[1] ? t : a);
      const used = spots.filter(s => Math.abs(pick[0] + (pick[1] - pick[0]) * s.f - s.o) < 1.5);
      let su = 0, sv = 0, uu = 0, uv = 0;
      for (const s of used) { su += s.u; sv += s.o; }
      const mu = su / used.length, mv = sv / used.length;
      for (const s of used) { uu += (s.u - mu) ** 2; uv += (s.u - mu) * (s.o - mv); }
      const a = uu ? uv / uu : 0;
      return { ...line, a: line.a + sign * a, b: line.b + sign * (mv - a * mu) };
    }

    /** 枠の外側の線を選んでいたら、すぐ内側にある平行な線(枠と板の境目)へ寄せる。 */
    for (let side = 0; side < 4; side++) {
      const limit = how.inward * w, from = corners(best), j = (side + 1) % 4;
      let moved = 0, chosen = best[side];
      for (const l of sides[side]) {
        if (l.border) continue;
        const q = [...best];
        q[side] = l;
        const to = corners(q), d1 = inward(from[side], to[side], side), d2 = inward(from[j], to[j], side);
        if (d1 < -1 || d2 < -1 || d1 > limit || d2 > limit || d1 + d2 <= moved) continue;
        if (support(to[side], to[j], side, l) < 0.6) continue;
        moved = d1 + d2;
        chosen = l;
      }
      best[side] = chosen;
    }
    for (let k = 0; k < 2; k++) best = best.map((l, side) => refine(l, side));
    return { corners: corners(best), borders: best.filter(l => l.border).length };
  }

  const corners = q => [cross(q[TOP], q[LEFT]), cross(q[TOP], q[RIGHT]), cross(q[BOTTOM], q[RIGHT]), cross(q[BOTTOM], q[LEFT])];

  const inward = (from, to, side) =>
    side === TOP ? to.y - from.y : side === BOTTOM ? from.y - to.y : side === LEFT ? to.x - from.x : from.x - to.x;

  function cross(flat, steep) {
    const y = (flat.a * steep.b + flat.b) / (1 - flat.a * steep.a);
    return { x: steep.a * y + steep.b, y };
  }

  const area = (a, b, c, d) => Math.abs((c.x - a.x) * (d.y - b.y) - (d.x - b.x) * (c.y - a.y)) / 2;

  return { detect };
})();
