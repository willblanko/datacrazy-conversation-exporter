// Ponto de entrada só para desenvolvimento local (fora do servidor/produção).
// Em modo dev, o config.mjs cria automaticamente um arquivo de contas local
// e semeia um admin de teste (usuário "dev", senha "dev") — dá pra usar o app
// na hora, sem precisar configurar um .htpasswd real. NUNCA use isto em
// produção; lá, rode web/server/app.mjs com as variáveis reais (ver docs/DEPLOY.md).
process.env.NODE_ENV = process.env.NODE_ENV || "development";
await import("./app.mjs");
