import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import FramePreview, { livePlaybackEligible } from "./FramePreview";
import type { Clip, VideoClip } from "../workspace/types";
import i18n from "../i18n";
const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
const clip: Clip = {
  id: "a",
  path: "/a.mp4",
  name: "a.mp4",
  intensity: 70,
  lutPath: "/film.cube",
  status: "ready",
  progress: 0,
  info: {
    path: "/a.mp4",
    filename: "a.mp4",
    duration: 10,
    width: 1920,
    height: 1080,
    fps: 25,
    codec: "h264",
    size: 100,
    bitrate: null,
  },
};
const result = {
  original_image: "data:image/jpeg;base64,AA==",
  processed_image: "data:image/jpeg;base64,BB==",
  time_seconds: 0,
  cached: false,
};
beforeEach(() => {
  vi.useFakeTimers();
  invoke.mockReset();
  invoke.mockResolvedValue(result);
});
afterEach(async () => {
  vi.useRealTimers();
  await act(async () => {
    await i18n.changeLanguage("zh");
  });
});
async function settle() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(200);
  });
}
describe("real frame preview", () => {
  it("shows only current scopes and toggles the overlay without rendering another frame", async () => {
    const mask = "data:image/png;base64,mask";
    invoke.mockResolvedValue({ ...result, scopes: { channels: Array.from({length: 3}, () => Array(256).fill(1)), clipped_channels: [0, 1, 0], clipped: 1, sampled: 256, mask } });
    const { container } = render(<FramePreview clip={clip} isDesktop onImport={() => {}} />);
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "调色后 RGB 直方图" }));
    await settle();
    expect(invoke).toHaveBeenLastCalledWith("generate_video_preview", {request: expect.objectContaining({scopes: true})});
    const calls = invoke.mock.calls.length;
    fireEvent.click(screen.getByRole("checkbox", { name: "显示高光遮罩" }));
    expect(container.querySelector(".highlight-mask")).toHaveAttribute("src", mask);
    fireEvent.click(screen.getByRole("button", { name: "原片" }));
    expect(container.querySelector(".highlight-mask")).toBeNull();
    expect(invoke.mock.calls).toHaveLength(calls);
    fireEvent.change(screen.getByRole("slider", {name: "预览时间点"}), {target: {value: "1"}});
    expect(screen.queryByRole("img", {name: "红绿蓝通道直方图"})).toBeNull();
  });
  it("shows decoded errors in English and updates existing errors in Japanese", async () => {
    await i18n.changeLanguage("en");
    invoke.mockRejectedValue(
      new Error("\u001fpreview.timeout\u001f\u001f预览超时")
    );
    render(<FramePreview clip={clip} isDesktop onImport={() => {}} />);
    await settle();
    expect(screen.getByText(i18n.t("errors.preview.timeout"))).toBeVisible();
    expect(screen.queryByText(/preview\.timeout/)).toBeNull();
    await act(async () => {
      await i18n.changeLanguage("ja");
    });
    expect(screen.getByText(i18n.t("errors.preview.timeout"))).toBeVisible();
  });
  it("debounces LUT changes and submits fractional intensity and selected time", async () => {
    const { rerender } = render(
      <FramePreview clip={clip} isDesktop onImport={() => {}} />
    );
    rerender(
      <FramePreview
        clip={{ ...clip, intensity: 40 }}
        isDesktop
        onImport={() => {}}
      />
    );
    await settle();
    expect(
      invoke.mock.calls.filter(([name]) => name === "generate_video_preview")
    ).toHaveLength(1);
    expect(invoke).toHaveBeenCalledWith("generate_video_preview", {
      request: expect.objectContaining({
        video_path: "/a.mp4",
        intensity: 0.4,
        lut_path: "/film.cube",
        time_seconds: 0,
      }),
    });
    fireEvent.change(screen.getByRole("slider", { name: "预览时间点" }), {
      target: { value: "5" },
    });
    await settle();
    expect(invoke).toHaveBeenLastCalledWith("generate_video_preview", {
      request: expect.objectContaining({ time_seconds: 5 }),
    });
    expect(screen.getByAltText("应用 LUT 后的视频帧")).toHaveAttribute(
      "src",
      result.processed_image
    );
    fireEvent.click(screen.getByRole("button", { name: "原片" }));
    expect(screen.getByAltText("原始视频帧")).toHaveAttribute(
      "src",
      result.original_image
    );
  });
  it("discards stale responses and cancels an in-flight preview when cleared", async () => {
    let finish: ((value: typeof result) => void) | undefined;
    invoke.mockImplementation((cmd: string) =>
      cmd === "generate_video_preview"
        ? new Promise((resolve) => {
            finish = resolve;
          })
        : Promise.resolve()
    );
    const { rerender } = render(
      <FramePreview clip={clip} isDesktop onImport={() => {}} />
    );
    await settle();
    rerender(<FramePreview isDesktop onImport={() => {}} />);
    await act(async () => {
      finish?.(result);
    });
    expect(
      screen.queryByAltText("应用 LUT 后的视频帧")
    ).not.toBeInTheDocument();
    expect(invoke).toHaveBeenCalledWith("cancel_video_preview", {
      clientId: expect.stringMatching(/^workspace-/),
    });
  });
});

