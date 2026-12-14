// Worker: pega 1 mensagem pendente por vez e envia com intervalo aleatório (range limit anti-ban)
const { query } = require('../database');
const waha = require('./waha');

const DELAY_MIN  = Number(process.env.WA_DELAY_MIN_S  || 25);  // segundos mínimos entre envios
const DELAY_MAX  = Number(process.env.WA_DELAY_MAX_S  || 60);  // segundos máximos entre envios
const LIMITE_24H = Number(process.env.WA_LIMITE_24H   || 100); // máximo de mensagens em 24h por usuário
const PRESENCE_OFFLINE_INTERVAL_MS = Math.max(
  15,
  Number(process.env.WA_PRESENCE_OFFLINE_INTERVAL_S || 30)
) * 1000;

// Proteção anti-acúmulo (TTL): evita disparar mensagens retroativas se o WAHA ficar indisponível
const TTL_CONFIRMACAO_H = Math.max(1, Number(process.env.WA_TTL_CONFIRMACAO_H || 12));
const TTL_RETORNO_H     = Math.max(1, Number(process.env.WA_TTL_RETORNO_H     || 24));
const TTL_MARKETING_H   = Math.max(1, Number(process.env.WA_TTL_MARKETING_H   || 24));
const TTL_APROVACAO_DIAS = Math.max(1, Number(process.env.WA_APROVACAO_TTL_DIAS || 3));
const LEMBRETE_MIN_ANTECEDENCIA_MIN = Math.max(
  0,
  Number(process.env.WA_LEMBRETE_MIN_ANTECEDENCIA_MIN || 5)
);
const RECONEXAO_COOLDOWN_MS = Math.max(
  30,
  Number(process.env.WA_RECONEXAO_COOLDOWN_S || 120)
) * 1000;
const LIMPEZA_INTERVAL_MS = 15 * 60 * 1000; // limpeza periódica a cada 15 min

let timerAtual = null;
let timerPresenca = null;
let timerLimpeza = null;
let processando = false;
let falhasConsecutivasWaha = 0;
let ultimoMotivoOff = null;
const ultimoReinicioPorSessao = new Map();

function obterConfigFila() {
  return {
    delayMinSegundos: DELAY_MIN,
    delayMaxSegundos: DELAY_MAX,
    limite24h: LIMITE_24H,
    ttlConfirmacaoHoras: TTL_CONFIRMACAO_H,
    ttlRetornoHoras: TTL_RETORNO_H,
    ttlMarketingHoras: TTL_MARKETING_H,
  };
}

function mensagemExpirada(msg) {
  const idadeHoras = Number(msg?.idade_horas);
  if (!Number.isFinite(idadeHoras) || idadeHoras < 0) return false;
  switch (msg.tipo) {
    case 'confirmacao':
      return idadeHoras > TTL_CONFIRMACAO_H;
    case 'retorno':
      return idadeHoras > TTL_RETORNO_H;
    case 'marketing':
      return idadeHoras > TTL_MARKETING_H;
    case 'lembrete_dia':
    case 'lembrete_30m':
      return idadeHoras > 24;
    default:
      return false;
  }
}

