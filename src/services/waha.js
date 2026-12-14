// Cliente para a API do WAHA (https://waha.devlike.pro)
const BASE = process.env.WAHA_URL || 'http://localhost:3001';
const DEFAULT_SESSION = process.env.WAHA_SESSION || 'default';
const REQUEST_TIMEOUT_MS = Math.max(5000, Number(process.env.WAHA_TIMEOUT_MS || 15000));

function getHeaders() {
  const headers = { 'Content-Type': 'application/json' };
  if (process.env.WAHA_API_KEY) headers['X-Api-Key'] = process.env.WAHA_API_KEY;
  return headers;
}

function resolverSessao(session) {
  const s = String(session || DEFAULT_SESSION).trim();
  if (!s) throw new Error('Sessão WAHA não configurada');
  return s;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Identifica falhas temporárias de rede/reinício do container WAHA
// (ex.: durante atualização automática ou reboot do servidor)
function ehErroTransitorioWaha(err) {
  const msg = String(err?.message || err || '');
  const code = String(err?.cause?.code || err?.code || '');
  if (/^WAHA (502|503|504):/.test(msg)) return true;
  if (/fetch failed|network|timeout|aborted|socket hang up|econnrefused|econnreset|etimedout/i.test(msg)) {
    return true;
  }
  return [
    'ECONNREFUSED',
    'ECONNRESET',
    'ETIMEDOUT',
    'EPIPE',
    'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_HEADERS_TIMEOUT',
    'UND_ERR_SOCKET',
  ].includes(code);
}

async function req(path, opts = {}) {
  const r = await fetch(BASE + path, {
    ...opts,
    signal: opts.signal || AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: { ...getHeaders(), ...(opts.headers || {}) },
  });
  const txt = await r.text();
  if (!r.ok) throw new Error(`WAHA ${r.status}: ${txt}`);
  return txt ? JSON.parse(txt) : null;
}

// "(11) 99999-0000" -> "5511999990000"
function normalizar(tel) {
  let d = String(tel).replace(/\D/g, '').replace(/^0+/, '');
  if (d.length <= 11) d = '55' + d;
  return d;
}

function montarConfigOffline(configAtual) {
  const base = configAtual && typeof configAtual === 'object' ? configAtual : {};
  const nowebAtual = base.noweb && typeof base.noweb === 'object' ? base.noweb : {};
  return {
    ...base,
    noweb: {
      ...nowebAtual,
      markOnline: false,
    },
  };
}

async function obterSessao(session) {
  const sName = resolverSessao(session);
  return req(`/api/sessions/${encodeURIComponent(sName)}`);
}

async function statusSessao(session) {
  const s = await obterSessao(session);
  return s.status; // WORKING = conectado
}

// Força presença global para "offline" (unavailable) para não ficar "online" eternamente
// nem suprimir notificações push no celular
async function marcarOffline(session) {
  const sName = resolverSessao(session);
  const enc = encodeURIComponent(sName);
  try {
    await req(`/api/${enc}/presence`, {
      method: 'POST',
      body: JSON.stringify({ presence: 'offline' }),
    });
    return true;
  } catch (e) {
    console.warn(`Aviso: falha ao definir presença offline na sessão WAHA '${sName}':`, e.message);
    return false;
  }
}

async function aguardarEMarcarOffline(sName, tentativas = 4) {
  for (let i = 0; i < tentativas; i++) {
    await sleep(1500);
    const st = await statusSessao(sName).catch(() => null);
    if (st === 'WORKING') {
      await marcarOffline(sName);
      return;
    }
    if (st && st !== 'STARTING') return;
  }
}

async function reiniciarSessao(session) {
  const sName = resolverSessao(session);
  const enc = encodeURIComponent(sName);

  const infoAtual = await obterSessao(sName).catch(() => null);
  const novaConfig = montarConfigOffline(infoAtual?.config);

  try {
    await req(`/api/sessions/${enc}/stop`, { method: 'POST' });
  } catch {}
  await sleep(1500);

  let statusAposPut = null;
  try {
    const resPut = await req(`/api/sessions/${enc}`, {
      method: 'PUT',
      body: JSON.stringify({ config: novaConfig }),
    });
    statusAposPut = resPut?.status || null;
  } catch (e) {
    console.warn(`Aviso: falha ao aplicar config markOnline=false na sessão WAHA '${sName}':`, e.message);
  }

  if (statusAposPut !== 'WORKING' && statusAposPut !== 'STARTING') {
    try {
      await req(`/api/sessions/${enc}/start`, { method: 'POST' });
    } catch (e) {
      console.error(`Erro ao reiniciar sessão WAHA ${sName}:`, e.message);
    }
  }

  await aguardarEMarcarOffline(sName);
}

// Garante que a sessão tenha noweb.markOnline=false e presença global offline
async function garantirModoOffline(session) {
  const sName = resolverSessao(session);
  const enc = encodeURIComponent(sName);
  const info = await obterSessao(sName);

  if (info?.status === 'FAILED' || info?.status === 'STOPPED') {
    console.log(`✿ Sessão WAHA '${sName}' encontrada em '${info.status}'. Acionando reinício...`);
    await reiniciarSessao(sName);
    return;
  }

  const engine = String(info?.engine?.engine || '').toUpperCase();
  const suportaNoweb = !engine || engine === 'NOWEB';
  const markOnlineAtual = info?.config?.noweb?.markOnline;

  if (suportaNoweb && markOnlineAtual !== false) {
    const novaConfig = montarConfigOffline(info?.config);
    try {
      console.log(
        `✿ Sessão WAHA '${sName}' com noweb.markOnline=${String(markOnlineAtual)}. Atualizando para false...`
      );
      const atualizada = await req(`/api/sessions/${enc}`, {
        method: 'PUT',
        body: JSON.stringify({ config: novaConfig }),
      });
      if (atualizada?.status === 'STOPPED') {
        await req(`/api/sessions/${enc}/start`, { method: 'POST' });
      }
      await aguardarEMarcarOffline(sName);
      return;
    } catch (e) {
      console.warn(`Aviso: falha ao atualizar markOnline=false na sessão WAHA '${sName}':`, e.message);
    }
  }

  if (info?.status === 'WORKING') {
    await marcarOffline(sName);
  } else if (info?.status === 'STARTING') {
    await aguardarEMarcarOffline(sName);
  }
}

// Confirma que o número tem WhatsApp e devolve o chatId certo
// (resolve o problema do 9º dígito dos números antigos no Brasil)
async function resolverChatId(tel, session) {
  const sName = resolverSessao(session);
  const n = normalizar(tel);
  const r = await req(`/api/contacts/check-exists?phone=${n}&session=${encodeURIComponent(sName)}`);
  if (!r.numberExists) throw new Error('Número sem WhatsApp');
  return r.chatId;
}

async function enviarTexto(tel, texto, session) {
  const sName = resolverSessao(session);

  try {
    const chatId = await resolverChatId(tel, sName);
    const body = (extra) => JSON.stringify({ session: sName, chatId, ...extra });

    // Simula "digitando..." por 2 a 5 segundos para parecer humano e reduzir risco de banimento
    try {
      await req('/api/startTyping', { method: 'POST', body: body() });
      await sleep(2000 + Math.random() * 3000);
      await req('/api/stopTyping', { method: 'POST', body: body() });
    } catch {
      // Se a engine do WAHA não suportar typing indicator, segue normalmente para o envio
    }

    return await req('/api/sendText', { method: 'POST', body: body({ text: texto }) });
  } finally {
    // startTyping e sendText mudam a presença da sessão para "online"; força volta para "offline"
    await sleep(1000);
    await marcarOffline(sName);
  }
}

module.exports = {
  obterSessao,
  statusSessao,
  reiniciarSessao,
  garantirModoOffline,
  marcarOffline,
  enviarTexto,
  normalizar,
  ehErroTransitorioWaha,
};
