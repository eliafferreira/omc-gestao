# Oh My Cookie · Backoffice

App de gestão da Oh My Cookie (ingredientes, receitas, produção, stock, encomendas, feiras e estatísticas).
Alojada no GitHub Pages; dados e login no Firebase (Firestore + Authentication).

## Ficheiros

| Ficheiro | Para quê |
| --- | --- |
| `index.html` | Página e estilos da app |
| `app.js` | Toda a lógica + sincronização com o Firestore |
| `firebase-config.js` | **Editar:** configuração do teu projeto Firebase |
| `firestore.rules` | **Editar:** regras de segurança (colar no Firebase) |
| `sw.js`, `manifest.webmanifest`, `icon-*.png`, `logo.png` | Instalar no telemóvel e abrir sem rede |

## Configuração (uma vez)

### 1. Firebase: registar a app web
1. Firebase Console → o teu projeto → ícone **`</>`** (Adicionar app → Web).
2. Nome: `omc-backoffice`. **Não** marques Firebase Hosting.
3. Copia o objeto `firebaseConfig` e cola os valores em `firebase-config.js`.

### 2. Firebase: login
1. **Build → Authentication → Get started**.
2. Separador **Sign-in method** → **Email/Password** → ativar → Guardar.
3. Separador **Users** → **Add user** → o teu email e uma palavra-passe forte.
4. Copia o **User UID** que aparece na tabela.

### 3. Firebase: base de dados
1. **Build → Firestore Database → Create database**.
2. Localização: `europe-southwest1 (Madrid)` (não dá para mudar depois).
3. Modo: **Production mode**.
4. Separador **Rules** → apaga o que lá está → cola o conteúdo de `firestore.rules` → troca `O_TEU_UID` pelo UID do passo 2 → **Publish**.

### 4. GitHub: carregar os ficheiros
1. No repositório → **Add file → Upload files** → arrasta todos os ficheiros desta pasta (com o `firebase-config.js` já preenchido) → **Commit changes**.
2. **Settings → Pages** → Source: *Deploy from a branch* → Branch `main`, pasta `/ (root)` → Save.
3. Espera 1–2 minutos. O endereço aparece no topo da página Pages (ex.: `https://utilizador.github.io/repositorio/`).

> O GitHub Pages gratuito exige repositório público. Não há problema: o código não tem segredos e os dados só abrem com o teu login, por causa das regras do Firestore.

### 5. Firebase: autorizar o endereço
**Authentication → Settings → Authorized domains → Add domain** → `utilizador.github.io` (só o domínio, sem `https://` nem o nome do repositório).

### 6. Entrar e trazer os dados
1. Abre o endereço do passo 4 e entra com o email e a palavra-passe do passo 2.
2. Na versão antiga (artifact do Claude): **Definições → Exportar JSON**.
3. Na versão nova: **Definições → Importar JSON** → escolhe o ficheiro.

### 7. (Opcional) Domínio próprio, ex.: `admin.ohmycookie.pt`
1. No fornecedor do domínio, cria um registo **CNAME**: nome `admin` → valor `utilizador.github.io`.
2. GitHub → **Settings → Pages → Custom domain** → `admin.ohmycookie.pt` → Save → ativa **Enforce HTTPS** quando ficar disponível.
3. Firebase → **Authorized domains** → adiciona `admin.ohmycookie.pt`.

### 8. Instalar no telemóvel
- **iPhone (Safari):** Partilhar → *Adicionar ao ecrã principal*.
- **Android (Chrome):** menu ⋮ → *Instalar app*.

Abre a app pelo menos uma vez com rede antes de uma feira. Depois funciona sem ligação e sincroniza quando a rede voltar.

## Atualizar a app no futuro
Substitui os ficheiros no GitHub e, em `sw.js`, aumenta `omc-v1` → `omc-v2`, para os telemóveis apanharem a versão nova.

## Como os dados estão organizados no Firestore
Uma coleção por tipo — `ingredients`, `recipes`, `orders`, `customers`, `fairs`, `movements`, `fixedCosts` — com um documento por registo.
Definições, stock, contadores e o plano de produção ficam em `meta/app`.
