import { Mascot } from "@/components/pixel/Mascot";
import { TutorialButton, TutorialCard } from "../components/TutorialVideo";
import { useConverterStore } from "../store/converterStore";

/**
 * Big statement + the «how it works» video first. Once a clip is loaded the
 * hero shrinks (the editor matters now) and the video moves behind a button.
 */
export function Hero() {
  const hasFile = useConverterStore((s) => Boolean(s.file));

  if (hasFile) {
    return (
      <div className="flex items-end justify-between gap-6 py-8 sm:py-10">
        <div className="min-w-0">
          <h1 className="display text-4xl sm:text-5xl">Haz ruido en el chat.</h1>
          <TutorialButton className="mt-4" />
        </div>
        <Mascot mood="singing" interactive size={104} className="hidden shrink-0 sm:inline-block" />
      </div>
    );
  }

  return (
    <div className="grid items-center gap-6 py-8 sm:py-12 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)] lg:gap-10 2xl:py-14 3xl:gap-14">
      <div className="min-w-0">
        <div className="mb-4 flex items-center gap-3">
          <p className="font-pixel inline-flex items-center gap-2 rounded-md bg-foreground px-2.5 py-1 text-[11px] text-background">
            INSERT CLIP <span className="pixel-blink">▶</span>
          </p>
          <Mascot mood="singing" size={56} className="shrink-0 lg:hidden" />
        </div>
        <h1 className="display text-5xl sm:text-7xl 2xl:text-8xl 3xl:text-[7.5rem]">Haz ruido en el chat.</h1>
        <p className="mt-4 max-w-xl text-pretty text-base text-muted-foreground sm:text-lg 3xl:max-w-2xl 3xl:text-xl">
          Convierte cualquier video, GIF o foto en un sticker de WhatsApp que suena al tocarlo. Tú eliges el momento;
          Estampido lo deja listo para enviar.
        </p>
        <p className="mt-5 hidden items-center gap-3 text-[14px] text-muted-foreground lg:flex">
          <Mascot mood="singing" interactive size={72} className="shrink-0" />
          ¿Primera vez? Mira el video y en 4 minutos sabes usarlo todo.
        </p>
      </div>
      <TutorialCard />
    </div>
  );
}
