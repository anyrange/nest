"use client";

import { useEffect, useState } from "react";

export interface Microphone {
  /** How loud it is now, from 0 to 1. */
  readonly level: number;
  /** What it hears, for a `MediaRecorder` or a socket. */
  readonly stream: MediaStream | undefined;
  /** Whether the person or the browser said no. */
  readonly refused: boolean;
}

const OFF: Microphone = { level: 0, stream: undefined, refused: false };

/** The microphone while `on`. It asks for it then, and lets it go after. */
export function useMicrophone(on: boolean): Microphone {
  const [state, setState] = useState<Microphone>(OFF);
  useEffect(() => {
    if (!on) {
      return;
    }
    let live = true;
    const open: Array<() => void> = [];
    const stop = () => {
      for (const close of open.splice(0)) {
        close();
      }
    };
    const listen = async () => {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      open.push(() => {
        for (const track of stream.getTracks()) {
          track.stop();
        }
      });
      if (!live) {
        stop();
        return;
      }
      const audio = new AudioContext();
      open.push(() => void audio.close());
      const analyser = audio.createAnalyser();
      analyser.fftSize = 512;
      audio.createMediaStreamSource(stream).connect(analyser);
      const samples = new Float32Array(analyser.fftSize);
      const read = () => {
        analyser.getFloatTimeDomainData(samples);
        const power = samples.reduce((sum, sample) => sum + sample * sample, 0) / samples.length;
        // Speech stands around -40 to -10 dB: that range is what fills the bar.
        const decibels = 10 * Math.log10(power + 1e-10);
        const level = Math.min(1, Math.max(0, (decibels + 55) / 40));
        setState({ level, stream, refused: false });
      };
      const timer = setInterval(read, 70);
      open.push(() => clearInterval(timer));
    };
    listen().catch(() => {
      stop();
      if (live) {
        setState({ ...OFF, refused: true });
      }
    });
    return () => {
      live = false;
      stop();
      setState(OFF);
    };
  }, [on]);
  return state;
}
