// Use pre-gain energy so microphone boost and isolated peaks in room noise
// don't hide a quiet hand-off. All timing follows the audio, not UI timers.
export function createPauseDetector(sampleRate) {
  let level = 0;
  let frames = 0;
  let lastVoice = 0;
  let voiced = 0;
  let lastSplit = 0;
  return (rms, count) => {
    frames += count;
    level = Math.max(rms, level * 0.975);
    const quiet = Math.max(0.0006, Math.min(0.009, level * 0.12));
    if (rms >= quiet) {
      lastVoice = frames;
      voiced += count;
      return false;
    }
    if (!lastVoice || frames - lastVoice < sampleRate * 0.25) return false;
    const split = voiced >= sampleRate * 0.35 && frames - lastSplit >= sampleRate * 1.6;
    if (split) lastSplit = frames;
    lastVoice = voiced = 0;
    return split;
  };
}
