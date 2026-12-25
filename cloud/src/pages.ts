/** The few pages a person sees in the browser: sign in, sign up, new password. */

type Strings = Record<'connect' | 'device' | 'warning' | 'email' | 'password' | 'signIn' | 'create' | 'toCreate' | 'toSignIn' | 'forgot' | 'done' | 'doneHint'
  | 'expired' | 'expiredHint' | 'reset' | 'resetSend' | 'resetSent' | 'resetNew' | 'resetDone' | 'noMail' | 'passwordHint' | 'paid' | 'closed' | 'noAccount' | 'error', string>;

const en: Strings = {
  connect: 'Sign in to Claude Terminal', device: 'Computer to connect: {name}', warning: 'Only continue if you just clicked "Sign in" on this computer.',
  email: 'Email', password: 'Password', signIn: 'Sign in', create: 'Create my account', toCreate: 'No account yet? Create one', toSignIn: 'Already have an account? Sign in',
  forgot: 'Forgot your password?', done: 'You are signed in', doneHint: 'Go back to Claude Terminal. You can close this page.',
  expired: 'This link has expired', expiredHint: 'Go back to Claude Terminal and click "Sign in" again.',
  reset: 'Choose a new password', resetSend: 'Send me a link', resetSent: 'If an account uses this address, a link is on its way. It works for one hour.', resetNew: 'Save the password',
  resetDone: 'Your password has been changed', noMail: 'This server cannot send emails. Ask the person who runs it to reset your password.',
  passwordHint: 'At least 10 characters', paid: 'All set', closed: 'This server does not accept new accounts.', noAccount: 'This server has no account yet. Whoever runs it creates the first one with: docker exec ct-cloud ct-server add you@example.com', error: 'Something went wrong. Try again.',
};
const locales: Record<string, Strings> = {
  en,
  fr: {
    connect: 'Se connecter à Claude Terminal', device: 'Ordinateur à connecter : {name}', warning: 'Continuez seulement si vous venez de cliquer sur « Se connecter » sur cet ordinateur.',
    email: 'E-mail', password: 'Mot de passe', signIn: 'Se connecter', create: 'Créer mon compte', toCreate: 'Pas encore de compte ? Créez-en un', toSignIn: 'Déjà un compte ? Connectez-vous',
    forgot: 'Mot de passe oublié ?', done: 'Vous êtes connecté', doneHint: 'Retournez dans Claude Terminal. Vous pouvez fermer cette page.',
    expired: 'Ce lien a expiré', expiredHint: 'Retournez dans Claude Terminal et cliquez à nouveau sur « Se connecter ».',
    reset: 'Choisir un nouveau mot de passe', resetSend: 'Recevoir un lien', resetSent: "Si un compte utilise cette adresse, un lien vient d'être envoyé. Il est valable une heure.", resetNew: 'Enregistrer le mot de passe',
    resetDone: 'Votre mot de passe a été changé', noMail: "Ce serveur ne peut pas envoyer d'e-mail. Demandez à la personne qui le gère de changer votre mot de passe.",
    passwordHint: 'Au moins 10 caractères', paid: "C'est fait", closed: "Ce serveur n'accepte pas de nouveau compte.", noAccount: "Ce serveur n'a pas encore de compte. La personne qui le gère crée le premier avec : docker exec ct-cloud ct-server add you@example.com", error: 'Une erreur est survenue. Réessayez.',
  },
  es: {
    connect: 'Iniciar sesión en Claude Terminal', device: 'Equipo que se va a conectar: {name}', warning: 'Continúa solo si acabas de pulsar «Iniciar sesión» en este equipo.',
    email: 'Correo', password: 'Contraseña', signIn: 'Iniciar sesión', create: 'Crear mi cuenta', toCreate: '¿Aún no tienes cuenta? Crea una', toSignIn: '¿Ya tienes cuenta? Inicia sesión',
    forgot: '¿Olvidaste tu contraseña?', done: 'Has iniciado sesión', doneHint: 'Vuelve a Claude Terminal. Puedes cerrar esta página.',
    expired: 'Este enlace ha caducado', expiredHint: 'Vuelve a Claude Terminal y pulsa de nuevo «Iniciar sesión».',
    reset: 'Elige una contraseña nueva', resetSend: 'Enviarme un enlace', resetSent: 'Si alguna cuenta usa esta dirección, el enlace ya está en camino. Es válido durante una hora.', resetNew: 'Guardar la contraseña',
    resetDone: 'Tu contraseña ha cambiado', noMail: 'Este servidor no puede enviar correos. Pide a quien lo gestiona que cambie tu contraseña.',
    passwordHint: 'Al menos 10 caracteres', paid: 'Listo', closed: 'Este servidor no acepta cuentas nuevas.', noAccount: 'Este servidor aún no tiene cuentas. Quien lo gestiona crea la primera con: docker exec ct-cloud ct-server add you@example.com', error: 'Algo ha fallado. Inténtalo de nuevo.',
  },
  pt: {
    connect: 'Entrar no Claude Terminal', device: 'Computador a conectar: {name}', warning: 'Continue apenas se você acabou de clicar em "Entrar" neste computador.',
    email: 'E-mail', password: 'Senha', signIn: 'Entrar', create: 'Criar minha conta', toCreate: 'Ainda não tem conta? Crie uma', toSignIn: 'Já tem conta? Entre',
    forgot: 'Esqueceu a senha?', done: 'Você entrou', doneHint: 'Volte ao Claude Terminal. Você pode fechar esta página.',
    expired: 'Este link expirou', expiredHint: 'Volte ao Claude Terminal e clique em "Entrar" novamente.',
    reset: 'Escolha uma nova senha', resetSend: 'Enviar um link', resetSent: 'Se alguma conta usa este endereço, um link está a caminho. Ele vale por uma hora.', resetNew: 'Salvar a senha',
    resetDone: 'Sua senha foi alterada', noMail: 'Este servidor não envia e-mails. Peça a quem o administra para redefinir sua senha.',
    passwordHint: 'Pelo menos 10 caracteres', paid: 'Tudo certo', closed: 'Este servidor não aceita novas contas.', noAccount: 'Este servidor ainda não tem contas. Quem o administra cria a primeira com: docker exec ct-cloud ct-server add you@example.com', error: 'Algo deu errado. Tente novamente.',
  },
  id: {
    connect: 'Masuk ke Claude Terminal', device: 'Komputer yang akan dihubungkan: {name}', warning: 'Lanjutkan hanya jika Anda baru saja mengklik "Masuk" di komputer ini.',
    email: 'Email', password: 'Kata sandi', signIn: 'Masuk', create: 'Buat akun saya', toCreate: 'Belum punya akun? Buat sekarang', toSignIn: 'Sudah punya akun? Masuk',
    forgot: 'Lupa kata sandi?', done: 'Anda sudah masuk', doneHint: 'Kembali ke Claude Terminal. Halaman ini boleh ditutup.',
    expired: 'Tautan ini sudah kedaluwarsa', expiredHint: 'Kembali ke Claude Terminal dan klik "Masuk" lagi.',
    reset: 'Pilih kata sandi baru', resetSend: 'Kirim tautan', resetSent: 'Jika ada akun dengan alamat ini, tautan sedang dikirim. Berlaku selama satu jam.', resetNew: 'Simpan kata sandi',
    resetDone: 'Kata sandi Anda sudah diganti', noMail: 'Server ini tidak dapat mengirim email. Minta pengelolanya mengatur ulang kata sandi Anda.',
    passwordHint: 'Minimal 10 karakter', paid: 'Selesai', closed: 'Server ini tidak menerima akun baru.', noAccount: 'Server ini belum memiliki akun. Pengelolanya membuat akun pertama dengan: docker exec ct-cloud ct-server add you@example.com', error: 'Terjadi kesalahan. Coba lagi.',
  },
  zh: {
    connect: '登录 Claude Terminal', device: '要连接的电脑：{name}', warning: '仅当您刚刚在这台电脑上点击了“登录”时才继续。',
    email: '邮箱', password: '密码', signIn: '登录', create: '创建账户', toCreate: '还没有账户？创建一个', toSignIn: '已有账户？登录',
    forgot: '忘记密码？', done: '您已登录', doneHint: '请返回 Claude Terminal，此页面可以关闭。',
    expired: '此链接已过期', expiredHint: '请返回 Claude Terminal 并再次点击“登录”。',
    reset: '设置新密码', resetSend: '发送链接', resetSent: '如果有账户使用此邮箱，链接已发出，一小时内有效。', resetNew: '保存密码',
    resetDone: '密码已更改', noMail: '此服务器无法发送邮件，请联系管理员重置密码。',
    passwordHint: '至少 10 个字符', paid: '已完成', closed: '此服务器不接受新账户。', noAccount: '此服务器还没有账户。请由管理员用以下命令创建第一个账户：docker exec ct-cloud ct-server add you@example.com', error: '出错了，请重试。',
  },
};

