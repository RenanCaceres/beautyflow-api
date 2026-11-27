const fs = require('fs');
const path = require('path');
const { GoogleGenAI } = require('@google/genai');

const ENV_PATH = path.resolve(__dirname, '..', '..', '.env');
const MODELOS_BASE = [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-flash-lite-latest',
  'gemini-3.8-flash',
  'gemini-flash-latest',
];

const EXCLUIR_REGEX = /(tts|image|audio|video|embedding|aqa|vision|omni|robotics|computer-use|customtools)/i;
const COOLDOWN_DESCOBERTA_MS = 6 * 60 * 60 * 1000; // 6 horas

let aiInstance = null;
let modeloAtivo = (process.env.GEMINI_MODEL || '').trim() || MODELOS_BASE[0];
let modelosDescobertos = [];
let ultimaDescobertaEm = 0;
const modelosDescontinuados = new Set();

function getAI() {
  if (!aiInstance) aiInstance = new GoogleGenAI({});
  return aiInstance;
}

function erroModeloDescontinuado(err) {
  const msg = String(err?.message || err || '');
  const status = err?.status || err?.code;
  return (
    status === 404 ||
    /\b404\b|NOT_FOUND|no longer available|not found|is not supported for generateContent|deprecated/i.test(msg)
  );
}

function extrairModeloSugerido(err) {
  const msg = String(err?.message || '');
  const m = /use\s+(?:models\/)?(gemini-[a-z0-9.-]+)/i.exec(msg);
  return m ? m[1] : null;
}

function pontuarModelo(nome) {
  const clean = String(nome || '').replace(/^models\//, '').trim();
  if (!clean || !/^gemini-/i.test(clean) || !/flash/i.test(clean) || EXCLUIR_REGEX.test(clean)) {
    return null;
  }

  const isPreview = /(preview|exp|experimental)/i.test(clean);
  const isLite = /flash-lite/i.test(clean);
  const isLatest = /latest$/i.test(clean);
  const verMatch = /^gemini-(\d+)(?:\.(\d+))?/i.exec(clean);
  const major = verMatch ? parseInt(verMatch[1], 10) : 0;
  const minor = verMatch && verMatch[2] ? parseInt(verMatch[2], 10) : 0;
  const versaoScore = major * 100 + minor;

  // Prioridade: flash-lite estável mais novo > flash-lite-latest > flash estável mais novo > flash-latest > previews
  let tier = 5;
  if (!isPreview && isLite && !isLatest) tier = 1;
  else if (isLite && isLatest) tier = 2;
  else if (!isPreview && !isLite && !isLatest) tier = 3;
  else if (!isLite && isLatest) tier = 4;

  return { nome: clean, tier, versaoScore };
}

async function listarModelosDisponiveis(forcar = false) {
  const agora = Date.now();
  if (!forcar && modelosDescobertos.length > 0 && agora - ultimaDescobertaEm < COOLDOWN_DESCOBERTA_MS) {
    return modelosDescobertos;
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return [];

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`,
      { signal: controller.signal }
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();

    const ranqueados = (data.models || [])
      .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
      .map((m) => pontuarModelo(m.name))
      .filter(Boolean)
      .sort((a, b) => a.tier - b.tier || b.versaoScore - a.versaoScore)
      .map((m) => m.nome);

    if (ranqueados.length > 0) {
      modelosDescobertos = ranqueados;
      ultimaDescobertaEm = agora;
    }
    return modelosDescobertos;
  } catch (e) {
    console.warn('Aviso: não foi possível consultar modelos Gemini disponíveis:', e.message);
    return modelosDescobertos;
  } finally {
    clearTimeout(timer);
  }
}

function persistirModeloNoEnv(novoModelo, envPath = ENV_PATH) {
  try {
    if (!fs.existsSync(envPath)) return false;
    const conteudo = fs.readFileSync(envPath, 'utf8');
    let atualizado;

    if (/^GEMINI_MODEL=.*$/m.test(conteudo)) {
      atualizado = conteudo.replace(/^GEMINI_MODEL=.*$/m, `GEMINI_MODEL=${novoModelo}`);
    } else if (/^#\s*GEMINI_MODEL=.*$/m.test(conteudo)) {
      atualizado = conteudo.replace(/^#\s*GEMINI_MODEL=.*$/m, `GEMINI_MODEL=${novoModelo}`);
    } else {
      const sep = conteudo.endsWith('\n') ? '' : '\n';
      atualizado = `${conteudo}${sep}GEMINI_MODEL=${novoModelo}\n`;
    }

    if (atualizado !== conteudo) {
      const tmp = `${envPath}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, atualizado, { mode: 0o600 });
      fs.renameSync(tmp, envPath);
    }
    process.env.GEMINI_MODEL = novoModelo;
    return true;
  } catch (e) {
    console.warn(`Aviso: não foi possível salvar GEMINI_MODEL=${novoModelo} no .env:`, e.message);
    return false;
  }
}

