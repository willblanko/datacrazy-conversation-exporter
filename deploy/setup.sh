#!/usr/bin/env bash
# =============================================================================
# Instalador do Exportador DataCrazy (app web) num servidor Ubuntu/Debian.
#
# O QUE FAZ:
#   1. Instala Node.js (se faltar), nginx e certbot.
#   2. Cria um usuário de sistema "dcexport" sem privilégios para rodar o app.
#   3. Instala as dependências e prepara /var/lib/dcexport (dados + config).
#   4. Gera um segredo de sessão em /etc/dcexport/env.
#   5. Cria o PRIMEIRO administrador (usuário/senha que você passar).
#   6. Registra o serviço systemd (escuta só em 127.0.0.1).
#   7. Cria um site nginx para o domínio informado e emite HTTPS via certbot.
#
# NÃO mexe em firewall. Garanta por conta própria que as portas 80 e 443
# estejam liberadas (no firewall do SO e/ou no painel do seu provedor de nuvem).
#
# PRÉ-REQUISITOS:
#   - Código já copiado para /opt/dcexport.
#   - Um domínio com DNS (registro A) apontando para o IP do servidor.
#
# USO:
#   sudo bash deploy/setup.sh DOMINIO EMAIL ADMIN_USER ADMIN_SENHA
#   ex: sudo bash deploy/setup.sh export.exemplo.com voce@exemplo.com admin 'SenhaForte123'
# =============================================================================
set -euo pipefail

if [[ $EUID -ne 0 ]]; then
  echo "Rode como root (sudo bash deploy/setup.sh ...)." >&2
  exit 1
fi

DOMAIN="${1:-}"; EMAIL="${2:-}"; ADMIN_USER="${3:-}"; ADMIN_PASS="${4:-}"
if [[ -z "$DOMAIN" || -z "$EMAIL" || -z "$ADMIN_USER" || -z "$ADMIN_PASS" ]]; then
  echo "Uso: sudo bash deploy/setup.sh DOMINIO EMAIL ADMIN_USER ADMIN_SENHA" >&2
  exit 1
fi

APP_DIR="/opt/dcexport"
SERVICE_USER="dcexport"
CONFIG_DIR="/var/lib/dcexport/config"
DATA_DIR="/var/lib/dcexport/data"
APP_PORT="3000"  # precisa bater com o PORT em deploy/systemd/dcexport.service

if [[ ! -f "$APP_DIR/web/server/app.mjs" ]]; then
  echo "Não encontrei $APP_DIR/web/server/app.mjs. Copie o projeto para $APP_DIR antes." >&2
  exit 1
fi

echo "==> Instalando pacotes (nginx, certbot)..."
apt-get update -y
apt-get install -y curl git nginx certbot python3-certbot-nginx

if ! command -v node >/dev/null 2>&1; then
  echo "==> Instalando Node.js 20 LTS..."
  curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
  apt-get install -y nodejs
else
  echo "==> Node.js já instalado: $(node --version)"
fi

if command -v ss >/dev/null 2>&1 && ss -ltnH "sport = :$APP_PORT" | grep -q .; then
  echo "ERRO: a porta $APP_PORT já está em uso. Escolha outra em" >&2
  echo "deploy/systemd/dcexport.service E deploy/nginx/dcexport.conf e rode de novo." >&2
  exit 1
fi

echo "==> Criando usuário de sistema ($SERVICE_USER)..."
id -u "$SERVICE_USER" &>/dev/null || useradd --system --home-dir "$APP_DIR" --shell /usr/sbin/nologin "$SERVICE_USER"

echo "==> Instalando dependências Node (produção)..."
cd "$APP_DIR"
npm install --omit=dev

echo "==> Preparando pastas de dados/config..."
mkdir -p "$DATA_DIR" "$CONFIG_DIR"
chown -R "$SERVICE_USER:$SERVICE_USER" /var/lib/dcexport
chown -R root:root "$APP_DIR"

echo "==> Gerando segredo de sessão (só na primeira vez)..."
mkdir -p /etc/dcexport
if [[ ! -f /etc/dcexport/env ]]; then
  echo "DCEXPORT_SESSION_SECRET=$(openssl rand -hex 32 2>/dev/null || head -c32 /dev/urandom | base64)" > /etc/dcexport/env
  chmod 600 /etc/dcexport/env
fi

echo "==> Criando o primeiro administrador ($ADMIN_USER)..."
sudo -u "$SERVICE_USER" \
  DCEXPORT_CONFIG_DIR="$CONFIG_DIR" DCEXPORT_HTPASSWD="$CONFIG_DIR/htpasswd" \
  DCEXPORT_ADMINS="$ADMIN_USER" NODE_ENV=production \
  node "$APP_DIR/bin/manage-users.mjs" create "$ADMIN_USER" "$ADMIN_PASS" --admin

echo "==> Instalando serviço systemd..."
# garante que o DCEXPORT_ADMINS do serviço seja o admin informado
sed "s/^Environment=DCEXPORT_ADMINS=.*/Environment=DCEXPORT_ADMINS=${ADMIN_USER}/" \
  "$APP_DIR/deploy/systemd/dcexport.service" > /etc/systemd/system/dcexport.service
systemctl daemon-reload
systemctl enable --now dcexport
sleep 1
systemctl --no-pager --lines=0 status dcexport || true

echo "==> Configurando nginx para $DOMAIN..."
sed "s/SEU_DOMINIO_AQUI/$DOMAIN/g" "$APP_DIR/deploy/nginx/dcexport.conf" > /etc/nginx/sites-available/dcexport
ln -sf /etc/nginx/sites-available/dcexport /etc/nginx/sites-enabled/dcexport
nginx -t
systemctl reload nginx

echo "==> Emitindo certificado HTTPS para $DOMAIN..."
certbot --nginx -d "$DOMAIN" --non-interactive --agree-tos -m "$EMAIL" --redirect

echo ""
echo "=== Pronto ==="
echo "App:           https://$DOMAIN"
echo "Admin:         $ADMIN_USER  (a senha que você informou)"
echo "Próximo passo: logar, ir em Administração e configurar a chave DataCrazy."
echo "Logs:          sudo journalctl -u dcexport -f"
echo "Gerenciar contas pelo terminal: node $APP_DIR/bin/manage-users.mjs list"
echo ""
echo "IMPORTANTE: garanta que as portas 80 e 443 estejam liberadas no firewall."