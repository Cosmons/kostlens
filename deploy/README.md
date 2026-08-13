# Deploy do KostLens

1 VPS (Contabo Cloud VPS 6 · Ubuntu 24.04 · US East), tudo dentro dele:

```
Cloudflare DNS (nuvem cinza)
        │
      Caddy :443  ── TLS automático (Let's Encrypt)
        ├── kostlens.com          → apps/landing/dist   (estático)
        ├── app.kostlens.com      → apps/web/dist (SPA)
        │      └── /api /v1 /admin → API :8788
        └── ingest.kostlens.com   → Ingest :8787
      Postgres 16 (local)
      systemd timers: jobs 5min · watch-prices 1×/dia · backup 1×/dia
```

## 0. DNS (Cloudflare)

| Tipo | Nome | Conteúdo | Proxy |
|---|---|---|---|
| A | `@` | IP do VPS | **DNS only (cinza)** |
| A | `app` | IP do VPS | DNS only |
| A | `ingest` | IP do VPS | DNS only |
| CNAME | `www` | `kostlens.com` | DNS only |

> Nuvem **cinza** é obrigatória no início: o Caddy emite os certificados
> via HTTP e o proxy laranja atrapalha. Dá pra ligar o laranja depois.

## 1. Bootstrap do servidor (uma vez)

Do Windows (PowerShell):

```powershell
scp deploy/setup.sh root@IP_DO_VPS:/root/
ssh root@IP_DO_VPS "bash /root/setup.sh"
```

O script instala Node 22, Yarn (corepack), Postgres, Caddy, firewall,
cria o usuário `kostlens` e o banco - e **imprime o `DATABASE_URL`
gerado. Guarde-o.**

## 2. Chave SSH + endurecimento (uma vez)

```powershell
ssh-keygen -t ed25519            # se ainda não tem chave
type $env:USERPROFILE\.ssh\id_ed25519.pub | ssh root@IP_DO_VPS "mkdir -p ~/.ssh && cat >> ~/.ssh/authorized_keys"
```

Depois de confirmar que `ssh root@IP` entra **sem senha**, desative
login por senha: em `/etc/ssh/sshd_config` → `PasswordAuthentication no`
e `systemctl restart ssh`.

### Se você ficar trancado do lado de fora

Conferido em 05/08/2026: existe **uma única chave** em `~/.ssh/authorized_keys`
e `PasswordAuthentication` está **desligado**. Não há segunda porta, e é assim
de propósito.

Isso significa que perder a chave privada não é "entro com a senha então": a
recuperação passa pelo **console do provedor**, aquele que abre no navegador e
digita direto na máquina, sem SSH. Vale descobrir onde ele fica no painel
**antes** de precisar dele, porque procurar isso já trancado do lado de fora é
o pior momento possível.

Duas formas de nunca chegar lá, e a primeira já basta:

- Uma cópia da chave privada **fora do disco da máquina de desenvolvimento**.
  Onde ela está não se escreve aqui: localização de segredo mora num cofre de
  senhas ou na sua cabeça, nunca num arquivo versionado.
- Uma **segunda** chave autorizada, guardada em outro lugar. Aí perder uma não
  tranca ninguém.

Uma senha na chave privada protege contra ROUBO do backup, e não contra perda.
São problemas diferentes e só o segundo tranca você para fora.

## 3. Código no servidor

O servidor **não puxa do GitHub** - a máquina de desenvolvimento empurra
direto por SSH, num repo bare. Menos peça no caminho e nada de deploy key
para gerenciar.

No servidor, uma vez:

```bash
ssh root@IP_DO_VPS
git init --bare -b main /opt/kostlens/repo.git
chmod -R a+rX /opt/kostlens/repo.git
sudo -u kostlens -H git config --global --add safe.directory /opt/kostlens/repo.git
sudo -u kostlens -H git clone /opt/kostlens/repo.git /opt/kostlens/app
```

Na máquina de desenvolvimento, uma vez:

```bash
git remote add vps ssh://root@IP_DO_VPS/opt/kostlens/repo.git
git push vps main
```

> O `chmod 755 /opt/kostlens` importa: o Caddy serve os builds de dentro
> dessa pasta e o home padrão do usuário (700) devolve 403.

## 4. Envs

```bash
cp /opt/kostlens/app/deploy/env/api.env.example    /etc/kostlens/api.env
cp /opt/kostlens/app/deploy/env/ingest.env.example /etc/kostlens/ingest.env
cp /opt/kostlens/app/deploy/env/jobs.env.example   /etc/kostlens/jobs.env
chown root:kostlens /etc/kostlens/*.env && chmod 640 /etc/kostlens/*.env
```

Edite os três: `DATABASE_URL` (do passo 1) e, no api.env,
`BETTER_AUTH_SECRET` e `CONNECTIONS_MASTER_KEY` (`openssl rand -hex 32`
para cada um).

## 5. Build + banco

```bash
sudo -u kostlens -i bash
cd /opt/kostlens/app
yarn install --immutable
yarn workspace @kostlens/web build
yarn workspace @kostlens/landing build
export DATABASE_URL='...'          # o mesmo do passo 1
yarn workspace @kostlens/db db:migrate
yarn workspace @kostlens/db db:seed
exit
```

## 6. Caddy + serviços

