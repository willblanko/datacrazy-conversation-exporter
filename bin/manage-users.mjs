#!/usr/bin/env node
// =============================================================================
// CLI para gerenciar as contas do exportador direto pelo terminal.
// Útil principalmente para criar o PRIMEIRO administrador (bootstrap), já que
// a tela de admin do app só é acessível depois que existe um admin.
//
// Usa exatamente as mesmas funções e o mesmo arquivo .htpasswd/roles.json do
// app web. Respeita as variáveis de ambiente (DCEXPORT_HTPASSWD,
// DCEXPORT_CONFIG_DIR, etc.) — use as MESMAS que o serviço usa.
//
// Uso:
//   node bin/manage-users.mjs list
//   node bin/manage-users.mjs create <usuario> <senha> [--admin]
//   node bin/manage-users.mjs passwd <usuario> <novaSenha>
//   node bin/manage-users.mjs role   <usuario> <admin|user>
//   node bin/manage-users.mjs delete <usuario>
//
// Em produção, rode como o mesmo usuário do serviço para as permissões
// baterem, ex:
//   sudo -u dcexport DCEXPORT_HTPASSWD=/var/lib/dcexport/config/htpasswd \
//        DCEXPORT_CONFIG_DIR=/var/lib/dcexport/config \
//        node bin/manage-users.mjs create admin 'senhaForte' --admin
// =============================================================================

import { listUsers, createUser, setPassword, setRole, deleteUser } from "../web/server/auth.mjs";

const [, , cmd, a, b] = process.argv;
const isAdminFlag = process.argv.includes("--admin");

function usage(code = 1) {
  console.log(`Uso:
  node bin/manage-users.mjs list
  node bin/manage-users.mjs create <usuario> <senha> [--admin]
  node bin/manage-users.mjs passwd <usuario> <novaSenha>
  node bin/manage-users.mjs role   <usuario> <admin|user>
  node bin/manage-users.mjs delete <usuario>`);
  process.exit(code);
}

try {
  switch (cmd) {
    case "list": {
      const users = listUsers();
      if (users.length === 0) { console.log("(nenhum usuário)"); break; }
      for (const u of users) console.log(`${u.role === "admin" ? "[admin]" : "[user] "} ${u.username}`);
      break;
    }
    case "create": {
      if (!a || !b) usage();
      await createUser(a, b, isAdminFlag ? "admin" : "user");
      console.log(`Usuário "${a}" criado (${isAdminFlag ? "admin" : "user"}).`);
      break;
    }
    case "passwd": {
      if (!a || !b) usage();
      await setPassword(a, b);
      console.log(`Senha de "${a}" atualizada.`);
      break;
    }
    case "role": {
      if (!a || (b !== "admin" && b !== "user")) usage();
      await setRole(a, b, "__cli__");
      console.log(`Papel de "${a}" definido como ${b}.`);
      break;
    }
    case "delete": {
      if (!a) usage();
      await deleteUser(a, "__cli__");
      console.log(`Usuário "${a}" removido.`);
      break;
    }
    default:
      usage(0);
  }
} catch (e) {
  console.error("Erro:", e.message);
  process.exit(1);
}
