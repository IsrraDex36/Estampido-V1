import { useRef, useState } from "react";
import { PlayIcon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

/** The «how it works» walkthrough (made in master-recursos-dev/estampido-tutorial). */
const TUTORIAL = { src: "/tutorial/como-funciona.mp4", poster: "/tutorial/poster.jpg", length: "3:40" } as const;

/** 16:9 player: poster + big play button; nothing downloads until it's pressed. */
function Player({ autoPlay = false, className }: { autoPlay?: boolean; className?: string }) {
  const video = useRef<HTMLVideoElement>(null);
  const [started, setStarted] = useState(autoPlay);
  return (
    <div className={cn("relative aspect-video overflow-hidden rounded-[calc(var(--radius)*1.1)] bg-black", className)}>
      {/* biome-ignore lint/a11y/useMediaCaption: the narration is burned in as on-screen captions */}
      <video
        ref={video}
        src={TUTORIAL.src}
        poster={TUTORIAL.poster}
        preload={started ? "auto" : "none"}
        controls={started}
        autoPlay={autoPlay}
        playsInline
        onPlay={() => setStarted(true)}
        className="size-full object-contain"
      />
      {!started && (
        <button
          type="button"
          onClick={() => {
            setStarted(true);
            void video.current?.play().catch(() => {});
          }}
          aria-label={`Ver el video: cómo funciona Estampido (${TUTORIAL.length})`}
          className="group absolute inset-0 flex items-end justify-center bg-gradient-to-t from-black/55 via-transparent to-transparent p-4 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset sm:p-6"
        >
          <span className="inline-flex items-center gap-2.5 rounded-full bg-white py-2 pr-4 pl-2 text-[14px] font-semibold text-black shadow-lg transition-transform group-hover:scale-[1.03] motion-reduce:group-hover:scale-100 sm:text-[15px]">
            <span className="grid size-8 place-items-center rounded-full bg-black text-white sm:size-9">
              <PlayIcon weight="fill" className="ml-0.5 size-4" />
            </span>
            Ver cómo funciona
            <span className="font-normal text-black/60 tabular-nums">{TUTORIAL.length}</span>
          </span>
        </button>
      )}
    </div>
  );
}

/** First visit (nothing loaded yet): the video in a card, right at the top of «Crear». */
export function TutorialCard({ className }: { className?: string }) {
  return (
    <figure className={cn("surface min-w-0 p-2 sm:p-2.5", className)}>
      <Player />
      <figcaption className="flex items-center justify-between gap-3 px-2 pt-2.5 pb-1">
        <span className="min-w-0">
          <span className="block truncate text-[15px] font-semibold tracking-tight">Cómo funciona Estampido</span>
          <span className="block truncate text-[13px] text-muted-foreground">Paso a paso, de tu clip a tu WhatsApp</span>
        </span>
        <span className="font-pixel shrink-0 text-[11px] text-muted-foreground">TUTORIAL</span>
      </figcaption>
    </figure>
  );
}

/** While editing: a small button that opens the same video in a dialog. */
export function TutorialButton({ className }: { className?: string }) {
  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button variant="secondary" size="sm" className={cn("rounded-full", className)}>
          <PlayIcon data-icon="inline-start" weight="fill" />
          Cómo funciona · {TUTORIAL.length}
        </Button>
      </DialogTrigger>
      <DialogContent className="max-w-4xl p-3 sm:p-4">
        <DialogHeader className="px-1">
          <DialogTitle>Cómo funciona Estampido</DialogTitle>
          <DialogDescription>Paso a paso, de tu clip a tu WhatsApp.</DialogDescription>
        </DialogHeader>
        <Player autoPlay />
      </DialogContent>
    </Dialog>
  );
}
