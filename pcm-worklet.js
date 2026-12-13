/**
 * pcm-worklet.js — Same-origin AudioWorkletProcessor for low-latency PCM audio capture
 * from Chrome Tab Capture (getDisplayMedia) or local <video> playback.
 */
class PcmCaptureProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const input = inputs[0];
    if (input && input.length > 0 && input[0] && input[0].length > 0) {
      const ch0 = input[0];
      if (input.length >= 2 && input[1] && input[1].length === ch0.length) {
        // Mix stereo down to mono for clean speech recognition
        const ch1 = input[1];
        const mono = new Float32Array(ch0.length);
        for (let i = 0; i < ch0.length; i++) {
          mono[i] = (ch0[i] + ch1[i]) * 0.5;
        }
        this.port.postMessage(mono);
      } else {
        this.port.postMessage(new Float32Array(ch0));
      }
    }
    return true;
  }
}

registerProcessor('pcm-capture-processor', PcmCaptureProcessor);
