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
} as const;

export type ChannelTextKey = keyof typeof CHANNEL_TEXTS;

export const channelText = (key: ChannelTextKey, locale: string): string =>
  locale.startsWith("en") ? CHANNEL_TEXTS[key].en : CHANNEL_TEXTS[key].es;
