// Textos fijos de los canales (no pasan por el modelo). Todo texto va en español y en inglés.
export const CHANNEL_TEXTS = {
  unsupported: {
    es: "Por ahora solo puedo leer mensajes de texto. ¿Me lo escribes, por favor?",
    en: "For now I can only read text messages. Could you type it for me, please?",
  },
  unavailable: {
    es: "Este chat no está disponible por ahora. Por favor, contacta al negocio por otro medio.",
    en: "This chat is not available right now. Please contact the business another way.",
  },
  limit: {
    es: "En este momento no podemos atender más conversaciones nuevas. Por favor, contacta al negocio por otro medio.",
    en: "We can't take any more new conversations right now. Please contact the business another way.",
  },
  rate: {
    es: "Me estás escribiendo muy rápido y no alcanzo a responder todo. Espera unos minutos y sigo contigo.",
    en: "You're writing faster than I can answer. Please wait a few minutes and I'll pick this up with you.",
  },
  // el modelo o la API fallaron al contestar: sin detalles del error, una vez por cliente cada 30 min
  agentError: {
    es: "Tuvimos un problema para responderte ahora. Intenta de nuevo en unos minutos; si es urgente, el equipo te contactará.",
    en: "We had a problem replying just now. Please try again in a few minutes; if it's urgent, the team will get in touch.",
  },
  // "BAJA" / "STOP" y "ALTA" / "START" por WhatsApp (avisos por plantilla); no pasan por el modelo
  optout: {
    es: 'Listo, no te enviaremos más avisos por WhatsApp. Si cambias de idea, escríbenos "ALTA".',
    en: 'Done, we won\'t send you any more WhatsApp notices. If you change your mind, write "START".',
  },
  optin: {
    es: 'Listo, volverás a recibir avisos por WhatsApp. Si quieres dejar de recibirlos, escríbenos "BAJA".',
    en: 'Done, you\'ll receive WhatsApp notices again. To stop them, write "STOP".',
  },
} as const;

export type ChannelTextKey = keyof typeof CHANNEL_TEXTS;

export const channelText = (key: ChannelTextKey, locale: string): string =>
  locale.startsWith("en") ? CHANNEL_TEXTS[key].en : CHANNEL_TEXTS[key].es;
