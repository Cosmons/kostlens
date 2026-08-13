# Marca do KostLens

**Uma arte só: `mark.png`.** Tudo o mais nesta pasta, em `apps/landing/public/`
e em `apps/web/public/` é gerado a partir dela por `node brand/build.mjs`. Não
edite arquivo gerado: na próxima vez que alguém rodar o script, a edição some, e
até lá as peças estão desalinhadas sem ninguém saber por quê.

```
node brand/build.mjs
```

O script é idempotente **e não depende da máquina**. As letras são desenhadas a
partir dos arquivos em `fonts/`, então rodar no Windows, no Mac ou no servidor
dá o mesmo resultado. Essa segunda metade não valia antes, e custou caro: ver
"A fonte" logo abaixo.

## O azul

**`#3987e5`, e é o mesmo `--accent` da landing e do painel.** Um valor só na
marca inteira, sem exceção.

A versão anterior tinha um azul de marca (`#0478ff`) diferente do azul da
interface, com a justificativa de que a assinatura pode ser mais vibrante que o
accent. A justificativa era razoável e o resultado não: peça de marca em matiz
diferente se sente lado a lado sem se saber nomear, e manter duas verdades
custou mais do que valeu. Se um dia voltar a divergir, tem que ser decisão
escrita aqui, não consequência de alguém gerar um arquivo novo.

## A fonte

**A palavra é desenhada como curva, nunca pedida pelo nome.** Os três arquivos
em `fonts/` (Inter Regular, SemiBold e Bold, licença SIL Open Font) são entrada
de build igual ao `mark.png`, e `glyphs.mjs` lê os contornos direto deles.

Isso não é preciosismo, é conserto. O script antes montava a palavra com um
`<text>` pedindo Inter. **Renderizador não falha quando a fonte não existe: ele
troca calado e segue.** Medido, pedir `Inter` produzia saída byte a byte igual a
pedir uma fonte com nome inventado, que é a prova de que a Inter nunca era
usada. O que ia para o ar era o padrão do Windows, Segoe UI Semibold.

Duas consequências, e a segunda é a séria:

- O site carrega Inter de verdade por `@fontsource-variable/inter`. Ou seja, o
  logo estava numa fonte e a página em volta dele em outra.
- **A licença da Segoe UI não cobre logo nem marca.** É fonte proprietária da
  Microsoft, e o uso permitido é dentro de documento e software Microsoft. A
  marca de um produto que se vende, impressa em camiseta, não cabe ali.

Se um dia a palavra mudar de peso ou de fonte, o arquivo novo entra em `fonts/`
com a licença junto. **Nunca volte a pedir fonte pelo nome nesta pasta.**

## Os arquivos

Cada um tem um destino nomeado. **Um arquivo sem destino escrito é lixo e deve
sair.**

| arquivo | destino |
|---|---|
| `mark.png` | **o mestre.** Só ele é arte, o resto é saída |
| `fonts/*.ttf` | entrada de build, como o mestre. `OFL.txt` é a licença |
| `mark.svg` | o símbolo em vetor. Gerado por `vectorise.mjs` |
| `wordmark.svg` 333x76 | **a marca inteira em vetor**, palavra clara. Camiseta, banner, adesivo |
| `wordmark-light.svg` 333x76 | o mesmo para fundo claro |
| `icon-round-512.png` | **Stripe**, Settings, Branding, campo *Icon* |
| `icon-512.png` | avatar quadrado: organização no GitHub, no npm |

E gerado dentro das aplicações:

| arquivo | onde | destino |
|---|---|---|
| `favicon.png` 96x96 | landing **e web** | aba, e favicon do resultado de busca do Google |
| `wordmark.png` 561x128 | landing **e web** | cabeçalho do site, painel, e e-mail transacional |
| `apple-touch-icon.png` 180x180 | landing | tela inicial do iOS |
| `wordmark-light.png` 561x128 | landing | fundo claro, e logo do painel de conhecimento do Google |
| `wordmark-email.png` 590x184 | landing | cabeçalho de e-mail com placa branca embutida |
| `og.png` 1200x630 | landing | cartão de compartilhamento |

**Os dois primeiros vão para as duas aplicações, escritos pelo mesmo script.**
Antes eram copiados na mão para `apps/web`, e a cópia parou de ser atualizada:
o painel onde o cliente entra serviu por dias um lockup mais antigo que o do
site. Ninguém viu porque não dá para olhar os dois ao mesmo tempo.

## Coisas que já quebraram e o script agora garante

**Saída sem erro não é prova.** É o fio que liga quase tudo desta lista. A fonte
trocada, a cópia parada em `apps/web`, o `wordmark-light.png` abaixo do mínimo do
Google: os três passaram por build limpo, e os três foram achados só quando
alguém abriu o arquivo, mediu, e comparou com o que a regra pedia.

**"light" quer dizer PARA FUNDO CLARO.** Então `wordmark-light.png` leva a
palavra ESCURA, e `wordmark.png` leva a branca, porque o cabeçalho do site é
escuro. Inverter os dois publica um cabeçalho que lê só "Lens". Aconteceu.