describe("live playback", () => {
  it("is only eligible for decodable SDR clips", () => {
    expect(livePlaybackEligible(clip as VideoClip, true, "auto")).toBe(true);
    expect(livePlaybackEligible(clip as VideoClip, true, "rec709")).toBe(true);
    expect(livePlaybackEligible(clip as VideoClip, true, "rec2020-pq")).toBe(false);
    expect(livePlaybackEligible(clip as VideoClip, true, "sony-slog3")).toBe(false);
    expect(
      livePlaybackEligible(
        { ...clip, name: "a.mkv", path: "/a.mkv" } as VideoClip,
        true,
        "auto"
      )
    ).toBe(false);
    expect(livePlaybackEligible(clip as VideoClip, false, "auto")).toBe(false);
    expect(livePlaybackEligible(undefined, true, "auto")).toBe(false);
    expect(
      livePlaybackEligible(
        { ...clip, info: { ...clip.info!, codec: "vp9" } } as VideoClip,
        true,
        "auto"
      )
    ).toBe(false);
  });

  it.each(["smpte2084", "arib-std-b67"])("rejects known HDR transfer %s even with SDR input selected", (color_transfer) => {
    const hdr = { ...clip, info: { ...clip.info!, color_transfer, codec: "hevc" } } as VideoClip;
    expect(livePlaybackEligible(hdr, true, "auto")).toBe(false);
    expect(livePlaybackEligible(hdr, true, "rec709")).toBe(false);
  });

  it("revokes a late registration when switching clips before playback starts", async () => {
    let finish!: (value: { token: string; url: string }) => void;
    invoke.mockImplementation((cmd: string) => cmd === "register_playback_media"
      ? new Promise((resolve) => { finish = resolve; })
      : Promise.resolve(result));
    const { rerender } = render(<FramePreview clip={clip} isDesktop onImport={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "播放实时回放" }));
    rerender(<FramePreview clip={{ ...clip, path: "/b.mp4", name: "b.mp4" }} isDesktop onImport={() => {}} />);
    await act(async () => finish({ token: "old", url: "lutlab-media://localhost/old" }));
    expect(invoke).toHaveBeenCalledWith("unregister_playback_media", { token: "old" });
    expect(screen.getByRole("button", { name: "播放实时回放" })).toBeEnabled();
  });

  it("cancels only the outstanding bake on pause and unmount and restores analysis", async () => {
    invoke.mockImplementation((cmd: string) => cmd === "generate_video_preview"
      ? Promise.resolve(result)
      : cmd === "register_playback_media" || cmd === "generate_playback_lut"
        ? new Promise(() => {})
        : Promise.resolve());
    const { unmount } = render(<FramePreview clip={clip} isDesktop onImport={() => {}} />);
    const analysis = screen.getByRole("button", { name: "调色后 RGB 直方图" });
    fireEvent.click(analysis);
    const start = async () => {
      fireEvent.click(screen.getByRole("button", { name: "播放实时回放" }));
      await settle();
      const bakes = invoke.mock.calls.filter(([name]) => name === "generate_playback_lut");
      return bakes[bakes.length - 1][1].request.client_id;
    };
    const first = await start();
    expect(analysis).toBeDisabled();
    expect(screen.getByText("暂停后可查看直方图和高光遮罩")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "暂停回放" }));
    expect(invoke).toHaveBeenCalledWith("cancel_video_preview", { clientId: first });
    expect(analysis).toBeEnabled();
    expect(analysis).toHaveAttribute("aria-expanded", "true");
    await settle();
    expect(invoke).toHaveBeenCalledWith("generate_video_preview", { request: expect.objectContaining({ scopes: true }) });
    const second = await start();
    expect(second).not.toBe(first);
    unmount();
    expect(invoke).toHaveBeenCalledWith("cancel_video_preview", { clientId: second });
  });

  it("registers the clip and returns to frame preview when WebGL2 is missing", async () => {
    invoke.mockImplementation((cmd: string) =>
      cmd === "register_playback_media"
        ? Promise.resolve({ token: "token", url: "lutlab-media://localhost/token" })
        : Promise.resolve(result)
    );
    const { container } = render(
      <FramePreview clip={clip} isDesktop onImport={() => {}} />
    );
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "播放实时回放" }));
    await settle();
    await settle();
    expect(invoke).toHaveBeenCalledWith("register_playback_media", {
      path: "/a.mp4",
    });
    expect(invoke).toHaveBeenCalledWith("unregister_playback_media", { token: "token" });
    // jsdom has no WebGL2; the stage reports the failure and the app notes it.
    const note = container.querySelector(".preview-live-note");
    expect(note?.textContent).toBeTruthy();
    // Still-frame preview resumes after the fallback.
    expect(
      invoke.mock.calls.filter(([name]) => name === "generate_video_preview")
        .length
    ).toBeGreaterThan(0);
  });

  it("stays disabled for unsupported containers and color spaces", async () => {
    const mkv = { ...clip, name: "a.mkv", path: "/a.mkv" } as VideoClip;
    const { rerender } = render(
      <FramePreview clip={mkv} isDesktop onImport={() => {}} />
    );
    await settle();
    expect(
      screen.getByRole("button", { name: "播放实时回放" })
    ).toBeDisabled();
    rerender(
      <FramePreview
        clip={clip}
        isDesktop
        onImport={() => {}}
        inputColorSpace="rec2020-pq"
      />
    );
    expect(
      screen.getByRole("button", { name: "播放实时回放" })
    ).toBeDisabled();
    expect(invoke).not.toHaveBeenCalledWith(
      "register_playback_media",
      expect.anything()
    );
  });
});