async function limparFilaObsoleta() {
  let removidas = 0;

  // 1. Limpa mensagens de retorno pendentes/em aprovação de clientes que já têm horário agendado no futuro
  const r1 = await query(`
    DELETE FROM mensagens_whatsapp m
    WHERE m.status IN ('pendente', 'aprovacao')
      AND m.tipo = 'retorno'
      AND EXISTS (
        SELECT 1 FROM agendamentos a
        WHERE a.usuario_id = m.usuario_id
          AND a.cliente_id = m.cliente_id
          AND a.status = 'agendado'
          AND a.data_hora::date >= (NOW() AT TIME ZONE 'America/Sao_Paulo')::date
      )
  `);
  removidas += r1.rowCount || 0;

  // 2. Descarta mensagens pendentes que expiraram por TTL (nunca acumula disparos retroativos)
  const r2 = await query(
    `DELETE FROM mensagens_whatsapp
     WHERE status = 'pendente'
       AND (
         (tipo = 'confirmacao'  AND criado_em < (NOW() AT TIME ZONE 'America/Sao_Paulo') - ($1 * INTERVAL '1 hour'))
         OR (tipo = 'retorno'   AND criado_em < (NOW() AT TIME ZONE 'America/Sao_Paulo') - ($2 * INTERVAL '1 hour'))
         OR (tipo = 'marketing' AND criado_em < (NOW() AT TIME ZONE 'America/Sao_Paulo') - ($3 * INTERVAL '1 hour'))
         OR (tipo IN ('lembrete_dia', 'lembrete_30m')
             AND criado_em < (NOW() AT TIME ZONE 'America/Sao_Paulo') - INTERVAL '24 hours')
       )`,
    [TTL_CONFIRMACAO_H, TTL_RETORNO_H, TTL_MARKETING_H]
  );
  removidas += r2.rowCount || 0;

  // 3. Descarta confirmações/lembretes pendentes cujos agendamentos já passaram, foram excluídos ou perderam janela
  const r3 = await query(
    `DELETE FROM mensagens_whatsapp m
     WHERE m.status = 'pendente'
       AND m.tipo IN ('confirmacao', 'lembrete_dia', 'lembrete_30m')
       AND m.referencia ~ '^ag-(conf|dia|30m)-[0-9]+-'
       AND NOT EXISTS (
         SELECT 1 FROM agendamentos a
         WHERE a.id = substring(m.referencia FROM '^ag-(?:conf|dia|30m)-([0-9]+)-')::int
           AND a.usuario_id = m.usuario_id
           AND a.data_hora > (NOW() AT TIME ZONE 'America/Sao_Paulo')
           AND (
             m.tipo = 'confirmacao'
             OR (
               a.status = 'agendado'
               AND a.data_hora > (NOW() AT TIME ZONE 'America/Sao_Paulo') + ($1 * INTERVAL '1 minute')
             )
           )
       )`,
    [LEMBRETE_MIN_ANTECEDENCIA_MIN]
  );
  removidas += r3.rowCount || 0;

  // 4. Limpa sugestões antigas em aprovação para não acumular pendências retroativas na tela
  const r4 = await query(
    `DELETE FROM mensagens_whatsapp
     WHERE status = 'aprovacao'
       AND tipo = 'retorno'
       AND criado_em < (NOW() AT TIME ZONE 'America/Sao_Paulo') - ($1 * INTERVAL '1 day')`,
    [TTL_APROVACAO_DIAS]
  );
  removidas += r4.rowCount || 0;

  if (removidas > 0) {
    console.log(`✿ [WAHA] Limpeza automática removeu ${removidas} mensagem(ns) expirada(s)/obsoleta(s) da fila.`);
  }
  return removidas;
}

async function proximaPendente() {
  // Prioriza confirmações de agendamento, lembretes de 30 min e lembretes do dia na fila,
  // respeitando o limite de 24h por usuário/conta e apenas contas com waha_session configurada.
  const r = await query(
    `WITH escolhida AS (
       SELECT m.id, u.waha_session
       FROM mensagens_whatsapp m
       JOIN usuarios u ON u.id = m.usuario_id
       WHERE m.status = 'pendente'
         AND u.ativo = TRUE
         AND COALESCE(TRIM(u.waha_session), '') <> ''
         AND (
           SELECT COUNT(*)::int
           FROM mensagens_whatsapp m2
           WHERE m2.usuario_id = m.usuario_id
             AND m2.status = 'enviada'
             AND m2.enviado_em > (NOW() AT TIME ZONE 'America/Sao_Paulo') - INTERVAL '24 hours'
         ) < $1
       ORDER BY
         CASE m.tipo
           WHEN 'confirmacao'  THEN 1
           WHEN 'lembrete_30m' THEN 2
           WHEN 'lembrete_dia' THEN 3
           WHEN 'retorno'      THEN 4
           ELSE 5
         END ASC,
         m.id ASC
       LIMIT 1
       FOR UPDATE OF m SKIP LOCKED
     )
     UPDATE mensagens_whatsapp m
     SET status = 'enviando'
     FROM escolhida e
     WHERE m.id = e.id
     RETURNING
       m.*,
       e.waha_session,
       EXTRACT(EPOCH FROM ((NOW() AT TIME ZONE 'America/Sao_Paulo') - m.criado_em)) / 3600.0 AS idade_horas`,
    [LIMITE_24H]
  );
  return r.rows[0];
}

function agendarProximoCiclo(ms) {
  if (timerAtual) clearTimeout(timerAtual);
  timerAtual = setTimeout(ciclo, ms);
}

async function agendamentoAindaValido(msg) {
  const m = /^ag-(conf|dia|30m)-(\d+)-(.+)$/.exec(String(msg.referencia || ''));
  if (!m) return true;

  const agId = parseInt(m[2], 10);
  const refChave = m[3];
  const r = await query(
    `SELECT
       id,
       status,
       data_hora,
       (data_hora <= (NOW() AT TIME ZONE 'America/Sao_Paulo')) AS ja_passou,
       (data_hora <= (NOW() AT TIME ZONE 'America/Sao_Paulo') + ($3 * INTERVAL '1 minute')) AS muito_proximo
     FROM agendamentos
     WHERE id = $1 AND usuario_id = $2
     LIMIT 1`,
    [agId, msg.usuario_id, LEMBRETE_MIN_ANTECEDENCIA_MIN]
  );

  // Agendamento foi excluído do banco
  if (r.rowCount === 0) return false;

  const ag = r.rows[0];

  // Nunca envia confirmação ou lembrete de horário que já passou
  if (ag.ja_passou) return false;

  // Lembretes (do dia / 30min) só devem sair se continuar 'agendado' e com antecedência mínima
  if (msg.tipo !== 'confirmacao' && (ag.status !== 'agendado' || ag.muito_proximo)) {
    return false;
  }

  // Se o horário foi remarcado, descarta mensagens do horário antigo
  if (refChave && ag.data_hora) {
    const chaveAtual = new Date(ag.data_hora).toISOString().slice(0, 16);
    if (chaveAtual !== refChave) return false;
  }

  return true;
}

