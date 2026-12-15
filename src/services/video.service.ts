/**
 * Public API for video processing — re-exports pipeline + AI modules.
 */
export {
  createVideo,
  createVideoWithCredits,
  getVideoById,
  getVideosByUserId,
  getVideosCountByUserId,
  updateVideo,
  startVideoDownload,
  startAnalysis,
  reapVideo,
  pollJob,
  getFailedVideos,
} from './video-pipeline.service';

export {
  formatRawTranscription,
  generateAIInsights,
} from './video-ai.service';

export { getVideoTrace } from '../lib/log-video-event';
