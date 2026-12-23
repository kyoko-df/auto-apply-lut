import { StrictMode } from "react";
import { render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import PlaybackStage from "./PlaybackStage";

/** Minimal WebGL2 double enforcing the context rules the stage depends on. */
function fakeContext() {
  let lost = false;
  let flipY = false;
  const uploads: boolean[] = [];
  const create = () => (lost ? null : {});
  const overrides: Record<string, unknown> = {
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
  return { gl, uploads };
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