function calcularBackoffMs(falhas) {
  if (falhas <= 3) return 30 * 1000;
  if (falhas <= 10) return 60 * 1000;
  return 120 * 1000;
}

async function ciclo() {
  if (processando) return;
  processando = true;
  let espera = 5000;

  try {
    const msg = await proximaPendente();
    if (msg) {
      try {
        // Descarta imediatamente mensagens expiradas por TTL (evita disparos retroativos)
        if (mensagemExpirada(msg)) {
          await query(`DELETE FROM mensagens_whatsapp WHERE id = $1`, [msg.id]);
          console.log(`✿ [WAHA] Mensagem #${msg.id} (${msg.tipo}) descartada: expirada na fila.`);
          espera = 1000;
          return;
        }

        // Garante que confirmações e lembretes não sejam enviados para agendamentos removidos/cancelados/remarcados/passados
        if (['confirmacao', 'lembrete_dia', 'lembrete_30m'].includes(msg.tipo)) {
          const valido = await agendamentoAindaValido(msg);
          if (!valido) {
            await query(`DELETE FROM mensagens_whatsapp WHERE id = $1`, [msg.id]);
            console.log(
              `✿ [WAHA] Mensagem #${msg.id} (${msg.tipo}) descartada: agendamento removido/alterado/expirado.`
            );
            espera = 1000;
            return;
          }
        }

        // Antes de enviar mensagem de retorno, confere se a cliente não tem agendamento futuro marcado
        if (msg.tipo === 'retorno') {
          const temFuturo = await query(
            `SELECT 1 FROM agendamentos
             WHERE usuario_id = $1
               AND cliente_id = $2
               AND status = 'agendado'
               AND data_hora::date >= (NOW() AT TIME ZONE 'America/Sao_Paulo')::date
             LIMIT 1`,
            [msg.usuario_id, msg.cliente_id]
          );
          if (temFuturo.rowCount > 0) {
            await query(`DELETE FROM mensagens_whatsapp WHERE id = $1`, [msg.id]);
            console.log(`✿ [WAHA] Retorno #${msg.id} cancelado: cliente #${msg.cliente_id} já possui agendamento futuro.`);
            espera = 1000;
            return;
          }
        }

        const st = await waha.statusSessao(msg.waha_session);
        if (st !== 'WORKING') throw new Error('SESSAO_OFF:' + st);

        await waha.enviarTexto(msg.telefone, msg.texto, msg.waha_session);
        await query(
          `UPDATE mensagens_whatsapp SET status='enviada', enviado_em=(NOW() AT TIME ZONE 'America/Sao_Paulo'), erro=NULL WHERE id=$1`,
          [msg.id]
        );
        falhasConsecutivasWaha = 0;
        ultimoMotivoOff = null;

        const segundosAleatorios = Math.round(DELAY_MIN + Math.random() * (DELAY_MAX - DELAY_MIN));
        espera = segundosAleatorios * 1000;
        console.log(
          `✿ [WAHA:${msg.waha_session}] Mensagem #${msg.id} enviada (${msg.telefone}). Próximo envio em ${segundosAleatorios}s`
        );
      } catch (e) {
        const msgErro = String(e?.message || e || '');
        const ehSessaoOff = msgErro.startsWith('SESSAO_OFF:');
        const ehTransitorio = !ehSessaoOff && waha.ehErroTransitorioWaha(e);

        if (ehSessaoOff || ehTransitorio) {
          const statusOff = ehSessaoOff ? msgErro.replace('SESSAO_OFF:', '').trim() : 'REDE_INDISPONIVEL';
          falhasConsecutivasWaha += 1;

          if (ehSessaoOff && (statusOff === 'FAILED' || statusOff === 'STOPPED')) {
            const agora = Date.now();
            const ultimoReinicio = ultimoReinicioPorSessao.get(msg.waha_session) || 0;
            if (agora - ultimoReinicio >= RECONEXAO_COOLDOWN_MS) {
              ultimoReinicioPorSessao.set(msg.waha_session, agora);
              console.warn(`⚠ Sessão WAHA '${msg.waha_session}' em '${statusOff}'. Tentando reconectar...`);
              waha.reiniciarSessao(msg.waha_session).catch((err) =>
                console.error('Falha ao tentar auto-recuperar sessão WAHA:', err.message)
              );
            }
          }

          await query(`UPDATE mensagens_whatsapp SET status='pendente' WHERE id=$1`, [msg.id]);
          espera = calcularBackoffMs(falhasConsecutivasWaha);

          const motivoAtual = `${msg.waha_session}:${statusOff}`;
          const deveLogar =
            motivoAtual !== ultimoMotivoOff ||
            falhasConsecutivasWaha <= 3 ||
            falhasConsecutivasWaha % 10 === 0;
          if (deveLogar) {
            ultimoMotivoOff = motivoAtual;
            console.warn(
              `⚠ WAHA (${msg.waha_session}) indisponível, pausando fila por ${Math.round(espera / 1000)}s (tentativa #${falhasConsecutivasWaha}):`,
              ehSessaoOff ? msgErro : `TRANSIENT:${msgErro}`
            );
          }
        } else {
          await query(
            `UPDATE mensagens_whatsapp SET status='erro', erro=$2 WHERE id=$1`,
            [msg.id, msgErro]
          );
          espera = 5000;
        }
      }
    } else {
      // Sem mensagens elegíveis agora (fila vazia ou usuários no limite de 24h)
      espera = 10 * 1000;
    }
  } catch (e) {
    console.error('Erro no worker WhatsApp:', e.message);
    espera = 30 * 1000;
  } finally {
    processando = false;
    agendarProximoCiclo(espera);
  }
}

