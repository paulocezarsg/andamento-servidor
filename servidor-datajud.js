/**
 * SERVIDOR DE INTEGRAÇÃO — DataJud / CNJ
 * =====================================================================
 * Este é o "motor" que faz a integração automática funcionar de verdade.
 * Ele roda num servidor (não no navegador), guarda os processos, consulta
 * o DataJud de tempos em tempos e detecta quando surge andamento novo.
 *
 * O QUE ELE FAZ:
 *   1. Expõe uma API simples que o seu app (front-end) consome.
 *   2. Para cada processo cadastrado, consulta o DataJud do tribunal certo.
 *   3. Compara os movimentos com o que já tinha salvo (detecção de "delta").
 *   4. Quando há movimento novo, marca o processo e dispara uma notificação.
 *   5. Repete isso automaticamente a cada X horas (polling), já que o
 *      DataJud NÃO oferece webhook (não avisa sozinho quando muda).
 *
 * PRÉ-REQUISITOS (o que você precisa fazer uma vez):
 *   - Node.js 18+ instalado no servidor (tem fetch nativo).
 *   - Uma chave da API do DataJud: cadastro gratuito em datajud.cnj.jus.br
 *     -> Meu Perfil -> API Key -> Gerar Nova Chave.
 *   - Definir a variável de ambiente DATAJUD_API_KEY com essa chave.
 *
 * COMO RODAR:
 *   npm init -y
 *   npm install express
 *   DATAJUD_API_KEY="suachave" node servidor-datajud.js
 *
 * LIMITAÇÕES HONESTAS (importante saber):
 *   - O DataJud atualiza com defasagem de horas a dias (não é tempo real).
 *   - A busca confiável é por NÚMERO de processo. Busca por nome da parte
 *     existe mas é inconsistente; busca por CPF/CNPJ/OAB não é suportada.
 *   - Há limite de requisições por hora por chave. Respeite o intervalo.
 *   - Para prazos fatais, o ideal é combinar com leitura do DJe.
 * =====================================================================
 */

const express = require("express");
const fs = require("fs");
const path = require("path");

// A chave do DataJud é PÚBLICA e compartilhada (publicada pelo CNJ na Wiki).
// Por isso pode ficar aqui como padrão. Se o CNJ trocar a chave, atualize a
// variável de ambiente DATAJUD_API_KEY (sem precisar mexer no código).
const CHAVE_PUBLICA_CNJ = "cDZHYzlZa0JadVREZDJCendQbXY6SkJlTzNjLV9TRENyQk1RdnFKZGRQdw==";
const API_KEY = process.env.DATAJUD_API_KEY || CHAVE_PUBLICA_CNJ;
const PORTA = process.env.PORT || 3001;
const INTERVALO_HORAS = 6; // de quantas em quantas horas verificar
const ARQUIVO_DADOS = path.join(__dirname, "processos.json");

if (!API_KEY) {
  console.warn("⚠️  Sem chave da API. As consultas reais vão falhar até definir DATAJUD_API_KEY.");
}

// ------------------------- "Banco de dados" simples -------------------------
// Em produção troque por PostgreSQL/MySQL. Aqui usamos um arquivo JSON
// só para o protótipo funcionar sem instalar banco.
function carregar() {
  try { return JSON.parse(fs.readFileSync(ARQUIVO_DADOS, "utf8")); }
  catch { return []; }
}
function salvar(dados) {
  fs.writeFileSync(ARQUIVO_DADOS, JSON.stringify(dados, null, 2));
}