**Transparência só onde ajuda.** `apple-touch-icon.png` é opaco porque o iOS
pinta de preto o fundo transparente de ícone de tela inicial. `wordmark-email.png`
tem placa branca embutida nos pixels porque o Outlook no tema escuro repinta o
fundo atrás de PNG transparente. `og.png` é opaco porque cartão social não tem
fundo para herdar. Os outros três são transparentes.

**Duas barras, não três, e o motivo é o favicon.** A arte anterior tinha três
barras finas, e medido elas deixavam de ser três barras abaixo de ~24px: viravam
um caroço na abertura, que suja o desenho em vez de comunicar. Isso obrigava o
`favicon.png` a usar uma versão simplificada, e a marca passava a ter duas caras.

O desenho atual tem **duas barras chapadas**, e elas continuam legíveis a 20 e
24px. A 16px reais as duas versões empatam, as duas viram borrão, então a exceção
não comprava nada e custava a coerência.

**Uma arte em tudo, sem exceção.** Se um dia a arte mudar de novo, esse é o teste
que decide: reduz para 16px de verdade e amplia com vizinho mais próximo. Se as
barras somem, o desenho não serve, e a saída é mudar o desenho, não voltar a ter
duas versões da marca.

## Stripe

Em Settings, Branding, três campos:

- **Icon** → `icon-round-512.png`. O Stripe desenha esse campo dentro de um
  círculo no Checkout, e o arquivo já vem com respiro nos quatro lados.
- **Logo** → `apps/landing/public/wordmark-light.png`, o de letra escura.
- **Cor da marca** → **`#ffffff`**.

A cor da marca pinta a faixa ATRÁS do logo, e é aqui que já deu errado uma vez.
Medido, com a marca em `#3987e5`:

| faixa | lente azul | palavra escura |
|---|---|---|
| `#3987e5` | **1,00** | 5,34 |
| `#eaf2fd` | 3,23 | 17,23 |
| `#ffffff` | **3,64** | **19,44** |

Pôr o azul da marca na faixa faz a lente sumir dentro dela e o cliente ver só a
palavra.

## Google

Nada a subir, o Google se serve do site. Dois mínimos que o script respeita:

- **Favicon**: o Google só considera favicon cujo lado é múltiplo de 48, daí o
  96x96. Fora disso ele descarta e desenha a inicial do domínio num quadrado
  cinza.
- **Logo do painel de conhecimento**: mínimo de 112px por lado. Quem o JSON-LD
  da página inicial aponta é o `wordmark-light.png`, porque o painel do Google
  desenha sobre branco. Os dois wordmarks têm **128 de altura** por causa desse
  mínimo. O claro tinha 96, abaixo da régua, e era justamente o arquivo que o
  Google lia: a justificativa dos 128 estava escrita aqui apontando para o
  arquivo errado. A altura também é um acordo com o e-mail, porque o
  `wordmark.png` é o cabeçalho de todo e-mail transacional, desenhado a 24px, e
  o mestre inteiro pesaria mais de 70 kB em cada e-mail aberto.

## O vetor: existe

`mark.svg`, gerado por `node brand/vectorise.mjs`. 320 nós, 6,5 kB, e **1,11% de
divergência** do PNG medida pixel a pixel. Serve para qualquer tamanho: banner,
impressão, camiseta grande.

Rode de novo sempre que o `mark.png` mudar. O PNG continua sendo o mestre; o SVG
é derivado como todo o resto.

Duas tentativas anteriores falharam e vale saber por quê, porque as duas
falhavam pelo mesmo motivo diferente do que parecia:

**Desenhar a íris como geometria paramétrica não chega lá.** A lâmina tem curva
orgânica, fora de qualquer família simples de arcos. Quatro rodadas de ajuste de
ângulo e raio não convergiram.

**Auto-trace genérico também não.** Um tracer comum segue a borda SUAVIZADA, e aí
uma curva limpa volta como centenas de nós tremendo. Três coisas evitam isso no
`vectorise.mjs`, e são a razão de ele funcionar:

1. Marching squares roda no **campo alfa** no nível 0.5, não num bitmap
   limiarizado, então cada cruzamento é interpolado em fração de pixel. A borda
   suave vira precisão em vez de ruído.
2. Ramer-Douglas-Peucker joga fora todo ponto que já está na reta que os
   vizinhos descrevem.
3. O que sobra vira curva, **exceto onde a virada é fechada o bastante para ser
   canto de verdade**. Sem esse teste, toda ponta de lâmina arredonda e a marca
   amolece.

**A palavra também está no vetor agora**, em `wordmark.svg`. Ela vai como curva,
não como texto, então não existe a hipótese de virar outra coisa na primeira
máquina sem a Inter instalada. Medido contra o `wordmark.png`, 1,08% de
divergência, quase toda na borda do símbolo e não nas letras.

É esse o arquivo que vai para a gráfica.

## Monocromático: não temos, de propósito

Ninguém pediu. A hora de fazer é quando aparecer uma peça que não aceita duas
cores: impressão de uma cor, bordado, marca-d'água, fundo colorido de terceiro.

Quando fizer, o detalhe que decide: achatar o RGB e **preservar o canal alfa**. A
abertura da íris e os vãos entre as lâminas são transparentes, não brancos. Se
forem pintados de branco, a versão branca vira um borrão sobre fundo escuro.
