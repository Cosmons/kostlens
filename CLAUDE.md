# KostLens

SaaS de observabilidade de custo de IA. Monorepo yarn: `packages/{shared,db,auth,connectors,sdk,ci,mcp,llm-wrapped}`,
`apps/{api,ingest,jobs,web,landing}`, `sdk-python/`, `sdk-go/`.

Projeto de uma pessoa só, brasileira, conversa em **português**.

## Leia antes de propor qualquer coisa

**`brand/README.md`**, se o assunto for logo, favicon, e-mail ou cartão social.
A marca é gerada por script a partir de uma arte só, e o README guarda as
decisões medidas: por que "light" quer dizer para fundo claro, quais arquivos
precisam ser opacos e por qual bug de cliente, e a cor da faixa da Stripe.

Os documentos de decisão, plano e divulgação eram privados e não foram
publicados junto com o código.

## Regras que não se negociam

**Segredo não passa por chat.** Nem por WhatsApp, nem por e-mail. Se algo
precisar rodar com credencial, ela vai para variável de ambiente ou arquivo no
servidor, e o assistente usa **pelo nome**, sem nunca ver o valor.

**Resposta de API só CRESCE.** Nunca mude o tipo de um campo, nunca remova um.
O navegador continua rodando o bundle anterior durante um deploy, e um campo que
virou `null` derrubou a produção uma vez.

**Sem travessão e sem aspas curvas**, em código e em texto de tela. Existe teste
no repositório que reprova (`apps/jobs/src/typography.test.ts`). Trocar o
caractere não basta: reescreva a frase.

**Tudo em código é inglês**: identificador, nome de teste, texto de tela e
comentário. Mensagem de commit é português.

**Sem legado e sem arquivo morto.** Arquivo gerado que ninguém consome, regra de
CSS que não casa com nada, comentário descrevendo código que não existe mais:
tudo isso sai junto com a mudança que o tornou inútil.

## Comandos

```
yarn test           # a suíte inteira
yarn typecheck
yarn lint
node brand/build.mjs        # regera as peças da marca
node brand/vectorise.mjs    # regera o vetor
```

Deploy: `git push origin main && git push vps main`, depois
`ssh root@YOUR_SERVER_IP /opt/kostlens/app/deploy/update.sh`.

Antes de commitar, rode teste, typecheck e lint. Antes de dizer que algo
funciona, **verifique**: abra o arquivo gerado, meça o contraste, rode a query.
Saída sem erro não é prova de que o resultado está certo.
