import { Router } from 'express';

import { config } from '../config.js';
import { getModelStatus } from '../services/modelDownloader.js';
import { checkFfmpegAvailable, fileExists, FFMPEG_MISSING_MESSAGE } from '../services/whisper.js';
import { getCudaStatus } from '../services/cudaDownloader.js';
import { gpuState } from '../services/gpuBackend.js';
import { detectNvidiaGpu } from '../services/nvidiaDetect.js';

const router = Router();

router.get('/health', async (_req, res) => {
  const [whisperAvailable, modelAvailable, ffmpegAvailable] = await Promise.all([
    fileExists(config.whisperBinPath),
    fileExists(config.whisperModelPath),
    checkFfmpegAvailable(),
  ]);

  const ms = getModelStatus();
  res.json({
    status: 'ok',
    whisperAvailable,
    modelAvailable,
    modelPath: config.whisperModelPath,
    modelError: ms.error,
    ffmpegAvailable,
    ffmpegMessage: ffmpegAvailable ? null : FFMPEG_MISSING_MESSAGE,
    gpuBackend: gpuState.backend(),
    gpuEngine: config.whisperGpuEngine,
    gpuEnginePinned: !!process.env.WHISPER_GPU_ENGINE?.trim(),
    nvidiaGpu: detectNvidiaGpu(),
    cudaStatus: getCudaStatus().state,
  });
});

export default router;
