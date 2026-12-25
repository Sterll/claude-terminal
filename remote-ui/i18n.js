/**
 * Claude Terminal Remote — Lightweight i18n module
 * Supports FR/EN/ES/ID with auto-detection, persistence, and DOM integration.
 */

const SUPPORTED_LANGS = ['fr', 'en', 'es', 'id'];
const DEFAULT_LANG = 'en';

const TRANSLATIONS = {
  fr: {
    // Auth
    'pin.message': 'Entrez le code affiché dans\nParamètres \u2192 Télécommande',
    'pin.error': 'Code invalide ou expiré. Réessayez.',
    'pin.connFail': 'Connexion impossible. Le serveur est-il démarré ?',
    'account.scan': 'Sur votre PC, ouvrez Appareils, puis scannez le code\navec l’appareil photo du téléphone',
    'account.paste': 'Ou collez le lien ici',
    'account.badLink': 'Ce lien n’est plus valable. Affichez-en un nouveau sur votre PC.',
    'account.computerLink': 'Ce lien est fait pour un ordinateur. Scannez le code, ou copiez le lien du téléphone.',
    'account.offline': 'Serveur injoignable. Réessayez.',
    'account.needsHttps': 'Ce serveur doit utiliser https pour les téléphones.',
    'account.removed': 'Ce téléphone a été retiré du compte.',
    'account.plan': 'L’abonnement de ce compte n’est plus actif.',
    'account.noComputer': 'Aucun PC allumé. La connexion reprendra toute seule.',
    'account.computer': 'PC',

    // Navigation
    'nav.projects': 'Projets',
    'nav.chat': 'Chat',
    'nav.dashboard': 'Dashboard',
    'nav.control': 'Contrôle',
    'nav.tabs': 'Onglets',
    'nav.git': 'Git',

    // Sessions
    'session.new': 'Nouveau chat',
    'session.newHint': 'Écrivez un message pour commencer',
    'session.noChats': 'Aucun chat',
    'session.noChatsHint': 'Cliquez le bouton ci-dessous pour commencer',
    'session.pastDivider': 'Sessions précédentes',
    'session.showMore': 'Voir {count} de plus\u2026',

    // Status
    'status.reconnecting': 'Reconnexion\u2026',
    'status.connected': 'Connecté',
    'status.disconnected': 'Déconnecté',
    'status.thinking': 'Réflexion\u2026',
    'status.noOutput': '(aucune sortie)',
    'status.active': 'Actif',
    'status.idle': 'Inactif',
    'status.error': 'Erreur',
    'status.permission': 'Permission',
    'status.claudeWorking': 'Claude travaille\u2026',
    'status.done': 'Terminé',
    'status.claudeFinished': 'Claude a terminé',
    'status.claudeError': 'Erreur Claude',
    'status.permRequired': 'Permission requise',
    'status.permPrefix': 'Permission :',


    // Projects
    'project.noProjects': 'Aucun projet.',
    'project.noProjectsDash': 'Aucun projet',

    // Dashboard
    'dashboard.timeToday': 'Temps aujourd\'hui',
    'dashboard.activeProject': 'Projet actif',
    'dashboard.sessions': 'Sessions',
    'dashboard.projectsSection': 'Projets',

    // Git
    'git.loading': 'Chargement\u2026',
    'git.notRepo': 'Pas un dépôt Git',
    'git.upToDate': 'À jour',
    'git.changes': 'Changements',
    'git.clean': 'Working tree propre',
    'git.recentCommits': 'Commits récents',
    'git.pull': 'Pull',
    'git.push': 'Push',

    // Mentions
    'mention.file': 'Joindre un fichier',
    'mention.git': 'Changements git',
    'mention.terminal': 'Sortie du terminal',
    'mention.errors': 'Erreurs du terminal',
    'mention.todos': 'TODO/FIXME du projet',

    // Slash commands
    'slash.compact': 'Compacter l\'historique',
    'slash.clear': 'Effacer la conversation',
    'slash.help': 'Aide',

    // Chat
    'chat.imageAttached': '(image jointe)',
    'chat.noFiles': 'Aucun fichier trouvé',
    'chat.notSentOffline': 'Non envoyé — vous étiez hors ligne.',
    'chat.notSentReconnecting': 'Non envoyé — reconnexion. Réessayez une fois connecté.',

    // Permissions
    'perm.resolved': 'Traitée',
    'perm.expired': 'Expirée',
    'perm.allowed': 'Autorisée',
    'perm.denied': 'Refusée',

    // Misc
    'misc.allow': 'Autoriser',
    'misc.deny': 'Refuser',
    'misc.retry': 'Réessayer',
    'misc.loading': 'Chargement\u2026',
    'misc.disconnectedAdmin': 'Déconnecté par l\'administrateur',
    'misc.tooManyMobile': 'Trop de mobiles connectés',
    'misc.desktopOffline': 'PC hors ligne',
    'misc.justNow': 'à l\'instant',
    'misc.camera': 'Caméra',
    'misc.gallery': 'Galerie',
    'misc.model': 'Modèle',
    'misc.moreModels': 'Plus de modèles',
    'misc.thinking': 'Réflexion',
    'misc.noDetails': 'Aucun détail disponible',

    // SDK + turn errors surfaced in the transcript
    'err.rateLimit': 'Limite d’usage atteinte. Patientez un instant.',
    'err.billing': 'Erreur de facturation.',
    'err.auth': 'Échec de l’authentification.',
    'err.maxOutputTokens': 'Limite de jetons de sortie atteinte.',
    'err.server': 'Erreur serveur.',
    'err.maxTurns': 'Nombre maximum de tours atteint.',
    'err.maxBudget': 'Limite de budget atteinte.',
    'err.duringExecution': 'Erreur pendant l’exécution.',
    'err.unknown': 'Erreur inconnue.',
    'misc.project': 'Projet',
    'misc.install': 'Installer',
    'session.messageCount': '{count} messages',

    // Accessible names for the icon-only controls
    'a11y.close': 'Fermer',
    'a11y.submit': 'Valider',
    'a11y.back': 'Retour',
    'a11y.gitPull': 'Git pull',
    'a11y.gitPush': 'Git push',
    'a11y.scrollBottom': 'Aller en bas',
    'a11y.moreOptions': 'Plus d’options',
    'a11y.removeImage': 'Retirer l’image',
    'a11y.send': 'Envoyer',
    'a11y.interrupt': 'Interrompre',
    'a11y.newChat': 'Nouveau chat',
    'a11y.sessionPicker': 'Conversation',
    'a11y.transcript': 'Conversation',

    // PWA
    'pwa.addHome': 'Ajouter à l\'écran d\'accueil',
    'pwa.install': 'Installer',

    // Control
    'control.noSessions': 'Aucune session active',
    'control.title': 'Mission Control',
  },

  en: {
    'pin.message': 'Enter the 6-digit PIN shown in\nSettings \u2192 Remote Control',
    'pin.error': 'Invalid or expired PIN. Try again.',
    'pin.connFail': 'Connection failed. Is the server running?',
    'account.scan': 'On your computer, open Devices, then scan the code\nwith your phone’s camera',
    'account.paste': 'Or paste the link here',
    'account.badLink': 'This link no longer works. Show a new one on your computer.',
    'account.computerLink': 'This link is for a computer. Scan the code, or copy the phone link.',
    'account.offline': 'The server cannot be reached. Try again.',
    'account.needsHttps': 'This server must use https for phones.',
    'account.removed': 'This phone was removed from the account.',
    'account.plan': 'The subscription of this account is not active.',
    'account.noComputer': 'No computer is on. This will reconnect by itself.',
    'account.computer': 'Computer',

    'nav.projects': 'Projects',
    'nav.chat': 'Chat',
    'nav.dashboard': 'Dashboard',
    'nav.control': 'Control',
    'nav.tabs': 'Tabs',
    'nav.git': 'Git',

    'session.new': 'New chat',
    'session.newHint': 'Type a message to get started',
    'session.noChats': 'No chats yet',
    'session.noChatsHint': 'Tap the button below to get started',
    'session.pastDivider': 'Past sessions',
    'session.showMore': 'Show {count} more\u2026',

    'status.reconnecting': 'Reconnecting\u2026',
    'status.connected': 'Connected',
    'status.disconnected': 'Disconnected',
    'status.thinking': 'Thinking\u2026',
    'status.noOutput': '(no output)',
    'status.active': 'Active',
    'status.idle': 'Idle',
    'status.error': 'Error',
    'status.permission': 'Permission',
    'status.claudeWorking': 'Claude is working\u2026',
    'status.done': 'Done',
    'status.claudeFinished': 'Claude finished',
    'status.claudeError': 'Claude error',
    'status.permRequired': 'Permission required',
    'status.permPrefix': 'Permission:',


    'project.noProjects': 'No projects yet.',
    'project.noProjectsDash': 'No projects yet',

    'dashboard.timeToday': 'Time today',
    'dashboard.activeProject': 'Active project',
    'dashboard.sessions': 'Sessions',
    'dashboard.projectsSection': 'Projects',

    'git.loading': 'Loading\u2026',
    'git.notRepo': 'Not a Git repository',
    'git.upToDate': 'Up to date',
    'git.changes': 'Changes',
    'git.clean': 'Working tree clean',
    'git.recentCommits': 'Recent commits',
    'git.pull': 'Pull',
    'git.push': 'Push',

    'mention.file': 'Attach a file',
    'mention.git': 'Git changes',
    'mention.terminal': 'Terminal output',
    'mention.errors': 'Terminal errors',
    'mention.todos': 'Project TODO/FIXME',

    'slash.compact': 'Compact conversation',
    'slash.clear': 'Clear conversation',
    'slash.help': 'Show help',

    'chat.imageAttached': '(image attached)',
    'chat.noFiles': 'No files found',
    'chat.notSentOffline': 'Not sent — you were offline.',
    'chat.notSentReconnecting': 'Not sent — reconnecting. Tap again once connected.',

    'perm.resolved': 'Resolved',
    'perm.expired': 'Expired',
    'perm.allowed': 'Allowed',
    'perm.denied': 'Denied',

    'misc.allow': 'Allow',
    'misc.deny': 'Deny',
    'misc.retry': 'Retry',
    'misc.loading': 'Loading\u2026',
    'misc.disconnectedAdmin': 'Disconnected by administrator',
    'misc.tooManyMobile': 'Too many mobile connections',
    'misc.desktopOffline': 'Desktop offline',
    'misc.justNow': 'just now',
    'misc.camera': 'Camera',
    'misc.gallery': 'Gallery',
    'misc.model': 'Model',
    'misc.moreModels': 'More models',
    'misc.thinking': 'Thinking',
    'misc.noDetails': 'No details available',

    // SDK + turn errors surfaced in the transcript
    'err.rateLimit': 'Rate limit reached. Please wait.',
    'err.billing': 'Billing error.',
    'err.auth': 'Authentication failed.',
    'err.maxOutputTokens': 'Max output tokens reached.',
    'err.server': 'Server error.',
    'err.maxTurns': 'Max turns reached.',
    'err.maxBudget': 'Budget limit reached.',
    'err.duringExecution': 'Error during execution.',
    'err.unknown': 'Unknown error.',
    'misc.project': 'Project',
    'misc.install': 'Install',
    'session.messageCount': '{count} messages',

    // Accessible names for the icon-only controls
    'a11y.close': 'Close',
    'a11y.submit': 'Submit',
    'a11y.back': 'Back',
    'a11y.gitPull': 'Git pull',
    'a11y.gitPush': 'Git push',
    'a11y.scrollBottom': 'Scroll to bottom',
    'a11y.moreOptions': 'More options',
    'a11y.removeImage': 'Remove image',
    'a11y.send': 'Send',
    'a11y.interrupt': 'Interrupt',
    'a11y.newChat': 'New chat',
    'a11y.sessionPicker': 'Conversation',
    'a11y.transcript': 'Conversation',

    'pwa.addHome': 'Add to your home screen',
    'pwa.install': 'Install',

    'control.noSessions': 'No active sessions',
    'control.title': 'Mission Control',
  },

  es: {
    'pin.message': 'Ingrese el PIN de 6 d\u00edgitos que aparece en\nAjustes \u2192 Control Remoto',
    'pin.error': 'PIN inv\u00e1lido o expirado. Intente de nuevo.',
    'pin.connFail': 'Conexi\u00f3n fallida. \u00bfEst\u00e1 el servidor iniciado?',
    'account.scan': 'En su PC, abra Dispositivos y escanee el código\ncon la cámara del teléfono',
    'account.paste': 'O pegue el enlace aquí',
    'account.badLink': 'Este enlace ya no es válido. Muestre uno nuevo en su PC.',
    'account.computerLink': 'Este enlace es para un ordenador. Escanee el código o copie el enlace del teléfono.',
    'account.offline': 'No se puede contactar con el servidor. Inténtelo de nuevo.',
    'account.needsHttps': 'Este servidor debe usar https para los teléfonos.',
    'account.removed': 'Este teléfono se quitó de la cuenta.',
    'account.plan': 'La suscripción de esta cuenta no está activa.',
    'account.noComputer': 'No hay ningún PC encendido. Se reconectará solo.',
    'account.computer': 'PC',

    'nav.projects': 'Proyectos',
    'nav.chat': 'Chat',
    'nav.dashboard': 'Dashboard',
    'nav.control': 'Control',
    'nav.tabs': 'Pesta\u00f1as',
    'nav.git': 'Git',

    'session.new': 'Nuevo chat',
    'session.newHint': 'Escribe un mensaje para comenzar',
    'session.noChats': 'Sin chats a\u00fan',
    'session.noChatsHint': 'Toca el bot\u00f3n de abajo para comenzar',
    'session.pastDivider': 'Sesiones anteriores',
    'session.showMore': 'Ver {count} m\u00e1s\u2026',

    'status.reconnecting': 'Reconectando\u2026',
    'status.connected': 'Conectado',
    'status.disconnected': 'Desconectado',
    'status.thinking': 'Pensando\u2026',
    'status.noOutput': '(sin salida)',
    'status.active': 'Activo',
    'status.idle': 'Inactivo',
    'status.error': 'Error',
    'status.permission': 'Permiso',
    'status.claudeWorking': 'Claude est\u00e1 trabajando\u2026',
    'status.done': 'Terminado',
    'status.claudeFinished': 'Claude termin\u00f3',
    'status.claudeError': 'Error de Claude',
    'status.permRequired': 'Permiso requerido',
    'status.permPrefix': 'Permiso:',


    'project.noProjects': 'Sin proyectos a\u00fan.',
    'project.noProjectsDash': 'Sin proyectos a\u00fan',

    'dashboard.timeToday': 'Tiempo hoy',
    'dashboard.activeProject': 'Proyecto activo',
    'dashboard.sessions': 'Sesiones',
    'dashboard.projectsSection': 'Proyectos',

    'git.loading': 'Cargando\u2026',
    'git.notRepo': 'No es un repositorio Git',
    'git.upToDate': 'Al d\u00eda',
    'git.changes': 'Cambios',
    'git.clean': 'Working tree limpio',
    'git.recentCommits': 'Commits recientes',
    'git.pull': 'Pull',
    'git.push': 'Push',

    'mention.file': 'Adjuntar un archivo',
    'mention.git': 'Cambios git',
    'mention.terminal': 'Salida del terminal',
    'mention.errors': 'Errores del terminal',
    'mention.todos': 'TODO/FIXME del proyecto',

    'slash.compact': 'Compactar conversaci\u00f3n',
    'slash.clear': 'Borrar conversaci\u00f3n',
    'slash.help': 'Ayuda',

    'chat.imageAttached': '(imagen adjunta)',
    'chat.noFiles': 'Ning\u00fan archivo encontrado',
    'chat.notSentOffline': 'No enviado \u2014 estabas sin conexi\u00f3n.',
    'chat.notSentReconnecting': 'No enviado \u2014 reconectando. Int\u00e9ntalo de nuevo al conectar.',

    'perm.resolved': 'Resuelta',
    'perm.expired': 'Expirada',
    'perm.allowed': 'Permitida',
    'perm.denied': 'Rechazada',

    'misc.allow': 'Permitir',
    'misc.deny': 'Rechazar',
    'misc.retry': 'Reintentar',
    'misc.loading': 'Cargando\u2026',
    'misc.disconnectedAdmin': 'Desconectado por el administrador',
    'misc.tooManyMobile': 'Demasiados m\u00f3viles conectados',
    'misc.desktopOffline': 'PC sin conexi\u00f3n',
    'misc.justNow': 'ahora mismo',
    'misc.camera': 'C\u00e1mara',
    'misc.gallery': 'Galer\u00eda',
    'misc.model': 'Modelo',
    'misc.moreModels': 'Más modelos',
    'misc.thinking': 'Pensamiento',
    'misc.noDetails': 'Sin detalles disponibles',

    // SDK + turn errors surfaced in the transcript
    'err.rateLimit': 'Límite de uso alcanzado. Espera un momento.',
    'err.billing': 'Error de facturación.',
    'err.auth': 'Fallo de autenticación.',
    'err.maxOutputTokens': 'Límite de tokens de salida alcanzado.',
    'err.server': 'Error del servidor.',
    'err.maxTurns': 'Número máximo de turnos alcanzado.',
    'err.maxBudget': 'Límite de presupuesto alcanzado.',
    'err.duringExecution': 'Error durante la ejecución.',
    'err.unknown': 'Error desconocido.',
    'misc.project': 'Proyecto',
    'misc.install': 'Instalar',
    'session.messageCount': '{count} mensajes',

    // Accessible names for the icon-only controls
    'a11y.close': 'Cerrar',
    'a11y.submit': 'Enviar',
    'a11y.back': 'Atrás',
    'a11y.gitPull': 'Git pull',
    'a11y.gitPush': 'Git push',
    'a11y.scrollBottom': 'Ir abajo',
    'a11y.moreOptions': 'Más opciones',
    'a11y.removeImage': 'Quitar imagen',
    'a11y.send': 'Enviar',
    'a11y.interrupt': 'Interrumpir',
    'a11y.newChat': 'Nuevo chat',
    'a11y.sessionPicker': 'Conversación',
    'a11y.transcript': 'Conversación',

    'pwa.addHome': 'A\u00f1adir a la pantalla de inicio',
    'pwa.install': 'Instalar',

    'control.noSessions': 'Sin sesiones activas',
    'control.title': 'Mission Control',
  },

  id: {
    'pin.message': 'Masukkan PIN 6 digit yang ditampilkan di\nPengaturan → Kendali Jarak Jauh',
    'pin.error': 'PIN tidak valid atau kedaluwarsa. Coba lagi.',
    'pin.connFail': 'Koneksi gagal. Apakah server sudah dijalankan?',
    'account.scan': 'Di PC Anda, buka Perangkat, lalu pindai kode\ndengan kamera ponsel',
    'account.paste': 'Atau tempel tautan di sini',
    'account.badLink': 'Tautan ini tidak berlaku lagi. Tampilkan yang baru di PC Anda.',
    'account.computerLink': 'Tautan ini untuk komputer. Pindai kodenya, atau salin tautan ponsel.',
    'account.offline': 'Server tidak dapat dihubungi. Coba lagi.',
    'account.needsHttps': 'Server ini harus memakai https untuk ponsel.',
    'account.removed': 'Ponsel ini telah dihapus dari akun.',
    'account.plan': 'Langganan akun ini tidak aktif.',
    'account.noComputer': 'Tidak ada PC yang menyala. Akan tersambung kembali sendiri.',
    'account.computer': 'PC',

    'nav.projects': 'Proyek',
    'nav.chat': 'Chat',
    'nav.dashboard': 'Dasbor',
    'nav.control': 'Kendali',
    'nav.tabs': 'Tab',
    'nav.git': 'Git',

    'session.new': 'Chat baru',
    'session.newHint': 'Ketik pesan untuk memulai',
    'session.noChats': 'Belum ada chat',
    'session.noChatsHint': 'Ketuk tombol di bawah untuk memulai',
    'session.pastDivider': 'Sesi sebelumnya',
    'session.showMore': 'Tampilkan {count} lagi…',

    'status.reconnecting': 'Menghubungkan ulang…',
    'status.connected': 'Terhubung',
    'status.disconnected': 'Terputus',
    'status.thinking': 'Berpikir…',
    'status.noOutput': '(tidak ada keluaran)',
    'status.active': 'Aktif',
    'status.idle': 'Menganggur',
    'status.error': 'Kesalahan',
    'status.permission': 'Izin',
    'status.claudeWorking': 'Claude sedang bekerja…',
    'status.done': 'Selesai',
    'status.claudeFinished': 'Claude selesai',
    'status.claudeError': 'Kesalahan Claude',
    'status.permRequired': 'Izin diperlukan',
    'status.permPrefix': 'Izin:',


    'project.noProjects': 'Belum ada proyek.',
    'project.noProjectsDash': 'Belum ada proyek',

    'dashboard.timeToday': 'Waktu hari ini',
    'dashboard.activeProject': 'Proyek aktif',
    'dashboard.sessions': 'Sesi',
    'dashboard.projectsSection': 'Proyek',

    'git.loading': 'Memuat…',
    'git.notRepo': 'Bukan repositori Git',
    'git.upToDate': 'Terkini',
    'git.changes': 'Perubahan',
    'git.clean': 'Working tree bersih',
    'git.recentCommits': 'Commit terbaru',
    'git.pull': 'Pull',
    'git.push': 'Push',

    'mention.file': 'Lampirkan file',
    'mention.git': 'Perubahan git',
    'mention.terminal': 'Keluaran terminal',
    'mention.errors': 'Kesalahan terminal',
    'mention.todos': 'TODO/FIXME proyek',

    'slash.compact': 'Ringkas percakapan',
    'slash.clear': 'Bersihkan percakapan',
    'slash.help': 'Tampilkan bantuan',

    'chat.imageAttached': '(gambar dilampirkan)',
    'chat.noFiles': 'Tidak ada file ditemukan',
    'chat.notSentOffline': 'Tidak terkirim — Anda sedang luring.',
    'chat.notSentReconnecting': 'Tidak terkirim — menghubungkan ulang. Ketuk lagi setelah terhubung.',

    'perm.resolved': 'Diselesaikan',
    'perm.expired': 'Kedaluwarsa',
    'perm.allowed': 'Diizinkan',
    'perm.denied': 'Ditolak',

    'misc.allow': 'Izinkan',
    'misc.deny': 'Tolak',
    'misc.retry': 'Coba lagi',
    'misc.loading': 'Memuat…',
    'misc.disconnectedAdmin': 'Diputuskan oleh administrator',
    'misc.tooManyMobile': 'Terlalu banyak koneksi ponsel',
    'misc.desktopOffline': 'PC luring',
    'misc.justNow': 'baru saja',
    'misc.camera': 'Kamera',
    'misc.gallery': 'Galeri',
    'misc.model': 'Model',
    'misc.moreModels': 'More models',
    'misc.thinking': 'Pemikiran',
    'misc.noDetails': 'Tidak ada detail tersedia',

    // SDK + turn errors surfaced in the transcript
    'err.rateLimit': 'Batas penggunaan tercapai. Mohon tunggu.',
    'err.billing': 'Kesalahan penagihan.',
    'err.auth': 'Autentikasi gagal.',
    'err.maxOutputTokens': 'Batas token keluaran tercapai.',
    'err.server': 'Kesalahan server.',
    'err.maxTurns': 'Batas giliran tercapai.',
    'err.maxBudget': 'Batas anggaran tercapai.',
    'err.duringExecution': 'Kesalahan saat eksekusi.',
    'err.unknown': 'Kesalahan tidak diketahui.',
    'misc.project': 'Proyek',
    'misc.install': 'Pasang',
    'session.messageCount': '{count} pesan',

    // Accessible names for the icon-only controls
    'a11y.close': 'Tutup',
    'a11y.submit': 'Kirim',
    'a11y.back': 'Kembali',
    'a11y.gitPull': 'Git pull',
    'a11y.gitPush': 'Git push',
    'a11y.scrollBottom': 'Ke bawah',
    'a11y.moreOptions': 'Opsi lainnya',
    'a11y.removeImage': 'Hapus gambar',
    'a11y.send': 'Kirim',
    'a11y.interrupt': 'Hentikan',
    'a11y.newChat': 'Obrolan baru',
    'a11y.sessionPicker': 'Percakapan',
    'a11y.transcript': 'Percakapan',

    'pwa.addHome': 'Tambahkan ke layar utama',
    'pwa.install': 'Pasang',

    'control.noSessions': 'Tidak ada sesi aktif',
    'control.title': 'Mission Control',
  },
};