export function strings(acceptLanguage: string | undefined): Strings & { lang: string } {
  for (const part of (acceptLanguage || '').split(',')) {
    const lang = part.trim().slice(0, 2).toLowerCase();
    if (locales[lang]) return { ...locales[lang], lang };
  }
  return { ...en, lang: 'en' };
}

const escape = (value: string): string => value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]!));

function layout(s: Strings & { lang: string }, title: string, body: string): string {
  return `<!doctype html><html lang="${s.lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${escape(title)}</title><link rel="icon" href="/icon-192.png"><style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:#0d0d0d;color:#e0e0e0;font:16px/1.5 system-ui,sans-serif}
main{width:100%;max-width:380px}img{width:52px;height:52px;border-radius:14px}h1{font-size:1.4rem;line-height:1.25;margin:18px 0 8px;text-wrap:balance}p{margin:0 0 14px;color:#a7a7a7}
.device{color:#e0e0e0;padding:10px 12px;border:1px solid #2d2d2d;border-radius:8px;overflow-wrap:anywhere}label{display:block;margin:14px 0 6px;font-size:.875rem}
input{width:100%;padding:11px 12px;border:1px solid #3a3a3a;border-radius:8px;background:#151515;color:inherit;font:inherit}input:focus-visible,button:focus-visible,a:focus-visible{outline:2px solid #f59e0b;outline-offset:2px}
button{width:100%;margin-top:20px;padding:12px;border:0;border-radius:8px;background:#d97706;color:#0d0d0d;font:600 1rem system-ui,sans-serif;cursor:pointer}button:hover{background:#f59e0b}
a{color:#f59e0b;display:inline-block;margin-top:14px;font-size:.9rem}.error{color:#fca5a5}small{color:#969696}</style></head>
<body><main><img src="/icon-192.png" alt=""><h1>${escape(title)}</h1>${body}</main></body></html>`;
}

