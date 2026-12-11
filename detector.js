// Runs MediaPipe in a background thread, so the video and the page stay smooth while a frame is analysed.
import { FilesetResolver, HolisticLandmarker } from "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.3.0/vision_bundle.mjs";

const WASM = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.3.0/wasm";
let landmarker;

self.onmessage = async ({ data }) => {
  try {
    if (data.type === "init") {
      const files = await FilesetResolver.forVisionTasks(WASM, true);      // true: the build that works inside a module worker
      // CPU, like the desktop app. The graphics chip is about twice as fast but read test signs less accurately.
      landmarker = await HolisticLandmarker.createFromOptions(files, {
        baseOptions: { modelAssetPath: data.model, delegate: "CPU" }, runningMode: "VIDEO",
      });
      self.postMessage({ type: "ready" });
      return;
    }
    const { poseLandmarks, leftHandLandmarks, rightHandLandmarks } = landmarker.detectForVideo(data.frame, data.time);
    data.frame.close();
    self.postMessage({ type: "result", time: data.time, session: data.session, result: { poseLandmarks, leftHandLandmarks, rightHandLandmarks } });
  } catch (e) {
    self.postMessage({ type: "error", message: e.message || String(e) });
  }
};
