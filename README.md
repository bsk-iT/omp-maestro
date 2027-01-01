<p align="center">
  <a href="https://github.com/bsk-iT"><img src="docs/brand/logo.svg" alt="BSK" width="130"></a>
</p>

<h1 align="center">omp-maestro</h1>

<p align="center"><strong>O agente principal do OMP coordena; quem mexe no código são os subagentes.</strong></p>

<p align="center"><strong>Português</strong> · <a href="README.en.md">English</a></p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/licen%C3%A7a-MIT-3b82f6?labelColor=24292f" alt="Licença MIT"></a>
  <a href="https://www.typescriptlang.org"><img src="https://img.shields.io/badge/TypeScript-3178c6?logo=typescript&logoColor=white&labelColor=24292f" alt="TypeScript"></a>
  <a href="#testes"><img src="https://img.shields.io/badge/testes-Bun-f9f1e1?logo=bun&logoColor=white&labelColor=24292f" alt="Testes com Bun"></a>
  <a href="https://github.com/can1357/oh-my-pi"><img src="https://img.shields.io/badge/OMP-extens%C3%A3o-ef4444?labelColor=24292f" alt="Extensão do OMP"></a>
  <a href="#instalação"><img src="https://img.shields.io/badge/Windows-PowerShell-0078d4?labelColor=24292f" alt="Instalador para Windows PowerShell"></a>
  <a href="https://github.com/bsk-iT/omp-maestro"><img src="https://img.shields.io/badge/c%C3%B3digo-GitHub-8b5cf6?logo=github&labelColor=24292f" alt="Código no GitHub"></a>
</p>

<p align="center">Feito por <a href="https://github.com/bsk-iT">bsk-iT</a> · Extensão para o <a href="https://github.com/can1357/oh-my-pi">Oh My Pi (OMP)</a> · Combina com o <a href="https://github.com/bsk-iT/omp-verdict">omp-verdict</a></p>

---

Pedir ao modelo para "só coordenar" não impede que ele edite tudo sozinho. O Maestro impede: com ele ligado, o agente principal planeja, delega e confere, e as ferramentas de código ficam com os subagentes.

- **Bloqueio de verdade:** a política nega por padrão e, a cada recusa, diz ao modelo o que fazer no lugar.
- **Git automático quando você pede:** branch, commit, push e PR passam por uma ferramenta própria e executam sem nova pergunta (inclusive headless) — nada começa sem o seu pedido, e os gates do Verdict, a revalidação logo antes de executar e os avisos no resultado continuam valendo.
- **Leve:** uma extensão TypeScript, sem servidor e sem dependências. Desligado, não injeta nada no contexto nem bloqueia nada.

## Recursos

| Parte | Conteúdo |
|---|---|
| Coordenação | o principal delega com `task`, acompanha, pergunta e mantém notas do Obsidian; shell, edição e leitura de código ficam bloqueados para ele. Exceção: se o `verifier` cair por falha do provedor e o Verdict liberar o principal como revisor, ele pode ler código e rodar testes, mas não editar |
| Roteamento de delegação | cabeçalho estrito no início do item (`Project root:` + marcação `bulk-read`/`code-write`). O Maestro fixa só `agent` (`scout`/`sonic`), nunca `model` |
| `maestro_git` | `status`, `diff`, `log`, `branch`, `commit`, `push` e `pr`, sem shell, sem `force` e sem push direto em `main` ou `master` |
| Conferência do commit | com uma aprovação do Verdict, compara os arquivos pedidos com os aprovados; se algum estiver fora, por padrão commita só os aprovados e avisa os demais no resultado — incluir o resto exige pedir explicitamente (`includeUnapproved:true`), e esses entram sem selo, nunca como aprovados. Com o Verdict `unverified` por autoria incerta, um selo parcial aprova só o subconjunto atribuído, com a mesma regra. Se o Verdict responder `verified` com `independent:false` (inclusive sem `reviewer`, ex.: auto-revisão após falha do provedor), o resultado mostra a ressalva e o registro durável grava sem selo integral |
| Aviso no push/PR | calcula o intervalo real de commits do destino (refs frescas do remoto, nunca as locais defasadas) e classifica cada um pelo registro local durável: aprovado integral, subconjunto aprovado, autorizado com ressalvas (sem selo) ou externo sem registro. O destino é validado e fixado (URL único fetch=push, nunca exibida) e o PR usa `gh --repo` fixo. Mudanças locais pendentes fora do intervalo não entram nem bloqueiam; um FAIL técnico vigente do Verdict bloqueia commit, push e PR |
| Barreira nos subagentes | bloqueia no shell deles os comandos comuns de Git que gravam, publicam ou descartam trabalho; leitura, `git add`, testes e compilação continuam livres |
| Descoberta do projeto | você só diz o nome da pasta (ex.: "continue o OpenRO") e o Maestro acha a raiz exata nas pastas `Projetos` conhecidas ou no catálogo local opcional. Cada delegação abre com `Project root: <caminho absoluto>`; nome ambíguo nunca é chutado nem perguntado |
| Frota multi-projeto | um pedido em vários projetos vira um plano de 2 a 10 alvos (`maestro_fleet`), delegado um por raiz. Você acompanha com `/maestro fleet` e para tudo com `/maestro stop`, sem apagar nada; com o Verdict armado, um projeto por vez |

