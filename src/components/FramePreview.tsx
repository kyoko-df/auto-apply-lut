import FrameScopes from "./FrameScopes";
import { errorText, errorMessage } from "../workspace/model";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import {
  ArrowLeftRight,
  ChevronLeft,
  ChevronRight,
  Film,
  LoaderCircle,
  Maximize2,
  Pause,
  Play,
  RotateCcw,
  ScanLine,
} from "lucide-react";
import ImageComparison from "./ImageComparison";
import PlaybackStage, { type BakedLutTexture } from "./PlaybackStage";
import type { VideoClip, PreviewFrame, PlaybackMedia, PlaybackLut } from "../workspace/types";

const LIVE_EXTENSIONS = new Set(["mp4", "mov", "m4v"]);
const LIVE_SPACES = new Set(["auto", "rec709"]);
const LIVE_CODECS = /h264|avc|hevc|h265|prores|mpeg4|mjpeg/;

export function livePlaybackEligible(
  clip: VideoClip | undefined,
  isDesktop: boolean,
  inputColorSpace: string
): boolean {
  if (!clip || !isDesktop || !LIVE_SPACES.has(inputColorSpace)) return false;
  if (["smpte2084", "arib-std-b67"].includes(clip.info?.color_transfer ?? "")) return false;
  const extension = clip.name.split(".").pop()?.toLowerCase() ?? "";
  if (!LIVE_EXTENSIONS.has(extension)) return false;
  const codec = (clip.info?.codec ?? "").toLowerCase();
  return !codec || LIVE_CODECS.test(codec);
}

export const timecode = (seconds = 0) => {
  const total = Math.max(0, Math.floor(seconds));
  return `${Math.floor(total / 60)
    .toString()
    .padStart(2, "0")}:${(total % 60).toString().padStart(2, "0")}`;
};