function deduplicar(lista) {
  return lista.filter((m, idx, arr) => m && !modelosDescontinuados.has(m) && arr.indexOf(m) === idx);
}

async function gerarConteudoGemini(contents, config = undefined) {
  const ai = getAI();
  const tentados = new Set();
  let ultimoErro = null;
  let houveDescontinuacao = false;
  let modeloSugerido = null;

  async function tentarLista(candidatos) {
    for (const model of candidatos) {
      if (!model || tentados.has(model) || modelosDescontinuados.has(model)) continue;
      tentados.add(model);
      try {
        const payload = config ? { model, contents, config } : { model, contents };
        const r = await ai.models.generateContent(payload);
        const texto = String(r.text || '').trim();
        if (!texto) throw new Error(`Resposta vazia do modelo ${model}`);

        // Se o modelo ativo falhou por descontinuação e outro funcionou, promove automaticamente
        if (houveDescontinuacao && model !== modeloAtivo) {
          const antigo = modeloAtivo;
          modeloAtivo = model;
          const salvou = persistirModeloNoEnv(model);
          console.log(
            `✿ [Gemini] Modelo atualizado automaticamente: ${antigo} -> ${model}` +
              (salvou ? ' (salvo no .env)' : ' (em memória)')
          );
        }
        return texto;
      } catch (e) {
        ultimoErro = e;
        if (erroModeloDescontinuado(e)) {
          modelosDescontinuados.add(model);
          houveDescontinuacao = true;
          const sug = extrairModeloSugerido(e);
          if (sug) modeloSugerido = sug;
        }
      }
    }
    return null;
  }

  // 1) Tenta modelo ativo + lista base + descobertos em cache
  const iniciais = deduplicar([modeloAtivo, ...MODELOS_BASE, ...modelosDescobertos]);
  const resInicial = await tentarLista(iniciais);
  if (resInicial != null) return resInicial;

  // 2) Se falhou, consulta a API oficial de modelos do Google em tempo real e tenta novamente
  const descobertos = await listarModelosDisponiveis(true);
  const extras = deduplicar([modeloSugerido, ...descobertos]);
  const resDescoberto = await tentarLista(extras);
  if (resDescoberto != null) return resDescoberto;

  throw ultimoErro || new Error('Nenhum modelo Gemini disponível respondeu.');
}

// Uso pelo script CLI (scripts/atualizarModeloGemini.js)
async function descobrirEAtualizarModelo({ envPath = ENV_PATH } = {}) {
  const ai = getAI();
  const descobertos = await listarModelosDisponiveis(true);
  const candidatos = deduplicar([...descobertos, modeloAtivo, ...MODELOS_BASE]);

  for (const model of candidatos) {
    try {
      const r = await ai.models.generateContent({ model, contents: 'Responda apenas: OK' });
      if (String(r.text || '').trim()) {
        const antigo = modeloAtivo;
        modeloAtivo = model;
        const salvou = persistirModeloNoEnv(model, envPath);
        return { ok: true, anterior: antigo, atual: model, salvouNoEnv: salvou };
      }
    } catch (e) {
      if (erroModeloDescontinuado(e)) {
        modelosDescontinuados.add(model);
      }
    }
  }

  throw new Error('Nenhum modelo Gemini respondeu ao teste.');
}

function obterModeloAtivo() {
  return modeloAtivo;
}

module.exports = {
  gerarConteudoGemini,
  descobrirEAtualizarModelo,
  listarModelosDisponiveis,
  obterModeloAtivo,
  _internals: {
    pontuarModelo,
    erroModeloDescontinuado,
    extrairModeloSugerido,
    persistirModeloNoEnv,
  },
};