// ─── State ───────────────────────────────────────────────────────────────────

let _currentLang = DEFAULT_LANG;

/**
 * Resolve a BCP 47 tag against SUPPORTED_LANGS, regional form first.
 * Kept in sync with matchSupportedLanguage() in src/renderer/i18n/index.js:
 * a locale like zh-CN must match exactly instead of collapsing onto 'zh'.
 */
function _matchLang(tag) {
  if (!tag) return null;
  const [rawPrimary, rawRegion] = String(tag).split('-');
  const primary = (rawPrimary || '').toLowerCase();
  if (!primary) return null;
  const candidates = rawRegion ? [primary + '-' + rawRegion.toUpperCase(), primary] : [primary];
  for (const candidate of candidates) {
    const match = SUPPORTED_LANGS.find(code => code.toLowerCase() === candidate.toLowerCase());
    if (match) return match;
  }
  return null;
}

function _detectLang() {
  try {
    const saved = _matchLang(localStorage.getItem('ct-remote-lang'));
    if (saved) return saved;
  } catch (_) {}
  try {
    const detected = _matchLang(navigator.language);
    if (detected) return detected;
  } catch (_) {}
  return DEFAULT_LANG;
}

_currentLang = _detectLang();

// ─── Public API ──────────────────────────────────────────────────────────────