export default function FramePreview({
  clip,
  isDesktop,
  onImport,
  quality = "fast",
  inputColorSpace = "auto",
}: {
  clip?: VideoClip;
  isDesktop: boolean;
  onImport: () => void;
  quality?: "fast" | "accurate";
  inputColorSpace?: string;
}) {
  const { t } = useTranslation();
  const [clientId] = useState(() => `workspace-${crypto.randomUUID()}`);
  const mediaPath = clip?.path;
  const [time, setTime] = useState(0);
  const [mode, setMode] = useState<"split" | "original" | "graded">("split");
  const [analysis, setAnalysis] = useState(false);
  const [mask, setMask] = useState(false);
  const [split, setSplit] = useState(50);
  const [playing, setPlaying] = useState(false);
  const [mediaUrl, setMediaUrl] = useState<{ path: string; url: string } | null>(null);
  const [bakedLut, setBakedLut] = useState<{ key: string; texture: BakedLutTexture } | null>(null);
  const lutKey = clip?.lutPath || inputColorSpace !== "auto"
    ? JSON.stringify([clip?.path, clip?.lutPath, clip?.intensity, inputColorSpace])
    : null;
  const activeLut = bakedLut?.key === lutKey ? bakedLut.texture : null;
  const lutPending = lutKey !== null && !activeLut;
  const endedRef = useRef(false);
  const [liveNote, setLiveNote] = useState("");
  const videoRef = useRef<HTMLVideoElement>(null);
  const [received, setFrame] = useState<{ key: string; data: PreviewFrame } | null>(null);
  const key = JSON.stringify([clip?.path, time, clip?.lutPath, clip?.intensity, quality, inputColorSpace, analysis, isDesktop]);
  const frame = received?.key === key ? received.data : null;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const viewport = useRef<HTMLDivElement>(null);
  const duration = clip?.info?.duration ?? 0;
  const fps = clip?.info?.fps || 25;
  const maxTime = Math.max(0, duration - 1 / fps);
  const timeRef = useRef(0);
  const pathRef = useRef<string | undefined>(undefined);
  const liveEligible = livePlaybackEligible(clip, isDesktop, inputColorSpace);

  useEffect(() => {
    if (pathRef.current !== clip?.path) {
      pathRef.current = clip?.path;
      endedRef.current = false;
      timeRef.current = 0;
      setTime(0);
      setFrame(null);
      setError("");
      setPlaying(false);
      setLiveNote("");
    }
  }, [clip?.path]);

  useEffect(() => {
    if (playing && !liveEligible) setPlaying(false);
  }, [playing, liveEligible]);

  useEffect(() => {
    if (!playing || !mediaPath || !liveEligible) {
      setMediaUrl(null);
      return;
    }
    let stale = false;
    let token: string | undefined;
    const release = (token: string) => {
      void invoke("unregister_playback_media", { token }).catch(() => {});
    };
    invoke<PlaybackMedia>("register_playback_media", { path: mediaPath })
      .then((media) => {
        if (stale) return release(media.token);
        token = media.token;
        setMediaUrl({ path: mediaPath, url: media.url });
      })
      .catch((e) => {
        if (!stale) {
          setPlaying(false);
          setLiveNote(errorText(e));
        }
      });
    return () => {
      stale = true;
      if (token) release(token);
    };
  }, [playing, mediaPath, liveEligible]);

  // The playback LUT reuses the shared FFmpeg chain: baking inputs are LUT
  // file, strength and batch input space — all cheap to rebake on change.
  useEffect(() => {
    if (!playing || !clip || !lutKey || !liveEligible) return;
    let stale = false;
    let clientId: string | undefined;
    const timer = window.setTimeout(async () => {
      // A delayed cancellation must never target a newer bake.
      clientId = `playback-${crypto.randomUUID()}`;
      try {
        const result = await invoke<PlaybackLut>("generate_playback_lut", {
          request: {
            lut_path: clip.lutPath,
            intensity: clip.intensity / 100,
            input_color_space: inputColorSpace,
            client_id: clientId,
          },
        });
        if (stale) return;
        const binary = atob(result.data);
        const packed = new Uint16Array(binary.length / 2);
        for (let i = 0; i < packed.length; i++) {
          packed[i] = binary.charCodeAt(i * 2) | (binary.charCodeAt(i * 2 + 1) << 8);
        }
        setBakedLut({ key: lutKey, texture: { size: result.size, data: packed } });
      } catch (e) {
        if (!stale) {
          setPlaying(false);
          setLiveNote(errorText(e));
        }
      } finally {
        clientId = undefined;
      }
    }, 150);
    return () => {
      stale = true;
      window.clearTimeout(timer);
      if (clientId) void invoke("cancel_video_preview", { clientId }).catch(() => {});
    };
  }, [playing, lutKey, clip?.lutPath, clip?.intensity, inputColorSpace, liveEligible]);

  useEffect(() => {
    if (!clip || !isDesktop || playing) {
      setBusy(false);
      if (isDesktop)
        void invoke("cancel_video_preview", { clientId }).catch(() => {});
      return;
    }
    let stale = false;
    setBusy(true);
    const timer = window.setTimeout(async () => {
      try {
        const result = await invoke<PreviewFrame>("generate_video_preview", {
          request: {
            video_path: clip.path,
            time_seconds: timeRef.current,
            lut_path: clip.lutPath,
            intensity: clip.intensity / 100,
            max_width: 1280,
            scopes: analysis,
            client_id: clientId,
            quality,
            input_color_space: inputColorSpace,
          },
        });
        if (!stale) {
          setFrame({ key, data: result });
          setError("");
        }
      } catch (e) {
        if (!stale) setError(errorText(e));
      } finally {
        if (!stale) setBusy(false);
      }
    }, 180);
    return () => {
      stale = true;
      window.clearTimeout(timer);
    };
  }, [
    clip?.path,
    clip?.lutPath,
    clip?.intensity,
    time,
    isDesktop,
    retry,
    quality,
    inputColorSpace,
    analysis,
    playing,
  ]);

  useEffect(
    () => () => {
      if (isDesktop)
        void invoke("cancel_video_preview", { clientId }).catch(() => {});
    },
    [isDesktop, clientId]
  );
  const updateTime = (value: number) => {
    const next = Math.min(maxTime, Math.max(0, value));
    timeRef.current = next;
    setTime(next);
  };
  const seek = (value: number) => {
    endedRef.current = false;
    updateTime(value);
    if (playing && videoRef.current) videoRef.current.currentTime = timeRef.current;
  };

  const togglePlay = () => {
    if (!clip) return;
    if (playing) {
      const element = videoRef.current;
      if (element && element.readyState >= 1) updateTime(element.currentTime);
      setPlaying(false);
      return;
    }
    if (endedRef.current) seek(0);
    setBakedLut(null);
    setLiveNote("");
    setFrame(null);
    setError("");
    // Free the still-render slot before streaming starts.
    void invoke("cancel_video_preview", { clientId }).catch(() => {});
    setPlaying(true);
  };
  const fullscreen = () => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void viewport.current?.requestFullscreen?.();
  };

  return (
    <><section className="preview-panel" aria-label={t("previewVideo.aria")}>
      <div className="panel-toolbar">
        <div className="panel-title">
          <ScanLine size={15} />
          <span>{t("previewVideo.title")}</span>
          {clip && (
            <span className="muted toolbar-filename" title={clip.name}>
              / {clip.name}
            </span>
          )}
        </div>
        <div className="segmented" aria-label={t("previewVideo.modeLabel")}>
          <button
            aria-pressed={mode === "original"}
            onClick={() => setMode("original")}
          >
            {t("previewVideo.original")}
          </button>
          <button
            aria-pressed={mode === "split"}
            onClick={() => setMode("split")}
          >
            <ArrowLeftRight size={12} /> {t("previewVideo.compare")}
          </button>
          <button
            aria-pressed={mode === "graded"}
            onClick={() => setMode("graded")}
          >
            {t("previewVideo.graded")}
          </button>
        </div>
      </div>
      <div className={`preview-stage ${clip ? "has-clip" : ""}`} ref={viewport}>
        {!clip ? (
          <div className="empty-preview">
            <div className="frame-mark" aria-hidden="true">
              <div className="frame-mark-inner">
                <Film size={38} strokeWidth={1} />
              </div>
              <span className="frame-corner tl" />
              <span className="frame-corner tr" />
              <span className="frame-corner bl" />
              <span className="frame-corner br" />
            </div>
            <span className="eyebrow">YOUR NEXT LOOK STARTS HERE</span>
            <h1>{t("previewVideo.heroTitle")}</h1>
            <p>{t("previewVideo.heroSub")}</p>
            <button className="button primary" onClick={onImport}>
              <Film size={15} /> {t("previewVideo.importVideos")} <kbd>⌘ O</kbd>
            </button>
            <span className="empty-formats">MP4 · MOV · MKV · AVI · WEBM</span>
          </div>
        ) : (
          <>
            {playing ? (
              <>
                {mediaUrl?.path === clip.path && liveEligible && (
                  <PlaybackStage
                    ref={videoRef}
                    mediaUrl={mediaUrl.url}
                    initialTime={time}
                    lut={activeLut}
                    mode={mode}
                    split={split}
                    playing={!lutPending}
                    onTimeUpdate={updateTime}
                    onEnded={() => {
                      endedRef.current = true;
                      updateTime(maxTime);
                      setPlaying(false);
                    }}
                    onError={(reason) => {
                      setPlaying(false);
                      setLiveNote(t(`previewVideo.liveError.${reason}`));
                    }}
                  />
                )}
                {(mediaUrl?.path !== clip.path || lutPending) && (
                  <div className="preview-message">
                    <LoaderCircle className="spin" size={24} />
                    <p>{t("previewVideo.loading")}</p>
                  </div>
                )}
              </>
            ) : frame && !error ? (
              <ImageComparison
                mask={analysis && mask ? frame.scopes?.mask : null}
                original={frame.original_image}
                processed={frame.processed_image}
                mode={mode}
                split={split}
                onSplit={setSplit}
                originalLabel={t("previewVideo.original")}
                originalAlt={t("previewVideo.originalAlt")}
                gradedAlt={t("previewVideo.gradedAlt")}
                gradedLabel={
                  clip.lutPath
                    ? t("previewVideo.lutGraded")
                    : t("previewVideo.noLutLabel")
                }
              />
            ) : !error ? (
              <div className="preview-message">
                <LoaderCircle className="spin" size={24} />
                <p>{t("previewVideo.loading")}</p>
              </div>
            ) : null}
            {!playing && liveNote && (
              <div className="preview-live-note" role="status">
                {liveNote}
              </div>
            )}
            {error && (
              <div className="preview-message error-message">
                <Film size={26} />
                <strong>{t("previewVideo.previewFailed")}</strong>
                <p>{errorMessage(error)}</p>
                <button
                  className="button secondary"
                  onClick={() => setRetry((n) => n + 1)}
                >
                  <RotateCcw size={14} />
                  {t("previewVideo.reload")}
                </button>
              </div>
            )}
            {busy && frame && (
              <span className="preview-loading">
                <LoaderCircle size={12} className="spin" />
                {t("previewVideo.refresh")}
              </span>
            )}
            <div className="preview-bottom-label">
              <span>
                {clip.info?.width && clip.info?.height
                  ? `${clip.info.width} × ${clip.info.height}`
                  : t("previewVideo.readingSpecs")}
              </span>
              <span>
                {playing ? t("previewVideo.liveBadge") : t("previewVideo.framePreview")}{" "}
                {clip.info?.fps
                  ? `${Number(clip.info.fps.toFixed(2))} fps`
                  : "—"}
              </span>
            </div>
          </>
        )}
      </div>
      <div className="transport">
        <button
          className="icon-button"
          aria-label={
            playing ? t("previewVideo.ariaPause") : t("previewVideo.ariaPlay")
          }
          title={!liveEligible && clip ? t("previewVideo.liveUnsupported") : undefined}
          disabled={!clip || !duration || !liveEligible}
          onClick={togglePlay}
        >
          {playing ? <Pause size={17} /> : <Play size={17} />}
        </button>
        <div className="transport-time">
          <span>{timecode(time)}</span>
          <span className="muted">/ {timecode(duration)}</span>
        </div>
        <input
          className="timeline"
          type="range"
          aria-label={t("previewVideo.ariaSeek")}
          min="0"
          max={maxTime || 1}
          step={1 / fps}
          value={time}
          disabled={!clip || !duration}
          onChange={(e) => seek(Number(e.target.value))}
        />
        <button
          className="icon-button"
          aria-label={t("previewVideo.ariaPrev")}
          disabled={!clip || !duration}
          onClick={() => seek(time - 1 / fps)}
        >
          <ChevronLeft size={17} />
        </button>
        <button
          className="icon-button"
          aria-label={t("previewVideo.ariaNext")}
          disabled={!clip || !duration}
          onClick={() => seek(time + 1 / fps)}
        >
          <ChevronRight size={17} />
        </button>
        <button
          className="icon-button"
          aria-label={t("previewVideo.ariaFullscreen")}
          disabled={!clip}
          onClick={fullscreen}
        >
          <Maximize2 size={15} />
        </button>
      </div>
      <div className="preview-footnote">
        <span className="tiny-dot" />
        {clip
          ? playing
            ? t("previewVideo.hintLive")
            : t("previewVideo.hintDesktop")
          : t("previewVideo.hintBrowser")}
        <span>
          {playing
            ? t("previewVideo.liveApprox")
            : quality === "accurate"
              ? t("previewVideo.accurateNote")
              : t("previewVideo.fastNote")}
        </span>
      </div>
    </section>
    {clip && isDesktop && (
      <FrameScopes
        disabledReason={playing ? t("previewVideo.pauseForScopes") : undefined}
        enabled={analysis && !playing}
        onEnable={setAnalysis}
        mask={mask}
        onMask={setMask}
        data={!error ? frame?.scopes : null}
      />
    )}
    </>
  );
}