## Catálogo local (opcional)

Fora das pastas `Projetos`, declare projetos em `.omp/projects.json` na sessão (o Maestro nunca cria esse arquivo):

```json
{"projects":[{"name":"OpenRO","root":"E:/Projetos/OpenRO","aliases":["ro-local"]}]}
```

Uma entrada pode declarar `generatedCopies` — arquivos rastreados que o build regenera e copia (ex.: DLLs): `{"path":"RebuildClient/Assets/Data/GameConfig.dll","source":"RoRebuildServer/GameConfig/bin/Release/netstandard2.0/GameConfig.dll"}` (relativos com `/`, sem espaço, glob ou escape; inválido perde só as cópias e aparece no doctor). Com isso, o bloco injetado orienta o coordenador a restaurar só cópias acidentais pós-build, antes do no-mistakes, com o comando literal inteiro `git -C <raiz> checkout -- <paths>` — permitido ao principal e a subagentes só quando a cópia é byte-idêntica à saída de build ignorada da mesma raiz (ou já limpa), sem stage/conflito, skip-worktree ou elo simbólico, e sem ambiente redirecionador (`GIT_DIR` e congêneres, `GIT_CONFIG_*`, `BASH_ENV` etc.). Saída intencional e execução ativa nunca são substituídas por essa via.

## Como funciona

1. `/maestro once` liga o modo.
2. O principal divide o pedido e delega a investigação, o código e os testes a subagentes `task`, abrindo cada tarefa de executor com a linha `Project root: <diretório absoluto>` da rodada (uma raiz por rodada).
3. Com o [omp-verdict](https://github.com/bsk-iT/omp-verdict) ativo, o `verifier` revisa a entrega.
4. Quando você pede, o principal publica commit, push e PR pelo `maestro_git` sem nova pergunta — com os avisos no resultado. Com no-mistakes, `axi run --yes --intent ...` / `axi respond --yes` só roda quando o pipeline foi pedido, sem FAIL técnico vigente e respeitando a custody; quem publica pelo pipeline não publica de novo pelo `maestro_git`.

O Verdict é opcional. Sem ele, o Maestro coordena normalmente e avisa que não há aprovação independente.

## Instalação

Requisitos: [OMP](https://github.com/can1357/oh-my-pi), Git e Windows PowerShell. Para abrir PR, também o [GitHub CLI](https://cli.github.com).

```powershell
git clone https://github.com/bsk-iT/omp-maestro.git
powershell -ExecutionPolicy Bypass -File .\omp-maestro\deploy.ps1
```

O instalador copia a extensão para `~/.omp/agent/extensions/`, com backup do arquivo substituído, e não altera o `config.yml`. Use `-DryRun` para ver o que ele faria. Reinicie o OMP para carregar a extensão.

## Uso

| Comando | Ação |
|---|---|
| `/maestro once` | **Recomendado.** Vale por um ciclo de trabalho, correções incluídas, e desarma |
| `/maestro on` | Mantém ligado na sessão |
| `/maestro off` | Desliga e volta ao OMP normal |
| `/maestro status` | Mostra modo, delegações, trabalhos em andamento e o estado do Verdict |
| `/maestro doctor` | Diagnóstico somente leitura, em qualquer modo: catálogo, descoberta, ferramentas e Verdict — sem alterar nada |
| `/maestro fleet` | Estado da frota multi-projeto: por alvo, raiz, agentes ligados, estado e Verdict daquela raiz |
| `/maestro stop` | Para já, sem confirmação, os agentes da frota (todos, ou só os de um projeto) — sem apagar nem desfazer trabalho |

Para publicar pelo `maestro_git`, use `/maestro on`: a ferramenta só funciona com o Maestro ligado, e o `once` pode desarmar antes do commit.

## Limites

- **Não é sandbox.** Scripts, hooks, ferramentas MCP e comandos montados em execução podem escapar da barreira de Git dos subagentes.
- **O registro de aprovações é local e mínimo.** Commits aprovados pelo `maestro_git` ficam num arquivo append-only em `~/.omp/maestro/approved-commits/` (fora do repo; só raiz hasheada, hash completo do commit e classificação — sem mensagens, caminhos ou motivos). Arquivo ausente ou corrompido não concede selo: os commits aparecem como externos. A variável `MAESTRO_REGISTRY_DIR` muda esse diretório.
- **Hooks do repositório executam** nos commits e pushes que você autoriza, como no Git normal.
- **A descoberta por nome é estreita:** só pastas `Projetos` conhecidas, por nome exato, sem varrer o disco. Fora delas, só o catálogo local resolve; sem candidata, o principal segue no que não depende do destino.

A [referência técnica](docs/REFERENCIA.md) traz a lista completa do que é permitido, o funcionamento do commit e todos os limites conhecidos.

## Testes

```sh
bun test
```

O teste de composição usa o `omp-verdict` clonado ao lado deste repositório e é pulado se ele não existir.

## Licença

[MIT](LICENSE).