const errorLine = (message?: string): string => (message ? `<p class="error" role="alert">${escape(message)}</p>` : '');

export function connectPage(s: ReturnType<typeof strings>, options: { code: string; name: string; create: boolean; canCreate: boolean; canReset: boolean; email?: string; error?: string }): string {
  const { code, create } = options;
  const other = `/connect?code=${encodeURIComponent(code)}${create ? '&have=1' : '&new=1'}`;
  return layout(s, create ? s.create : s.connect, `
<p class="device">${escape(s.device.replace('{name}', options.name))}</p><p>${escape(s.warning)}</p>${errorLine(options.error)}
<form method="post" action="/connect"><input type="hidden" name="code" value="${escape(code)}"><input type="hidden" name="mode" value="${create ? 'create' : 'signin'}">
<label for="email">${escape(s.email)}</label><input id="email" name="email" type="email" required autocomplete="username" value="${escape(options.email || '')}">
<label for="password">${escape(s.password)}</label><input id="password" name="password" type="password" required ${create ? 'minlength="10" autocomplete="new-password"' : 'autocomplete="current-password"'}>
${create ? `<small>${escape(s.passwordHint)}</small>` : ''}<button>${escape(create ? s.create : s.signIn)}</button></form>
${create || options.canCreate ? `<a href="${escape(other)}">${escape(create ? s.toSignIn : s.toCreate)}</a><br>` : ''}
${!create && options.canReset ? `<a href="/reset">${escape(s.forgot)}</a>` : ''}`);
}

export const messagePage = (s: ReturnType<typeof strings>, title: string, hint = ''): string => layout(s, title, hint ? `<p>${escape(hint)}</p>` : '');

export function resetPage(s: ReturnType<typeof strings>, options: { code?: string; error?: string }): string {
  return layout(s, s.reset, options.code
    ? `${errorLine(options.error)}<form method="post" action="/reset"><input type="hidden" name="code" value="${escape(options.code)}"><label for="password">${escape(s.password)}</label>
<input id="password" name="password" type="password" required minlength="10" autocomplete="new-password"><small>${escape(s.passwordHint)}</small><button>${escape(s.resetNew)}</button></form>`
    : `<form method="post" action="/reset"><label for="email">${escape(s.email)}</label><input id="email" name="email" type="email" required autocomplete="username"><button>${escape(s.resetSend)}</button></form>`);
}
