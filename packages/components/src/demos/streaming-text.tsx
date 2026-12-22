import { StreamingText } from "@/components/nestcn/streaming-text";

import { useStep } from "./use-step";

const text =
  "Text comes from a model in lumps, a few words and then a sentence at once. This gives it out evenly, faster the further behind it is, so it reads like writing and never falls far back. Each word comes into focus as it lands.";

// Where each lump ends: the reader should not be able to tell.
const lumps = [12, 74, 80, 146, 152, 210, text.length, text.length, text.length, text.length];

function Lumps() {
  const step = useStep(lumps.length, 700);
  return (
    <StreamingText
      key={step === 0 ? "start" : "rest"}
      text={text.slice(0, lumps[step])}
      className="min-h-20 text-sm leading-relaxed"
    />
  );
}

export default { "Uneven text, given out evenly": Lumps };