```bash
cp /opt/kostlens/app/deploy/Caddyfile /etc/caddy/Caddyfile
systemctl reload caddy

cp /opt/kostlens/app/deploy/systemd/*.service /etc/systemd/system/
cp /opt/kostlens/app/deploy/systemd/*.timer   /etc/systemd/system/
chmod +x /opt/kostlens/app/deploy/*.sh
systemctl daemon-reload
systemctl enable --now kostlens-api kostlens-ingest
systemctl enable --now kostlens-jobs.timer kostlens-watch-prices.timer kostlens-backup.timer
systemctl enable --now kostlens-check-providers.timer
```

O `kostlens-check-providers.timer` roda segunda de manhã e chama as APIs de uso
dos quatro fornecedores com uma chave inválida de propósito, conferindo que cada
uma responde 401 ou 403. Todo outro teste dos conectores injeta um `fetch` falso
e continuaria passando se a OpenAI mudasse o endereço de lugar: o primeiro a
descobrir seria um cliente pagante colando uma chave boa e sendo informado de
que ela é ruim. Só manda e-mail quando falha.

O `kostlens-notify@.service` é um gabarito (não se habilita): cada serviço o
dispara sozinho via `OnFailure=` quando falha, mandando um e-mail com a
consequência e as últimas linhas do log. Depende das mesmas variáveis do
Resend em `/etc/kostlens/jobs.env` (`RESEND_API_KEY`, `ALERT_EMAIL_FROM`,
`ALERT_EMAIL_TO`). Para provar que funciona, force uma falha:
`systemd-run --unit=teste-falha-kostlens /bin/false` não serve - precisa ser
um unit com o `OnFailure`. Use `systemctl start kostlens-notify@teste.service`
para disparar só o e-mail de teste.

## 7. Verificação

```bash
curl -s https://ingest.kostlens.com/health        # {"ok":true}
curl -s https://app.kostlens.com/api/../health >/dev/null; curl -s -o /dev/null -w '%{http_code}\n' https://app.kostlens.com/
curl -s -o /dev/null -w '%{http_code}\n' https://kostlens.com/
systemctl status kostlens-api kostlens-ingest --no-pager
```

## Atualizar (cada deploy novo)

Da máquina de desenvolvimento:

```bash
git push origin main   # histórico no GitHub
git push vps main      # entrega no servidor
```

Depois, no servidor:

```bash
ssh root@IP_DO_VPS
/opt/kostlens/app/deploy/update.sh
```

**O push sozinho não entrega nada.** Ele só grava no repo bare; quem publica é
o script. Se você parar no `git push`, o servidor continua rodando a versão
anterior - sem erro, sem aviso, com o site no ar. Foi exatamente o que
aconteceu em 27/07/2026, e é o motivo de a sequência ter deixado de ser uma
lista no README para virar um arquivo.

O `update.sh` faz o pull, instala, constrói painel e landing, exporta o
catálogo de preços para a calculadora, **sempre** roda as migrações (o Drizzle
pula as já aplicadas; deixar isso como decisão manual é o passo que some
quando alguém está com pressa), reinicia os serviços e só declara sucesso
depois que `/health` responde. Ele para no primeiro erro em vez de seguir e
reiniciar com código velho.

Se nada mudou desde o último deploy, ele diz isso e sai sem tocar em nada.

## Preço de um modelo que nenhuma lista pública tem

O catálogo se mantém sozinho: o sync diário aplica modelo novo automaticamente
e segura salto grande até ele provar que não foi um commit errado da fonte. A
tela Admin só acende o alarme quando sobra alguma coisa - modelo que **nenhuma**
fonte pública precifica.

Quando isso acontecer há duas saídas. A do cliente é Settings → Your rates, que
vale só pro projeto dele. A sua, quando o preço é público mas a fonte não
publicou, é gravar no catálogo e resolver pra **todo mundo de uma vez**:

O host é `app.kostlens.com`, não um `api.` separado: o Caddy manda `/api/*`,
`/v1/*`, `/admin/*` e `/webhooks/*` para o :8788 no mesmo domínio do painel - é
o que faz o cookie de sessão valer aqui sem CORS.

```bash
# O cookie é o da sua sessão de admin no painel (DevTools → Application →
# Cookies). O acesso vem da allowlist ADMIN_EMAILS; quem não está nela recebe
# 404, não 403.
curl -X POST https://app.kostlens.com/admin/prices \
  -H 'content-type: application/json' \
  -b "$COOKIE_DE_ADMIN" \
  -d '{"provider":"anthropic","model":"claude-x-9","inputPerMTok":3,"outputPerMTok":15}'
```

O backfill reprecifica o histórico sozinho em minutos - inclusive os eventos que
já entraram valendo $0.

Isto está documentado aqui porque não existe tela para ele, e um recurso sem
tela e sem documentação é um recurso que não existe. **Não apague o endpoint**:
a alternativa é `INSERT` na mão no Postgres de produção, sem validação, num
número que vai parar na fatura de todos os clientes.

## Backup offsite (Cloudflare R2, uma vez)

1. Cloudflare → R2 → criar bucket `kostlens-backups` + API token (S3)
2. No servidor: `apt install rclone && rclone config` → remote `r2`
   (tipo S3 → provider Cloudflare, cola access key/secret/endpoint)
3. O timer diário já copia o dump pra lá sozinho (`deploy/backup.sh`)

Restauração: `gunzip -c kostlens-DATA.sql.gz | sudo -u postgres psql kostlens`
