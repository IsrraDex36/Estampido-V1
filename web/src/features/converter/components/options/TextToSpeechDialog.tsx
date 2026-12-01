import { TTS_LIMITS, type TtsVoice } from "@contract";
import { useQuery } from "@tanstack/react-query";
import { type ReactElement, useEffect, useId, useRef, useState } from "react";
import { CheckIcon, Loader2Icon, PauseIcon, PlayIcon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { usePreview } from "@/features/community/store/previewStore";
import { notify } from "@/lib/notify";
import { cn } from "@/lib/utils";
import { synthesize, ttsVoicesQuery } from "../../api/tts";
import { useConverterStore } from "../../store/converterStore";

const VOICE_KEY = "sva-tts-voice";
const readVoice = () => {
  try {
    return localStorage.getItem(VOICE_KEY);
  } catch {
    return null;
  }
};
const saveVoice = (id: string) => {
  try {
    localStorage.setItem(VOICE_KEY, id);
  } catch {
    // private mode: just not remembered
  }
};

/** Same cleanup the server does: what you hear is what you typed, on one line. */
const clean = (s: string) => s.replace(/\s+/g, " ").trim();

/** «Escribir»: type a phrase, pick a voice, listen, use it as the sticker's sound. */
export function TextToSpeechDialog({ trigger, disabled }: { trigger: ReactElement; disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  const stop = usePreview((s) => s.stop);
  return (
    <Dialog
      open={open}
      onOpenChange={(v) => {
        setOpen(v);
        if (!v) stop();
      }}
    >
      <DialogTrigger asChild disabled={disabled}>
        {trigger}
      </DialogTrigger>
      <DialogContent className="max-w-md">{open && <Body onUsed={() => setOpen(false)} />}</DialogContent>
    </Dialog>
  );
}

function Body({ onUsed }: { onUsed: () => void }) {
  const voices = useQuery(ttsVoicesQuery).data?.voices ?? [];
  const [text, setText] = useState("");
  const [voice, setVoice] = useState<string | null>(readVoice);
  const chosen = voices.find((v) => v.id === voice)?.id ?? voices[0]?.id ?? null;
  const [busy, setBusy] = useState<"listen" | "use" | null>(null);
  const selectAudioFile = useConverterStore((s) => s.selectAudioFile);
  const { toggle, stop } = usePreview();
  const textId = useId();

  // Last generated voice, reused while text and voice don't change (no second request).
  const made = useRef<{ key: string; file: File; url: string } | null>(null);
  const inflight = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      inflight.current?.abort();
      if (made.current) URL.revokeObjectURL(made.current.url);
    },
    [],
  );
  const key = `${chosen}|${clean(text)}`;
  const preview = usePreview((s) => (made.current?.key === key && s.playing === made.current.url ? "playing" : "idle"));
  const ready = clean(text).length > 0 && chosen !== null && busy === null;

  const get = async () => {
    if (made.current?.key === key) return made.current;
    if (!chosen) return null;
    inflight.current?.abort();
    const ctrl = new AbortController();
    inflight.current = ctrl;
    const file = await synthesize({ text: clean(text), voice: chosen }, ctrl.signal);
    if (made.current) URL.revokeObjectURL(made.current.url);
    made.current = { key, file, url: URL.createObjectURL(file) };
    return made.current;
  };

  const run = async (what: "listen" | "use") => {
    if (!ready && !(what === "listen" && preview === "playing")) return;
    if (what === "listen" && preview === "playing") return stop();
    setBusy(what);
    try {
      const got = await get();
      if (!got) return;
      if (what === "listen") return toggle(got.url);
      stop();
      const error = selectAudioFile(got.file);
      if (error) return notify.error(error);
      notify.success("Voz lista: será el sonido del sticker.");
      onUsed();
    } catch (err) {
      if (inflight.current?.signal.aborted) return;
      notify.error(err, { fallback: "No se pudo generar la voz." });
    } finally {
      setBusy(null);
    }
  };

  const left = TTS_LIMITS.maxChars - text.length;
  return (
    <>
      <DialogHeader>
        <DialogTitle>Voz por texto</DialogTitle>
        <DialogDescription>Escribe lo que quieres que diga tu sticker y elige una voz.</DialogDescription>
      </DialogHeader>

      <div className="space-y-1.5">
        <label htmlFor={textId} className="sr-only">
          Texto
        </label>
        <textarea
          id={textId}
          value={text}
          maxLength={TTS_LIMITS.maxChars}
          rows={3}
          autoFocus
          placeholder="Ej.: ¡Ya llegó el que andaba ausente!"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              void run("use");
            }
          }}
          className="w-full resize-none rounded-2xl bg-muted/60 px-4 py-3 text-[15px] leading-snug outline-none placeholder:text-muted-foreground/70 focus-visible:ring-2 focus-visible:ring-ring"
        />
        <p className={cn("px-1 text-right text-[12px] tabular-nums text-muted-foreground", left <= 20 && "text-foreground")}>
          {text.length}/{TTS_LIMITS.maxChars}
        </p>
      </div>

      <VoicePicker voices={voices} value={chosen} onChange={(id) => (setVoice(id), saveVoice(id))} />

      <div className="grid grid-cols-2 gap-2">
        <Button
          variant="secondary"
          className="rounded-full"
          disabled={!ready && preview !== "playing"}
          onClick={() => void run("listen")}
        >
          {busy === "listen" ? (
            <Loader2Icon data-icon="inline-start" className="animate-spin" />
          ) : preview === "playing" ? (
            <PauseIcon data-icon="inline-start" weight="fill" />
          ) : (
            <PlayIcon data-icon="inline-start" weight="fill" />
          )}
          {busy === "listen" ? "Generando…" : preview === "playing" ? "Pausar" : "Escuchar"}
        </Button>
        <Button className="rounded-full" disabled={!ready} onClick={() => void run("use")}>
          {busy === "use" ? <Loader2Icon data-icon="inline-start" className="animate-spin" /> : <CheckIcon data-icon="inline-start" />}
          {busy === "use" ? "Generando…" : "Usar esta voz"}
        </Button>
      </div>
      <p className="text-center text-[12px] text-muted-foreground">
        Se genera en nuestro servidor y no se guarda. Después puedes recortarla y ponerle efectos.
      </p>
    </>
  );
}

function VoicePicker({ voices, value, onChange }: { voices: TtsVoice[]; value: string | null; onChange: (id: string) => void }) {
  return (
    <div role="radiogroup" aria-label="Voz" className="grid grid-cols-2 gap-1.5 rounded-2xl bg-muted/60 p-1.5">
      {voices.map((v) => {
        const on = v.id === value;
        return (
          <button
            key={v.id}
            type="button"
            role="radio"
            aria-checked={on}
            onClick={() => onChange(v.id)}
            className={cn(
              "min-w-0 truncate rounded-xl px-3 py-2 text-[13px] font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
              on ? "bg-foreground text-background" : "text-muted-foreground hover:bg-background/60 hover:text-foreground",
            )}
          >
            {v.label}
          </button>
        );
      })}
    </div>
  );
}
