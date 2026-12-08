# Painel Social: servidor do Instagram

O servidor liga o Painel Social às suas contas reais do Instagram. Ele roda na Cloudflare (no plano gratuito) e faz quatro coisas:

- busca as métricas de verdade de cada conta: seguidores, novos seguidores, alcance, visualizações, interações, curtidas, comentários, salvamentos e compartilhamentos, por dia e por post;
- publica e agenda posts de feed, carrossel, reels e stories (sem figurinhas);
- atualiza tudo sozinho: confere a fila a cada 5 minutos e sincroniza uma conta por hora;
- funciona como **conector do Claude**: o Painel Social e o assistente do Claude leem as métricas e agendam posts por ele.

Benchmarking de concorrentes e busca de hashtags **não** estão disponíveis no tipo de acesso escolhido (Instagram Login). Essas partes do painel continuam manuais e com sugestões da IA.

---

## Passo 1: criar o app na Meta (cerca de 20 min)

1. Entre em <https://developers.facebook.com> com o seu Facebook e clique em **Meus apps → Criar app**.
2. Em casos de uso, escolha **Gerenciar mensagens e conteúdo no Instagram** (o nome pode variar um pouco: procure a opção da *API do Instagram*). Em tipo de app, escolha **Empresa**.
3. No painel do app, abra **Instagram → Configuração da API com login do Instagram**. Anote o **ID do app do Instagram** e a **Chave secreta do app do Instagram**: são o `IG_APP_ID` e o `IG_APP_SECRET`.
4. Ainda nessa tela, em **Configurar login empresarial do Instagram**, cole a *URI de redirecionamento* que o servidor mostra depois de instalado (Passo 3). Ela tem este formato:
   `https://painel-social-api.SEU-USUARIO.workers.dev/ig/callback`
5. Em **Funções do app → Funções → Testadores do Instagram**, adicione o @ de cada uma das 6 contas.
6. Em cada conta, aceite o convite: no Instagram (pelo site ou pelo app), vá em **Configurações → Apps e sites → Convites de testador** e aceite.
7. Confira se as 6 contas são **profissionais** (Empresa ou Criador de conteúdo). Se alguma for pessoal, mude em Configurações → Tipo de conta.

> O app fica em **modo de desenvolvimento**, e isso basta: no modo de desenvolvimento, o app funciona com as contas testadoras sem a revisão da Meta.

## Passo 2: colocar o servidor na Cloudflare (cerca de 10 min, sem terminal)

1. Crie uma conta gratuita em <https://dash.cloudflare.com>.
2. Vá em **Workers e Pages → Criar → Importar um repositório** e conecte o GitHub.
3. Escolha o repositório `painel-social` e confirme. A Cloudflare lê o `wrangler.jsonc`, cria sozinha o banco de dados (D1) e o armazenamento (KV) e publica o servidor.
4. Ao terminar, ela mostra o endereço do servidor, algo como `https://painel-social-api.SEU-USUARIO.workers.dev`.

## Passo 3: definir os segredos

No painel da Cloudflare, abra o Worker **painel-social-api → Configurações → Variáveis e segredos → Adicionar**. Crie os quatro abaixo como **Segredo** (não texto):

| Nome | Valor |
|---|---|
| `IG_APP_ID` | o ID do app do Instagram (Passo 1.3) |
| `IG_APP_SECRET` | a chave secreta do app do Instagram (Passo 1.3) |
| `OWNER_PASSWORD` | uma senha forte, só sua: protege a área do servidor |
| `SESSION_SECRET` | um texto aleatório de 40 ou mais letras e números (por exemplo, gere em <https://1password.com/password-generator>). **Não troque depois**: os acessos salvos são criptografados com ele. |

Clique em **Implantar** para aplicar.

## Passo 4: conectar as contas

1. Abra `https://SEU-SERVIDOR.workers.dev/admin` e entre com a `OWNER_PASSWORD`.
2. Copie a **URI de redirecionamento** que aparece no fim da página e cole no app da Meta (Passo 1.4), se ainda não colou. Na mesma tela da Meta, se pedir, cole também os endereços de **política de privacidade** e **exclusão de dados** mostrados na página.
3. Clique em **+ Conectar conta do Instagram**, entre com a conta e autorize. Repita para cada uma das 6 contas.
   - Se o Instagram entrar direto na conta errada, saia do instagram.com nesse navegador (ou use uma janela anônima) e tente de novo.
4. Cada conta conectada já traz os últimos 7 dias. Para buscar até 30 dias, clique em **Sincronizar** algumas vezes.

## Passo 5: ligar ao Claude

No claude.ai, abra **Configurações → Conectores → Adicionar conector personalizado** e preencha:

- **Nome:** `Painel Social` (exatamente assim: é por esse nome que o Painel Social encontra o conector)
- **URL:** `https://SEU-SERVIDOR.workers.dev/mcp`

O Claude abre a página do servidor: entre com a sua senha e clique em **Permitir**. Pronto, as métricas reais aparecem no painel e no assistente.

---

## Como usar no dia a dia

| O que fazer | Como |
|---|---|
| Ver números novos | Atualizam sozinhos de hora em hora (uma conta por vez). Para forçar, use "Sincronizar" no painel ou na área do servidor. |
| Agendar um post | Pelo Painel Social, ou pedindo ao Claude: "agenda esta arte no feed da @cliente amanhã às 18h". |
| Stories com enquete, link ou figurinha | Poste pelo celular; o painel lembra você na hora. |
| Ver erros de publicação | Na área do servidor (`/admin`), em "Fila de publicação". |
| Conta parou de atualizar | Se aparecer "Precisa reconectar", clique em Conectar de novo e entre com a mesma conta. O acesso renova sozinho a cada 60 dias, mas cai se você trocar a senha do Instagram ou remover o app. |

## Limites para saber

- **Imagens precisam ser JPEG.** O Painel Social converte as artes antes de enviar.
- **Mídias de até 25 MB** no modo padrão. Para reels maiores, ative o **R2** na Cloudflare: é gratuito até 10 GB, mas a Cloudflare pede um cartão. Depois, tire as `//` da linha `r2_buckets` no `wrangler.jsonc`.
- **Até 100 publicações por conta em 24 horas** pela API (regra do Instagram).
- **Métricas de stories** só existem enquanto o story está no ar. O servidor guarda o que conseguir nas sincronizações horárias.
- **Novos seguidores por dia** só aparecem para contas com 100 seguidores ou mais.
- **Plano gratuito da Cloudflare:** cada execução faz no máximo 50 chamadas ao Instagram, então a primeira sincronização de 30 dias pode precisar de alguns cliques. No plano pago (US$ 5/mês), suba `CALL_BUDGET` para `400` no `wrangler.jsonc`.

## Para desenvolvedores

```bash
npm install
npm test             # sobe um Instagram simulado + wrangler dev e roda o teste de ponta a ponta
npx wrangler deploy  # publica (os recursos D1/KV são criados no primeiro deploy)
```

- `src/index.ts`: rotas, área do servidor, OAuth do conector (claude.ai) e tarefas agendadas
- `src/ig.ts`: API do Instagram (login, sincronização, publicação)
- `src/mcp.ts`: servidor MCP com as ferramentas do conector
- `src/schema.ts`: tabelas, criadas sozinhas no primeiro uso (igual a `migrations/0001_init.sql`)

Ferramentas do conector: `listar_contas`, `sincronizar`, `metricas_diarias`, `posts_recentes`, `enviar_midia`, `agendar_post`, `listar_agendados`, `cancelar_agendado`, `limite_publicacao`.