function t(key, params) {
  const val = TRANSLATIONS[_currentLang]?.[key] || TRANSLATIONS[DEFAULT_LANG]?.[key] || key;
  if (!params) return val;
  return val.replace(/\{(\w+)\}/g, (_, k) => (params[k] !== undefined ? params[k] : `{${k}}`));
}

function setLang(code) {
  if (!SUPPORTED_LANGS.includes(code)) return;
  _currentLang = code;
  try { localStorage.setItem('ct-remote-lang', code); } catch (_) {}
  applyDOM();
}

function getLang() {
  return _currentLang;
}

function applyDOM() {
  document.querySelectorAll('[data-i18n]').forEach(el => {
    const key = el.getAttribute('data-i18n');
    if (key) el.textContent = t(key);
  });
  document.querySelectorAll('[data-i18n-placeholder]').forEach(el => {
    const key = el.getAttribute('data-i18n-placeholder');
    if (key) el.placeholder = t(key);
  });
  document.querySelectorAll('[data-i18n-aria]').forEach(el => {
    const key = el.getAttribute('data-i18n-aria');
    if (key) el.setAttribute('aria-label', t(key));
  });
  document.querySelectorAll('[data-i18n-html]').forEach(el => {
    const key = el.getAttribute('data-i18n-html');
    if (key) el.innerHTML = t(key);
  });
}

// ─── Export as global ────────────────────────────────────────────────────────

window.i18n = { t, setLang, getLang, applyDOM, SUPPORTED_LANGS };
