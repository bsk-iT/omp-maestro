# omp-maestro — referência técnica

Detalhes de funcionamento, política e limites. Para apresentação, instalação e uso rápido, veja o [README](../README.md).

Extensão do OMP que impede tecnicamente o agente principal de executar o trabalho de código e o mantém coordenando subagentes. Uma extensão TypeScript, sem servidor e sem dependências de pacotes. O `maestro_git` usa o `git` instalado e, para abrir PR, o `gh`.

Sem o Maestro ligado, nada muda: nenhum prompt é injetado e nenhuma chamada é bloqueada.

## Instalação

```powershell
git clone https://github.com/bsk-iT/omp-maestro.git
powershell -ExecutionPolicy Bypass -File <caminho-do-clone>\deploy.ps1
```

O `deploy.ps1` copia `extensions\maestro.ts` para `~/.omp/agent/extensions/`, com backup dos arquivos substituídos (`*.bak-<datahora>`). `-DryRun` mostra o que faria, sem copiar. Ele não toca no `config.yml`. Depois, reinicie o OMP.

## Comandos

| Comando | Efeito |
|---|---|
| `/maestro once` | **Recomendado.** Vale por um ciclo de trabalho, incluindo correções; desarma sozinho quando o ciclo termina sem jobs rodando, com ao menos uma delegação, e sem o Verdict pendente ou em erro. Depois de desarmar, o commit do turno seguinte segue as regras normais do OMP e o `maestro_git` não atua — ele só funciona com o Maestro ativo |
| `/maestro on` | Mantém o modo na sessão até `/maestro off` |
| `/maestro off` | Desliga e volta ao OMP normal |
| `/maestro status` | Modo, delegações do ciclo, jobs em andamento e o estado do Verdict (ou "ausente") |

O modo é gravado na sessão (`appendEntry`) e restaurado ao retomar. A política de coordenação vale só para o agente principal (`ctx.agent.kind === "main"`), e chamadas de outra sessão são ignoradas. Subagentes têm uma única restrição própria — a barreira de Git que grava, na seção "Subagentes e Git" abaixo.

## O que o principal pode e não pode

A fronteira é uma allowlist em `tool_call`, negando por padrão — inclusive quando o próprio handler falha. O motivo de cada bloqueio diz o que fazer: delegar com `task`.

**Livres:** `task`, `wait`, `ask`, `todo`, `context_notes`, `recall`, `retain`, `reflect`, `web_search` e a ferramenta própria `maestro_git`.

**Leitura e notas:** `read`, `grep`, `glob` e `find` só sobre a zona de notas — qualquer pasta cuja ancestral (ou ela mesma) contenha `.obsidian`. Todos os alvos precisam resolver dentro da zona, com o caminho real resolvido antes da decisão (symlink e `..` não furam; caixa é irrelevante no Windows). `write` e `edit` só para `.md`, `.base` e `.canvas` dentro da zona, nunca dentro de `.obsidian` ou `.omp`.

**Esquemas de URL:** leitura em `agent`, `history`, `proc`, `skill`, `rule`, `omp`, `help`, `memory`, `artifact`, `local`, `vault`, `issue`, `pr` e `http(s)`. Escrita em `agent`; em `local` e `vault` com as mesmas regras de extensão e pastas; em `proc` só `<job>/kill`. `cfg`, `ssh`, `git`, `mcp` e esquemas desconhecidos são negados.

**Recibo do Verdict:** o principal pode ler `current.json` e `receipt.json` da **própria sessão** e gravar exatamente o `receipt.json` da própria sessão, em `<cwd>/.omp/verdict/sessions/<sessionId>/`. Quem decide se o recibo vale é o Verdict.

**Bloqueado:** `bash`, `eval`, `lsp` (exceto abaixo), `ast_edit`, `debug`, `apply_patch`, `mcp__*` e qualquer nome desconhecido — incluindo chamadas aninhadas (`parentToolCallId`). Para Git, o motivo do bloqueio de `bash` manda chamar `maestro_git` diretamente pelo nome, como tool call.

**Revisão pelo principal:** quando o Verdict responde `mainReview === true` à consulta (o `verifier` falhou por erro de provedor e a sessão principal virou revisora daquela revisão), o Maestro libera também `read`, `grep`, `glob`, `find`, as ações de leitura do `lsp` e `bash` — para revisar e rodar testes. Edição de código continua negada. O campo ausente vale como `false`. A consulta só roda quando a chamada seria negada, porque ela varre o disco.

