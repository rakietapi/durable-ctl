# durable-ctl

Quatro agentes (sechzehn, achtzehn, vierzehn, zwanzig) como conversas duráveis do
[pi-durable](https://www.npmjs.com/package/@earendil-works/pi-durable), em Ollama Cloud, falando pelo Discord.
Tudo fica em `data/durable.sqlite`: parar o daemon (ou ele cair) não perde trabalho; o próximo `npm start` continua.

## Rodar

```bash
cp .env.example .env     # chave, modelos, bots
npm run models           # modelos Ollama Cloud com tool calling
npm start                # daemon
```

## Serviço (sobe sozinho e reinicia se cair)

```bash
npm run service:install    # registra e inicia
npm run service:status
npm run service:remove     # para e remove
```

- **Windows**: tarefa agendada `durable-ctl` (`scripts/install-service.ps1`), sobe no login, janela oculta. Um laço
  supervisor reinicia o daemon 60 s após qualquer saída com erro (o "reiniciar" do Agendador só cobre falha ao iniciar).
- **Linux**: systemd (`scripts/install-service.sh`). Padrão: serviço do usuário + `loginctl enable-linger` (sobe no
  boot, sem sudo). `-- --system` instala em `/etc/systemd/system` com `User=` atual. `Restart=on-failure`, SIGTERM
  encerra limpo.
- Log em `data/daemon.log`. `data/daemon.pid` garante uma instância por diretório: um segundo `npm start` sai na hora.

## Discord

Só responde a `DISCORD_OWNER_ID` (+ `DISCORD_ALLOWED_USERS`), só em `DISCORD_GUILD_ID`.
Cada mensagem chega à agente com quem escreveu: `[Discord] John, pela conta JT (@johntitor, id ...)`; o nome real
vem de `DISCORD_PEOPLE=id:Nome`. A resposta final é um reply à sua mensagem. Uma agente recebe a mensagem quando:
- é mencionada (`@vierzehn faz X`), ou
- você responde (reply) a uma mensagem dela, ou
- a mensagem está no canal dela (`DISCORD_CHANNEL_<NOME>`, opcional).

Comandos (mencionando a agente): `!status`, `!stop` (pausa mecânica — ver "Época" abaixo), `!retoma`, `!reset` (contexto novo).
Mensagem enquanto ela trabalha corrige o rumo da execução atual (steer).

Ela responde no canal de onde veio o pedido. Delegações (`📨 → vierzehn: ...`) e agendamentos (`⏰`) aparecem
no canal; a colega delegada responde no mesmo canal. `DISCORD_SHOW_TOOLS=1` mostra cada tool call.

Cada bot precisa de **Message Content Intent** (Developer Portal › Bot › Privileged Gateway Intents).

## Ferramentas de documentos

`npm run setup:tools` cria `tools/python` (venv: pandas, openpyxl, xlsxwriter, python-docx, pypdf, matplotlib, markdown).
O `bash` das agentes tem esse `python` e `tools/bin` no PATH: `md2pdf in.md` e `html2pdf in.html out.pdf` (Chrome/Chromium
headless; no Linux `apt install chromium` ou `CHROME=<caminho>`). As variáveis do `.env` (tokens, chaves) são removidas
do ambiente do shell das agentes.

## Arquivos e scratchpad

- **Enviar**: `send_file(paths, caption?)` copia os arquivos para `data/outbox/` e o gateway faz o upload no canal
  (até 10 arquivos, `DISCORD_MAX_UPLOAD_MB` cada). Durável: um restart no meio não perde nem repete o envio.
- **Receber**: anexos que você manda são baixados para `data/scratch/<agente>/inbox/`; a agente lê com `read`
  (imagens incluídas).
- **Scratchpad**: `data/scratch/<agente>/`, diretório de trabalho efêmero de cada agente (rascunhos, downloads,
  relatórios antes de enviar). Arquivos com mais de `SCRATCH_RETENTION_DAYS` (7) dias são apagados.

## Memória de longo prazo

Postgres (`DATABASE_URL`) com `tsvector` (português + unaccent), `pg_trgm` e `pgvector`; embeddings de um Ollama
(`EMBED_URL`, padrão `embeddinggemma`, 768 dim) ou de qualquer API compatível com OpenAI (`EMBED_API=openai`).

- **Núcleo**: poucos fatos permanentes renderizados em todo prompt (orçamento `MEMORY_CORE_CHARS`, hoje ~340 tokens).
  Muda raramente, então fica no cache do provedor.
- **Recall**: o resto, buscado sob demanda com `recall` (texto + trigrama + vetor, fundidos por RRF; termos
  presentes em >25% das memórias são ignorados no texto). Devolve trechos curtos; `ids` traz o texto completo.
- `remember` recusa duplicatas (similaridade ≥ 0,90), grava mas aponta as parecidas (0,80–0,90) para a agente
  arquivar a obsoleta, e recusa estouro do núcleo (pede `replaces`); `forget` arquiva.
- Postgres fora → agentes rodam sem as tools de memória. Ollama fora → busca só por texto/trigrama; os vetores
  que faltarem são preenchidos depois (a cada 10 min).

```bash
npm run memory -- stats | search <q> | core [agente] | add <texto> [--core] | forget <id>
npm run memory -- seed-core                    # núcleo inicial de config/core-seed.local.json (idempotente)
npm run memory -- reembed                      # depois de trocar EMBED_MODEL/EMBED_DIM
```

VPS: crie o banco, aponte `DATABASE_URL`/`EMBED_URL` e rode `npm start` (as migrations rodam sozinhas). Para levar as
memórias: `pg_dump -t memories -t schema_version durable_ctl | psql <url-da-vps>`.

## Ferramentas externas (MCP)

Servidores [MCP](https://modelcontextprotocol.io) (Streamable HTTP + Bearer) entram como ferramentas nativas:
cada tool vira `<prefix>_<tool>` e aparece para as agentes como qualquer outra. Configuração em
`config/mcp.local.json` (ignorado pelo git; modelo em `config/mcp.example.json`, caminho alternativo via `MCP_CONFIG`):

```json
{
  "servers": {
    "<server>": {
      "url": "http://127.0.0.1:8080/mcp",
      "auth": { "type": "bearer", "tokens": { "<agente>": "env:MCP_<SERVER>_TOKEN_<AGENTE>" } },
      "agents": { "<agente>": { "include": ["list_*", "get_*"], "exclude": [] } }
    }
  }
}
```

- **Acesso é opt-in duas vezes**: a agente precisa de entrada em `agents` *e* de token (`env:VAR` ou literal).
  Agente não citada não vê a tool. `include`/`exclude` aceitam `*`/`?`; `include` vazio = todas.
- **Nome no filtro**: vale o nome cru do server (`send_message`) ou o exposto (`mail_send_message`) — os dois casam.
  Filtro que não casa com tool nenhuma gera warning no boot (`include de <agente> não casou…`, com a lista de nomes
  expostos): `include` errado esvaziaria o toolset e `exclude` errado deixaria a tool de escrita passar, em silêncio.
- **Sem o arquivo, nada muda**: nenhuma descoberta, nenhuma tool extra.
- **Descoberta é por agente**: uma `tools/list` por agente com o token dela, em paralelo, todas sob o mesmo teto
  (`min(5s, timeoutMs)`); cada agente vê o que a *sua* chave enxerga, e `include`/`exclude` são avaliados contra
  essa lista — lista de um agente nunca é emprestada para outro. Ao modelo, a tool é exposta uma vez, pela união
  dos escopos (nome exposto igual para a mesma tool; nome igual para tools diferentes continua erro de boot).
- **Boot não espera servidor**: teto de 5s por server para todas as tentativas de todos os agentes; servidor fora é
  logado e descartado (`useCacheWhenDown: true` reaproveita `data/mcp-tools.json`, indexado por server **e por
  agente**, guardando nomes, descrições, `inputSchema` e `annotations` — metadados públicos, os mesmos que a credencial
  já devolve; nunca token nem hash). Cache que não pertence ao agente não é usado, e cache de versão antiga é
  redescoberto, não migrado.
- **Tool servida do cache continua validando argumentos**: o `inputSchema` vai junto, então `required`/`enum`/`oneOf`
  valem igual, e `readOnlyHint` guardado decide o replay (`safe` só quando é `true`). A descrição ganha
  `(lista de tools do cache: pode estar desatualizada)` — aviso sobre a lista, não sobre os argumentos.
- **Typo em `exclude` é fail-closed**: padrão de `exclude` que não casa nenhuma tool e está a distância de edição ≤ 2 do
  nome real é typo provável (`wirte` ≈ `write`; a métrica é Damerau OSA, então transposição de letras adjacentes custa
  1 e `emial_send_message` ≈ `mail_send_message` fecha em 2), e esse caso falha ABERTO — deixaria a tool de escrita passar. Então
  aquela agente fica **sem nenhuma tool deste server** e o log traz `exclude de <agente> parece typo: "<padrão>" ≈
  "<nome real>" (distância N)`. A distância é medida nas duas formas do nome (cru e prefixado), porque o config é escrito
  à mão: `emial_send_message` (typo no prefixo) também fecha. Exclusão de tool que o server não expõe mais (distância
  grande) segue só como warning, e glob (`*_delete`) não entra na conta. Typo em `include` é só warning: include vazio
  já significa "tudo".
- **Curadoria no plano E no execute**: o `include`/`exclude` decide o que aparece no prompt, e a mesma checagem roda
  de novo na hora da chamada — tool fora do escopo é erro (`não está habilitada para esta agente`), nunca execução,
  mesmo com o nome certo vindo de prompt velho, chamada direta ou mensagem de outra agente. Erro não revela a política.
  A segunda condição do gate é o conjunto **descoberto** daquela agente, não a config: agente cuja descoberta falhou e
  que não tem cache fica com conjunto vazio e não executa uma tool que a vizinha descobriu (cache é por agente, e o
  gate não empresta lista). Tool servida do próprio cache está no conjunto dela e executa normalmente.
- **Sem retry em `callTool`**: o protocolo não tem chave de idempotência; `listTools` é lido duas vezes, chamada nunca.
- **Saída é dado, não instrução**: todo resultado vem delimitado por `<<<CONTEUDO_EXTERNO <server>/<tool>>>` …
  `<<<FIM EXTERNO>>>` (instrução sutil não tem palavra-chave); se `findInjection` acusar, o bloco é precedido de
  `⚠️ [guard]`. O corte em `maxResultChars` (8k) é aplicado ao corpo, então o delimitador de fechamento sempre fecha.
- **Uma linha de auditoria por chamada**: `[mcp] <agente> → <server>/<tool> ok|erro <N> chars <ms>ms` — sem
  argumentos, sem conteúdo.
- **Toolset inflado avisa**: mais de 12 tools de um mesmo server para uma agente gera warning com a estimativa de
  tokens por request (não bloqueia: restrinja `include`/`exclude`).
- **Token nunca é logado** (nem em erro de transporte) e não vai para o cache. Erro de conexão traz a causa do undici
  (`fetch failed (ECONNREFUSED 127.0.0.1:1)`), até 3 níveis de `cause`: sem isso "servidor fora", "host errado" e "TLS
  recusado" viram a mesma linha de log.

`npm run mcp-smoke` testa tudo isso contra um servidor Streamable HTTP real em processo (Bearer, timeout, retry,
truncamento, guard, auditoria, curadoria por agente, schema JSON (`required`/`enum`/`oneOf`), queda do
servidor, orçamento de boot com servidor pendurado, escopos diferentes por chave, cache por agente com schema,
typo em `exclude`, causa de conexão no log).

## Como "continuam fazendo"

- `ask_agent(agent, message)`: task durável entrega o pedido, dorme até a resposta (sem segurar processo) e
  devolve `[resposta de X] ...` à remetente, que segue a partir daí.
- `schedule(when, message)`: task dorme até a hora (`30m`, `2h`, ISO) e acorda a agente com `[lembrete agendado] ...`.
- Mensagens recebidas com o daemon parado são buscadas no Discord ao subir (idempotente por id da mensagem).
- `team_hold(agent|all, motivo)` / `team_resume(agent|all, motivo)`: as agentes também comandam pausas entre si
  (ex.: a sechzehn trava a zwanzig quando ela entra em repetição).

## Época: pausa, retoma e portaria (fencing)

Cada conversa de agente carrega documento durável `team.epoch`: `{ n, held, reason, by, at }`. `n` só cresce —
pausa incrementa e trava, retoma incrementa e destrava. Sobrevive a restart, compaction e crash: é o relógio
lógico que separa "antes" de "depois" de uma ordem de parar.

- **Pausa** é evento mecânico, não texto para a fila: incrementa a época, retira da conversa tudo o que estava
  enfileirado (pedidos de colegas em espera não viram turnos depois de abort) e aborta o turno ao vivo.
- **Portaria**: toda entrega de mensagem (pedidos entre agentes, lembretes agendados) consulta a época do
  destinatário no momento de entregar. Em pausa, a mensagem NÃO vira turno: vai para `team.hold-retained`
  (registro de auditoria, invisível ao modelo, custo zero de tokens) e o remetente recebe
  `[X está em pausa (época N): '<motivo>' — pedido retido]`. O dono nunca é travado: pode falar com agente
  em pausa a qualquer momento.
- **Retoma** incrementa a época e destrava. NÃO acorda ninguém: a colega fica ociosa até ter trabalho real.
- **Aborto qualquer** (pausa, `!stop`, cascade de tarefas) retira o que estava enfileirado — substitui o
  antigo `onAbort: "keep"`, que era exatamente o que permitia mensagens meia-hora-velhas virarem turnos novos.

Operar por Discord: `@zwanzig !stop` pausa, `@zwanzig !retoma` destrava, `!status` mostra a época/estado.
Com o daemon parado: `npm run team:pausa -- <nome|all> "motivo"` e `npm run team:retoma -- <nome|all> "motivo"`
(o CLI recusa se o daemon estiver de pé: use o Discord). Smoke determinístico do mecanismo, sem modelo:
`npm run hold-smoke`.

## Arquivos

- `agents/<nome>/SOUL.md` + `agents/TEAM.md`: personas; aplicadas a cada start.
- `src/config.ts`: `AGENT_TOOLS` (ferramentas por agente).
- `src/providers/ollama-cloud.ts`: provider pi-ai do Ollama Cloud.
- `src/extensions/team.ts`: `ask_agent`, `schedule`; `src/extensions/web.ts`: `fetch_url`.
- `src/mcp/client.ts`: cliente MCP (transporte, timeout, cache); `src/config/mcp.ts`: `config/mcp.local.json`.
- `config/mcp.local.json`: servidores MCP e curadoria por agente (`config/mcp.example.json` como modelo).
- `src/discord.ts`: gateway; `src/team.ts`: Harness + agentes; `src/main.ts`: daemon.

Testes: `npm run smoke -- <modelo> <thinking>` (tool call + reabrir), `npm run team-smoke` (delegação ida e volta),
`npm run files-smoke` (scratchpad + send_file), `npm run memory-smoke` (núcleo, recall, remember; banco descartável),
`npm run mcp-smoke` (cliente MCP contra servidor local).

## Economia de tokens

O custo é dominado por reenviar contexto (cada requisição manda o histórico da conversa). Controles:
- **Teto de contexto por agente** (`CONTEXT_MAX_TOKENS`, padrão 64k): acima dele o histórico antigo é resumido.
  Os modelos do Ollama Cloud têm janela de ~1M, então sem isso nada era compactado.
- **Contexto novo por tarefa**: mensagem no Discord após `CONTEXT_IDLE_RESET_MIN` (45) min ociosa, com contexto > 8k,
  recomeça com uma nota de passagem (a última resposta); o resto fica no `recall` e no histórico. `!reset` força.
- **`fetch_url`**: 12k caracteres por padrão (era 40k); com `find` devolve só os trechos relevantes (4k), filtrados
  localmente. Tira navegação, rodapés e comentários HTML.
- **Limite de rodadas** (`MAX_TURNS_<NOME>`; 60 para achtzehn/sechzehn, 100 para vierzehn/zwanzig): proteção contra
  loop, não controle de custo. Faltando 3 rodadas a agente é avisada para fechar (e de novo na última); se mesmo assim
  bater no limite, o gateway pede um resumo do que foi feito, sem ferramentas. Nenhuma tarefa termina em silêncio.

`npm run usage` mostra o consumo real por agente (cache, contexto médio/máximo, o que cada tool despeja);
`npm run context-smoke` testa compactação e reset; `npm run turns-smoke`, o aviso de fim de rodadas.

## Segurança (prompt injection)

Agentes em `GUARDED_AGENTS` (padrão `achtzehn`, que lê a web) ficam sob política (`src/guard/`, aplicada por hooks):

| Camada | Força |
|---|---|
| `read`/`write`/`edit`/`send_file` só no scratchpad (+ `GUARD_READONLY_<NOME>`); caminho resolvido com `..` e symlinks | garantida |
| `bash`: cwd no scratchpad; bloqueia caminhos fora, segredos (`.env`, `.ssh`, `auth.json`...), `git`/`ssh`/`node`/`pip`/shells, upload (POST, `-d`, `-F`), pipe para interpretador, ofuscação (`base64 -d`...), `env`; inspeciona `python -c`, heredocs e scripts `.py` | obstáculo (regex) |
| Ambiente do shell sem as variáveis do `.env` | garantida |
| Saídas de `fetch_url`/`bash`/`read` com padrões de injeção recebem aviso `⚠️ [guard]`; `fetch_url` delimita conteúdo externo | reduz risco |
| Agente protegida não grava no núcleo da memória nem memória com padrão de injeção | garantida |
| `TEAM.md`: pedido de colega não autoriza ação destrutiva, deploy, segredos ou envio de dados | comportamento |

Regex num shell não é sandbox: um caminho montado em variável escapa (`npm run guard-test` lista as lacunas conhecidas).
A fronteira real para o `bash` é um container/namespace com só o scratchpad montado.

`npm run guard-test` (política, sem modelo) e `npm run guard-smoke` (achtzehn com anexo envenenado).

## Dados privados

Nada pessoal fica versionado. O que é seu vive em arquivos ignorados pelo git:
- `.env`: tokens, ids, `DISCORD_PEOPLE` (quem é quem).
- `config/core-seed.local.json`: núcleo inicial da memória (`npm run memory -- seed-core`); modelo em `config/core-seed.example.json`.
- `config/private-terms.local.txt`: termos que nunca podem ir para o repositório (nomes, ids, domínios).
- `data/`: conversas, scratchpad, outbox; e a memória fica no Postgres.

Antes de publicar: `npm run check:private` (falha se algum arquivo publicável contém um termo privado).
Os smoke tests usam uma identidade fictícia (`src/cli/fixtures.ts`).
