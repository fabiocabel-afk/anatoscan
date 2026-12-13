/* AnatoScan — fluxo do escaneamento: câmera, voz, etapas e resultado. */
(function () {
  'use strict';
  const APP_VERSION = '1.0.5';
  const M = window.Medidas;
  const $ = s => document.querySelector(s);
  const MODO_TESTE = new URLSearchParams(location.search).get('teste') === '1';
  const N_CAPTURAS = 12;          // quadros parados usados em cada vista
  const LS_CFG = 'anatoscan.cfg';
  const LS_ULTIMO = 'anatoscan.ultimo';
  const PROC_ALTURA = 640;        // altura (px) da imagem processada

  $('#versao').textContent = 'v' + APP_VERSION;

  // ---------- armazenamento (com verificação: erro de gravação é tratado como grave) ----------
  function lerJSON(chave) { try { const s = localStorage.getItem(chave); return s ? JSON.parse(s) : null; } catch (e) { return null; } }
  function gravarJSON(chave, obj) {
    try {
      const s = JSON.stringify(obj);
      localStorage.setItem(chave, s);
      return localStorage.getItem(chave) === s;
    } catch (e) { return false; }
  }
  const cfg = Object.assign({ alturaCm: null, camera: 'user' }, lerJSON(LS_CFG) || {});

  function toast(msg, erro) {
    const t = $('#toast'); t.textContent = msg; t.className = 'vis' + (erro ? ' erro' : '');
    clearTimeout(toast._t); toast._t = setTimeout(() => { t.className = ''; }, erro ? 5000 : 2500);
  }
  function mostrarTela(id) { document.querySelectorAll('.tela').forEach(t => t.classList.toggle('ativa', t.id === id)); }

  // ---------- voz e bipes ----------
  const Voz = {
    ativa: true, voz: null,
    iniciar() {
      if (!('speechSynthesis' in window)) { this.ativa = false; return; }
      const escolher = () => {
        const vs = speechSynthesis.getVoices();
        this.voz = vs.find(v => /pt[-_]BR/i.test(v.lang)) || vs.find(v => /^pt/i.test(v.lang)) || null;
      };
      escolher(); speechSynthesis.onvoiceschanged = escolher;
    },
    falar(txt) {
      Voz.ultimoTexto = txt;
      if (!this.ativa || !('speechSynthesis' in window)) return;
      try {
        speechSynthesis.cancel();
        const u = new SpeechSynthesisUtterance(txt);
        u.lang = 'pt-BR'; if (this.voz) u.voice = this.voz; u.rate = 1.02;
        speechSynthesis.speak(u);
      } catch (e) { /* sem voz: segue só com texto */ }
    }
  };
  let audioCtx = null;
  function bipe(freq, dur) {
    try {
      if (!audioCtx) return;
      const o = audioCtx.createOscillator(), g = audioCtx.createGain();
      o.frequency.value = freq; o.connect(g); g.connect(audioCtx.destination);
      g.gain.setValueAtTime(0.18, audioCtx.currentTime);
      g.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + dur);
      o.start(); o.stop(audioCtx.currentTime + dur);
    } catch (e) { }
  }

  // Instrução com "anti-tremedeira": só troca se a nova se mantiver por 0,9 s; repete a cada 12 s.
  const Instr = {
    chave: null, cand: null, candT: 0, falaT: 0,
    definir(chave, msg, t, imediato) {
      if (chave === this.chave) {
        if (t - this.falaT > 12000) { Voz.falar(msg); this.falaT = t; }
        return;
      }
      if (chave !== this.cand) { this.cand = chave; this.candT = t; }
      if (imediato || t - this.candT >= 900) {
        this.chave = chave; this.cand = chave;
        $('#instrucao').textContent = msg; Voz.falar(msg); this.falaT = t;
      }
    },
    zerar() { this.chave = null; this.cand = null; }
  };

  // ---------- estado do escaneamento ----------
  const ETAPAS = { enquadrar: 0, posicao: 1, frente: 2, girar: 3, lado: 4, pronto: 5 };
  const NOMES = ['Enquadrar', 'Posição', 'Frente', 'Girar', 'Lado', 'Pronto'];
  let S = null;
  function novoEstado() {
    return { estado: 'enquadrar', enqOk: false, falhas: 0, capt: [], paradoDesde: null, anterior: null, frente: null, lado: null, razaoFrente: null, imgFrente: null, imgLado: null };
  }
  function irPara(estado) {
    S.estado = estado; S.capt = []; S.paradoDesde = null;
    const e = ETAPAS[estado];
    document.querySelectorAll('#etapas i').forEach((el, i) => { el.className = i < e ? 'feito' : i === e ? 'atual' : ''; });
    $('#nomeEtapa').textContent = NOMES[e];
    progresso(0);
  }
  function progresso(p) {
    $('#prog').classList.toggle('vis', p > 0);
    $('#prog b').style.width = Math.round(p * 100) + '%';
  }

  const PONTOS_MOV = [0, 11, 12, 23, 24, 25, 26, 27, 28];
  function movimento(lm) {
    if (!S.anterior) { S.anterior = lm; return 1; }
    const t = Math.abs(((lm[23].y + lm[24].y) - (lm[11].y + lm[12].y)) / 2) || 0.2;
    let soma = 0;
    for (const i of PONTOS_MOV) soma += Math.hypot(lm[i].x - S.anterior[i].x, lm[i].y - S.anterior[i].y);
    S.anterior = lm.map(p => ({ x: p.x, y: p.y }));
    return soma / PONTOS_MOV.length / t;
  }

  // Enquadramento pelos pontos do corpo (nariz, ombros, pés), com folga depois de enquadrado
  // para não ficar alternando entre "aproxime" e "afaste".
  function enquadramento(m, P, lm) {
    const vis = i => (lm[i].visibility == null ? 1 : lm[i].visibility) >= 0.5;
    const par = (a, b) => vis(a) || vis(b);
    if (!vis(0) && !par(11, 12)) return { ok: false, chave: 'cabeca', msg: 'Não estou vendo sua cabeça e seus ombros. Afaste-se um pouco.' };
    if (!par(23, 24) || !par(11, 12)) return { ok: false, chave: 'corpo', msg: 'Fique com o corpo inteiro na frente da câmera.' };
    if (!par(27, 28) || (!par(29, 30) && !par(31, 32))) return { ok: false, chave: 'pes', msg: 'Afaste-se um pouco: preciso ver os seus pés.' };
    const sh = M.meio(P.SH_L, P.SH_R), hp = M.meio(P.HIP_L, P.HIP_R);
    const T = Math.abs(hp.y - sh.y);
    const pescoco = Math.max(sh.y - P.NOSE.y, T * 0.2);
    const topo = P.NOSE.y - 0.75 * pescoco; // topo da cabeça estimado
    const pes = [P.HEEL_L, P.HEEL_R, P.FT_L, P.FT_R].filter(p => p.v >= 0.5).map(p => p.y);
    const base = (pes.length ? Math.max.apply(null, pes) : Math.max(P.AN_L.y, P.AN_R.y) + 0.03 * m.h) + 0.01 * m.h;
    const folga = !!(S && S.enqOk);
    if (topo < (folga ? -0.03 : 0.005) * m.h) return { ok: false, chave: 'topo', msg: 'Sua cabeça está cortada. Afaste-se um pouco.' };
    if (base > (folga ? 1.03 : 0.995) * m.h) return { ok: false, chave: 'base', msg: 'Seus pés estão cortados. Afaste-se um pouco.' };
    if (base - topo < (folga ? 0.40 : 0.48) * m.h) return { ok: false, chave: 'perto', msg: 'Aproxime-se um pouco da câmera.' };
    const cx = (P.HIP_L.x + P.HIP_R.x) / 2 / m.w;
    // imagem "crua": o lado esquerdo da imagem é o lado direito da pessoa
    if (cx < (folga ? 0.2 : 0.3)) return { ok: false, chave: 'esq', msg: 'Dê um passo para a sua esquerda.' };
    if (cx > (folga ? 0.8 : 0.7)) return { ok: false, chave: 'dir', msg: 'Dê um passo para a sua direita.' };
    return { ok: true, T };
  }

  function poseFrente(P, T) {
    const razao = M.dist(P.SH_L, P.SH_R) / T;
    if (razao < 0.45) return { ok: false, chave: 'deFrente', msg: 'Fique de frente para a câmera.' };
    const aE = M.anguloBraco(P.SH_L, P.WR_L), aD = M.anguloBraco(P.SH_R, P.WR_R);
    if (Math.min(aE, aD) < 28) return { ok: false, chave: 'abrirBracos', msg: 'Abra mais os braços, como um A, sem encostar no corpo.' };
    if (Math.max(aE, aD) > 55) return { ok: false, chave: 'baixarBracos', msg: 'Abaixe um pouco os braços.' };
    const pes = M.dist(P.AN_L, P.AN_R) / Math.max(M.dist(P.HIP_L, P.HIP_R), 1);
    if (pes < 1.5) return { ok: false, chave: 'abrirPes', msg: 'Afaste mais os pés, um pouco além da largura dos ombros, sem as coxas se tocarem.' };
    if (pes > 2.8) return { ok: false, chave: 'fecharPes', msg: 'Aproxime um pouco os pés.' };
    return { ok: true, razao };
  }

  /* Núcleo: recebe um quadro (pontos + máscara) e avança as etapas.
     t = tempo em ms (performance.now). Exposto para os testes. */
  function processarQuadro(lm, mask, W, H, t) {
    if (!S || S.estado === 'pronto') return;
    Diag.registrar(lm, mask, W, H, t);
    if (!lm || !mask) {
      S.anterior = null; S.paradoDesde = null; S.capt = [];
      if (S.estado === 'frente') irPara('posicao');
      if (S.estado === 'lado') irPara('girar');
      Instr.definir('semPessoa', 'Não estou vendo você. Fique em frente à câmera, a uns 2 a 3 metros.', t);
      desenharOverlay(null, null, W, H);
      return;
    }
    const m = new M.Mascara(mask, W, H);
    const P = M.pontos(lm, W, H);
    desenharOverlay(lm, mask, W, H);
    const enq = enquadramento(m, P, lm);
    S.enqOk = enq.ok;
    const mov = movimento(lm);

    switch (S.estado) {
      case 'enquadrar':
        if (!enq.ok) return Instr.definir(enq.chave, enq.msg, t);
        bipe(660, 0.12);
        irPara('posicao');
        Instr.definir('posA', 'Ótimo, estou te vendo inteiro. Abra um pouco os braços e afaste os pés.', t, true);
        return;

      case 'posicao': {
        if (!enq.ok) return Instr.definir(enq.chave, enq.msg, t);
        const p = poseFrente(P, enq.T);
        if (!p.ok) return Instr.definir(p.chave, p.msg, t);
        irPara('frente');
        Instr.definir('paradoFrente', 'Perfeito. Fique parado assim.', t, true);
        return;
      }

      case 'frente': {
        const p = enq.ok ? poseFrente(P, enq.T) : enq;
        if (!p.ok) { irPara('posicao'); return Instr.definir(p.chave, p.msg, t); }
        if (!capturar(m, lm, mov, t, 'frente')) return;
        S.frente = M.agregar(S.capt);
        S.razaoFrente = S.frente && S.frente.razaoOmbros;
        S.imgFrente = fotoSilhueta(mask, W, H);
        bipe(880, 0.2);
        irPara('girar');
        Instr.definir('girar', 'Frente pronta! Agora gire devagar para a sua esquerda, até ficar de lado para mim.', t, true);
        return;
      }

      case 'girar': {
        if (!enq.ok) return Instr.definir(enq.chave, enq.msg, t);
        const razao = M.dist(P.SH_L, P.SH_R) / enq.T;
        if (razao > (S.razaoFrente || 0.7) * 0.35) return Instr.definir('girarMais', 'Continue girando devagar até ficar de lado.', t);
        irPara('lado');
        Instr.definir('paradoLado', 'Isso. Fique parado de lado.', t, true);
        return;
      }

      case 'lado': {
        if (!enq.ok) { irPara('girar'); return Instr.definir(enq.chave, enq.msg, t); }
        const razao = M.dist(P.SH_L, P.SH_R) / enq.T;
        if (razao > (S.razaoFrente || 0.7) * 0.45) { irPara('girar'); return Instr.definir('girarMais', 'Gire mais um pouco, até ficar de lado.', t); }
        if (!capturar(m, lm, mov, t, 'lado')) return;
        S.lado = M.agregar(S.capt);
        S.imgLado = fotoSilhueta(mask, W, H);
        bipe(990, 0.3);
        irPara('pronto');
        Instr.definir('pronto', 'Escaneamento concluído. Pode voltar para o celular.', t, true);
        concluir();
        return;
      }
    }
  }

  // Junta quadros só enquanto a pessoa está parada. Retorna true quando completou.
  function capturar(m, lm, mov, t, vista) {
    if (mov > 0.02) {
      if (S.capt.length) { S.capt = []; progresso(0); }
      S.paradoDesde = null;
      Instr.definir('parado_' + vista, 'Fique parado, por favor.', t);
      return false;
    }
    if (S.paradoDesde == null) S.paradoDesde = t;
    if (t - S.paradoDesde < 500) return false;
    const a = M.analisar(m, lm, vista);
    if (a.ok) { S.capt.push(a); S.falhas = 0; }
    else if (++S.falhas >= 8) Instr.definir('fundo', 'Não estou conseguindo separar seu corpo do fundo. Tente um fundo mais liso, com mais luz, e roupa de cor diferente da parede.', t);
    progresso(S.capt.length / N_CAPTURAS);
    return S.capt.length >= N_CAPTURAS;
  }

  // ---------- desenho ----------
  let ovCtx = null, ovImg = null;
  const OSSOS = [[11, 12], [11, 13], [13, 15], [12, 14], [14, 16], [11, 23], [12, 24], [23, 24], [23, 25], [25, 27], [24, 26], [26, 28], [27, 29], [28, 30]];
  function desenharOverlay(lm, mask, W, H) {
    const cv = $('#overlay');
    if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; ovImg = null; }
    ovCtx = ovCtx || cv.getContext('2d');
    ovCtx.clearRect(0, 0, W, H);
    if (!lm || !mask) return;
    if (!ovImg) ovImg = ovCtx.createImageData(W, H);
    const d = ovImg.data;
    for (let i = 0, j = 0; i < mask.length; i++, j += 4) {
      d[j] = 154; d[j + 1] = 95; d[j + 2] = 208; d[j + 3] = mask[i] * 0.35;
    }
    ovCtx.putImageData(ovImg, 0, 0);
    ovCtx.strokeStyle = '#99CC33'; ovCtx.lineWidth = 3; ovCtx.lineCap = 'round';
    for (const [a, b] of OSSOS) {
      if ((lm[a].visibility ?? 1) < 0.5 || (lm[b].visibility ?? 1) < 0.5) continue;
      ovCtx.beginPath(); ovCtx.moveTo(lm[a].x * W, lm[a].y * H); ovCtx.lineTo(lm[b].x * W, lm[b].y * H); ovCtx.stroke();
    }
  }
  // Guarda só a silhueta (sem foto da pessoa), em meia resolução.
  function fotoSilhueta(mask, W, H) {
    const c = document.createElement('canvas'); c.width = W; c.height = H;
    const x = c.getContext('2d'), img = x.createImageData(W, H);
    for (let i = 0, j = 0; i < mask.length; i++, j += 4) { img.data[j] = 100; img.data[j + 1] = 42; img.data[j + 2] = 144; img.data[j + 3] = mask[i]; }
    x.putImageData(img, 0, 0);
    const c2 = document.createElement('canvas'); c2.width = Math.round(W / 2); c2.height = Math.round(H / 2);
    c2.getContext('2d').drawImage(c, 0, 0, c2.width, c2.height);
    return c2.toDataURL('image/png');
  }

  // ---------- diagnóstico (só pontos e silhueta, nunca a foto) ----------
  const Diag = {
    quadros: [], ultimo: -1e9,
    registrar(lm, mask, W, H, t) {
      if (t - this.ultimo < 500) return;
      this.ultimo = t;
      let png = null;
      try {
        if (mask) {
          const c = document.createElement('canvas'); c.width = W; c.height = H;
          const x = c.getContext('2d'), img = x.createImageData(W, H);
          for (let i = 0, j = 0; i < mask.length; i++, j += 4) { img.data[j] = img.data[j + 1] = img.data[j + 2] = mask[i]; img.data[j + 3] = 255; }
          x.putImageData(img, 0, 0);
          const c2 = document.createElement('canvas'); c2.width = Math.round(W / 2); c2.height = Math.round(H / 2);
          c2.getContext('2d').drawImage(c, 0, 0, c2.width, c2.height); png = c2.toDataURL('image/png');
        }
      } catch (e) { }
      this.quadros.push({
        t: Math.round(t), estado: S && S.estado, instrucao: Instr.chave, W, H, rot,
        pontos: lm ? lm.map(p => [+p.x.toFixed(4), +p.y.toFixed(4), +(p.visibility == null ? 1 : p.visibility).toFixed(2)]) : null,
        mascara: png
      });
      if (this.quadros.length > 12) this.quadros.shift();
    },
    exportar() {
      const v = $('#video'); let conf = null;
      try { conf = stream && stream.getVideoTracks()[0].getSettings(); } catch (e) { }
      const d = {
        tipo: 'anatoscan-diagnostico', versao: APP_VERSION, data: new Date().toISOString(), navegador: navigator.userAgent,
        tela: { w: innerWidth, h: innerHeight, dpr: devicePixelRatio, orientacao: screen.orientation && screen.orientation.type, angulo: screen.orientation && screen.orientation.angle },
        camera: { tentativas: tentativasCamera, video: { w: v.videoWidth, h: v.videoHeight }, configuracao: conf, rot, rotManual, quadro: quadro ? [quadro.width, quadro.height] : null },
        quadros: this.quadros
      };
      const blob = new Blob([JSON.stringify(d)], { type: 'application/json' });
      const a = document.createElement('a'); a.href = URL.createObjectURL(blob);
      a.download = 'anatoscan-diagnostico-' + d.data.slice(0, 19).replace(/[:T]/g, '-') + '.json';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
      toast('Diagnóstico salvo. Me envie esse arquivo.');
    }
  };

  // ---------- câmera + MediaPipe ----------
  let stream = null, pose = null, rodando = false, procCanvas = null, procCtx = null, canalAlfa = null, W = 0, H = 0;
  // quadro = imagem da câmera já girada (é o que aparece na tela e vai para o detector)
  let quadro = null, qCtx = null, rot = 0, rotManual = false, deitadoCont = 0, semPessoaDesde = null;
  const tentativasCamera = [];
  const QUADRO_MAX = 1280;

  function carregarScript(src) {
    return new Promise((ok, falha) => {
      const s = document.createElement('script'); s.src = src; s.onload = ok;
      s.onerror = () => falha(new Error('Não consegui carregar ' + src)); document.head.appendChild(s);
    });
  }

  // Configurações tentadas, em ordem. Cada aparelho interpreta de um jeito:
  // ficamos com a primeira que entregar imagem EM PÉ (mais alta que larga).
  const CANDIDATOS_CAMERA = [
    { aspectRatio: { ideal: 9 / 16 }, width: { ideal: 1080 }, height: { ideal: 1920 } },
    { width: { ideal: 720 }, height: { ideal: 1280 } },
    { width: { ideal: 1280 }, height: { ideal: 720 } },
    { width: { ideal: 1440 }, height: { ideal: 1920 } },
    {}
  ];
  const telaEmPe = () => window.innerHeight >= window.innerWidth;
  function pararStream(s) { try { s.getTracks().forEach(tr => tr.stop()); } catch (e) { } }
  // Mede o tamanho real da imagem (espera um pouco: alguns aparelhos giram depois do 1º quadro).
  function medirStream(s) {
    return new Promise(ok => {
      const v = document.createElement('video'); v.muted = true; v.playsInline = true; v.srcObject = s;
      let feito = false;
      const fim = () => { if (feito) return; feito = true; const r = { w: v.videoWidth, h: v.videoHeight }; v.srcObject = null; ok(r); };
      v.onloadeddata = () => setTimeout(fim, 600);
      v.play().catch(() => { });
      setTimeout(fim, 3000);
    });
  }
  async function abrirStreamEmPe() {
    const querEmPe = telaEmPe();
    let reserva = null;
    tentativasCamera.length = 0;
    for (const c of CANDIDATOS_CAMERA) {
      let s;
      try { s = await navigator.mediaDevices.getUserMedia({ audio: false, video: Object.assign({ facingMode: cfg.camera }, c) }); }
      catch (e) {
        tentativasCamera.push({ pedido: c, erro: e && e.name });
        if (e && (e.name === 'NotAllowedError' || e.name === 'SecurityError')) throw e;
        continue; // configuração não suportada: tenta a próxima
      }
      const d = await medirStream(s);
      tentativasCamera.push({ pedido: c, w: d.w, h: d.h });
      if (!querEmPe || d.h > d.w) { if (reserva) pararStream(reserva.s); return { s, w: d.w, h: d.h, emPe: d.h > d.w }; }
      if (!reserva || d.h > reserva.h) { if (reserva) pararStream(reserva.s); reserva = { s, w: d.w, h: d.h, emPe: false }; }
      else pararStream(s);
    }
    if (!reserva) throw new Error('camera');
    return reserva;
  }

  function prepararQuadro() {
    const v = $('#video'), vw = v.videoWidth, vh = v.videoHeight;
    if (!vw || !vh) return false;
    const deitar = rot === 90 || rot === -90;
    let qW = deitar ? vh : vw, qH = deitar ? vw : vh;
    const e = Math.min(1, QUADRO_MAX / Math.max(qW, qH)); qW = Math.round(qW * e); qH = Math.round(qH * e);
    if (!quadro) { quadro = $('#quadro'); qCtx = quadro.getContext('2d'); }
    if (quadro.width !== qW || quadro.height !== qH) { quadro.width = qW; quadro.height = qH; }
    const nW = Math.round(PROC_ALTURA * qW / qH);
    if (!procCanvas || nW !== W) {
      H = PROC_ALTURA; W = nW;
      procCanvas = document.createElement('canvas'); procCanvas.width = W; procCanvas.height = H;
      procCtx = procCanvas.getContext('2d', { willReadFrequently: true });
    }
    $('#infoCam').textContent = 'Câmera ' + vw + '×' + vh + (rot ? ' · girada ' + rot + '°' : '') + (qH > qW ? ' · em pé' : ' · deitada');
    $('#avisoCam').style.display = (telaEmPe() && qW > qH) ? '' : 'none';
    return true;
  }
  function desenharQuadro() {
    const v = $('#video'), qW = quadro.width, qH = quadro.height;
    qCtx.save();
    if (rot === 90) { qCtx.translate(qW, 0); qCtx.rotate(Math.PI / 2); qCtx.drawImage(v, 0, 0, qH, qW); }       // esquerda vira topo
    else if (rot === -90) { qCtx.translate(0, qH); qCtx.rotate(-Math.PI / 2); qCtx.drawImage(v, 0, 0, qH, qW); } // direita vira topo
    else if (rot === 180) { qCtx.translate(qW, qH); qCtx.rotate(Math.PI); qCtx.drawImage(v, 0, 0, qW, qH); }
    else qCtx.drawImage(v, 0, 0, qW, qH);
    qCtx.restore();
  }
  const normRot = r => { r = ((r % 360) + 540) % 360 - 180; return r === -180 ? 180 : r; };
  function girarPara(r, manual) {
    rot = normRot(r); deitadoCont = 0; semPessoaDesde = null;
    if (manual) rotManual = true;
    if (S) { S.anterior = null; S.enqOk = false; }
    prepararQuadro();
  }
  // Se a pessoa aparece deitada na imagem, gira a imagem sozinho.
  function verificarRotacao(lm, t) {
    if (rotManual) return false;
    const v = $('#video');
    if (!lm) {
      if (S && S.jaViu) return false;
      if (semPessoaDesde == null) semPessoaDesde = t;
      // ninguém detectado ainda e imagem deitada com o celular em pé: experimenta as posições
      if (t - semPessoaDesde > 3000 && telaEmPe() && v.videoWidth > v.videoHeight) {
        const seq = [0, 90, -90]; girarPara(seq[(seq.indexOf(rot) + 1) % 3]); return true;
      }
      return false;
    }
    semPessoaDesde = null;
    const vis = i => (lm[i].visibility == null ? 1 : lm[i].visibility) >= 0.5;
    if (!(vis(11) || vis(12)) || !(vis(23) || vis(24))) return false;
    const dx = ((lm[23].x + lm[24].x) - (lm[11].x + lm[12].x)) / 2 * quadro.width;
    const dy = ((lm[23].y + lm[24].y) - (lm[11].y + lm[12].y)) / 2 * quadro.height;
    let delta = 0;
    if (Math.abs(dx) > 1.5 * Math.abs(dy)) delta = dx > 0 ? 90 : -90;  // cabeça à esquerda → gira horário
    else if (dy < 0 && -dy > 1.5 * Math.abs(dx)) delta = 180;          // de cabeça para baixo
    if (!delta) { deitadoCont = 0; if (S) S.jaViu = true; return false; }
    if (++deitadoCont >= 4) { girarPara(rot + delta); return true; }
    return false;
  }

  async function iniciarCamera() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error('Este navegador não libera a câmera. Abra pelo endereço https do app.');
    let r;
    try { r = await abrirStreamEmPe(); }
    catch (e) {
      if (e && (e.name === 'NotAllowedError' || e.name === 'SecurityError')) throw new Error('A câmera foi bloqueada. Libere a permissão da câmera para este site e tente de novo.');
      throw new Error('Não consegui abrir a câmera.');
    }
    stream = r.s;
    const v = $('#video'); v.srcObject = stream;
    await v.play().catch(() => { });
    await new Promise(ok => { if (v.videoWidth) ok(); else v.onloadedmetadata = () => ok(); });
    $('#palco').classList.toggle('espelho', cfg.camera === 'user');
    rot = 0; rotManual = false; deitadoCont = 0; semPessoaDesde = null; procCanvas = null;
    prepararQuadro();
  }

  async function iniciarDetector() {
    $('#txtCarregando').textContent = 'Carregando o detector de corpo… (só na primeira vez demora mais)';
    if (!window.Pose) await carregarScript('vendor/pose/pose.js');
    pose = new window.Pose({ locateFile: f => 'vendor/pose/' + f });
    pose.setOptions({ modelComplexity: 1, smoothLandmarks: true, enableSegmentation: true, smoothSegmentation: true, minDetectionConfidence: 0.5, minTrackingConfidence: 0.5 });
    pose.onResults(aoResultado);
    await pose.initialize();
  }

  function aoResultado(res) {
    const t = performance.now();
    const lm = res.poseLandmarks || null;
    if (verificarRotacao(lm, t)) return;
    if (!lm || !res.segmentationMask) { processarQuadro(null, null, W, H, t); return; }
    procCtx.clearRect(0, 0, W, H);
    procCtx.drawImage(res.segmentationMask, 0, 0, W, H);
    const d = procCtx.getImageData(0, 0, W, H).data;
    if (canalAlfa === null) { // descobre em qual canal vem a máscara
      let minA = 255; for (let i = 3; i < d.length; i += 4) if (d[i] < minA) { minA = d[i]; if (minA < 255) break; }
      canalAlfa = minA < 255;
    }
    const off = canalAlfa ? 3 : 0, mask = new Uint8Array(W * H);
    for (let i = 0, j = off; i < mask.length; i++, j += 4) mask[i] = d[j];
    processarQuadro(lm, mask, W, H, t);
  }

  async function laco() {
    if (!rodando) return;
    const v = $('#video');
    if (v.readyState >= 2 && prepararQuadro()) {
      desenharQuadro();
      try { await pose.send({ image: quadro }); } catch (e) { console.error(e); }
    }
    if (rodando) requestAnimationFrame(laco);
  }

  function pararCamera() {
    rodando = false;
    if (stream) { stream.getTracks().forEach(tr => tr.stop()); stream = null; }
    try { speechSynthesis.cancel(); } catch (e) { }
  }

  async function comecar() {
    const alt = parseFloat(String($('#altura').value).replace(',', '.'));
    if (!(alt >= 100 && alt <= 230)) { $('#erroInicio').textContent = 'Informe sua altura em centímetros (entre 100 e 230).'; return; }
    const toque = ('ontouchstart' in window) || navigator.maxTouchPoints > 0;
    if (toque && !telaEmPe()) { $('#erroInicio').textContent = 'Coloque o celular em pé (na vertical) para começar.'; return; }
    $('#erroInicio').textContent = '';
    try { if (screen.orientation && screen.orientation.lock) screen.orientation.lock('portrait').catch(() => { }); } catch (e) { }
    cfg.alturaCm = alt;
    if (!gravarJSON(LS_CFG, cfg)) toast('Atenção: não consegui salvar suas configurações neste aparelho.', true);
    try { audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)(); } catch (e) { }
    Voz.falar('Vamos começar. Apoie o celular em pé e afaste-se até eu ver o seu corpo inteiro.');
    S = novoEstado(); Instr.zerar(); canalAlfa = null; Diag.quadros = [];
    mostrarTela('telaScanner'); irPara('enquadrar');
    $('#instrucao').textContent = 'Afaste-se até eu ver o seu corpo inteiro, da cabeça aos pés.';
    if (MODO_TESTE) { $('#carregando').style.display = 'none'; return; }
    $('#carregando').style.display = 'flex';
    try {
      $('#txtCarregando').textContent = 'Abrindo a câmera…';
      await iniciarCamera();
      await iniciarDetector();
      $('#carregando').style.display = 'none';
      rodando = true; laco();
    } catch (e) {
      pararCamera();
      $('#carregando').style.display = 'flex';
      $('#txtCarregando').innerHTML = '';
      const p = document.createElement('div'); p.textContent = e.message || String(e);
      const b = document.createElement('button'); b.className = 'btn sec'; b.textContent = 'Voltar'; b.onclick = cancelar;
      $('#txtCarregando').append(p, b);
      $('.giro').style.display = 'none';
    }
  }

  function cancelar() {
    pararCamera(); S = null;
    $('.giro').style.display = '';
    mostrarTela('telaInicio'); atualizarInicio();
    if (window.__recarregarSePendente) window.__recarregarSePendente();
  }

  // ---------- resultado ----------
  let ultimo = null;
  function concluir() {
    pararCamera();
    setTimeout(() => { if (window.__recarregarSePendente) window.__recarregarSePendente(); }, 3000);
    ultimo = { data: new Date().toISOString(), alturaCm: cfg.alturaCm, frente: S.frente, lado: S.lado, imgFrente: S.imgFrente, imgLado: S.imgLado, versao: APP_VERSION };
    salvarUltimo();
    setTimeout(() => mostrarResultado(), MODO_TESTE ? 0 : 1200);
  }
  function salvarUltimo() {
    if (gravarJSON(LS_ULTIMO, ultimo)) return true;
    // tenta sem as imagens (ocupam mais espaço)
    const leve = Object.assign({}, ultimo, { imgFrente: null, imgLado: null });
    if (gravarJSON(LS_ULTIMO, leve)) { toast('Medidas salvas, mas sem as imagens das silhuetas (pouco espaço no aparelho).', true); return true; }
    toast('ERRO: não consegui salvar este resultado no aparelho. Exporte o arquivo agora para não perder.', true);
    return false;
  }

  const ROTULOS = [
    ['pescoco', 'Pescoço', 'baixa'], ['peito', 'Peito (tórax)'], ['cintura', 'Cintura (parte mais fina)'], ['abdomen', 'Abdômen (altura do umbigo)'], ['quadril', 'Quadril'],
    ['braco_dir', 'Braço direito', 'media'], ['braco_esq', 'Braço esquerdo', 'media'],
    ['antebraco_dir', 'Antebraço direito', 'media'], ['antebraco_esq', 'Antebraço esquerdo', 'media'],
    ['punho_dir', 'Punho direito', 'baixa'], ['punho_esq', 'Punho esquerdo', 'baixa'],
    ['coxa_dir', 'Coxa direita'], ['coxa_esq', 'Coxa esquerda'],
    ['panturrilha_dir', 'Panturrilha direita'], ['panturrilha_esq', 'Panturrilha esquerda'],
    ['tornozelo_dir', 'Tornozelo direito', 'baixa'], ['tornozelo_esq', 'Tornozelo esquerdo', 'baixa']
  ];
  const ROT_COMP = [['larguraOmbros', 'Largura dos ombros'], ['larguraQuadril', 'Largura do quadril'], ['tronco', 'Tronco (ombro ao quadril)'],
    ['braco', 'Braço (ombro ao cotovelo)'], ['antebraco', 'Antebraço (cotovelo ao punho)'], ['coxa', 'Coxa (quadril ao joelho)'], ['perna', 'Perna (joelho ao tornozelo)']];
  const AVISOS = {
    bracoEncostado: 'Os braços encostaram no corpo. Medi o braço pelo lado de fora e cortei o tronco na borda do braço, mas com os braços mais abertos fica mais preciso.',
    coxasEncostadas: 'As coxas estavam encostadas: medi cada uma até o meio do corpo. Afastando mais os pés fica mais preciso.',
    semLado: 'A vista de lado não foi capturada: as medidas do tronco ficaram incompletas.',
    ladoIncompleto: 'Você talvez não estivesse totalmente de lado. Peito, cintura e quadril podem ter ficado imprecisos.'
  };
  const fmt = v => (v == null ? '—' : String(v).replace('.', ','));

  function mostrarResultado() {
    if (!ultimo || !ultimo.frente) return;
    mostrarTela('telaResultado');
    $('#alturaRes').value = ultimo.alturaCm;
    $('#dataResultado').textContent = new Date(ultimo.data).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
    renderMedidas();
    desenharSil('#silFrente', ultimo.imgFrente, ultimo.frente, 'frente');
    desenharSil('#silLado', ultimo.imgLado, ultimo.lado, 'lado');
  }

  function renderMedidas() {
    const r = M.calcular(ultimo.frente, ultimo.lado, ultimo.alturaCm, cfg.calibracao);
    ultimo._calc = r;
    const av = $('#avisos'); av.innerHTML = '';
    if (r.avisos.length) r.avisos.forEach(a => { const d = document.createElement('div'); d.className = 'aviso'; d.textContent = AVISOS[a] || a; av.appendChild(d); });
    else { const d = document.createElement('div'); d.className = 'ok-msg'; d.textContent = 'Escaneamento sem problemas detectados.'; av.appendChild(d); }

    const lc = $('#listaCirc');
    const fitas = {}; lc.querySelectorAll('input[data-k]').forEach(i => { fitas[i.dataset.k] = i.value; });
    lc.innerHTML = '';
    for (const [k, nome, prec] of ROTULOS) {
      const c = r.circ[k];
      const el = document.createElement('div'); el.className = 'med';
      const chip = (prec === 'baixa' ? '<span class="chip baixa">precisão baixa</span>' : prec === 'media' ? '<span class="chip media">só de frente</span>' : '') +
        (c && c.fator ? '<span class="chip calib">calibrado</span>' : '') +
        (c && c.naoConfiavel ? '<span class="chip ruim">não confiável</span>' : '') +
        (c && c.ladosDiferentes ? '<span class="chip baixa">conferir lados</span>' : '');
      el.innerHTML = `<div class="l1"><div class="nome">${nome}${chip}</div><div class="val">${fmt(c && c.cm)} <small>cm</small></div></div>` +
        `<div class="info">${c && c.naoConfiavel ? `a leitura deu ${fmt(c.cmLido)} cm, fora do possível para o corpo — refaça o escaneamento` : c ? (c.profundidade != null ? `largura ${fmt(c.largura)} × profundidade ${fmt(c.profundidade)} cm` : `largura ${fmt(c.largura)} cm, considerando seção redonda`) : 'não foi possível medir'}</div>` +
        `<div class="fita">Fita métrica: <input type="number" inputmode="decimal" step="0.1" data-k="${k}" placeholder="cm"> <span class="dif" data-d="${k}"></span></div>` +
        `<div class="acoesCal"><button class="cal" data-cal="${k}" style="display:none">Calibrar com a fita</button>` +
        (c && c.fator ? `<button class="cal rem" data-rem="${k}">Remover calibração</button>` : '') + `</div>`;
      lc.appendChild(el);
      const inp = el.querySelector('input'); inp.value = fitas[k] || '';
      const atualizar = () => {
        const v = parseFloat(String(inp.value).replace(',', '.')), sp = el.querySelector('.dif');
        if (!(v > 0) || !c || c.cm == null) { sp.textContent = ''; return; }
        const d = c.cm - v, pct = Math.abs(d) / v * 100;
        sp.className = 'dif ' + (pct <= 3 ? 'bom' : pct <= 7 ? 'medio' : 'ruim');
        sp.textContent = (d > 0 ? '+' : '') + fmt(Math.round(d * 10) / 10) + ' cm (' + fmt(Math.round(pct * 10) / 10) + '%)';
      };
      const btnCal = el.querySelector('[data-cal]');
      const mostrarCal = () => { const v = parseFloat(String(inp.value).replace(',', '.')); btnCal.style.display = (v > 0 && c && c.cm != null && Math.abs(c.cm - v) >= 0.2) ? '' : 'none'; };
      inp.addEventListener('input', mostrarCal); mostrarCal();
      btnCal.addEventListener('click', () => calibrar(k, c, parseFloat(String(inp.value).replace(',', '.'))));
      const btnRem = el.querySelector('[data-rem]');
      if (btnRem) btnRem.addEventListener('click', () => removerCalibracao(k));
      inp.addEventListener('input', atualizar); atualizar();
    }
    const lp = $('#listaComp'); lp.innerHTML = '';
    for (const [k, nome] of ROT_COMP) {
      const el = document.createElement('div'); el.className = 'med';
      el.innerHTML = `<div class="l1"><div class="nome">${nome}</div><div class="val">${fmt(r.comp[k])} <small>cm</small></div></div>`;
      lp.appendChild(el);
    }
  }

  // Calibração pessoal: fator = fita ÷ valor bruto do scanner, por tipo de medida (vale para os dois lados).
  const baseMedida = k => k.replace(/_(dir|esq)$/, '');
  function calibrar(k, c, fita) {
    if (!c || !(fita > 0)) return;
    const f = fita / c.cmBruto;
    if (f < 0.8 || f > 1.25) {
      toast('Diferença grande demais (' + fmt(Math.round((c.cmBruto / fita - 1) * 1000) / 10) + '%) para calibrar. Isso indica erro no escaneamento: refaça com braços mais abertos e pés afastados.', true);
      return;
    }
    cfg.calibracao = Object.assign({}, cfg.calibracao || {}, { [baseMedida(k)]: Math.round(f * 10000) / 10000 });
    if (!gravarJSON(LS_CFG, cfg)) { toast('ERRO: não consegui salvar a calibração.', true); return; }
    renderMedidas(); toast('Calibrado. Vale para os próximos escaneamentos também.');
  }
  function removerCalibracao(k) {
    const c2 = Object.assign({}, cfg.calibracao || {}); delete c2[baseMedida(k)]; cfg.calibracao = c2;
    if (!gravarJSON(LS_CFG, cfg)) { toast('ERRO: não consegui salvar.', true); return; }
    renderMedidas(); toast('Calibração removida.');
  }

  function desenharSil(sel, img, ag, vista) {
    const cv = $(sel), ctx = cv.getContext('2d');
    if (!ag || !ag.desenho) { cv.width = 10; cv.height = 10; return; }
    const D = ag.desenho; cv.width = D.w; cv.height = D.h;
    ctx.fillStyle = '#1b1522'; ctx.fillRect(0, 0, D.w, D.h);
    const linhas = () => {
      const niv = (ultimo._calc && ultimo._calc.niveis) || {};
      ctx.lineWidth = 3; ctx.lineCap = 'round';
      ctx.strokeStyle = '#99CC33';
      for (const nome of ['peito', 'cintura', 'quadril']) {
        if (niv[nome] == null) continue;
        const L = D.linhas[M.idxDe(niv[nome])]; if (!L) continue;
        ctx.beginPath(); ctx.moveTo(L[0], L[2]); ctx.lineTo(L[1], L[2]); ctx.stroke();
      }
      if (D.pescocoIdx != null && D.linhas[D.pescocoIdx]) { const L = D.linhas[D.pescocoIdx]; ctx.beginPath(); ctx.moveTo(L[0], L[2]); ctx.lineTo(L[1], L[2]); ctx.stroke(); }
      ctx.strokeStyle = '#FF9901';
      for (const k in D.membros) { const p = D.membros[k]; if (!p) continue; ctx.beginPath(); ctx.moveTo(p.a.x, p.a.y); ctx.lineTo(p.b.x, p.b.y); ctx.stroke(); }
    };
    if (img) { const im = new Image(); im.onload = () => { ctx.drawImage(im, 0, 0, D.w, D.h); linhas(); }; im.src = img; }
    else linhas();
    // a câmera frontal mostra espelhado; a silhueta do resultado também, para bater com o que a pessoa viu
    cv.style.transform = cfg.camera === 'user' ? 'scaleX(-1)' : '';
  }

  function dadosExportacao() {
    const r = M.calcular(ultimo.frente, ultimo.lado, ultimo.alturaCm, cfg.calibracao);
    const circ = {}; for (const k in r.circ) circ[k] = r.circ[k] ? r.circ[k].cm : null;
    return {
      formato: 'anatomotion-medidas', versao: 1, origem: 'AnatoScan ' + APP_VERSION,
      data: ultimo.data, unidade: 'cm', alturaCm: ultimo.alturaCm,
      circunferencias: circ, comprimentos: r.comp, perfilTronco: r.perfilTronco, avisos: r.avisos,
      larguras: Object.fromEntries(Object.entries(r.circ).map(([k, c]) => [k, c ? c.largura : null])),
      profundidades: Object.fromEntries(Object.entries(r.circ).map(([k, c]) => [k, c && c.profundidade != null ? c.profundidade : null])),
      calibracao: Object.assign({}, cfg.calibracao || {})
    };
  }
  function exportar() {
    const dados = dadosExportacao();
    const blob = new Blob([JSON.stringify(dados, null, 2)], { type: 'application/json' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob);
    a.download = 'anatomotion-medidas-' + dados.data.slice(0, 10) + '.json';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    toast('Arquivo gerado.');
  }
  async function copiar() {
    const d = dadosExportacao();
    const linhas = ['Medidas AnatoScan — ' + new Date(d.data).toLocaleDateString('pt-BR') + ' — altura ' + fmt(d.alturaCm) + ' cm'];
    for (const [k, nome] of ROTULOS) linhas.push(nome + ': ' + fmt(d.circunferencias[k]) + ' cm');
    try { await navigator.clipboard.writeText(linhas.join('\n')); toast('Medidas copiadas.'); }
    catch (e) { toast('Não consegui copiar neste navegador.', true); }
  }

  $('#alturaRes').addEventListener('input', () => {
    const v = parseFloat(String($('#alturaRes').value).replace(',', '.'));
    if (!(v >= 100 && v <= 230)) { $('#erroAltura').textContent = 'Altura entre 100 e 230 cm.'; return; }
    $('#erroAltura').textContent = '';
    ultimo.alturaCm = v; cfg.alturaCm = v;
    renderMedidas();
    const okU = salvarUltimo(), okC = gravarJSON(LS_CFG, cfg);
    if (!okC) toast('Atenção: não consegui salvar a nova altura.', true);
    void okU;
  });

  // ---------- início ----------
  function atualizarInicio() {
    if (cfg.alturaCm) $('#altura').value = cfg.alturaCm;
    document.querySelectorAll('#selCamera button').forEach(b => b.classList.toggle('on', b.dataset.cam === cfg.camera));
    const u = lerJSON(LS_ULTIMO);
    $('#btnUltimo').style.display = u && u.frente ? '' : 'none';
  }
  document.querySelectorAll('#selCamera button').forEach(b => b.addEventListener('click', () => {
    cfg.camera = b.dataset.cam; gravarJSON(LS_CFG, cfg); atualizarInicio();
  }));
  $('#btnComecar').addEventListener('click', comecar);
  $('#btnCancelar').addEventListener('click', cancelar);
  $('#btnGirar').addEventListener('click', () => { girarPara(rot + 90, true); toast('Imagem girada ' + rot + '°'); });
  $('#btnDiag').addEventListener('click', () => Diag.exportar());
  $('#btnVoz').addEventListener('click', () => {
    Voz.ativa = !Voz.ativa; $('#ondaVoz').style.opacity = Voz.ativa ? 1 : 0.15;
    if (!Voz.ativa) try { speechSynthesis.cancel(); } catch (e) { }
  });
  $('#btnUltimo').addEventListener('click', () => { ultimo = lerJSON(LS_ULTIMO); mostrarResultado(); });
  $('#btnExportar').addEventListener('click', exportar);
  $('#btnCopiar').addEventListener('click', copiar);
  $('#btnNovo').addEventListener('click', () => { mostrarTela('telaInicio'); atualizarInicio(); });

  Voz.iniciar();
  atualizarInicio();

  // ---------- atualização automática ----------
  // Procura versão nova ao abrir e sempre que o app volta para a tela.
  // Quando a versão nova assume, recarrega sozinho (mas nunca no meio de um escaneamento).
  let recarregarPendente = false;
  function escaneando() { return $('#telaScanner').classList.contains('ativa'); }
  function recarregarSePuder() {
    if (escaneando()) { recarregarPendente = true; return; }
    try { sessionStorage.setItem('anatoscan.atualizado', APP_VERSION); } catch (e) { }
    location.reload();
  }
  window.__recarregarSePendente = () => { if (recarregarPendente) { recarregarPendente = false; recarregarSePuder(); } };
  try {
    const antes = sessionStorage.getItem('anatoscan.atualizado');
    if (antes) { sessionStorage.removeItem('anatoscan.atualizado'); if (antes !== APP_VERSION) setTimeout(() => toast('App atualizado para a versão ' + APP_VERSION), 400); }
  } catch (e) { }
  if ('serviceWorker' in navigator && !MODO_TESTE && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    const tinhaControle = !!navigator.serviceWorker.controller;
    let jaRecarregou = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!tinhaControle || jaRecarregou) return; // primeira instalação: não precisa recarregar
      jaRecarregou = true; recarregarSePuder();
    });
    navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then(reg => {
      reg.update().catch(() => { });
      document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') reg.update().catch(() => { }); });
    }).catch(() => { });
  }

  // Ganchos para testes automatizados
  window.AnatoScan = {
    versao: APP_VERSION, processarQuadro,
    estado: () => (S ? S.estado : null),
    instrucao: () => $('#instrucao').textContent,
    ultimaFala: () => Voz.ultimoTexto,
    exportacao: () => dadosExportacao(),
    rotacao: () => rot
  };
})();
