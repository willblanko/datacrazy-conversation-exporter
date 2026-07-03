# Deploy do app web (servidor Ubuntu/Debian)

Guia para colocar o app web no ar com HTTPS e login. O app roda como serviço
systemd, escutando só em `127.0.0.1`, atrás de um nginx que faz o TLS.

## Como funciona

```
Internet (HTTPS 443)
  -> nginx (proxy reverso + certificado Let's Encrypt)
     -> app Node.js (dcexport.service), 127.0.0.1:3000
        - Login validado contra um .htpasswd gerido pelo app
        - Papéis admin/user (roles.json)
        - 1 chave DataCrazy guardada no servidor (arquivo 600)
        - Exportações em /var/lib/dcexport/data/<usuario>/<job>/
```

O app **não usa root, PAM nem sudo** — roda como um usuário de sistema sem
privilégios (`dcexport`) e gerencia suas próprias contas num arquivo
`.htpasswd`.

## Pré-requisitos

1. Ubuntu/Debian com acesso root (sudo).
2. Um domínio com DNS (registro **A**) apontando para o IP do servidor.
3. Portas **80** e **443** liberadas (no firewall do SO e/ou no painel do seu
   provedor de nuvem). O instalador **não** mexe em firewall.

## Passo 1 — Copiar o código

```bash
sudo mkdir -p /opt/dcexport
sudo cp -r . /opt/dcexport/     # de dentro da pasta do projeto
# ou: sudo git clone <seu-fork> /opt/dcexport
```

## Passo 2 — Rodar o instalador

```bash
cd /opt/dcexport
sudo bash deploy/setup.sh export.exemplo.com voce@exemplo.com admin 'SenhaForte123'
```

Argumentos: **domínio**, **e-mail** (avisos do Let's Encrypt), **usuário
admin** e **senha do admin**. O script instala tudo, cria o primeiro
administrador e emite o certificado HTTPS.

## Passo 3 — Configurar a chave DataCrazy

Acesse `https://export.exemplo.com`, entre com o admin, vá em
**Administração** → cole a chave (o app valida na DataCrazy antes de salvar).
Pronto: qualquer usuário já pode exportar sem ver a chave.

## Gerenciar contas

Pela tela de **Administração** (criar/remover/trocar senha/mudar papel) ou
pelo terminal:

```bash
sudo -u dcexport \
  DCEXPORT_CONFIG_DIR=/var/lib/dcexport/config \
  DCEXPORT_HTPASSWD=/var/lib/dcexport/config/htpasswd \
  node /opt/dcexport/bin/manage-users.mjs list
```

(Comandos: `list`, `create <u> <senha> [--admin]`, `passwd <u> <senha>`,
`role <u> <admin|user>`, `delete <u>`.)

## Atualizar

```bash
cd /opt/dcexport
sudo git pull            # ou recopie os arquivos
sudo npm install --omit=dev
sudo systemctl restart dcexport
```

## Verificar / logs

```bash
sudo systemctl status dcexport
sudo journalctl -u dcexport -f
sudo nginx -t
```

## Marca (opcional)

- Nome: edite `Environment=DCEXPORT_APP_NAME=...` no serviço
  (`/etc/systemd/system/dcexport.service`) e `systemctl restart dcexport`.
- Logo: coloque um PNG em `/opt/dcexport/web/public/brand/logo.png` e reinicie.

## Segurança

- HTTPS obrigatório; app só acessível via nginx (escuta em `127.0.0.1`).
- Serviço sem privilégios + hardening forte do systemd
  (`NoNewPrivileges`, `ProtectSystem=strict`, etc.).
- Limite de tentativas de login (15/15min por IP) contra força bruta.
- A chave DataCrazy fica em arquivo `600`, nunca enviada ao navegador dos
  usuários (o admin vê só os últimos 4 caracteres).
- Use uma **senha forte** para o admin — é uma credencial de acesso web.
- Faça **backup** de `/var/lib/dcexport/data` (as exportações) e considere
  cópia externa se o conteúdo for sensível.

---

## Compartilhar contas com outro app (opcional / avançado)

Se você já tem outra aplicação protegida por um `.htpasswd` (por exemplo, um
site com Basic Auth no nginx) e quer **as mesmas contas** nos dois, aponte o
exportador para esse arquivo:

1. No serviço, defina `Environment=DCEXPORT_HTPASSWD=/caminho/do/.htpasswd`.
2. Dê ao usuário `dcexport` permissão de **ler e gravar** esse arquivo **sem
   mudar o dono/grupo/permissões que o outro app já usa** — o jeito seguro é
   adicionar o `dcexport` ao grupo atual do arquivo e ligar a escrita do grupo:
   ```bash
   sudo usermod -aG "$(stat -c %G /caminho/do/.htpasswd)" dcexport
   sudo chmod g+rw /caminho/do/.htpasswd
   ```
   e adicione esse grupo em `SupplementaryGroups=` no serviço.
3. Como o arquivo fica fora de `/var/lib/dcexport`, adicione o diretório dele
   em `ReadWritePaths=` no serviço.
4. `sudo systemctl daemon-reload && sudo systemctl restart dcexport`.

O app grava o `.htpasswd` **no mesmo arquivo** (preservando dono/permissões),
então o outro serviço continua lendo normalmente. Se aquele app usa um nginx
antigo que só aceita hashes `apr1`, defina também
`Environment=DCEXPORT_HTPASSWD_FORMAT=apr1`.

## Solução de problemas

**"Usuário ou senha inválidos" com a senha certa** — confirme qual `.htpasswd`
o serviço usa: `sudo systemctl show dcexport -p Environment | tr ' ' '\n' | grep HTPASSWD`.

**Erro no certbot** — confirme o DNS: `dig +short SEU_DOMINIO` deve devolver o
IP do servidor; depois `sudo certbot --nginx -d SEU_DOMINIO`.

**Exportação "interrompida"** — normal após um restart do servidor; é só
clicar em **Continuar** (reusa a chave e pula o que já foi exportado).