## Git sem shell

A ferramenta `maestro_git` executa pelo `pi.exec` com argv fixo — nunca shell. Recebe `op` e `cwd` absoluto (obrigatório). Ela é registrada como ferramenta **top-level** (`loadMode: "essential"`), não como ferramenta discoverable (xd://), então o modelo a chama direto pelo nome. Não existe passagem pelo `bash` para ela (nem para os comandos de memória): uma forma antiga que liberava uma linha nua via bash vazou leitura de arquivo (`maestro_git status @probe.ts`) e foi removida — o `bash` do principal volta a ser sempre barrado, salvo a revisão do principal reserva. Nomes `@arquivo` na tool direta são literais sob `--literal-pathspecs` (nunca leitura de arquivo) e valores começando com `-` são recusados:

| `op` | Efeito |
|---|---|
| `status` | `git status --short --branch` |
| `diff` | `git diff HEAD` sem pager, ext-diff ou textconv |
| `log` | Últimos 20 commits, uma linha cada, sem pager |
| `branch` | Cria e troca para a branch informada |
| `commit` | Inclui **só** os `paths` explícitos (relativos, dentro do repo), com a `message` dada |
| `push` | Push com upstream da branch atual para um remote existente; nunca direto em `main`/`master` |
| `pr` | `gh pr create` com título, corpo e base |

Nunca há `force`, `--no-verify` nem amend. O `add -A` existe só dentro do índice temporário, restrito aos caminhos confirmados (nunca um `add -A` no repo inteiro sobre o índice real). Valores começando com `-` são recusados, e `--` separa os paths. A saída é limitada, com aviso de corte.

`branch`, `commit`, `push` e `pr` pedem **sempre** a sua confirmação (`ctx.ui.confirm`, em pt-BR), mostrando repositório, ação, arquivos, mensagem e o estado do Verdict. Sem UI ou com recusa, nada executa. Antes de `commit`, `push` e `pr`, o Maestro consulta o Verdict (`verdict:query`) para o mesmo root:

- `verified` → pode seguir, e a pergunta diz isso;
- `pending`, `needs-project`, `unverified`, `error` → recusa **sem perguntar**, dizendo o motivo;
- `off`, `clean`, Verdict ausente ou root diferente → pode seguir, mas a pergunta avisa claramente que **não há aprovação do Verdict para este trabalho**.

A consulta é refeita depois do seu "sim", imediatamente antes de executar: se o estado virar bloqueio (ou a aprovação sumir), nada executa.

### Conferência dos arquivos no commit

Com o Verdict em `verified`, o commit confere os `paths` pedidos contra `paths` da resposta (arquivos aprovados nesta sessão, relativos ao root do Verdict, apagados incluídos). Os dois lados viram caminho absoluto — o root pode ser subpasta do repositório ou contê-lo — e a comparação ignora maiúsculas no Windows:

- **todos aprovados** → a pergunta de confirmação segue como antes. Se algum aprovado que ficou fora do pedido ainda tem mudança pendente no Git, ele aparece como **aviso** (cobre renomeação commitada só por um dos lados);
- **algum fora da lista** → a pergunta mostra dois grupos ("aprovados" e "fora da revisão do Verdict") e três respostas: **commitar só os aprovados**, **commitar todos** ou **cancelar** (sem nenhum aprovado, só "todos" e "cancelar"). Cancelar, fechar a pergunta ou não ter interface = não commitar nada;
- **`paths` ausente** (Verdict antigo) → a pergunta avisa que **não foi possível conferir os arquivos**; nunca vale como aprovado.

Depois da resposta, a consulta e a comparação são repetidas antes do `git add`: se um arquivo que era aprovado deixou de ser, ou se a **`revision`** do Verdict mostrada na pergunta mudou, o commit aborta (sem hash de conteúdo próprio — a revisão é a do Verdict). E há uma invariante final: o commit é montado num **índice temporário** (`GIT_INDEX_FILE` fora do repositório, semeado de `HEAD` — vazio se não houver commit) aplicando só os caminhos confirmados com o estado do disco; o diff **completo** desse índice contra `HEAD` (sem pathspec) precisa estar contido na lista da pergunta — qualquer caminho fora dela (ex.: pasta rastreada substituída por arquivo de mesmo nome, apagando os filhos) aborta citando os extras antes de o commit existir. Sem mudança nenhuma, aborta dizendo isso; caminho confirmado sem mudança só avisa. O `git commit` roda sem pathspec sobre o índice temporário (hooks normais, vendo esse índice); depois do sucesso, o commit é conferido sem reserva: hash relido, pai conferido contra o `HEAD` anterior ao commit, e lista real de arquivos lida por `git diff-tree --root --no-commit-id --name-only -r -z` (plumbing; qualquer falha aí — hash, pai diferente, lista ilegível — significa: commit existe, **não** registrado como aprovado, índice real **não** sincronizado, e o resultado diz o que rodar). Extra de hook nessa lista vira aviso claro e também não registra. Além dos nomes, comparam-se **árvores**: a planejada (`git write-tree` no temporário antes do commit), a do commit criado e a do temporário depois — registro como aprovado só se a árvore do commit for igual à planejada (pai idem), e sincronização só se for igual à do temporário depois (prova de que é o nosso commit); hook formatador que muda conteúdo gera commit válido sem registro, com aviso de que o conteúdo mudou depois da revisão. A sincronização usa **só a interseção** entre confirmados e o que o commit realmente alterou (lida dele, nunca da lista planejada): confirmado que um hook tirou do commit não é sincronizado nem toca o índice real, com aviso. Se a sincronização falhar, o commit continua válido e o resultado traz o comando para corrigir. Antes do commit, as entradas do índice real (modo+sha) dos caminhos confirmados são guardadas; se alguém preparar conteúdo novo nelas durante um hook lento, elas **não** são sincronizadas (o preparo fica, com aviso). Nomes vindos de saídas `-z` do git são sempre literais (sem `trim`): um arquivo `␣a.txt` de espaço inicial nunca se confunde com `a.txt`. As chamadas ao índice temporário são processos filhos com `GIT_INDEX_FILE` só no env deles — o ambiente do processo OMP nunca é alterado, então um hook lento não desvia o `git add` paralelo de um subagente para o índice temporário. Caminhos pedidos com a caixa errada no Windows (`A.TXT` para o rastreado `a.txt`) são reescritos para a grafia do índice/disco antes de qualquer `git add`. Se o root do Verdict é uma **subpasta** do repositório, a aprovação é parcial: arquivos dentro dela seguem a conferência normal e os de fora caem no grupo "fora da revisão" (com a escolha de três respostas), em vez de um aviso genérico. Root que contém o repositório e root de outro projeto seguem como antes.

Como o índice real nunca é tocado antes do sucesso (o trabalho é todo no temporário), preparos alheios sobrevivem intactos a qualquer falha — hook que rejeita, pathspec inválido, invariante — e o arquivo temporário é sempre apagado (com seu `.lock`, se houver). Duas exceções recusam em vez de preservar: (1) mudança **preparada** no índice real em caminho ancestral/descendente de um confirmado e fora da lista — recusada antes da pergunta citando o caminho (a sincronização por pathspec o apagaria); se ela surgir **durante** o commit, a sincronização daquele caminho é pulada com aviso; (2) modos preparados (`update-index --chmod=+x`) **entram** no commit: as entradas do índice real dos caminhos confirmados são levadas ao temporário antes do estado do disco, então o modo se mantém com `core.fileMode=false`. Um `index.lock` real não bloqueia o commit (o temporário é outro arquivo); ele só faz a sincronização final falhar, com o comando de correção no resultado.

Recusas de estado (antes da pergunta e de novo depois da resposta, repo sem commit continua permitido): `commit` é recusado com merge, rebase, cherry-pick, revert, `am` ou bisect em andamento, entradas não mescladas no índice ou HEAD destacado — concluindo um commit comum ali fecharia a operação alheia ou criaria commit em HEAD solto. O resultado diz qual estado é; conclua-o (ou aborte-o) antes de pedir.

### Registro de aprovação no push e no pr

Cada commit feito pelo `maestro_git` com `verified` e **todos** os arquivos aprovados tem o hash gravado **em memória** (só nesta instância do processo; reiniciar o OMP apaga o registro). No `push` e no `pr`, a pergunta lista os commits ainda não publicados (hash curto e assunto, até 20 linhas mais o total; caracteres de controle do assunto são removidos) e marca os sem esse registro como **"sem registro de aprovação"**. É só aviso: quem decide é você. Branch sem upstream funciona normalmente — "não publicado" é o que nenhum remote-tracking branch alcança.

## Subagentes e Git

Enquanto o Maestro do principal estiver **ligado**, um subagente não grava Git por conta própria: no `tool_call` dele, o Maestro bloqueia em `bash` os subcomandos que escrevem histórico, publicam ou descartam trabalho — `commit`, `push`, `merge`, `rebase`, `reset`, `revert`, `cherry-pick`, `am`, `pull`, `checkout`, `switch`, `restore`, `stash`, `clean`, `tag`/`branch` quando criam ou apagam, `update-ref`, `worktree` quando altera — e `gh pr create|merge` e `gh release create`. O motivo do bloqueio manda o subagente entregar a lista de arquivos ao principal, que publica com `maestro_git`; contornar é proibido.

Leitura segue livre (`status`, `diff`, `log`, `show`, `blame`, `rev-parse`, `ls-files`, `fetch`, listagens de `stash`/`branch`/`tag`/`worktree`...), inclusive para o `verifier` rodando `git diff`. **`git add` é liberado de propósito**: staging não escreve histórico, não publica nem descarta nada — quem controla o commit continua sendo o coordenador, com a conferência de arquivos acima.

O reconhecimento cobre o git na posição de comando: depois de `&&`, `;`, `|`, quebra de linha, `$(`/subshell, atrás de atribuições de ambiente e de `env`/`command`/`time`/`timeout`, como `git.exe` e com opções globais (`-C`, `-c`, `--git-dir`). Shells aninhados literais também são analisados com o mesmo reconhecedor: `bash|sh|zsh -c` (com caminho/`git.exe`, `-lc` etc.), `powershell|pwsh -Command`/`-c`, `cmd /c` e `eval "..."`. Texto montado em variável continua fora do alcance. Texto que só menciona git (`echo "git commit"`, `git log --grep=commit`, corpo de heredoc) não bloqueia.

A isenção de pasta temporária é estreita: vale **só** para `git -C <caminho absoluto literal dentro da pasta temporária>`, uma única vez — nem o `cwd` da chamada nem `cd` contam, e não há rastreamento de diretório. Qualquer `--git-dir`, `--work-tree`, `--namespace` ou variável `GIT_*` que muda repositório/índice/objetos (`GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_OBJECT_DIRECTORY`, `GIT_ALTERNATE_OBJECT_DIRECTORIES`, `GIT_COMMON_DIR`, `GIT_NAMESPACE`) em qualquer ponto da linha — atribuição, `export`, `env`, antes de shell aninhado — cancela a isenção da linha inteira. Em `eval`, a barreira pega o caso evidente: o namespace `commit` (`commit.draft()`/`commit.only()`) e `sh`/subprocess com git de escrita literal no código.

O modo do principal chega ao subagente **sem cópia nenhuma**: dois registros de módulo (`sharedPrincipals` com **uma entrada por instância** do principal — chave única da instância, id do agente e modo atual, removida/desligada em `off`, `once` expirado, troca de sessão e fim de sessão; e `sharedChildren`, id do filho → id do pai, gravado quando a instância do subagente inicia). No `tool_call` do subagente, sobe-se a cadeia até o principal (com proteção contra ciclo) e lê-se o modo **naquele instante** — nenhum subagente guarda modo próprio, então desligar, expirar, trocar, reiniciar ou armar depois valem já na chamada seguinte. Se dois principais no mesmo processo tiverem o mesmo id, barra se **qualquer** um deles estiver ligado: na dúvida, barra. (Sessão real em RPC provou que o `pi.events` do subagente não alcança o barramento do principal, por isso o estado é de módulo e não um canal de eventos.) Sem principal encontrado, o subagente segue livre, como sempre foi.

**Isto não é sandbox.** A barreira evita o engano comum — o subagente que commita, empurra ou descarta trabalho sem o coordenador ver. Scripts, hooks, ferramentas MCP e comandos montados em execução (variável, alias do git, `-EncodedCommand`, eval dinâmico) escapam dela de propósito: virar um sandbox aqui custaria vigiar o processo inteiro, e não é o objetivo.

## Uso com o Verdict

O Maestro e o Verdict se compõem em qualquer ordem de carregamento: os dois protocolos de prompt aparecem, e bloquear uma chamada no Maestro não cria alteração nem autoria no Verdict (`task` sempre passa pelo Maestro; quem pode barrar o `task` do verifier é o Verdict). Sem o Verdict instalado, o Maestro funciona sozinho — só não há selo `verified` nem estado `mainReview`.

## Limites conhecidos

- **Comandos de memória pelo bash ficam indisponíveis ao principal.** `retain`/`recall`/`reflect` seguem livres como ferramentas diretas, mas pela forma de comando dentro do `bash` (`retain -j ...`) não passam — o `bash` do principal é sempre barrado, salvo a revisão do principal reserva. Use as ferramentas de memória pelo nome.
- **Extensões rodam no mesmo processo.** O Maestro governa o modelo principal, não outras extensões nem o operador (o `!bash` seu continua intencional). Uma extensão maliciosa ou outra ferramenta que sombreie um nome permitido não é detectada pelo nome.
- **Hooks do repositório executam.** Num commit/push autorizado por você, hooks (`pre-commit`, `pre-push`) e credential helpers rodam como no git normal — é o comportamento esperado, não um furo.
- **Subagentes e escrita fora do escopo.** A barreira acima cobre só o Git que grava, e só com o Maestro do principal ligado; um `task` mal-instruído ainda escreve arquivos fora do escopo. A mitigação segue sendo escopo e um dono por arquivo na delegação, mais a varredura do Verdict. A subida da cadeia depende de cada instância de subagente ter iniciado com `parentId` gravado no registro de filhos.
- **Janela entre consultar e executar.** A reconsulta antes do `commit`/`push`/`pr` (com a conferência de arquivos refeita) reduz a janela, mas uma mudança no intervalo de milissegundos entre ela e o git só aparece na varredura seguinte do Verdict.
- **Janela entre comparar e sincronizar o índice.** As entradas reais são conferidas de novo antes do `reset` de sincronização, mas entre essa comparação e o `reset` sempre resta um intervalo: outra pessoa preparando o mesmo caminho exatamente aí ainda pode ter a entrada sobrescrita. Não há trava própria contra isso — é o limite restante do método.
- **`local://` e `vault://` de leitura** seguem a allowlist de esquemas; a escrita nesses esquemas exige extensão de nota e nenhuma pasta `.obsidian`/`.omp`.
- **Restaurar sessão:** o estado volta em `session_start`, `session_switch`, `session_branch` e `session_tree` (e um id novo sem evento restaura pelo branch da nova sessão); `session_clear` mantém id e histórico. Os contadores do ciclo recomeçam a cada restauração.
- **`verified` tem escopo:** com `paths` na resposta, a conferência acima prova que cada arquivo do commit estava aprovado; sem `paths` (Verdict antigo), a pergunta só avisa que não conferiu — confira a lista de arquivos pedidos, normalizados.
- **Registro de aprovação só em memória:** os hashes de commits aprovados vivem só na instância que os fez, até o processo terminar. Depois de reiniciar o OMP, um push lista tudo como "sem registro de aprovação" até novos commits passarem por aqui.

## Reversão

`/maestro off` desliga na sessão. Para remover de vez: apague `~/.omp/agent/extensions/maestro.ts` (ou restaure o `*.bak-<datahora>` que o deploy gerou por cima dele) e reinicie o OMP. Nenhuma configuração fica para trás — o deploy não toca no `config.yml` e o estado vive só nas entradas da sessão.

## Arquivos

```
extensions/maestro.ts   política, comando, protocolo e maestro_git
tests/maestro.test.ts   política, sessões, git real e composição com o Verdict
deploy.ps1              instala em ~/.omp/agent/ com backup (-DryRun)
```

## Testes

```bash
bun test
```

Os testes usam um harness próprio com eventos simulados sobre repositórios git temporários reais (push para remote bare local; `gh` simulado pelo stub de `pi.exec`, sem rede) e um teste de composição que carrega o Verdict real do clone irmão `../omp-verdict/extensions/verdict.ts` no mesmo barramento — pulado se o arquivo não existir.
