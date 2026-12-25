import { StrictMode } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import FramePreview from "./FramePreview";
import type { VideoClip } from "../workspace/types";
import i18n from "../i18n";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import PlaybackStage from "./PlaybackStage";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

/** Minimal WebGL2 double enforcing the context rules the stage depends on. */
function fakeContext() {
  let lost = false;
  let flipY = false;
  const uploads: boolean[] = [];
  const create = () => (lost ? null : {});
  const drawArrays = vi.fn();
  const overrides: Record<string, unknown> = {
    drawArrays,
    UNPACK_FLIP_Y_WEBGL: "flip-y",
    createShader: create,
    createProgram: create,
    createBuffer: create,
    createTexture: create,
    getShaderParameter: () => !lost,
    getProgramParameter: () => !lost,
    pixelStorei: (name: string, value: boolean) => {
      if (name === "flip-y") flipY = value;
    },
    // WebGL2 rejects client-array 3D uploads while FLIP_Y is enabled.
    texImage3D: () => uploads.push(!lost && !flipY),
    getExtension: () => ({
      loseContext: () => {
        lost = true;
      },
    }),
  };
  const gl = new Proxy(overrides, {
    get: (target, name: string) => target[name] ?? (() => undefined),
  });
  return { gl, uploads, drawArrays };
}

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    }
  );
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("survives StrictMode remounts and uploads an accepted 3D LUT", () => {
  const { gl, uploads } = fakeContext();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
    gl as never
  );
  const onError = vi.fn();
  render(
    <StrictMode>
      <PlaybackStage
        mediaUrl="lutlab-media://localhost/token"
        lut={{ size: 2, data: new Uint16Array(24) }}
        mode="graded"
        split={50}
        playing={false}
        onError={onError}
      />
    </StrictMode>
  );
  expect(onError).not.toHaveBeenCalled();
  expect(uploads.length).toBeGreaterThan(0);
  expect(uploads.every(Boolean)).toBe(true);
});

it("redraws advancing video without requestVideoFrameCallback", () => {
  const { gl, drawArrays } = fakeContext();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(gl as never);
  expect(HTMLVideoElement.prototype.requestVideoFrameCallback).toBeUndefined();
  let tick!: FrameRequestCallback;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    tick = callback;
    return 1;
  });
  const { container } = render(
    <PlaybackStage mediaUrl="lutlab-media://localhost/a" lut={null} mode="original" split={50} playing />
  );
  const video = container.querySelector("video")!;
  Object.defineProperty(video, "readyState", { value: 2 });
  tick(0);
  tick(16);
  expect(drawArrays).toHaveBeenCalledTimes(1);
  video.currentTime = 0.04;
  tick(40);
  expect(drawArrays).toHaveBeenCalledTimes(2);
});

it("resumes at the selected time, waits for each grade and restarts after ending", async () => {
  vi.useFakeTimers();
  const { gl, uploads } = fakeContext();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(gl as never);
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  const baked = { size: 2, data: btoa("\0".repeat(48)) };
  invoke.mockImplementation(async (command: string) => {
    if (command === "register_playback_media") return { token: "a", url: "lutlab-media://localhost/a" };
    if (command === "generate_playback_lut") return baked;
    if (command === "generate_video_preview") return { original_image: "data:,a", processed_image: "data:,b" };
  });
  const clip: VideoClip = {
    id: "a", path: "/a.mp4", name: "a.mp4", intensity: 70, lutPath: "/a.cube",
    status: "ready", progress: 0,
    info: { path: "/a.mp4", filename: "a.mp4", duration: 10, width: 1920, height: 1080,
      fps: 25, codec: "h264", size: 100, bitrate: null },
  };
  const preview = (lutPath: string) => (
    <FramePreview clip={{ ...clip, lutPath }} isDesktop onImport={() => {}} />
  );
  const { container, rerender } = render(preview("/a.cube"));
  const advance = () => act(async () => { await vi.advanceTimersByTimeAsync(160); });
  const start = async () => {
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: i18n.t("previewVideo.ariaPlay") }));
    });
    const video = container.querySelector("video")!;
    Object.defineProperty(video, "readyState", { value: 2 });
    fireEvent.loadedMetadata(video);
    fireEvent.loadedData(video);
    return video;
  };
  fireEvent.change(screen.getByRole("slider", { name: i18n.t("previewVideo.ariaSeek") }), {
    target: { value: "3" },
  });
  const video = await start();
  expect(video.currentTime).toBe(3);
  expect(play).not.toHaveBeenCalled();
  await advance();
  expect(play).toHaveBeenCalledTimes(1);
  video.currentTime = 5;
  rerender(preview("/b.cube"));
  expect(container.querySelector("canvas")).not.toBeVisible();
  expect(uploads).toHaveLength(1);
  await advance();
  expect(uploads).toHaveLength(2);
  expect(container.querySelector("video")).toBe(video);
  fireEvent.click(screen.getByRole("button", { name: i18n.t("previewVideo.ariaPause") }));
  expect(invoke).toHaveBeenCalledWith("unregister_playback_media", { token: "a" });
  const resumed = await start();
  expect(resumed.currentTime).toBe(5);
  await advance();
  resumed.currentTime = 10;
  fireEvent.timeUpdate(resumed);
  fireEvent.ended(resumed);
  await act(async () => { await vi.advanceTimersByTimeAsync(200); });
  expect(invoke).toHaveBeenCalledWith("generate_video_preview", {
    request: expect.objectContaining({ time_seconds: 9.96 }),
  });
  expect((await start()).currentTime).toBe(0);
});
