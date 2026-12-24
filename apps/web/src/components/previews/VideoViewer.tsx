'use client';

import { useState, useRef, useEffect, useCallback } from 'react';
import { Play, Pause, Volume2, VolumeX, Maximize, Minimize, PictureInPicture2, Loader2, AlertTriangle } from 'lucide-react';
import { isVideoMetadataTooLarge } from '@/lib/preview-limits';

interface VideoViewerProps {
  url: string;
  fileName: string;
  /** 嵌入弹窗等受限容器：铺满父级剩余高度，而不是独占整屏 */
  embedded?: boolean;
}

const SPEED_OPTIONS = [0.5, 1, 1.5, 2] as const;

const AUTO_HIDE_DELAY = 3000; // ms of inactivity before controls auto-hide
const SEEK_STEP = 5; // seconds for left/right arrow
const VOLUME_STEP = 0.1; // increment for up/down arrow

function formatTime(seconds: number): string {
  if (!isFinite(seconds) || isNaN(seconds) || seconds < 0) return '0:00';
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  if (h > 0) return `${h}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
  return `${m}:${s.toString().padStart(2, '0')}`;
}

export default function VideoViewer({ url, fileName, embedded = false }: VideoViewerProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const progressBarRef = useRef<HTMLDivElement>(null);
  const volumeBarRef = useRef<HTMLDivElement>(null);
  const hideTimerRef = useRef<NodeJS.Timeout | undefined>(undefined);
  const clickTimerRef = useRef<NodeJS.Timeout | undefined>(undefined);

  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [buffered, setBuffered] = useState(0);
  const [volume, setVolume] = useState(1);
  const [isMuted, setIsMuted] = useState(false);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState(false);
  const [metadataError, setMetadataError] = useState<string | null>(null);
  const [showControls, setShowControls] = useState(true);
  const [isSeeking, setIsSeeking] = useState(false);
  const [isDraggingVolume, setIsDraggingVolume] = useState(false);
  const [showSpeedMenu, setShowSpeedMenu] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  // 能力在首帧一次性读取即可；iOS Safari 没有画中画，按能力隐藏按钮，
  // 避免留下点了没反应的「死按钮」
  const [pipSupported] = useState(
    () => typeof document !== 'undefined' && document.pictureInPictureEnabled === true
  );

  // Ref mirror of isPlaying so the auto-hide timer callback reads a fresh value
  const isPlayingRef = useRef(false);
  useEffect(() => { isPlayingRef.current = isPlaying; }, [isPlaying]);

  // 全屏状态由 fullscreenchange 驱动：requestFullscreen 成功后组件不会自动
  // 重渲染，否则图标与 aria-label 永远停在「全屏」，看起来像按钮没生效
  useEffect(() => {
    const onFullscreenChange = () => setIsFullscreen(document.fullscreenElement === containerRef.current);
    document.addEventListener('fullscreenchange', onFullscreenChange);
    return () => document.removeEventListener('fullscreenchange', onFullscreenChange);
  }, []);

  // ===== Core video actions =====

  const togglePlay = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused || video.ended) {
      // 移动端 play() 可能被拒绝（解码失败、系统手势限制）；拒绝时不会触发
      // playing 事件，UI 状态由 video 事件监听回填，这里只需吞掉未处理的拒绝
      void video.play().catch(() => {});
    } else {
      video.pause();
    }
  }, []);

  const handleVolumeChange = useCallback((value: number) => {
    const video = videoRef.current;
    if (!video) return;
    const clamped = Math.max(0, Math.min(1, value));
    video.volume = clamped;
    video.muted = clamped === 0;
    setVolume(clamped);
    setIsMuted(clamped === 0);
  }, []);

  const toggleMute = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    if (video.muted) {
      video.muted = false;
      setIsMuted(false);
      if (video.volume === 0) {
        video.volume = 0.5;
        setVolume(0.5);
      }
    } else {
      video.muted = true;
      setIsMuted(true);
    }
  }, []);

  const toggleFullscreen = useCallback(async () => {
    const container = containerRef.current;
    const video = videoRef.current;
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
        return;
      }
      if (container?.requestFullscreen) {
        await container.requestFullscreen();
        return;
      }
    } catch {
      /* 容器全屏被拒绝时继续尝试视频元素的全屏回退 */
    }
    // iPhone 的 Safari 不支持元素全屏，只提供 video.webkitEnterFullscreen；
    // 不接这条回退，全屏按钮在手机上就是完全无响应的死按钮
    const legacy = video as (HTMLVideoElement & { webkitEnterFullscreen?: () => void }) | null;
    try {
      legacy?.webkitEnterFullscreen?.();
    } catch {
      /* 既不支持容器全屏也不支持视频全屏的设备保持原样 */
    }
  }, []);

  const togglePip = useCallback(async () => {
    const video = videoRef.current;
    if (!video || !document.pictureInPictureEnabled) return;
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
      } else {
        await video.requestPictureInPicture();
      }
    } catch {
      /* PiP unsupported or denied — ignore */
    }
  }, []);

  // ===== Auto-hide controls =====

  const scheduleHide = useCallback(() => {
    clearTimeout(hideTimerRef.current);
    hideTimerRef.current = setTimeout(() => {
      if (isPlayingRef.current) setShowControls(false);
    }, AUTO_HIDE_DELAY);
  }, []);

  // 单纯的「有交互」：唤回控件并重置自动隐藏计时。不关闭倍速菜单——
  // 触屏点击菜单项时 pointerdown 会冒泡到这里，若顺手关闭菜单，
  // 菜单会在 click 落到菜单项之前被卸载，选倍速就永远不会生效
  const markActive = useCallback(() => {
    setShowControls(true);
    clearTimeout(hideTimerRef.current);
    if (isPlayingRef.current) scheduleHide();
  }, [scheduleHide]);

  const handleActivity = useCallback(() => {
    markActive();
    setShowSpeedMenu(false);
  }, [markActive]);

  // ===== Seeking =====

  const seekToFraction = useCallback((fraction: number) => {
    const video = videoRef.current;
    if (!video || !duration) return;
    const t = Math.max(0, Math.min(1, fraction)) * duration;
    video.currentTime = t;
    setCurrentTime(t);
  }, [duration]);

  // 键盘操作进度条：原生 div 不是 slider，必须自己处理方向键，
  // 否则只有鼠标/触控用户能定位播放位置
  const handleProgressKeyDown = (e: React.KeyboardEvent) => {
    const video = videoRef.current;
    if (!video || !duration) return;
    switch (e.key) {
      case 'ArrowLeft':
      case 'ArrowDown':
        e.preventDefault();
        e.stopPropagation();
        seekToFraction((video.currentTime - SEEK_STEP) / duration);
        break;
      case 'ArrowRight':
      case 'ArrowUp':
        e.preventDefault();
        e.stopPropagation();
        seekToFraction((video.currentTime + SEEK_STEP) / duration);
        break;
      case 'Home':
        e.preventDefault();
        e.stopPropagation();
        seekToFraction(0);
        break;
      case 'End':
        e.preventDefault();
        e.stopPropagation();
        seekToFraction(1);
        break;
      case 'PageUp':
        e.preventDefault();
        e.stopPropagation();
        seekToFraction((video.currentTime + SEEK_STEP * 6) / duration);
        break;
      case 'PageDown':
        e.preventDefault();
        e.stopPropagation();
        seekToFraction((video.currentTime - SEEK_STEP * 6) / duration);
        break;
    }
    handleActivity();
  };

  const handleVolumeKeyDown = (e: React.KeyboardEvent) => {
    switch (e.key) {
      case 'ArrowLeft':
      case 'ArrowDown':
        e.preventDefault();
        e.stopPropagation();
        handleVolumeChange(effectiveVolume - VOLUME_STEP);
        break;
      case 'ArrowRight':
      case 'ArrowUp':
        e.preventDefault();
        e.stopPropagation();
        handleVolumeChange(effectiveVolume + VOLUME_STEP);
        break;
      case 'Home':
        e.preventDefault();
        e.stopPropagation();
        handleVolumeChange(0);
        break;
      case 'End':
        e.preventDefault();
        e.stopPropagation();
        handleVolumeChange(1);
        break;
    }
    handleActivity();
  };

  const handleProgressPointerDown = (e: React.PointerEvent) => {
    e.preventDefault();
    setIsSeeking(true);
    const bar = progressBarRef.current;
    if (!bar) return;
    const rect = bar.getBoundingClientRect();
    seekToFraction((e.clientX - rect.left) / rect.width);
  };

  // Global pointer move/up while seeking
  useEffect(() => {
    if (!isSeeking) return;
    const handleMove = (e: PointerEvent) => {
      const bar = progressBarRef.current;
      if (!bar) return;
      const rect = bar.getBoundingClientRect();
      seekToFraction((e.clientX - rect.left) / rect.width);
    };
    const handleUp = () => setIsSeeking(false);
    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', handleUp);
    return () => {
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleUp);
    };
  }, [isSeeking, seekToFraction]);

  // ===== Volume drag =====

  const handleVolumePointerDown = (e: React.PointerEvent) => {
    e.preventDefault();
    setIsDraggingVolume(true);
    const bar = volumeBarRef.current;
    if (!bar) return;
    const rect = bar.getBoundingClientRect();
    handleVolumeChange((e.clientX - rect.left) / rect.width);
  };

  useEffect(() => {
    if (!isDraggingVolume) return;
    const handleMove = (e: PointerEvent) => {
      const bar = volumeBarRef.current;
      if (!bar) return;
      const rect = bar.getBoundingClientRect();
      handleVolumeChange((e.clientX - rect.left) / rect.width);
    };
    const handleUp = () => setIsDraggingVolume(false);
    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', handleUp);
    return () => {
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleUp);
    };
  }, [isDraggingVolume, handleVolumeChange]);

  // ===== Video event listeners =====

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    const onTimeUpdate = () => setCurrentTime(video.currentTime);
    const onLoadedMetadata = () => {
      if (isVideoMetadataTooLarge(video.videoWidth, video.videoHeight, video.duration)) {
        setMetadataError(`视频尺寸或时长超出预览上限（${video.videoWidth}×${video.videoHeight}）`);
        setError(true);
        setIsLoading(false);
        // 释放解码器，避免继续为超限视频占用内存
        video.pause();
        video.removeAttribute('src');
        video.load();
        return;
      }
      setDuration(video.duration);
      setVolume(video.volume);
      setIsMuted(video.muted);
    };
    const onProgress = () => {
      if (video.buffered.length > 0) {
        setBuffered(video.buffered.end(video.buffered.length - 1));
      }
    };
    const onWaiting = () => setIsLoading(true);
    const onCanPlay = () => setIsLoading(false);
    const onPlaying = () => {
      setIsLoading(false);
      setIsPlaying(true);
      // 点播放按钮开始播放时 pointerdown 早于 playing 事件，那一刻 isPlayingRef
      // 还是 false，自动隐藏计时不会被排上；这里补排一次，否则控制条会一直盖在
      // 画面上直到用户再点一下
      scheduleHide();
    };
    const onPause = () => {
      setIsPlaying(false);
      // 暂停或播放结束时控制条必须可见，不能停留在自动隐藏后的不可见状态
      clearTimeout(hideTimerRef.current);
      setShowControls(true);
    };
    const onEnded = () => {
      setIsPlaying(false);
      clearTimeout(hideTimerRef.current);
      setShowControls(true);
    };
    const onError = () => {
      setError(true);
      setIsLoading(false);
    };
    const onVolume = () => {
      setVolume(video.volume);
      setIsMuted(video.muted);
    };

    video.addEventListener('timeupdate', onTimeUpdate);
    video.addEventListener('loadedmetadata', onLoadedMetadata);
    video.addEventListener('progress', onProgress);
    video.addEventListener('waiting', onWaiting);
    video.addEventListener('canplay', onCanPlay);
    video.addEventListener('playing', onPlaying);
    video.addEventListener('pause', onPause);
    video.addEventListener('ended', onEnded);
    video.addEventListener('error', onError);
    video.addEventListener('volumechange', onVolume);

    // 本地/高速来源可能在监听器挂上之前就已完成元数据加载，补齐一次当前状态，
    // 否则时长与加载态会永远停在初始值（进度条不可用、加载遮罩不消失）
    if (video.error) {
      onError();
    } else {
      if (video.readyState >= 1) onLoadedMetadata();
      if (video.readyState >= 2) setIsLoading(false);
      if (video.buffered.length > 0) onProgress();
      setIsPlaying(!video.paused && !video.ended);
    }

    return () => {
      video.removeEventListener('timeupdate', onTimeUpdate);
      video.removeEventListener('loadedmetadata', onLoadedMetadata);
      video.removeEventListener('progress', onProgress);
      video.removeEventListener('waiting', onWaiting);
      video.removeEventListener('canplay', onCanPlay);
      video.removeEventListener('playing', onPlaying);
      video.removeEventListener('pause', onPause);
      video.removeEventListener('ended', onEnded);
      video.removeEventListener('error', onError);
      video.removeEventListener('volumechange', onVolume);
    };
  }, [url, scheduleHide]);

  // Sync playback speed to the element
  useEffect(() => {
    if (videoRef.current) videoRef.current.playbackRate = playbackRate;
  }, [playbackRate]);

  // ===== Keyboard shortcuts =====

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;

      switch (e.key) {
        case ' ':
        case 'k':
        case 'K':
          e.preventDefault();
          togglePlay();
          handleActivity();
          break;
        case 'ArrowLeft':
          e.preventDefault();
          if (videoRef.current) videoRef.current.currentTime = Math.max(0, videoRef.current.currentTime - SEEK_STEP);
          handleActivity();
          break;
        case 'ArrowRight':
          e.preventDefault();
          if (videoRef.current) {
            videoRef.current.currentTime = Math.min(duration, videoRef.current.currentTime + SEEK_STEP);
          }
          handleActivity();
          break;
        case 'ArrowUp':
          e.preventDefault();
          if (videoRef.current) handleVolumeChange(videoRef.current.muted ? VOLUME_STEP : videoRef.current.volume + VOLUME_STEP);
          handleActivity();
          break;
        case 'ArrowDown':
          e.preventDefault();
          if (videoRef.current) handleVolumeChange(videoRef.current.volume - VOLUME_STEP);
          handleActivity();
          break;
        case 'f':
        case 'F':
          e.preventDefault();
          toggleFullscreen();
          break;
        case 'm':
        case 'M':
          e.preventDefault();
          toggleMute();
          handleActivity();
          break;
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [duration, togglePlay, toggleMute, toggleFullscreen, handleVolumeChange, handleActivity]);

  // ===== Click / double-click on video (distinguish via timer) =====

  // 控件隐藏时的第一次点击只负责唤回控件。pointerdown 先于 click 触发，
  // 此刻 showControls 还是旧值，用它记下意图，click 里跳过播放切换——
  // 否则「想唤出控件」的那一下会顺手把视频暂停/播放
  const suppressClickPlayRef = useRef(false);

  const handleVideoClick = () => {
    handleActivity();
    if (suppressClickPlayRef.current) {
      suppressClickPlayRef.current = false;
      return;
    }
    // 触屏没有可靠的双击全屏，等待 250ms 判双击只会让点击像「没反应」；
    // 精细指针保留延迟，用来区分单击播放与双击全屏
    if (window.matchMedia('(pointer: coarse)').matches) {
      togglePlay();
      return;
    }
    if (clickTimerRef.current) {
      clearTimeout(clickTimerRef.current);
      clickTimerRef.current = undefined;
      return; // double-click will handle this gesture
    }
    clickTimerRef.current = setTimeout(() => {
      clickTimerRef.current = undefined;
      togglePlay();
    }, 250);
  };

  const handleVideoDoubleClick = () => {
    if (clickTimerRef.current) {
      clearTimeout(clickTimerRef.current);
      clickTimerRef.current = undefined;
    }
    toggleFullscreen();
  };

  // Clean up timers on unmount
  useEffect(() => {
    return () => {
      clearTimeout(hideTimerRef.current);
      clearTimeout(clickTimerRef.current);
    };
  }, []);

  const progressPercent = duration ? (currentTime / duration) * 100 : 0;
  const bufferedPercent = duration ? (buffered / duration) * 100 : 0;
  const effectiveVolume = isMuted ? 0 : volume;

  return (
    <div
      ref={containerRef}
      className={`relative w-full bg-black overflow-hidden select-none ${embedded ? 'flex-1 min-h-0' : 'h-dvh'} ${showControls ? 'cursor-default' : 'cursor-none'}`}
      onPointerMove={markActive}
      onPointerDown={() => {
        suppressClickPlayRef.current = !showControls;
        markActive();
      }}
    >
      {/* Video element */}
      <video
        ref={videoRef}
        src={url}
        className="absolute inset-0 h-full w-full touch-manipulation object-contain bg-black"
        playsInline
        preload="auto"
        onClick={handleVideoClick}
        onDoubleClick={handleVideoDoubleClick}
      />

      {/* Click/double-click interaction layer sits below overlays */}
      {/* (video element itself handles click gestures) */}

      {/* Loading state */}
      {isLoading && !error && (
        <div className="absolute inset-0 flex items-center justify-center bg-black/50 z-30 pointer-events-none">
          <div className="text-center">
            <Loader2 className="animate-spin h-10 w-10 text-white mx-auto mb-3" aria-hidden="true" />
            <p className="text-sm text-white/90">正在加载视频…</p>
          </div>
        </div>
      )}

      {/* Error state */}
      {error && (
        <div className="absolute inset-0 flex items-center justify-center bg-background z-30">
          <div role="alert" className="text-center max-w-sm px-4">
            <AlertTriangle className="h-12 w-12 text-destructive mx-auto mb-3" aria-hidden="true" />
            <p className="text-base font-medium text-foreground mb-1">
              {metadataError ? '视频超出预览上限' : '视频加载失败'}
            </p>
            <p className="text-sm text-muted-foreground">
              {metadataError ?? '该视频无法解码或资源不可用。'}
            </p>
          </div>
        </div>
      )}

      {/* Centered play indicator when paused */}
      {!isPlaying && !isLoading && !error && (
        <div className="absolute inset-0 flex items-center justify-center pointer-events-none z-10">
          <div className="rounded-full bg-black/50 p-5 backdrop-blur-xs">
            <Play className="h-12 w-12 text-white" fill="white" aria-hidden="true" />
          </div>
        </div>
      )}

      {/* Top-left file name overlay */}
      <div
        className={`absolute top-0 left-0 right-0 z-20 p-4 bg-linear-to-b/srgb from-black/70 to-transparent transition-opacity duration-300 ${showControls ? 'opacity-100' : 'opacity-0'}`}
        onMouseMove={(e) => e.stopPropagation()}
      >
        <span className="text-sm text-white font-medium drop-shadow-md">{fileName}</span>
      </div>

      {/* Bottom controls bar：视频画面始终是深色背景，控件统一使用固定的浅色，
          不随明/暗主题取 text-foreground（浅色主题下会变成深色而看不清） */}
      <div
        className={`absolute bottom-0 left-0 right-0 z-20 bg-linear-to-t/srgb from-black/90 via-black/65 to-transparent pt-10 px-3 pb-[calc(0.75rem_+_env(safe-area-inset-bottom))] sm:px-4 transition-opacity duration-300 ${showControls ? 'opacity-100' : 'invisible opacity-0'}`}
        onMouseMove={(e) => e.stopPropagation()}
        onClick={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
      >
        {/* Progress bar：触屏下轨道只有 12px 高，用伪元素把命中区上下各扩 12px
            （共 36px），既不加粗轨道也不压到下方控制按钮 */}
        <div
          ref={progressBarRef}
          role="slider"
          tabIndex={0}
          aria-label="播放进度"
          aria-valuemin={0}
          aria-valuemax={Math.max(0, Math.round(duration))}
          aria-valuenow={Math.round(currentTime)}
          aria-valuetext={`${formatTime(currentTime)} / ${formatTime(duration)}`}
          aria-orientation="horizontal"
          className="group relative mb-3 h-2 cursor-pointer touch-none rounded-full bg-white/30 transition-[height] hover:h-3 pointer-coarse:h-3 pointer-coarse:before:absolute pointer-coarse:before:inset-x-0 pointer-coarse:before:-top-3 pointer-coarse:before:h-9 pointer-coarse:before:content-[''] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
          onPointerDown={handleProgressPointerDown}
          onKeyDown={handleProgressKeyDown}
        >
          {/* Buffered */}
          <div
            className="absolute inset-y-0 left-0 rounded-full bg-white/40"
            style={{ width: `${bufferedPercent}%` }}
          />
          {/* Played */}
          <div
            className="absolute inset-y-0 left-0 rounded-full bg-white"
            style={{ width: `${progressPercent}%` }}
          />
          {/* Thumb */}
          <div
            className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 h-3.5 w-3.5 rounded-full bg-white opacity-0 group-hover:opacity-100 transition-opacity shadow"
            style={{ left: `${progressPercent}%` }}
          />
        </div>

        {/* Controls row */}
        <div className="flex items-center gap-2 sm:gap-3">
          {/* Left cluster */}
          <div className="flex min-w-0 items-center gap-1 sm:gap-2">
            {/* Play / Pause */}
            <button
              onClick={togglePlay}
              className="rounded-full p-1.5 text-white hover:bg-white/20 transition-colors pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
              aria-label={isPlaying ? '暂停' : '播放'}
              title={isPlaying ? '暂停 (Space)' : '播放 (Space)'}
            >
              {isPlaying ? <Pause className="h-5 w-5" aria-hidden="true" /> : <Play className="h-5 w-5" aria-hidden="true" />}
            </button>

            {/* Volume */}
            <div className="flex items-center gap-1 sm:gap-1.5">
              <button
                onClick={toggleMute}
                className="rounded-full p-1.5 text-white hover:bg-white/20 transition-colors pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
                aria-label={isMuted ? '取消静音' : '静音'}
                title={isMuted ? '取消静音 (M)' : '静音 (M)'}
              >
                {effectiveVolume === 0 ? (
                  <VolumeX className="h-5 w-5" aria-hidden="true" />
                ) : (
                  <Volume2 className="h-5 w-5" aria-hidden="true" />
                )}
              </button>
              <div
                ref={volumeBarRef}
                role="slider"
                tabIndex={0}
                aria-label="音量"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(effectiveVolume * 100)}
                aria-valuetext={`${Math.round(effectiveVolume * 100)}%`}
                aria-orientation="horizontal"
                className="group relative hidden h-1.5 w-20 cursor-pointer touch-none rounded-full bg-white/30 hover:h-2.5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white transition-[height] sm:block"
                onPointerDown={handleVolumePointerDown}
                onKeyDown={handleVolumeKeyDown}
              >
                <div
                  className="absolute inset-y-0 left-0 rounded-full bg-white"
                  style={{ width: `${effectiveVolume * 100}%` }}
                />
                <div
                  className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 h-3 w-3 rounded-full bg-white opacity-0 group-hover:opacity-100 transition-opacity"
                  style={{ left: `${effectiveVolume * 100}%` }}
                />
              </div>
            </div>

            {/* Time display */}
            <span className="ml-0.5 whitespace-nowrap text-xs text-white/90 tabular-nums sm:ml-1">
              {formatTime(currentTime)} / {formatTime(duration)}
            </span>
          </div>

          {/* Spacer */}
          <div className="flex-1" />

          {/* Right cluster */}
          <div className="flex shrink-0 items-center gap-0.5 relative sm:gap-1">
            {/* Playback speed */}
            <div className="relative">
              <button
                onClick={() => setShowSpeedMenu((v) => !v)}
                className="rounded px-2 py-1 text-xs font-medium text-white hover:bg-white/20 transition-colors min-w-[40px] pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
                aria-label="播放速度"
                title="播放速度"
                aria-expanded={showSpeedMenu}
              >
                {playbackRate}x
              </button>
              {showSpeedMenu && (
                <div className="absolute bottom-full right-0 mb-2 rounded-md bg-card border border-border shadow-lg overflow-hidden">
                  {SPEED_OPTIONS.map((speed) => (
                    <button
                      key={speed}
                      onClick={() => {
                        setPlaybackRate(speed);
                        setShowSpeedMenu(false);
                      }}
                      className={`block w-full px-4 py-1.5 text-left text-xs transition-colors hover:bg-secondary pointer-coarse:min-h-[44px] ${playbackRate === speed ? 'font-semibold text-accent-text' : 'text-foreground'}`}
                    >
                      {speed}x
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* Picture-in-Picture：iOS Safari 不支持画中画，能力检测不通过时
                不渲染按钮，避免出现一个点了没有任何反应的死按钮 */}
            {pipSupported && (
              <button
                onClick={togglePip}
                className="rounded-full p-1.5 text-white hover:bg-white/20 transition-colors pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
                aria-label="画中画"
                title="画中画"
              >
                <PictureInPicture2 className="h-5 w-5" aria-hidden="true" />
              </button>
            )}

            {/* Fullscreen：图标与 aria-label 跟随 fullscreenchange 的组件状态，
                不能再直接读 document.fullscreenElement——那个值变化不会触发重渲染，
                按钮看起来就永远停在「全屏」，像是没生效 */}
            <button
              onClick={toggleFullscreen}
              className="rounded-full p-1.5 text-white hover:bg-white/20 transition-colors pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
              aria-label={isFullscreen ? '退出全屏' : '全屏'}
              title={isFullscreen ? '退出全屏 (F)' : '全屏 (F)'}
            >
              {isFullscreen ? (
                <Minimize className="h-5 w-5" aria-hidden="true" />
              ) : (
                <Maximize className="h-5 w-5" aria-hidden="true" />
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
