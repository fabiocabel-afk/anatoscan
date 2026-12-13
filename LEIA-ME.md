# AnatoScan v1.1.1 (protótipo)

Ferramenta separada do AnatoMotion: escaneia o corpo pela câmera (frente + lado), com orientação por voz, e gera as medidas.

- Publicar: suba a pasta inteira num repositório e ative o GitHub Pages (a câmera exige https).
- Tudo roda no celular: nenhuma imagem sai do aparelho. Do resultado, só é guardada a silhueta.
- O detector (pasta vendor/pose, MediaPipe, Apache-2.0) fica no cache após o primeiro uso → funciona offline.
- Exportação: arquivo `anatomotion-medidas-AAAA-MM-DD.json` (formato "anatomotion-medidas", versão 1).
- Ao publicar uma nova versão, troque APP_VERSION em app.js e VERSAO em sw.js.
