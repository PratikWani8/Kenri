"use client";

import { useEffect, useRef, useState } from "react";
import { pickLocalVoice } from "../../../lib/result-explanation";
import { useI18n } from "../../locale-provider";

export function ResultExplanation({ intro, reasons, closing }: {
  intro: string;
  reasons: string[];
  closing: string;
}) {
  const { locale, t } = useI18n();
  const [supported, setSupported] = useState(false);
  const [voice, setVoice] = useState<SpeechSynthesisVoice>();
  const [speaking, setSpeaking] = useState(false);
  // A cancelled utterance reports its end late, so only the current one may
  // change the button.
  const active = useRef<SpeechSynthesisUtterance | null>(null);
  const speech = [intro, ...reasons, closing].join("\n");

  useEffect(() => {
    const synth = window.speechSynthesis;
    if (!synth) return;
    setSupported(true);
    const update = () => setVoice(pickLocalVoice(synth.getVoices(), locale));
    update();
    // Voices often load after the first getVoices() call.
    synth.addEventListener?.("voiceschanged", update);
    return () => synth.removeEventListener?.("voiceschanged", update);
  }, [locale]);

  // Never keep reading a result that has changed or left the page.
  useEffect(() => () => {
    active.current = null;
    window.speechSynthesis?.cancel();
    setSpeaking(false);
  }, [speech, locale]);

  function toggle() {
    const synth = window.speechSynthesis;
    active.current = null;
    synth.cancel();
    if (speaking || !voice) {
      setSpeaking(false);
      return;
    }
    const utterance = new SpeechSynthesisUtterance(speech);
    utterance.voice = voice;
    utterance.lang = voice.lang;
    const finish = () => {
      if (active.current !== utterance) return;
      active.current = null;
      setSpeaking(false);
    };
    utterance.onend = finish;
    utterance.onerror = finish;
    active.current = utterance;
    setSpeaking(true);
    synth.speak(utterance);
  }

  if (reasons.length === 0) return null;

  return (
    <section className="panel" aria-labelledby="why-heading">
      <header className="checker-header">
        <h3 id="why-heading">{t("why.heading")}</h3>
        {voice && (
          <button type="button" className="secondary" onClick={toggle}>
            {speaking ? t("why.stop") : t("why.read_aloud")}
          </button>
        )}
      </header>
      <ul>{reasons.map((reason, index) => <li key={index}>{reason}</li>)}</ul>
      {supported && !voice && <p className="muted">{t("why.no_local_voice")}</p>}
    </section>
  );
}