function acordarFila() {
  if (!processando) {
    agendarProximoCiclo(500);
  }
}

async function listarSessoesAtivas() {
  const sessoes = await query(
    `SELECT DISTINCT TRIM(waha_session) AS sessao
     FROM usuarios
     WHERE ativo = TRUE AND COALESCE(TRIM(waha_session), '') <> ''`
  );
  return sessoes.rows.map((r) => r.sessao);
}

// Mantém todas as sessões WORKING em presença "offline" (noweb.markOnline=false + presence=offline)
// para evitar que o número fique "online" eternamente no visto por último ou suprima notificações no celular
async function manterSessoesOffline() {
  try {
    const sessoes = await listarSessoesAtivas();
    for (const sessao of sessoes) {
      try {
        const info = await waha.obterSessao(sessao);
        if (info?.status === 'WORKING') {
          const engine = String(info?.engine?.engine || '').toUpperCase();
          const suportaNoweb = !engine || engine === 'NOWEB';
          if (suportaNoweb && info?.config?.noweb?.markOnline !== false && !processando) {
            await waha.garantirModoOffline(sessao);
          } else {
            await waha.marcarOffline(sessao);
          }
        }
      } catch {}
    }
  } catch {}
}

function iniciarGuardaPresencaOffline() {
  if (timerPresenca) clearInterval(timerPresenca);
  timerPresenca = setInterval(manterSessoesOffline, PRESENCE_OFFLINE_INTERVAL_MS);
  if (typeof timerPresenca.unref === 'function') timerPresenca.unref();
}

function iniciarLimpezaPeriodica() {
  if (timerLimpeza) clearInterval(timerLimpeza);
  timerLimpeza = setInterval(() => {
    limparFilaObsoleta().catch((err) =>
      console.warn('Aviso: falha na limpeza periódica da fila WhatsApp:', err.message)
    );
  }, LIMPEZA_INTERVAL_MS);
  if (typeof timerLimpeza.unref === 'function') timerLimpeza.unref();
}

async function iniciar() {
  try {
    await limparFilaObsoleta();
    // Se o servidor reiniciou no meio de um envio, volta pra fila
    await query(`UPDATE mensagens_whatsapp SET status='pendente' WHERE status='enviando'`);
    console.log(
      `✿ Worker WhatsApp (WAHA) iniciado (range limit: ${DELAY_MIN}s a ${DELAY_MAX}s | limite 24h/conta: ${LIMITE_24H} | TTL conf: ${TTL_CONFIRMACAO_H}h)`
    );

    try {
      const sessoes = await listarSessoesAtivas();
      for (const sessao of sessoes) {
        try {
          await waha.garantirModoOffline(sessao);
        } catch (err) {
          console.warn(`Aviso: não foi possível checar sessão WAHA '${sessao}':`, err.message);
        }
      }
    } catch (e) {
      console.warn('Aviso: falha ao listar sessões WAHA na inicialização:', e.message);
    }

    iniciarGuardaPresencaOffline();
    iniciarLimpezaPeriodica();
    ciclo();
  } catch (e) {
    console.error('Erro ao iniciar worker WhatsApp:', e.message);
  }
}

module.exports = { iniciar, acordarFila, obterConfigFila };
