import { useEffect, useState } from "react";

import { VoiceInput, Waveform } from "@/components/nestcn/voice-input";
import type { VoiceState } from "@/components/nestcn/voice-input";

/** A voice that is not there: loud and quiet as a sentence is. */
const useSpeech = (on: boolean) => {
  const [level, setLevel] = useState(0);
  useEffect(() => {
    if (!on) {
      return;
    }
    let step = 0;
    const timer = setInterval(() => {
      step++;
      const phrase = Math.max(0, Math.sin(step / 9));
      setLevel(phrase * (0.45 + 0.55 * Math.abs(Math.sin(step * 1.7))));
    }, 80);
    return () => clearInterval(timer);
  }, [on]);
  return level;
};

function Dictation() {
  const [state, setState] = useState<VoiceState>("listening");
  const [since] = useState(() => Date.now());
  const level = useSpeech(state === "listening");
  useEffect(() => {
    if (state !== "transcribing") {
      return;
    }
    const timer = setTimeout(() => setState("idle"), 1600);
    return () => clearTimeout(timer);
  }, [state]);
  return (
    <VoiceInput
      key={since}
      state={state}
      level={level}
      onStart={() => setState("listening")}
      onCancel={() => setState("idle")}
      onFinish={() => setState("transcribing")}
    />
  );
}

function Wave() {
  return <Waveform level={useSpeech(true)} bars={72} className="h-10 justify-start text-live" />;
}

export default { Dictation, "Just the sound": Wave };