// ------------------------- Consulta real ao DataJud -------------------------
// Extrai a sigla do tribunal a partir do número CNJ quando não informada.
// Aqui usamos o alias informado no cadastro (ex.: "tjsp", "trf3", "trt2").
async function consultarDataJud(alias, numeroProcesso) {
  const url = `https://api-publica.datajud.cnj.jus.br/api_publica_${alias}/_search`;
  const corpo = {
    query: { match: { numeroProcesso: numeroProcesso.replace(/\D/g, "") } },
    size: 1,
  };
  const resp = await fetch(url, {
    method: "POST",
    headers: {
      "Authorization": `APIKey ${API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(corpo),
  });
  if (!resp.ok) throw new Error(`DataJud respondeu ${resp.status} para ${numeroProcesso}`);
  const data = await resp.json();
  const fonte = data?.hits?.hits?.[0]?._source;
  if (!fonte) return null;

  // Normaliza os movimentos (campos oficiais: codigo, nome, dataHora)
  const movimentos = (fonte.movimentos || [])
    .map((m) => ({
      codigo: m.codigo,
      descricao: m.nome,
      data: m.dataHora,
      complemento: (m.complementosTabelados || []).map((c) => c.nome).join(", "),
    }))
    .sort((a, b) => new Date(b.data) - new Date(a.data));

  return {
    classe: fonte.classe?.nome || "",
    orgao: fonte.orgaoJulgador?.nome || "",
    grau: fonte.grau || "",
    movimentos,
  };
}

// ------------------------- Detecção de andamento novo -------------------------
// Compara a data do movimento mais recente com a última que tínhamos salvo.
function temNovidade(processo, resultado) {
  if (!resultado || resultado.movimentos.length === 0) return false;
  const ultimaConhecida = processo.ultimaMovimentacao ? new Date(processo.ultimaMovimentacao) : null;
  const maisRecente = new Date(resultado.movimentos[0].data);
  return !ultimaConhecida || maisRecente > ultimaConhecida;
}

// ------------------------- Notificação (stub) -------------------------
// Aqui você pluga e-mail (ex.: Nodemailer/Resend) ou WhatsApp (ex.: API
// do WhatsApp Business / Twilio). Por enquanto só registra no console.
async function notificar(processo, resultado) {
  const mov = resultado.movimentos[0];
  console.log(`🔔 NOVIDADE no processo ${processo.numero} (${processo.cliente}):`);
  console.log(`   ${new Date(mov.data).toLocaleString("pt-BR")} — ${mov.descricao}${mov.complemento ? " (" + mov.complemento + ")" : ""}`);
  // TODO: enviar e-mail/WhatsApp para processo.notificarEmail / processo.notificarWhatsapp
}

// ------------------------- Rotina de verificação -------------------------
async function verificarTodos() {
  const processos = carregar();
  console.log(`\n[${new Date().toLocaleString("pt-BR")}] Verificando ${processos.length} processo(s)...`);
  for (const p of processos) {
    if (p.status === "concluido") continue; // não gasta requisição com arquivados
    try {
      const resultado = await consultarDataJud(p.alias, p.numero);
      if (resultado && temNovidade(p, resultado)) {
        p.novidade = true;
        p.ultimaMovimentacao = resultado.movimentos[0].data;
        p.movimentos = resultado.movimentos;
        await notificar(p, resultado);
      }
      // pausa curta entre chamadas para respeitar o rate limit
      await new Promise((r) => setTimeout(r, 1200));
    } catch (e) {
      console.error(`   Erro em ${p.numero}: ${e.message}`);
    }
  }
  salvar(processos);
  console.log("Verificação concluída.");
}

// ------------------------- API consumida pelo front-end -------------------------
const app = express();
app.use(express.json());

// CORS básico para o seu front-end conseguir chamar
app.use((req, res, next) => {
  res.header("Access-Control-Allow-Origin", "*"); // em produção, restrinja ao seu domínio
  res.header("Access-Control-Allow-Headers", "Content-Type");
  res.header("Access-Control-Allow-Methods", "GET,POST,DELETE");
  if (req.method === "OPTIONS") return res.sendStatus(200);
  next();
});

// Página inicial (status) — evita o "Cannot GET /"
app.get("/", (req, res) => {
  res.send(`<!DOCTYPE html><html lang="pt-br"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Andamento — Servidor</title>
<style>
  body{font-family:system-ui,Arial,sans-serif;background:#16243f;color:#fff;display:grid;place-items:center;min-height:100vh;margin:0;padding:24px}
  .card{background:#1f3a5f;border-radius:16px;padding:32px 36px;max-width:520px;box-shadow:0 20px 60px rgba(0,0,0,.3)}
  h1{margin:0 0 6px;font-size:22px}
  .ok{display:inline-block;background:#1c7d4d;color:#fff;font-size:13px;font-weight:600;padding:4px 12px;border-radius:20px;margin-bottom:18px}
  p{color:#c7d2e2;line-height:1.55;font-size:14px}
  code{background:rgba(255,255,255,.12);padding:2px 7px;border-radius:6px;font-size:13px}
  a{color:#9ec1ff}
  ul{padding-left:18px;color:#c7d2e2;font-size:14px;line-height:1.7}
</style></head><body>
<div class="card">
  <div class="ok">● Servidor no ar</div>
  <h1>Andamento — Servidor DataJud</h1>
  <p>Este é o servidor de integração. Ele não tem uma página de site; responde nos endereços abaixo:</p>
  <ul>
    <li><a href="/testar">/testar</a> — testa a conexão com o CNJ</li>
    <li><code>GET /processos</code> — lista os processos monitorados</li>
    <li><code>POST /processos</code> — cadastra um processo</li>
    <li><code>POST /verificar-agora</code> — força uma verificação</li>
  </ul>
  <p>Se você está vendo esta página, o deploy funcionou. ✓</p>
</div></body></html>`);
});

// Listar processos
app.get("/processos", (req, res) => res.json(carregar()));

// Cadastrar processo para monitorar
app.post("/processos", async (req, res) => {
  const { numero, alias, cliente, assunto } = req.body;
  if (!numero || !alias) return res.status(400).json({ erro: "numero e alias são obrigatórios" });
  const processos = carregar();
  const novo = {
    id: "p" + Date.now(), numero, alias, cliente: cliente || "", assunto: assunto || "",
    status: "andamento", novidade: false, ultimaMovimentacao: null, movimentos: [],
  };
  processos.push(novo);
  salvar(processos);
  // já faz uma primeira consulta na hora do cadastro
  try {
    const resultado = await consultarDataJud(alias, numero);
    if (resultado) {
      novo.movimentos = resultado.movimentos;
      novo.ultimaMovimentacao = resultado.movimentos[0]?.data || null;
      salvar(processos);
    }
  } catch (e) { console.error("Consulta inicial falhou:", e.message); }
  res.json(novo);
});

// Marcar novidade como lida
app.post("/processos/:id/lido", (req, res) => {
  const processos = carregar();
  const p = processos.find((x) => x.id === req.params.id);
  if (!p) return res.status(404).json({ erro: "não encontrado" });
  p.novidade = false; salvar(processos); res.json(p);
});

// Remover processo
app.delete("/processos/:id", (req, res) => {
  let processos = carregar();
  processos = processos.filter((x) => x.id !== req.params.id);
  salvar(processos);
  res.json({ ok: true });
});

// Testar a conexão/chave com um processo de exemplo (útil logo após subir)
app.get("/testar", async (req, res) => {
  const numero = req.query.numero || "1001234-56.2024.8.26.0008";
  const alias = req.query.alias || "tjsp";
  try {
    const r = await consultarDataJud(alias, numero);
    if (!r) return res.json({ ok: true, encontrado: false, mensagem: "Chave funcionou, mas esse processo não foi encontrado. Teste com um número real." });
    res.json({ ok: true, encontrado: true, classe: r.classe, orgao: r.orgao, totalMovimentos: r.movimentos.length, ultimoMovimento: r.movimentos[0] });
  } catch (e) {
    res.status(500).json({ ok: false, erro: e.message });
  }
});

// Forçar verificação manual (útil para testar)
app.post("/verificar-agora", async (req, res) => {
  await verificarTodos();
  res.json({ ok: true });
});

app.listen(PORTA, () => {
  console.log(`✅ Servidor de integração rodando na porta ${PORTA}`);
  console.log(`   Verificação automática a cada ${INTERVALO_HORAS}h.`);
  // primeira verificação ao subir + agendamento recorrente
  verificarTodos();
  setInterval(verificarTodos, INTERVALO_HORAS * 60 * 60 * 1000);
});
