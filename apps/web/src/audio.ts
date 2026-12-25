// 语音输入：浏览器录音（格式各家不同：Chrome webm、Safari mp4）→ 解码 → 16k 单声道 WAV，交给网关识别。
// 转成 WAV 是为了识别服务只用认一种格式。

/** 最长录这么久（识别服务一次最多收 3 分钟）。 */
export const MAX_SECONDS = 170;

export interface Recording {
  /** 停下，拿到 WAV。 */
  stop(): Promise<Blob>;
  /** 不要了。 */
  cancel(): void;
}

export async function startRecording(): Promise<Recording> {
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") throw new Error("这里录不了音：要 HTTPS 或本机地址打开");
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  const rec = new MediaRecorder(stream);
  const chunks: Blob[] = [];
  rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  rec.start();
  const release = () => stream.getTracks().forEach((t) => t.stop());
  return {
    stop: () =>
      new Promise((ok, fail) => {
        rec.onstop = () => {
          release();
          toWav(new Blob(chunks, { type: rec.mimeType })).then(ok, fail);
        };
        rec.stop();
      }),
    cancel: () => {
      rec.onstop = null;
      if (rec.state !== "inactive") rec.stop();
      release();
    },
  };
}

async function toWav(b: Blob, rate = 16000): Promise<Blob> {
  const ctx = new AudioContext();
  const buf = await ctx.decodeAudioData(await b.arrayBuffer()).finally(() => void ctx.close());
  const off = new OfflineAudioContext(1, Math.max(1, Math.ceil(buf.duration * rate)), rate);
  const src = off.createBufferSource();
  src.buffer = buf;
  src.connect(off.destination);
  src.start();
  const pcm = (await off.startRendering()).getChannelData(0);
  const v = new DataView(new ArrayBuffer(44 + pcm.length * 2));
  const str = (at: number, s: string) => [...s].forEach((c, i) => v.setUint8(at + i, c.charCodeAt(0)));
  str(0, "RIFF");
  v.setUint32(4, 36 + pcm.length * 2, true);
  str(8, "WAVE");
  str(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // 单声道
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  str(36, "data");
  v.setUint32(40, pcm.length * 2, true);
  for (let i = 0; i < pcm.length; i++) v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, pcm[i]!)) * 0x7fff, true);
  return new Blob([v], { type: "audio/wav" });
}
