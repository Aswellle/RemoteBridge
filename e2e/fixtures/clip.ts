import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import path from 'node:path';

/**
 * 可解码的短视频素材。
 *
 * 播放器用例需要真实的时长元数据（进度条的 `aria-valuemax` 来自 `duration`），
 * 一段随手写的字节流不足以让浏览器解析出元数据。这里不提交二进制，改为用
 * ffmpeg 的合成源在运行时生成：内容确定、体积固定，也不会让仓库多一个不可
 * review 的二进制文件。
 *
 * 产物放在 `.cache/`（已 gitignore），同一个工作区重复运行时复用。
 * 找不到 ffmpeg 时抛出明确错误，由用例决定跳过而不是伪装成通过。
 */

const CLIP_DIR = path.join(process.cwd(), '.cache', 'e2e-fixtures');
const CLIP_PATH = path.join(CLIP_DIR, 'clip.mp4');

/** 2 秒、160x120、10fps 的合成测试图：体积约 50KB，足够解析时长又不会拖慢用例 */
const GENERATE_ARGS = [
  '-y',
  '-loglevel', 'error',
  '-f', 'lavfi',
  '-i', 'testsrc2=s=160x120:d=2:r=10',
  '-c:v', 'libx264',
  '-preset', 'ultrafast',
  '-pix_fmt', 'yuv420p',
  '-movflags', '+faststart',
  CLIP_PATH,
];

/** 允许用环境变量指定 ffmpeg 路径（Windows 上常见于非 PATH 安装） */
export function ffmpegPath(): string {
  return process.env.FFMPEG_PATH?.trim() || 'ffmpeg';
}

/** ffmpeg 是否可用；不可用时由用例显式跳过，而不是伪装成通过 */
export function hasFfmpeg(): boolean {
  try {
    execFileSync(ffmpegPath(), ['-version'], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

/**
 * 返回可用的视频素材路径，必要时生成。
 *
 * @throws 找不到 ffmpeg，或生成过程失败
 */
export function ensureClip(): string {
  if (existsSync(CLIP_PATH) && statSync(CLIP_PATH).size > 0) {
    return CLIP_PATH;
  }
  mkdirSync(CLIP_DIR, { recursive: true });
  try {
    execFileSync(ffmpegPath(), GENERATE_ARGS, { stdio: 'pipe' });
  } catch (err) {
    throw new Error(
      `生成视频素材失败，需要可用的 ffmpeg（可用 FFMPEG_PATH 指定路径）：${(err as Error).message}`,
    );
  }
  if (!existsSync(CLIP_PATH) || statSync(CLIP_PATH).size === 0) {
    throw new Error('ffmpeg 执行完成但没有产出视频素材');
  }
  return CLIP_PATH;
}
