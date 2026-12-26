export default {
  'app.name': 'Claude Terminal',
  'nav.chats': 'Conversaciones', 'nav.projects': 'Proyectos', 'nav.new': 'Nueva conversación',
  'common.back': 'Atrás', 'common.close': 'Cerrar', 'common.retry': 'Reintentar', 'common.copy': 'Copiar', 'common.copied': 'Copiado', 'common.search': 'Buscar', 'common.more': 'Más opciones',

  'pair.title': 'Vincule este teléfono a su ordenador',
  'pair.account': 'En su ordenador, abra Claude Terminal, luego Dispositivos y «Añadir un dispositivo». Escanee el código con la cámara de este teléfono o pegue el enlace aquí.',
  'pair.link': 'Enlace del teléfono', 'pair.go': 'Vincular este teléfono', 'pair.badLink': 'No es un enlace de teléfono. En su ordenador, use «Copiar el enlace del teléfono».',
  'pair.used': 'Este enlace ya se usó o ha caducado. Muestre uno nuevo en su ordenador.', 'pair.failed': 'No se pudo vincular. Inténtelo de nuevo en un momento.', 'pair.offline': 'Sin conexión a Internet.', 'pair.insecure': 'Abra esta página en https para vincular este teléfono.',
  'pair.pin': 'Código de 6 cifras', 'pair.lan': 'Escriba el código que muestra su ordenador, en Claude Terminal, Dispositivos, «Teléfono en la misma red Wi-Fi».', 'pair.badPin': 'El código no es correcto o ha caducado.', 'pair.enter': 'Conectar',
  'pair.linking': 'Vinculando',

  'link.connecting': 'Conectando con su ordenador', 'link.reconnecting': 'Reconectando',
  'link.away': '{name} está apagado o tiene Claude Terminal cerrado', 'link.use': 'Pasar a {name}',
  'link.awayAny': 'Ninguno de sus ordenadores está encendido', 'link.awayHint': 'Claude Terminal debe estar abierto en el ordenador. Esta página se reconecta sola.',
  'link.updateApp': 'Actualice Claude Terminal en su ordenador para usar esta página.', 'link.updatePage': 'Hay una versión más reciente de esta página. Vuelva a cargarla.', 'link.reload': 'Recargar',
  'link.removed': 'Este teléfono se quitó de la cuenta. Vincúlelo de nuevo.',

  'home.waiting': 'Le espera', 'home.working': 'Trabajando', 'home.recent': 'Recientes', 'home.unread': 'Sin leer',
  'home.empty': 'Ninguna conversación abierta', 'home.emptyHint': 'Inicie una en cualquiera de sus proyectos, o retome una antigua desde Proyectos.',
  'home.you': 'Usted: {text}', 'home.open': 'Abrir', 'home.readPlan': 'Leer el plan', 'home.showAll': 'Verlo todo para decidir', 'home.answer': 'Responder',

  'ask.command': 'Claude quiere ejecutar un comando', 'ask.edit': 'Claude quiere modificar un archivo', 'ask.write': 'Claude quiere escribir un archivo', 'ask.read': 'Claude quiere leer un archivo', 'ask.web': 'Claude quiere consultar una página', 'ask.tool': 'Claude quiere usar {tool}',
  'ask.question': 'Claude le hace una pregunta', 'ask.plan': 'Claude propone un plan', 'ask.action': 'Claude le necesita', 'ask.input': 'Claude espera su respuesta', 'ask.report': 'Un informe espera su decisión', 'ask.due': 'Ha llegado la fecha prevista', 'ask.error': 'La conversación se detuvo por un error',
  'ask.allow': 'Permitir', 'ask.deny': 'Rechazar', 'ask.always': 'Permitir siempre en esta conversación', 'ask.whyDeny': 'Diga a Claude por qué (opcional)', 'ask.denySend': 'Rechazar',
  'ask.other': 'Otra respuesta', 'ask.next': 'Siguiente', 'ask.previous': 'Anterior', 'ask.send': 'Enviar', 'ask.step': 'Pregunta {n} de {total}', 'ask.several': 'Puede elegir varias',
  'ask.approve': 'Aprobar el plan', 'ask.change': 'Pedir cambios', 'ask.whatChange': 'Qué debe cambiar Claude', 'ask.sendChange': 'Enviar',
  'ask.did': 'Hecho', 'ask.cannot': 'No puedo', 'ask.note': 'Una nota para Claude (opcional)',
  'ask.gone': 'Ya se resolvió en otro sitio',

  'chat.placeholder': 'Mensaje para Claude', 'chat.send': 'Enviar', 'chat.stop': 'Detener', 'chat.attach': 'Adjuntar', 'chat.photo': 'Foto o imagen', 'chat.pdf': 'Documento PDF', 'chat.file': 'Archivo del proyecto',
  'chat.empty': 'Diga a Claude qué quiere hacer.', 'chat.older': 'Mostrar mensajes anteriores', 'chat.latest': 'Últimos mensajes', 'chat.loading': 'Cargando la conversación',
  'chat.thinking': 'Claude está pensando', 'chat.writing': 'Claude está escribiendo', 'chat.working': 'Claude está trabajando', 'chat.interrupted': 'Interrumpido', 'chat.queued': 'Se leerá al acabar el turno actual',
  'chat.notSent': 'No enviado', 'chat.image': 'Imagen', 'chat.imageGone': 'Imagen no disponible. Toque para reintentar', 'chat.resumed': 'La conversación siguió a partir de un resumen de lo anterior', 'chat.summing': 'Claude resume la conversación para seguir en una nueva', 'chat.pdfs.one': '1 PDF', 'chat.pdfs.other': '{count} PDF', 'chat.fromSession': 'Mensaje de otra conversación', 'chat.compacted': 'Conversación resumida para hacer sitio', 'chat.error': 'Un error detuvo a Claude',
  'chat.closed': 'Esta conversación se cerró en el ordenador.', 'chat.close': 'Cerrar la conversación', 'chat.closeHint': 'Queda en las conversaciones anteriores del proyecto.', 'chat.cannotClose': 'Otras conversaciones le informan a esta: ciérrelas primero.', 'chat.changes': 'Cambios del proyecto',
  'chat.tooBig': 'El archivo pesa demasiado (8 MB como máximo).', 'chat.maxTurns': 'Límite de turnos alcanzado. Envíe un mensaje para continuar.',
  'chat.fileSearch': 'Nombre del archivo', 'chat.noFile': 'Ningún archivo encontrado',

  'tools.count.one': '1 acción', 'tools.count.other': '{count} acciones', 'tools.failed.one': '1 fallo', 'tools.failed.other': '{count} fallos',
  'tool.run': 'Ejecutar', 'tool.read': 'Leer', 'tool.edit': 'Modificar', 'tool.write': 'Escribir', 'tool.search': 'Buscar', 'tool.web': 'Consultar', 'tool.agent': 'Subagente', 'tool.todo': 'Lista de tareas', 'tool.plan': 'Plan', 'tool.question': 'Pregunta', 'tool.thought': 'Reflexión',
  'tool.output': 'Resultado', 'tool.noOutput': 'Ningún resultado mostrado', 'tool.whole': 'Mostrar todo', 'tool.cut': 'Inicio del resultado',

  'pick.title': 'Modelo y modo', 'pick.model': 'Modelo', 'pick.effort': 'Esfuerzo de reflexión', 'pick.mode': 'Permisos', 'pick.olderModels': 'Otros modelos', 'pick.default': 'Predeterminado', 'pick.premium': 'Límite de uso aparte',
  'effort.low': 'Bajo', 'effort.medium': 'Medio', 'effort.high': 'Alto', 'effort.xhigh': 'Muy alto', 'effort.max': 'Máximo',
  'mode.default': 'Preguntar', 'mode.default.hint': 'Claude pregunta antes de actuar', 'mode.acceptEdits': 'Aceptar cambios', 'mode.acceptEdits.hint': 'Los archivos sin preguntar, lo demás sí', 'mode.plan': 'Plan', 'mode.plan.hint': 'Claude propone un plan antes de tocar nada', 'mode.auto': 'Auto', 'mode.auto.hint': 'Claude decide solo lo que no tiene riesgo', 'mode.bypassPermissions': 'Todo permitido', 'mode.bypassPermissions.hint': 'Claude nunca pregunta',

  'new.title': 'Nueva conversación', 'new.project': 'Proyecto', 'new.pick': 'Elegir un proyecto', 'new.start': 'Iniciar',

  'projects.none': 'Ningún proyecto en este ordenador', 'projects.noMatch': 'Ningún proyecto con ese nombre', 'projects.open.one': '1 abierta', 'projects.open.other': '{count} abiertas', 'projects.on': 'en {host}',
  'project.chats': 'Conversaciones', 'project.changes': 'Cambios', 'project.openNow': 'Abiertas', 'project.past': 'Anteriores', 'project.noPast': 'Ninguna conversación anterior', 'project.untitled': 'Sin título', 'project.messages.one': '1 mensaje', 'project.messages.other': '{count} mensajes',

  'git.clean': 'Nada que guardar', 'git.cleanHint': 'Todo está en el último commit.', 'git.files.one': '1 archivo modificado', 'git.files.other': '{count} archivos modificados', 'git.all': 'Todo', 'git.noRepo': 'Esta carpeta no es un repositorio Git.', 'git.noGit': 'Git no está instalado en este ordenador.', 'git.disconnected': 'La máquina de este proyecto no está conectada.',
  'git.message': 'Mensaje del commit', 'git.propose': 'Proponer', 'git.commit.one': 'Guardar 1 archivo', 'git.commit.other': 'Guardar {count} archivos', 'git.commitNone': 'Elija archivos', 'git.committed': 'Commit creado', 'git.push': 'Enviar', 'git.pushed': 'Enviado', 'git.pull': 'Traer', 'git.pulled': 'Al día', 'git.publish': 'Publicar la rama', 'git.synced': 'Al día con el servidor', 'git.local': 'Sin servidor remoto', 'git.recent': 'Últimos commits',
  'git.binary': 'Archivo binario: no hay nada que comparar aquí.', 'git.folder': 'Carpeta nueva.', 'git.new': 'Archivo nuevo.', 'git.large': 'El archivo pesa demasiado para mostrarlo aquí.', 'git.noDiff': 'Ninguna línea cambiada.', 'git.cutDiff': 'Solo se muestra el principio.', 'git.more': 'y {count} más',
  'git.added': 'añadido', 'git.deleted': 'eliminado', 'git.renamed': 'renombrado', 'git.modified': 'modificado', 'git.untracked': 'nuevo',

  'settings.title': 'Ajustes', 'settings.computers': 'Sus ordenadores', 'settings.usage': 'Uso de Claude', 'settings.session': 'Sesión de 5 horas', 'settings.weekly': 'Semana', 'settings.resets': 'Se reinicia {when}',
  'settings.notify': 'Notificaciones', 'settings.notifyHint': 'Cuando Claude le espera o ha terminado, y usted no está ante el ordenador.', 'settings.notifyBlocked': 'Las notificaciones de esta página están bloqueadas en los ajustes del teléfono.', 'settings.notifyInstall': 'En iPhone, añada primero esta página a la pantalla de inicio: botón Compartir y «Añadir a pantalla de inicio».', 'settings.notifyLan': 'Solo con una cuenta: esta página va por su wifi.', 'settings.notifyFailed': 'No se pudieron activar las notificaciones.',
  'settings.theme': 'Apariencia', 'theme.auto': 'Como el teléfono', 'theme.dark': 'Oscuro', 'theme.light': 'Claro', 'settings.language': 'Idioma',
  'settings.leave': 'Desvincular este teléfono', 'settings.leaveHint': 'Para quitarlo también de la cuenta, use Dispositivos en su ordenador.', 'settings.leaveSure': 'Toque otra vez para desvincular',

  'notice.permission': 'Claude pide permiso', 'notice.question': 'Claude le hace una pregunta', 'notice.plan': 'Claude propone un plan', 'notice.action': 'Claude le necesita', 'notice.input': 'Claude espera su respuesta', 'notice.report': 'Un informe espera su decisión', 'notice.error': 'Detenido por un error', 'notice.due': 'Ha llegado la fecha prevista', 'notice.result': 'Claude ha terminado',
  'notice.waits': '{name} le espera',

  'time.now': 'ahora mismo', 'time.today': 'Hoy', 'time.yesterday': 'Ayer', 'time.week': 'Esta semana', 'time.older': 'Más antiguas',

  'error.offline': 'No se puede contactar con su ordenador.', 'error.timeout': 'Su ordenador no respondió.', 'error.no-tab': 'Esta conversación ya no está abierta.', 'error.no-project': 'Este proyecto ya no está en ese ordenador.', 'error.no-window': 'Claude Terminal no tiene ninguna ventana abierta en ese ordenador.', 'error.too-large': 'Pesa demasiado para enviarlo.', 'error.no-session': 'Esta conversación ya no existe.', 'error.no-file': 'Esos cambios ya no están.', 'error.unknown': 'Actualice Claude Terminal en su ordenador.', 'error.failed': 'No ha funcionado. Inténtelo de nuevo.',
};
