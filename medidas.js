/* AnatoScan — motor de medidas (sem câmera, sem tela).
 * Recebe a silhueta (máscara) e os 33 pontos do MediaPipe Pose e devolve
 * medidas em "unidades de altura" (fração da altura em pixels). A conversão
 * para centímetros só acontece em calcular(), multiplicando pela altura
 * informada — por isso corrigir a altura recalcula tudo sem novo escaneamento.
 */
(function (root) {
  'use strict';

  const L = {
    NOSE: 0, MOUTH_L: 9, MOUTH_R: 10,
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
  function trecho(m, y, cx) {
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
    // largura com borda suave: soma da cobertura dos pixels do trecho e vizinhos
    let soma = 0;
    for (let xx = x0 - 2; xx <= x1 + 2; xx++) if (xx >= 0 && xx < m.w) soma += m.d[y * m.w + xx];
    return { x0, x1, y, w: soma / 255 };
  }

  // Largura do membro perpendicular ao segmento a→b, no ponto t (0..1).
  function perpendicular(m, a, b, t) {
    const p = interp(a, b, t);
    const dx = b.x - a.x, dy = b.y - a.y, Lm = Math.hypot(dx, dy) || 1;
    const nx = -dy / Lm, ny = dx / Lm;
    if (!m.em(p.x, p.y)) return null;
    const lim = m.w + m.h;
    let s1 = 0; while (s1 < lim && m.em(p.x + nx * (s1 + 0.5), p.y + ny * (s1 + 0.5))) s1 += 0.5;
    let s2 = 0; while (s2 < lim && m.em(p.x - nx * (s2 + 0.5), p.y - ny * (s2 + 0.5))) s2 += 0.5;
    // largura com borda suave: integral da cobertura ao longo da linha (passo 0,25 px)
    let soma = 0;
    for (let u = -s2 - 2; u <= s1 + 2; u += 0.25) soma += m.val(p.x + nx * u, p.y + ny * u);
    return { w: soma * 0.25 / 255, t, a: { x: p.x + nx * s1, y: p.y + ny * s1 }, b: { x: p.x - nx * s2, y: p.y - ny * s2 } };
  }

  function faixa(m, a, b, t0, t1, modo) {
    let melhor = null;
    for (let t = t0; t <= t1 + 1e-9; t += 0.025) {
      const r = perpendicular(m, a, b, t);
      if (!r) continue;
      if (!melhor || (modo === 'max' ? r.w > melhor.w : r.w < melhor.w)) melhor = r;
    }
    return melhor;
  }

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
    const perfil = new Array(NG).fill(null);
    const linhas = new Array(NG).fill(null);
    let virilha = null;
    for (let i = 0; i < NG; i++) {
      const f = fDe(i), y = yS + f * T;
      if (y < lv.topo || y > lv.base) continue;
      if (virilha != null) continue;
      const r = trecho(m, y, centroX(f));
      if (!r) { if (f > 0.6) virilha = f; continue; }
      perfil[i] = r.w / H;
      linhas[i] = [r.x0, r.x1, r.y];
    }

    // Faixa do pescoço: entre a boca e o ombro.
    const boca = meio(P.MOUTH_L, P.MOUTH_R);
    const gap = yS - boca.y;
    const pescoco = [(boca.y + 0.35 * gap - yS) / T, (yS - 0.15 * gap - yS) / T];
    let pMin = null, pIdx = null;
    for (let i = idxDe(pescoco[0]); i <= idxDe(pescoco[1]); i++) {
      if (i >= 0 && i < NG && perfil[i] != null && (pMin == null || perfil[i] < pMin)) { pMin = perfil[i]; pIdx = i; }
    }

    const esc = { pescoco: pMin, tronco: T / H };
    const membros = {};
    const n = v => (v ? v.w / H : null);

    if (vista === 'frente') {
      for (const [lado, s] of [['esq', '_L'], ['dir', '_R']]) {
        const SH = P['SH' + s], EL = P['EL' + s], WR = P['WR' + s], HI = P['HIP' + s], KN = P['KN' + s], AN = P['AN' + s];
        const br = perpendicular(m, SH, EL, 0.5);
        const ab = faixa(m, EL, WR, 0.1, 0.4, 'max');
        const pu = faixa(m, EL, WR, 0.8, 0.95, 'min');
        const cx = perpendicular(m, HI, KN, 0.35);
        const pa = faixa(m, KN, AN, 0.15, 0.5, 'max');
        const to = faixa(m, KN, AN, 0.8, 0.95, 'min');
        esc['braco_' + lado] = n(br); esc['antebraco_' + lado] = n(ab); esc['punho_' + lado] = n(pu);
        esc['coxa_' + lado] = n(cx); esc['panturrilha_' + lado] = n(pa); esc['tornozelo_' + lado] = n(to);
        membros['braco_' + lado] = br; membros['antebraco_' + lado] = ab; membros['punho_' + lado] = pu;
        membros['coxa_' + lado] = cx; membros['panturrilha_' + lado] = pa; membros['tornozelo_' + lado] = to;
        esc['umero_' + lado] = dist(SH, EL) / H; esc['antebracoComp_' + lado] = dist(EL, WR) / H;
        esc['femur_' + lado] = dist(HI, KN) / H; esc['tibia_' + lado] = dist(KN, AN) / H;
        // Braço encostado no tronco? (cotovelo ou punho dentro do trecho do tronco)
        for (const J of [EL, WR]) {
          const f = (J.y - yS) / T;
          if (f > 0 && f < 1.2) {
            const r = trecho(m, J.y, centroX(f));
            if (r && J.x >= r.x0 && J.x <= r.x1) { avisos.push('bracoEncostado'); break; }
          }
        }
        // Coxas encostadas?
        if (cx && cx.w > dist(P.HIP_L, P.HIP_R) * 1.6) avisos.push('coxasEncostadas');
      }
      esc.ombros = dist(P.SH_L, P.SH_R) / H;
      esc.quadrilLarg = dist(P.HIP_L, P.HIP_R) / H;
    } else {
      const vis = s => P['HIP' + s].v + P['KN' + s].v + P['AN' + s].v;
      const s = vis('_L') >= vis('_R') ? '_L' : '_R';
      const HI = P['HIP' + s], KN = P['KN' + s], AN = P['AN' + s];
      const cx = perpendicular(m, HI, KN, 0.35);
      const pa = faixa(m, KN, AN, 0.15, 0.5, 'max');
      const to = faixa(m, KN, AN, 0.8, 0.95, 'min');
      esc.coxa = n(cx); esc.panturrilha = n(pa); esc.tornozelo = n(to);
      membros.coxa = cx; membros.panturrilha = pa; membros.tornozelo = to;
    }

    return {
      ok: true, vista, H, topo: lv.topo, base: lv.base, yS, yH, T,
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
  function calcular(frente, lado, alturaCm) {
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
    const fimQuadril = Math.min(frente.virilha != null ? frente.virilha - 0.02 : 1.3, 1.45);
    tronco('quadril', 0.80, fimQuadril, 'max');

    const fe = frente.esc, le = lado ? lado.esc : {};
    if (fe.pescoco != null && le.pescoco != null) {
      circ.pescoco = { cm: r1(elipse(fe.pescoco, le.pescoco) * k), largura: r1(fe.pescoco * k), profundidade: r1(le.pescoco * k), metodo: 'frente+lado' };
    } else circ.pescoco = null;

    for (const lad of ['dir', 'esq']) {
      for (const p of ['braco', 'antebraco', 'punho']) {
        const w = fe[p + '_' + lad];
        circ[p + '_' + lad] = w == null ? null : { cm: r1(Math.PI * w * k), largura: r1(w * k), metodo: 'frente (seção redonda)' };
      }
      for (const p of ['coxa', 'panturrilha', 'tornozelo']) {
        const w = fe[p + '_' + lad], d = le[p];
        if (w == null) { circ[p + '_' + lad] = null; continue; }
        circ[p + '_' + lad] = d != null
          ? { cm: r1(elipse(w, d) * k), largura: r1(w * k), profundidade: r1(d * k), metodo: 'frente+lado' }
          : { cm: r1(Math.PI * w * k), largura: r1(w * k), metodo: 'frente (seção redonda)' };
      }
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
    if (!lado) avisos.push('semLado');
    else if (lado.razaoOmbros != null && frente.razaoOmbros != null && lado.razaoOmbros > frente.razaoOmbros * 0.35) avisos.push('ladoIncompleto');

    return { circ, comp, niveis, perfilTronco, avisos };
  }

  const api = { L, GRADE, NG, idxDe, fDe, Mascara, pontos, trecho, perpendicular, faixa, limitesVerticais,
    anguloBraco, analisar, agregar, calcular, elipse, mediana, dist, meio };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Medidas = api;
})(typeof self !== 'undefined' ? self : this);
