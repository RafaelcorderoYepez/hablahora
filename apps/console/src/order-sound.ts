import { useCallback, useEffect, useState } from "react";

// Aviso sonoro de un pedido nuevo: un pitido corto generado con WebAudio (sin archivos ni librerías).
// La preferencia es de cada usuario en este navegador; apagada por defecto.

const key = (userId: string) => `hablahora.orders.sound.${userId}`;

export function readSoundPref(userId: string): boolean {
  try {
    return localStorage.getItem(key(userId)) === "1";
  } catch {
    return false;
  }
}

function writeSoundPref(userId: string, on: boolean): void {
  try {
    if (on) localStorage.setItem(key(userId), "1");
    else localStorage.removeItem(key(userId));
  } catch {
    // sin almacenamiento: vale durante la sesión
  }
}

let ctx: AudioContext | null = null;

function audio(): AudioContext | null {
  try {
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return null;
    ctx ??= new Ctx();
    return ctx;
  } catch {
    return null;
  }
}

/**
 * Crea y despierta el contexto de audio. Hay que llamarlo desde un gesto del usuario (al encender el
 * sonido): los navegadores no dejan sonar a una página que no ha recibido un clic o un toque.
 */
export function primeAudio(): void {
  void audio()?.resume?.();
}

/** El pitido: dos tonos breves. Nunca lanza (sin audio, simplemente no suena). */
export function beep(): void {
  try {
    const c = audio();
    if (!c) return;
    void c.resume?.();
    const now = c.currentTime;
    [880, 1175].forEach((freq, i) => {
      const osc = c.createOscillator();
      const gain = c.createGain();
      osc.type = "sine";
      osc.frequency.value = freq;
      gain.gain.value = 0.15;
      osc.connect(gain);
      gain.connect(c.destination);
      osc.start(now + i * 0.18);
      osc.stop(now + i * 0.18 + 0.14);
    });
  } catch {
    // sin audio
  }
}

/** La preferencia de sonido del usuario (apagada por defecto) y cómo cambiarla. */
export function useSoundPref(userId: string): [boolean, (on: boolean) => void] {
  const [on, setOn] = useState(() => readSoundPref(userId));
  // el usuario llega después de la primera lectura (/api/me): se vuelve a leer cuando cambia
  useEffect(() => setOn(readSoundPref(userId)), [userId]);
  const change = useCallback(
    (next: boolean) => {
      if (next) primeAudio();
      writeSoundPref(userId, next);
      setOn(next);
    },
    [userId],
  );
  return [on, change];
}
