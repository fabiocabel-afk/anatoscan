/* AnatoScan — motor de medidas (sem câmera, sem tela).
 * Recebe a silhueta (máscara) e os 33 pontos do MediaPipe Pose e devolve
 * medidas em "unidades de altura" (fração da altura em pixels). A conversão
 * para centímetros só acontece em calcular(), multiplicando pela altura
 * informada — por isso corrigir a altura recalcula tudo sem novo escaneamento.
 */
(function (root) {
  'use strict';

  const L = {
    NOSE: 0, EAR_L: 7, EAR_R: 8, MOUTH_L: 9, MOUTH_R: 10,
    PINKY_L: 17, PINKY_R: 18, INDEX_L: 19, INDEX_R: 20, THUMB_L: 21, THUMB_R: 22,
    SH_L: 11, SH_R: 12, EL_L: 13, EL_R: 14, WR_L: 15, WR_R: 16,
    HIP_L: 23, HIP_R: 24, KN_L: 25, KN_R: 26, AN_L: 27, AN_R: 28,
    HEEL_L: 29, HEEL_R: 30, FT_L: 31, FT_R: 32
  };

  // Grade de níveis do tronco: f = 0 no ombro, f = 1 no quadril (articulações).
  const GRADE = { f0: -0.40, f1: 1.60, passo: 0.01 };
  const NG = Math.round((GRADE.f1 - GRADE.f0) / GRADE.passo) + 1;
  const idxDe = f => Math.round((f - GRADE.f0) / GRADE.passo);
  const fDe = i => +(GRADE.f0 + i * GRADE.passo).toFixed(4);

  function Mascara(dados, w, h, limiar) {
    this.d = dados; this.w = w; this.h = h; this.t = limiar == null ? 128 : limiar;
  }
  // Valor suave (0..255) com interpolação bilinear — permite bordas abaixo do pixel.
  Mascara.prototype.val = function (x, y) {
    if (x < 0 || y < 0 || x > this.w - 1 || y > this.h - 1) return 0;
    const x0 = Math.floor(x), y0 = Math.floor(y), x1 = Math.min(x0 + 1, this.w - 1), y1 = Math.min(y0 + 1, this.h - 1);
    const fx = x - x0, fy = y - y0, d = this.d, w = this.w;
    const a = d[y0 * w + x0] * (1 - fx) + d[y0 * w + x1] * fx;
    const b = d[y1 * w + x0] * (1 - fx) + d[y1 * w + x1] * fx;
    return a * (1 - fy) + b * fy;
  };
  Mascara.prototype.em = function (x, y) {
    x = Math.round(x); y = Math.round(y);
    if (x < 0 || y < 0 || x >= this.w || y >= this.h) return false;
    return this.d[y * this.w + x] >= this.t;
  };

  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const meio = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
  const interp = (a, b, t) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });

  function pontos(lm, w, h) {
    const P = {};
    for (const k in L) {
      const p = lm[L[k]];
      P[k] = { x: p.x * w, y: p.y * h, v: p.visibility == null ? 1 : p.visibility };
    }
    return P;
  }

  // Trecho horizontal contínuo da silhueta que passa (perto) de cx na linha y.
  // limE/limD (opcionais) cortam o trecho — usados para não somar o braço encostado ao tronco.
  function trecho(m, y, cx, limE, limD) {
    y = Math.round(y);
    if (y < 0 || y >= m.h) return null;
    const x = Math.round(cx), R = Math.max(3, Math.round(m.w * 0.01));
    let achou = -1;
    for (let d = 0; d <= R; d++) {
      if (m.em(x + d, y)) { achou = x + d; break; }
      if (m.em(x - d, y)) { achou = x - d; break; }
    }
    if (achou < 0) return null;
    let x0 = achou, x1 = achou;
    while (m.em(x0 - 1, y)) x0--;
    while (m.em(x1 + 1, y)) x1++;
    let cE = false, cD = false;
    if (limE != null && x0 < limE) { x0 = Math.ceil(limE); cE = true; }
    if (limD != null && x1 > limD) { x1 = Math.floor(limD); cD = true; }
    if (x1 < x0) return null;
    // largura com borda suave: soma da cobertura dos pixels do trecho e vizinhos (sem vizinhos do lado cortado)
    let soma = 0;
    for (let xx = x0 - (cE ? 0 : 2); xx <= x1 + (cD ? 0 : 2); xx++) if (xx >= 0 && xx < m.w) soma += m.d[y * m.w + xx];
    return { x0, x1, y, w: soma / 255, cortado: cE || cD };
  }

  // Largura do membro perpendicular ao segmento a→b, no ponto t (0..1).
  // Devolve também cada metade (pos = lado +n, neg = lado −n). parar(x,y) opcional interrompe a linha.
  function perpendicular(m, a, b, t, parar) {
    const p = interp(a, b, t);
    const dx = b.x - a.x, dy = b.y - a.y, Lm = Math.hypot(dx, dy) || 1;
    const nx = -dy / Lm, ny = dx / Lm;
    if (!m.em(p.x, p.y)) return null;
    const lim = m.w + m.h;
    const pode = u => !parar || !parar(p.x + nx * u, p.y + ny * u);
    let s1 = 0; while (s1 < lim && pode(s1 + 0.5) && m.em(p.x + nx * (s1 + 0.5), p.y + ny * (s1 + 0.5))) s1 += 0.5;
    let s2 = 0; while (s2 < lim && pode(-(s2 + 0.5)) && m.em(p.x - nx * (s2 + 0.5), p.y - ny * (s2 + 0.5))) s2 += 0.5;
    const cortado = (!pode(s1 + 0.5) && m.em(p.x + nx * (s1 + 0.5), p.y + ny * (s1 + 0.5))) ||
      (!pode(-(s2 + 0.5)) && m.em(p.x - nx * (s2 + 0.5), p.y - ny * (s2 + 0.5)));
    // largura com borda suave: integral da cobertura ao longo da linha (passo 0,25 px)
    let pos = 0, neg = 0;
    for (let u = 0.125; u <= s1 + 2; u += 0.25) { if (!pode(u)) break; pos += m.val(p.x + nx * u, p.y + ny * u); }
    for (let u = 0.125; u <= s2 + 2; u += 0.25) { if (!pode(-u)) break; neg += m.val(p.x - nx * u, p.y - ny * u); }
    pos *= 0.25 / 255; neg *= 0.25 / 255;
    return { w: pos + neg, pos, neg, nx, ny, p, t, cortado, a: { x: p.x + nx * s1, y: p.y + ny * s1 }, b: { x: p.x - nx * s2, y: p.y - ny * s2 } };
  }

  // Braço/antebraço/punho: o lado de FORA nunca encosta em nada (braços em A).
  // Se o lado de dentro ficou muito maior que o de fora, o braço encostou no tronco:
  // usa o lado de fora espelhado (o osso fica perto do meio do braço).
  function membroLivre(m, a, b, t, cxCorpo) {
    const r = perpendicular(m, a, b, t);
    if (!r) return null;
    const posDentro = r.nx * (cxCorpo - r.p.x) > 0;
    const dentro = posDentro ? r.pos : r.neg, fora = posDentro ? r.neg : r.pos;
    r.fora = fora;
    // Só conta como encostado se a linha atravessou o tronco até perto do meio do corpo.
    const ateMeio = Math.abs(cxCorpo - r.p.x) / Math.max(Math.abs(r.nx), 0.2);
    if (dentro > ateMeio * 0.9) {
      r.encostado = true; r.w = 2 * fora;
      r.a = { x: r.p.x + r.nx * fora, y: r.p.y + r.ny * fora };
      r.b = { x: r.p.x - r.nx * fora, y: r.p.y - r.ny * fora };
    }
    return r;
  }

  // Régua que não muda quando a pessoa olha para cima: distância ombro → tornozelo (px).
  function reguaOmbroTornozelo(P, vista) {
    const d = s => dist(P['SH' + s], P['AN' + s]);
    if (vista === 'frente') return (d('_L') + d('_R')) / 2;
    const vis = s => P['SH' + s].v + P['AN' + s].v;
    return d(vis('_L') >= vis('_R') ? '_L' : '_R');
  }

  /* Pescoço com a CABEÇA PARA CIMA (a barba/queixo saem da frente do pescoço).
     Procura a parte mais estreita entre os ombros e a cabeça. Valor em "réguas ombro→tornozelo". */
  function olhandoParaCima(P, T) {
    const orelhas = [P.EAR_L, P.EAR_R].filter(e => e.v >= 0.5);
    if (!orelhas.length || P.NOSE.v < 0.5) return false;
    const ey = orelhas.reduce((a, e) => a + e.y, 0) / orelhas.length;
    return P.NOSE.y < ey - 0.02 * T;
  }
  function pescocoCabecaParaCima(m, lm, vista) {
    const P = pontos(lm, m.w, m.h);
    const sh = meio(P.SH_L, P.SH_R), hp = meio(P.HIP_L, P.HIP_R), T = hp.y - sh.y;
    if (T < 10) return { ok: false, motivo: 'tronco' };
    if (!olhandoParaCima(P, T)) return { ok: false, motivo: 'cabecaReta' };
    const regua = reguaOmbroTornozelo(P, vista);
    let melhor = null;
    for (let y = sh.y - 0.05 * T; y >= sh.y - 0.45 * T; y -= 1) {
      const r = trecho(m, y, sh.x);
      if (!r) continue;
      if (!melhor || r.w < melhor.w) melhor = r;
    }
    if (!melhor) return { ok: false, motivo: 'semPescoco' };
    return { ok: true, w: melhor.w / regua, linha: [melhor.x0, melhor.x1, melhor.y] };
  }

  /* Mãos inteiras na imagem: pontos da mão dentro da imagem e a silhueta continua além do punho
     por um comprimento de mão (se uma porta ou móvel cortar a mão, a silhueta termina antes). */
  function maoInteira(m, P, suf) {
    const EL = P['EL' + suf], WR = P['WR' + suf], IX = P['INDEX' + suf], PK = P['PINKY' + suf];
    if (WR.v < 0.5) return { ok: false, motivo: 'invisivel' };
    const borda = 0.015;
    for (const p of [WR, IX, PK]) if (p.v >= 0.5 && (p.x < borda * m.w || p.x > (1 - borda) * m.w || p.y < borda * m.h || p.y > (1 - borda) * m.h)) return { ok: false, motivo: 'borda' };
    const ante = dist(EL, WR) || 1;
    const dx = (WR.x - EL.x) / ante, dy = (WR.y - EL.y) / ante;
    if (!m.em(WR.x, WR.y)) return { ok: false, motivo: 'cortada' };
    let u = 0; while (u < ante && m.em(WR.x + dx * (u + 1), WR.y + dy * (u + 1))) u += 1;
    return u >= 0.45 * ante ? { ok: true, compr: u / ante } : { ok: false, motivo: 'cortada', compr: u / ante };
  }
  // Com o braço esticado para frente e a mão de lado: polegar acima do mindinho.
  function polegarParaCima(P, suf, T) {
    const TH = P['THUMB' + suf], PK = P['PINKY' + suf];
    if (TH.v < 0.5 || PK.v < 0.5) return null; // não dá para saber: não reclama
    return TH.y < PK.y - 0.03 * T;
  }

  // Para que lado a pessoa está virada (imagem sem espelho): nariz à direita do ombro → lado DIREITO
  // do corpo fica para a câmera. Retorna 'dir' | 'esq' | null.
  function ladoPerto(P, T) {
    const dx = P.NOSE.x - (P.SH_L.x + P.SH_R.x) / 2;
    if (Math.abs(dx) < 0.05 * T) return null;
    return dx > 0 ? 'dir' : 'esq';
  }
  // Braço esticado para frente (punho na altura do ombro e longe dele na horizontal).
  function estaLevantado(P, suf, T) {
    const SH = P['SH' + suf], WR = P['WR' + suf];
    return Math.abs(WR.y - SH.y) < 0.35 * T && Math.abs(WR.x - SH.x) > 0.6 * T;
  }
  // Qual braço levantado medir: o do lado da câmera; se só o outro estiver levantado, ele.
  function bracoLevantado(P, T) {
    const lp = ladoPerto(P, T);
    const perto = lp === 'esq' ? '_L' : '_R', longe = perto === '_R' ? '_L' : '_R';
    if (estaLevantado(P, perto, T)) return perto;
    if (estaLevantado(P, longe, T)) return longe;
    return null;
  }
  // Braço na horizontal: o lado de CIMA fica livre; se o de baixo for muito maior, encostou em algo.
  function livreEmCima(m, a, b, t) {
    const r = perpendicular(m, a, b, t);
    if (!r) return null;
    const posCima = r.ny < 0;
    const cima = posCima ? r.pos : r.neg, baixo = posCima ? r.neg : r.pos;
    if (baixo > cima * 1.8 + 1.5) {
      r.encostado = true; r.w = 2 * cima;
      r.a = { x: r.p.x + r.nx * cima, y: r.p.y + r.ny * cima };
      r.b = { x: r.p.x - r.nx * cima, y: r.p.y - r.ny * cima };
    }
    return r;
  }

  /* Distância (px) entre cada braço e o tronco, de frente: menor vão no cotovelo, meio do antebraço e punho. */
  function folgaBracos(m, lm) {
    const P = pontos(lm, m.w, m.h);
    const sh = meio(P.SH_L, P.SH_R), hp = meio(P.HIP_L, P.HIP_R), T = hp.y - sh.y;
    if (T < 10) return null;
    const centroX = f => f <= 0 ? sh.x : f >= 1 ? hp.x : sh.x + (hp.x - sh.x) * f;
    const res = {};
    for (const [lado, s] of [['esq', '_L'], ['dir', '_R']]) {
      const EL = P['EL' + s], WR = P['WR' + s];
      let menor = Infinity;
      for (const p of [EL, interp(EL, WR, 0.5), WR]) {
        const f = (p.y - sh.y) / T;
        if (f < 0.2 || f > 1.3) continue;
        const tr = trecho(m, p.y, centroX(f));
        if (!tr) continue;
        if (p.x >= tr.x0 - 1 && p.x <= tr.x1 + 1) { menor = 0; break; }
        const ar = trecho(m, p.y, p.x);
        if (!ar) continue;
        const vao = p.x > tr.x1 ? ar.x0 - tr.x1 - 1 : tr.x0 - ar.x1 - 1;
        menor = Math.min(menor, Math.max(0, vao));
      }
      res[lado] = menor === Infinity ? null : menor;
      // perto da axila (70% do caminho ombro→cotovelo): o braço não pode encostar
      const SH = P['SH' + s], ax = interp(SH, EL, 0.7), fa = (ax.y - sh.y) / T;
      let vAx = null;
      if (fa > 0.05 && fa < 1.2) {
        const tr = trecho(m, ax.y, centroX(fa));
        if (tr && ax.x >= tr.x0 - 1 && ax.x <= tr.x1 + 1) vAx = 0;
        else if (tr) { const ar = trecho(m, ax.y, ax.x); if (ar) vAx = Math.max(0, ax.x > tr.x1 ? ar.x0 - tr.x1 - 1 : tr.x0 - ar.x1 - 1); }
      }
      res['axila_' + lado] = vAx;
    }
    return res;
  }

  function faixa(t0, t1, modo, medir) {
    let melhor = null; const todos = [];
    for (let t = t0; t <= t1 + 1e-9; t += 0.025) {
      const r = medir(t);
      if (!r) continue;
      todos.push(r);
      if (!melhor || (modo === 'max' ? r.w > melhor.w : r.w < melhor.w)) melhor = r;
    }
    if (modo === 'mediana' && todos.length) { todos.sort((a, b) => a.w - b.w); return todos[todos.length >> 1]; }
    return melhor;
  }
  // Partes finas (punho, tornozelo) conferidas contra a parte grossa vizinha.
  const proporcional = (fino, grosso, a, b) => (fino && grosso && fino.w >= grosso.w * a && fino.w <= grosso.w * b) ? fino : null;

  // Topo da cabeça e base dos pés na silhueta.
  function limitesVerticais(m, P, T) {
    const sw = Math.max(dist(P.SH_L, P.SH_R), dist(P.HIP_L, P.HIP_R), T * 0.35, m.w * 0.04) * 0.8;
    let topo = -1;
    for (let y = 0; y < m.h && topo < 0; y++) {
      let c = 0;
      for (let x = Math.round(P.NOSE.x - sw); x <= P.NOSE.x + sw; x++) {
        if (m.em(x, y) && ++c >= 2) { topo = y; break; }
      }
    }
    const pes = [P.AN_L, P.AN_R, P.HEEL_L, P.HEEL_R, P.FT_L, P.FT_R].map(p => p.x);
    const xa = Math.round(Math.min.apply(null, pes) - sw * 0.6), xb = Math.round(Math.max.apply(null, pes) + sw * 0.6);
    let base = -1;
    for (let y = m.h - 1; y >= 0 && base < 0; y--) {
      let c = 0;
      for (let x = xa; x <= xb; x++) {
        if (m.em(x, y) && ++c >= 2) { base = y; break; }
      }
    }
    if (topo < 0 || base <= topo) return null;
    return { topo, base };
  }

  function anguloBraco(sh, wr) { // 0° = braço caído; 90° = braço na horizontal
    return Math.abs(Math.atan2(wr.x - sh.x, wr.y - sh.y)) * 180 / Math.PI;
  }

  /* Analisa um quadro. vista = 'frente' | 'lado'. Retorna valores normalizados pela altura em px. */
  function analisar(m, lm, vista) {
    const P = pontos(lm, m.w, m.h);
    const sh = meio(P.SH_L, P.SH_R), hp = meio(P.HIP_L, P.HIP_R);
    const yS = sh.y, yH = hp.y, T = yH - yS;
    if (T < 10) return { ok: false, motivo: 'tronco' };
    const lv = limitesVerticais(m, P, T);
    if (!lv) return { ok: false, motivo: 'silhueta' };
    const H = lv.base - lv.topo + 1;
    // Confere a silhueta com os pontos do corpo: se ela "perdeu" a cabeça ou os pés, descarta o quadro.
    const pesc = Math.max(yS - P.NOSE.y, T * 0.2);
    if (lv.topo > P.NOSE.y - 0.75 * pesc + 0.6 * pesc) return { ok: false, motivo: 'mascaraCabeca' };
    const pesV = [P.HEEL_L, P.HEEL_R, P.FT_L, P.FT_R].filter(p => p.v >= 0.5).map(p => p.y);
    if (pesV.length && lv.base < Math.max.apply(null, pesV) - 0.25 * pesc) return { ok: false, motivo: 'mascaraPes' };
    const avisos = [];

    const centroX = f => f <= 0 ? sh.x : f >= 1 ? hp.x : sh.x + (hp.x - sh.x) * f;
    const esc = { tronco: T / H, refSA: reguaOmbroTornozelo(P, vista) / H };
    const membros = {};
    const n = v => (v ? v.w / H : null);
    const bordasBraco = []; // limites que o tronco não pode passar (braço encostado)

    if (vista === 'frente') {
      for (const [lado, s] of [['esq', '_L'], ['dir', '_R']]) {
        const SH = P['SH' + s], EL = P['EL' + s], WR = P['WR' + s], HI = P['HIP' + s], KN = P['KN' + s], AN = P['AN' + s];
        const br = membroLivre(m, SH, EL, 0.5, sh.x);
        const ab = faixa(0.1, 0.4, 'max', t => membroLivre(m, EL, WR, t, sh.x));
        const pu = proporcional(faixa(0.85, 0.95, 'mediana', t => membroLivre(m, EL, WR, t, sh.x)), ab, 0.45, 0.85);
        // Pernas: cada uma só até a linha do meio do corpo (coxas encostadas não somam).
        const sg = Math.sign(HI.x - hp.x) || (lado === 'esq' ? 1 : -1);
        const meioCorpo = (x) => (x - hp.x) * sg < 0;
        const cx = perpendicular(m, HI, KN, 0.5, meioCorpo); // meio entre virilha e joelho
        const pa = faixa(0.15, 0.5, 'max', t => perpendicular(m, KN, AN, t, meioCorpo));
        const to = proporcional(faixa(0.85, 0.95, 'mediana', t => perpendicular(m, KN, AN, t, meioCorpo)), pa, 0.45, 0.85);
        esc['braco_' + lado] = n(br); esc['antebraco_' + lado] = n(ab); esc['punho_' + lado] = n(pu);
        esc['coxa_' + lado] = n(cx); esc['panturrilha_' + lado] = n(pa); esc['tornozelo_' + lado] = n(to);
        membros['braco_' + lado] = br; membros['antebraco_' + lado] = ab; membros['punho_' + lado] = pu;
        membros['coxa_' + lado] = cx; membros['panturrilha_' + lado] = pa; membros['tornozelo_' + lado] = to;
        esc['umero_' + lado] = dist(SH, EL) / H; esc['antebracoComp_' + lado] = dist(EL, WR) / H;
        esc['femur_' + lado] = dist(HI, KN) / H; esc['tibia_' + lado] = dist(KN, AN) / H;
        if ((br && br.encostado) || (ab && ab.encostado)) avisos.push('bracoEncostado');
        if (cx && cx.cortado) avisos.push('coxasEncostadas');
        // Linha interna do braço (eixo − metade de fora), do ombro até a mão.
        const hU = br ? br.fora : null, hF = ab ? ab.fora : (pu ? pu.fora : null);
        if (hU != null && hF != null) {
          const MAO = { x: WR.x + (WR.x - EL.x) * 0.35, y: WR.y + (WR.y - EL.y) * 0.35 };
          const lado1 = Math.sign(SH.x - sh.x) || 1;
          bordasBraco.push({ sg: lado1, pts: [[SH, hU], [EL, (hU + hF) / 2], [WR, hF], [MAO, hF]] });
        }
      }
      esc.ombros = dist(P.SH_L, P.SH_R) / H;
      esc.quadrilLarg = dist(P.HIP_L, P.HIP_R) / H;
    } else if (vista === 'braco') {
      // Braço esticado para FRENTE, de lado para a câmera: mede a espessura vista de lado.
      const suf = bracoLevantado(P, T);
      if (!suf) return { ok: false, motivo: 'bracoAbaixado' };
      const SH = P['SH' + suf], EL = P['EL' + suf], WR = P['WR' + suf];
      const br = livreEmCima(m, SH, EL, 0.5);
      const ab = faixa(0.1, 0.4, 'max', t => livreEmCima(m, EL, WR, t));
      const pu = proporcional(faixa(0.85, 0.95, 'mediana', t => livreEmCima(m, EL, WR, t)), ab, 0.45, 0.85);
      esc.braco = n(br); esc.antebraco = n(ab); esc.punho = n(pu);
      esc.bracoComp = (dist(SH, EL) + dist(EL, WR)) / H;
      membros.braco = br; membros.antebraco = ab; membros.punho = pu;
    } else {
      const vis = s => P['HIP' + s].v + P['KN' + s].v + P['AN' + s].v;
      const s = vis('_L') >= vis('_R') ? '_L' : '_R';
      const HI = P['HIP' + s], KN = P['KN' + s], AN = P['AN' + s];
      const cx = perpendicular(m, HI, KN, 0.5);
      const pa = faixa(0.15, 0.5, 'max', t => perpendicular(m, KN, AN, t));
      const to = proporcional(faixa(0.85, 0.95, 'mediana', t => perpendicular(m, KN, AN, t)), pa, 0.45, 0.95);
      esc.coxa = n(cx); esc.panturrilha = n(pa); esc.tornozelo = n(to);
      membros.coxa = cx; membros.panturrilha = pa; membros.tornozelo = to;
    }

    // Onde o braço passa numa linha y, o tronco não pode ir além da borda de dentro do braço.
    function limitesTronco(y) {
      let limE = null, limD = null;
      for (const bb of bordasBraco) {
        const pts = bb.pts;
        for (let k = 0; k < pts.length - 1; k++) {
          const [A, ha] = pts[k], [B, hb] = pts[k + 1];
          if (y < Math.min(A.y, B.y) || y > Math.max(A.y, B.y) || A.y === B.y) continue;
          const u = (y - A.y) / (B.y - A.y), x = A.x + (B.x - A.x) * u, h = ha + (hb - ha) * u;
          const borda = x - bb.sg * h;
          if (bb.sg > 0) limD = limD == null ? borda : Math.min(limD, borda);
          else limE = limE == null ? borda : Math.max(limE, borda);
          break;
        }
      }
      return [limE, limD];
    }

    // De lado com braço esticado para frente: onde o braço passa encostado no tronco,
    // a linha é descartada e preenchida pelas linhas de cima e de baixo (interpolação).
    const bracosFrente = [];
    if (vista === 'lado') {
      for (const sf of ['_L', '_R']) {
        // braço para frente (mesmo que abaixo do ombro): punho longe na horizontal e acima do quadril
        const dxw = Math.abs(P['WR' + sf].x - P['SH' + sf].x), dyw = P['WR' + sf].y - P['SH' + sf].y;
        if (!(dxw > 0.5 * T && dyw < 0.6 * T)) continue;
        const SH = P['SH' + sf], EL = P['EL' + sf], WR = P['WR' + sf];
        const br = livreEmCima(m, SH, EL, 0.5), ab = livreEmCima(m, EL, WR, 0.3);
        const hU = (br ? br.w / 2 : 0.1 * T) * 1.15, hF = (ab ? ab.w / 2 : 0.08 * T) * 1.15;
        const MAO = { x: WR.x + (WR.x - EL.x) * 0.35, y: WR.y + (WR.y - EL.y) * 0.35 };
        bracosFrente.push({ fwd: Math.sign(WR.x - SH.x) || 1, segs: [[SH, EL, hU], [EL, WR, hF], [WR, MAO, hF]] });
      }
    }
    function bracoNaLinha(y, bf) { // intervalo [x0,x1] ocupado pelo braço na linha y
      let x0 = Infinity, x1 = -Infinity;
      for (const [A, B, h] of bf.segs) {
        const dx = B.x - A.x, dy = B.y - A.y, L2 = dx * dx + dy * dy || 1;
        const xa = Math.min(A.x, B.x) - h, xb = Math.max(A.x, B.x) + h;
        for (let x = xa; x <= xb; x += 1) {
          let u = ((x - A.x) * dx + (y - A.y) * dy) / L2; u = Math.max(0, Math.min(1, u));
          if (Math.hypot(x - (A.x + dx * u), y - (A.y + dy * u)) <= h) { if (x < x0) x0 = x; if (x > x1) x1 = x; }
        }
      }
      return x0 <= x1 ? [x0, x1] : null;
    }

    const perfil = new Array(NG).fill(null);
    const linhas = new Array(NG).fill(null);
    const contaminado = new Array(NG).fill(false);
    let virilha = null;
    for (let i = 0; i < NG; i++) {
      const f = fDe(i), y = yS + f * T;
      if (y < lv.topo || y > lv.base) continue;
      if (virilha != null) continue;
      let [limE, limD] = f > 0.1 ? limitesTronco(y) : [null, null];
      let sujo = false;
      if (f > 0.02) for (const bf of bracosFrente) {
        const iv = bracoNaLinha(y, bf);
        if (!iv) continue;
        const cx = centroX(f), perto = bf.fwd > 0 ? iv[0] : iv[1];
        if ((perto - cx) * bf.fwd < 0.25 * T) { sujo = true; break; } // braço colado no tronco nesta linha
        if (bf.fwd > 0) limD = limD == null ? perto - 1 : Math.min(limD, perto - 1);
        else limE = limE == null ? perto + 1 : Math.max(limE, perto + 1);
      }
      const r = trecho(m, y, centroX(f), limE, limD);
      if (!r) { if (f > 0.6) virilha = f; continue; }
      if (sujo) { contaminado[i] = true; continue; }
      perfil[i] = r.w / H;
      linhas[i] = [r.x0, r.x1, r.y];
    }
    // preenche as linhas descartadas (até 0,4 do tronco) com as vizinhas limpas
    for (let i = 0; i < NG; i++) {
      if (!contaminado[i] || perfil[i] != null) continue;
      let a = i - 1; while (a >= 0 && perfil[a] == null) a--;
      let b = i + 1; while (b < NG && perfil[b] == null && (contaminado[b] || b - i < 3)) b++;
      if (a < 0 || b >= NG || perfil[b] == null || b - a > 40) continue;
      const u = (i - a) / (b - a);
      perfil[i] = perfil[a] + (perfil[b] - perfil[a]) * u;
      if (linhas[a] && linhas[b]) linhas[i] = [linhas[a][0] + (linhas[b][0] - linhas[a][0]) * u, linhas[a][1] + (linhas[b][1] - linhas[a][1]) * u, yS + fDe(i) * T];
    }

    // Pescoço: só a parte de baixo do trecho boca→ombro (evita queixo e mandíbula).
    const boca = meio(P.MOUTH_L, P.MOUTH_R);
    const gap = yS - boca.y;
    const pescoco = [(boca.y + 0.25 * gap - yS) / T, (yS - 0.15 * gap - yS) / T];
    let pMin = null, pIdx = null;
    for (let i = idxDe(pescoco[0]); i <= idxDe(pescoco[1]); i++) {
      if (i >= 0 && i < NG && perfil[i] != null && (pMin == null || perfil[i] < pMin)) { pMin = perfil[i]; pIdx = i; }
    }
    esc.pescoco = pMin;

    return {
      ok: true, vista, H, topo: lv.topo, base: lv.base, yS, yH, T, ladoPerto: vista === 'frente' ? null : ladoPerto(P, T),
      perfil, virilha, faixaPescoco: pescoco, esc, avisos: Array.from(new Set(avisos)),
      razaoOmbros: dist(P.SH_L, P.SH_R) / T,
      desenho: { w: m.w, h: m.h, linhas, pescocoIdx: pIdx, membros }
    };
  }

  function mediana(arr) {
    const a = arr.filter(v => v != null && isFinite(v)).sort((x, y) => x - y);
    if (!a.length) return null;
    const k = a.length >> 1;
    return a.length % 2 ? a[k] : (a[k - 1] + a[k]) / 2;
  }

  // Junta vários quadros (mediana) para reduzir ruído.
  function agregar(lista) {
    lista = lista.filter(a => a && a.ok);
    if (!lista.length) return null;
    const metade = Math.ceil(lista.length / 2);
    const perfil = new Array(NG).fill(null);
    for (let i = 0; i < NG; i++) {
      const vals = lista.map(a => a.perfil[i]).filter(v => v != null);
      perfil[i] = vals.length >= metade ? mediana(vals) : null;
    }
    const chaves = new Set();
    lista.forEach(a => Object.keys(a.esc).forEach(k => chaves.add(k)));
    const esc = {};
    chaves.forEach(k => { esc[k] = mediana(lista.map(a => a.esc[k])); });
    const avisos = new Set();
    lista.forEach(a => a.avisos.forEach(x => { if (lista.filter(b => b.avisos.includes(x)).length >= metade) avisos.add(x); }));
    const ultimo = lista[lista.length - 1];
    return {
      vista: ultimo.vista, quadros: lista.length, perfil, esc,
      ladoPerto: (() => { const c = { dir: 0, esq: 0 }; lista.forEach(a => { if (a.ladoPerto) c[a.ladoPerto]++; }); return c.dir || c.esq ? (c.dir >= c.esq ? 'dir' : 'esq') : null; })(),
      virilha: mediana(lista.map(a => a.virilha)),
      razaoOmbros: mediana(lista.map(a => a.razaoOmbros)),
      avisos: Array.from(avisos), desenho: ultimo.desenho, yS: ultimo.yS, T: ultimo.T
    };
  }

  function elipse(largura, profundidade) { // perímetro (Ramanujan)
    const a = largura / 2, b = profundidade / 2;
    return Math.PI * (3 * (a + b) - Math.sqrt((3 * a + b) * (a + 3 * b)));
  }

  const r1 = v => (v == null || !isFinite(v) ? null : Math.round(v * 10) / 10);

  /* Converte frente + lado em centímetros. */
  function calcular(frente, lado, alturaCm, calib, extra) {
    calib = calib || {}; extra = extra || {};
    const bracosLado = extra.bracos || {};
    const k = alturaCm;
    const avisos = [];
    const circ = {}, comp = {}, niveis = {};
    const ft = frente.perfil, ld = lado ? lado.perfil : null;
    const cT = new Array(NG).fill(null);
    for (let i = 0; i < NG; i++) {
      if (ft[i] != null && ld && ld[i] != null) cT[i] = elipse(ft[i], ld[i]) * k;
    }
    const tronco = (nome, f0, f1, modo) => {
      let melhor = null, bi = null; const vals = [];
      for (let i = Math.max(0, idxDe(f0)); i <= Math.min(NG - 1, idxDe(f1)); i++) {
        if (cT[i] == null) continue;
        vals.push(cT[i]);
        if (modo !== 'mediana' && (melhor == null || (modo === 'max' ? cT[i] > melhor : cT[i] < melhor))) { melhor = cT[i]; bi = i; }
      }
      if (modo === 'mediana') { melhor = mediana(vals); bi = idxDe((f0 + f1) / 2); }
      if (melhor == null) { circ[nome] = null; return; }
      niveis[nome] = fDe(bi);
      circ[nome] = { cm: r1(melhor), largura: r1(ft[bi] * k), profundidade: r1(ld[bi] * k), metodo: 'frente+lado' };
    };
    tronco('peito', 0.30, 0.34, 'mediana');
    tronco('cintura', 0.45, 0.85, 'min');
    tronco('abdomen', 0.71, 0.75, 'mediana');
    const fimQuadril = Math.min(frente.virilha != null ? frente.virilha - 0.02 : 1.3, 1.45);
    tronco('quadril', 0.80, fimQuadril, 'max');

    const fe = frente.esc, le = lado ? lado.esc : {};
    const pc = extra.pescoco || {};
    if (pc.frente != null && fe.refSA) {
      const w = pc.frente * fe.refSA;
      let d = pc.lado != null && le.refSA ? pc.lado * le.refSA : w * 1.05;
      d = Math.min(Math.max(d, w * 0.8), w * 1.3);
      circ.pescoco = { cm: r1(elipse(w, d) * k), largura: r1(w * k), profundidade: r1(d * k), metodo: pc.lado != null ? 'cabeça para cima' : 'cabeça para cima (só de frente)' };
    } else if (fe.pescoco != null && le.pescoco != null) {
      // pescoço: a profundidade costuma ser parecida com a largura; limita para não pegar queixo/nuca
      const d = Math.min(Math.max(le.pescoco, fe.pescoco * 0.8), fe.pescoco * 1.3);
      circ.pescoco = { cm: r1(elipse(fe.pescoco, d) * k), largura: r1(fe.pescoco * k), profundidade: r1(d * k), metodo: 'frente+lado' };
    } else circ.pescoco = null;

    for (const lad of ['dir', 'esq']) {
      const bl = bracosLado[lad];
      for (const p of ['braco', 'antebraco', 'punho']) {
        const w = fe[p + '_' + lad], d = bl && bl.esc ? bl.esc[p] : null;
        if (w == null) { circ[p + '_' + lad] = null; continue; }
        circ[p + '_' + lad] = (d != null && d / w >= 0.6 && d / w <= 1.7)
          ? { cm: r1(elipse(w, d) * k), largura: r1(w * k), profundidade: r1(d * k), metodo: 'frente+lado' }
          : { cm: r1(Math.PI * w * k), largura: r1(w * k), metodo: 'frente (seção redonda)' };
      }
      for (const p of ['coxa', 'panturrilha', 'tornozelo']) {
        const w = fe[p + '_' + lad], d = le[p];
        if (w == null) { circ[p + '_' + lad] = null; continue; }
        circ[p + '_' + lad] = d != null
          ? { cm: r1(elipse(w, d) * k), largura: r1(w * k), profundidade: r1(d * k), metodo: 'frente+lado' }
          : { cm: r1(Math.PI * w * k), largura: r1(w * k), metodo: 'frente (seção redonda)' };
      }
    }

    // Faixa possível para um corpo humano (circunferência ÷ altura). Fora disso: "não confiável".
    const FAIXA = { pescoco: [0.17, 0.31], peito: [0.42, 0.90], cintura: [0.33, 0.90], abdomen: [0.33, 0.90], quadril: [0.42, 0.90],
      braco: [0.12, 0.31], antebraco: [0.11, 0.24], punho: [0.08, 0.145], coxa: [0.20, 0.50], panturrilha: [0.16, 0.31], tornozelo: [0.10, 0.21] };
    for (const kk in circ) {
      const c = circ[kk]; if (!c) continue;
      const fx = FAIXA[kk.replace(/_(dir|esq)$/, '')];
      if (fx && (c.cm / alturaCm < fx[0] || c.cm / alturaCm > fx[1])) { c.naoConfiavel = true; c.cmLido = c.cm; c.cm = null; }
    }
    // Lados muito diferentes (> 12%): marca para conferir.
    for (const b of ['braco', 'antebraco', 'punho', 'coxa', 'panturrilha', 'tornozelo']) {
      const d = circ[b + '_dir'], e = circ[b + '_esq'];
      if (d && e && d.cm && e.cm && Math.abs(d.cm - e.cm) / Math.min(d.cm, e.cm) > 0.12) { d.ladosDiferentes = e.ladosDiferentes = true; }
    }

    // Calibração pessoal (fator por tipo de medida, vale para os dois lados)
    for (const kk in circ) {
      const c = circ[kk]; if (!c || c.cm == null) continue;
      const f = calib[kk.replace(/_(dir|esq)$/, '')];
      c.cmBruto = c.cm;
      if (f) { c.cm = r1(c.cm * f); c.fator = f; }
    }

    const med2 = (a, b) => (a != null && b != null ? (a + b) / 2 : a != null ? a : b);
    comp.alturaCm = alturaCm;
    comp.larguraOmbros = r1(fe.ombros * k);
    comp.larguraQuadril = r1(fe.quadrilLarg * k);
    comp.tronco = r1(fe.tronco * k);
    comp.braco = r1(med2(fe.umero_esq, fe.umero_dir) * k);
    comp.antebraco = r1(med2(fe.antebracoComp_esq, fe.antebracoComp_dir) * k);
    comp.coxa = r1(med2(fe.femur_esq, fe.femur_dir) * k);
    comp.perna = r1(med2(fe.tibia_esq, fe.tibia_dir) * k);

    const perfilTronco = [];
    for (let f = -0.2; f <= 1.3001; f += 0.05) {
      const i = idxDe(f);
      if (ft[i] == null) continue;
      perfilTronco.push({ nivel: +f.toFixed(2), larguraCm: r1(ft[i] * k), profundidadeCm: ld && ld[i] != null ? r1(ld[i] * k) : null });
    }

    (frente.avisos || []).forEach(a => avisos.push(a));
    if (lado && !circ.peito && circ.abdomen) avisos.push('peitoCoberto');
    if (!lado) avisos.push('semLado');
    else if (lado.razaoOmbros != null && frente.razaoOmbros != null && lado.razaoOmbros > frente.razaoOmbros * 0.35) avisos.push('ladoIncompleto');

    return { circ, comp, niveis, perfilTronco, avisos };
  }

  const api = { L, GRADE, NG, idxDe, fDe, Mascara, pontos, trecho, perpendicular, faixa, limitesVerticais, folgaBracos, ladoPerto, estaLevantado, bracoLevantado,
    maoInteira, polegarParaCima, olhandoParaCima, pescocoCabecaParaCima, reguaOmbroTornozelo,
    anguloBraco, analisar, agregar, calcular, elipse, mediana, dist, meio };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Medidas = api;
})(typeof self !== 'undefined' ? self : this);
