# Exportar pelo terminal

Modo mais simples: roda no seu computador, sem servidor. Gera **um PDF por
conversa**, baixa os anexos numa pasta ao lado e cria um `_integridade.csv`
com o hash SHA-256 de cada arquivo.

## 1. Instalar o Node.js

Precisa do **Node.js 18+** (https://nodejs.org, versão LTS). Confira com:

```bash
node --version
```

## 2. Instalar as dependências (uma vez)

Dentro da pasta do projeto:

```bash
npm install
```

## 3. Rodar

```bash
node datacrazy-export-pdf.mjs
```

Ele pergunta:

1. **A chave DataCrazy** (gere em DataCrazy → Chaves de API). Não aparece na
   tela enquanto você cola — é normal.
2. **Qual(is) instância(s)** exportar (uma, várias ou todas).
3. **A pasta de destino** (Enter usa `./export-datacrazy-pdf`).

Depois mostra quantas conversas há e o tempo estimado, e começa.

## Resultado

```
export-datacrazy-pdf/
├── <Instancia>/
│   ├── <Conversa>.pdf
│   └── <Conversa>_anexos/        (áudios, imagens, documentos)
└── _integridade.csv              (hash SHA-256 de cada arquivo)
```

Nos PDFs, imagens aparecem embutidas; áudios/documentos viram um link
clicável para o arquivo baixado na pasta `_anexos` ao lado. **Ao enviar como
prova, leve o PDF junto com a pasta `_anexos`** — os links apontam para esses
arquivos locais.

## Parou no meio?

Rode de novo com o mesmo comando: ele **pula** conversas já exportadas e
continua de onde parou (não duplica, não gasta a cota da API à toa).

## Modo avançado

```bash
# instâncias específicas (use os IDs)
node datacrazy-export-pdf.mjs --token dc_xxx --instances ID1,ID2 --out ./pasta

# todas as instâncias, sem perguntar
node datacrazy-export-pdf.mjs --all --out ./pasta --yes
```

Também dá para passar o token por variável de ambiente (`DC_TOKEN`) para não
deixá-lo no histórico do terminal:

```bash
export DC_TOKEN=dc_xxx        # Windows PowerShell: $env:DC_TOKEN="dc_xxx"
node datacrazy-export-pdf.mjs --all
```

## Nota sobre o limite da API

A API do DataCrazy limita as requisições por minuto. O script se auto-regula
pelos headers de limite; em bases grandes (milhares de conversas) a
exportação pode levar horas — dá para deixar rodando e retomar depois.
