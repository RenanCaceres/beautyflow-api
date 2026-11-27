#!/usr/bin/env node
/**
 * Descobre automaticamente o modelo Gemini Flash mais recente que esteja ativo
 * para a GEMINI_API_KEY configurada, testa a geração e atualiza GEMINI_MODEL no .env.
 *
 * Uso:
 *   npm run gemini:atualizar
 *   node scripts/atualizarModeloGemini.js
 */
require('dotenv').config();
const { descobrirEAtualizarModelo } = require('../src/services/gemini');

(async () => {
  if (!process.env.GEMINI_API_KEY) {
    console.error('Erro: GEMINI_API_KEY não configurada no .env.');
    process.exit(1);
  }

  const res = await descobrirEAtualizarModelo();
  console.log(
    `✿ [Gemini] Modelo validado: ${res.atual}` +
      (res.anterior !== res.atual ? ` (antes: ${res.anterior})` : ' (inalterado)') +
      (res.salvouNoEnv ? ' | salvo no .env' : ' | .env não encontrado')
  );
})().catch((err) => {
  console.error('Falha ao atualizar modelo Gemini:', err.message);
  process.exit(1);
});
