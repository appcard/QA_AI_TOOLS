import { startRecording, stopRecording } from "../../server/video.js";
const s = "192.168.1.59:5555", dir = process.argv[2];
const a = startRecording(s, "passA");
await new Promise((r) => setTimeout(r, 4000));
const pA = stopRecording(a, { keep: false });       // like a passed test: not awaited
const b = startRecording(s, "failB");               // next test starts immediately
await pA;
await new Promise((r) => setTimeout(r, 20000));     // NTR_VIDEO_SEG=8 -> 3 segments
console.log(JSON.stringify(await stopRecording(b, { keep: true, absDir: dir })));
