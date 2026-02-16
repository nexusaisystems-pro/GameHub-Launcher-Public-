export interface DownloadRequest {
  workshopIds: string[];
  onProgress?: (progress: DownloadProgress) => void;
  onComplete?: (result: DownloadResult) => void;
}

export interface DownloadProgress {
  workshopId: string;
  name: string;
  state: 'queued' | 'subscribing' | 'downloading' | 'verifying' | 'complete' | 'error';
  bytesDownloaded: number;
  bytesTotal: number;
  progress: number; // 0-100
  currentMod: number;
  totalMods: number;
  overallProgress: number; // 0-100
  error?: string;
}

export interface DownloadResult {
  success: boolean;
  downloaded: string[];
  failed: Array<{ workshopId: string; error: string }>;
  totalDownloaded: number;
  totalSize: number;
}

export interface ModDownloaderConfig {
  maxConcurrent: number;
  retryAttempts: number;
  retryDelayMs: number;
  verifyAfterDownload: boolean;
}

const DEFAULT_CONFIG: ModDownloaderConfig = {
  maxConcurrent: 1,
  retryAttempts: 3,
  retryDelayMs: 2000,
  verifyAfterDownload: true,
};

export class ModDownloader {
  private config: ModDownloaderConfig;
  private electronAPI: any;
  private aborted = false;

  constructor(electronAPI: any, config: Partial<ModDownloaderConfig> = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config };
    this.electronAPI = electronAPI;
  }

  abort(): void {
    this.aborted = true;
  }

  async downloadMods(request: DownloadRequest): Promise<DownloadResult> {
    this.aborted = false;
    const { workshopIds, onProgress, onComplete } = request;

    const downloaded: string[] = [];
    const failed: Array<{ workshopId: string; error: string }> = [];
    let totalSize = 0;

    if (!this.electronAPI) {
      const result: DownloadResult = {
        success: false,
        downloaded: [],
        failed: workshopIds.map(id => ({ workshopId: id, error: 'Electron API not available' })),
        totalDownloaded: 0,
        totalSize: 0,
      };
      onComplete?.(result);
      return result;
    }

    const numericIds = workshopIds.map(id => parseInt(id, 10)).filter(id => !isNaN(id));

    try {
      console.log(`[ModDownloader] Subscribing to ${numericIds.length} mods...`);
      const subscribeResult = await this.electronAPI.subscribeToMods({ modIds: numericIds });

      if (!subscribeResult.success) {
        throw new Error(subscribeResult.error || 'Failed to subscribe to mods');
      }
    } catch (err: any) {
      console.error('[ModDownloader] Subscribe failed:', err);
      const result: DownloadResult = {
        success: false,
        downloaded: [],
        failed: workshopIds.map(id => ({ workshopId: id, error: err.message })),
        totalDownloaded: 0,
        totalSize: 0,
      };
      onComplete?.(result);
      return result;
    }

    let pollAttempts = 0;
    const maxPollAttempts = 300; // 5 minutes max at 1s intervals
    const pollIntervalMs = 1000;

    while (pollAttempts < maxPollAttempts && !this.aborted) {
      pollAttempts++;

      try {
        const progressResult = await this.electronAPI.getModsDownloadProgress({ modIds: workshopIds });

        if (!progressResult.success || !progressResult.progress) {
          await this.sleep(pollIntervalMs);
          continue;
        }

        let allComplete = true;
        let completedCount = 0;

        for (const workshopId of workshopIds) {
          const modProgress = progressResult.progress[workshopId];
          if (!modProgress) {
            allComplete = false;
            continue;
          }

          if (modProgress.state === 'installed') {
            completedCount++;
            if (!downloaded.includes(workshopId)) {
              downloaded.push(workshopId);
              if (modProgress.installInfo?.sizeOnDisk) {
                totalSize += modProgress.installInfo.sizeOnDisk;
              }
            }
          } else if (modProgress.state === 'error') {
            completedCount++;
            if (!failed.some(f => f.workshopId === workshopId)) {
              failed.push({ workshopId, error: modProgress.error || 'Download failed' });
            }
          } else {
            allComplete = false;
          }

          onProgress?.({
            workshopId,
            name: `Mod ${workshopId}`,
            state: this.mapState(modProgress.state),
            bytesDownloaded: modProgress.downloadInfo?.bytesDownloaded || 0,
            bytesTotal: modProgress.downloadInfo?.bytesTotal || 0,
            progress: modProgress.downloadInfo?.progress || 0,
            currentMod: completedCount + 1,
            totalMods: workshopIds.length,
            overallProgress: Math.round((completedCount / workshopIds.length) * 100),
          });
        }

        if (allComplete) break;
      } catch (err) {
        console.error('[ModDownloader] Progress poll error:', err);
      }

      await this.sleep(pollIntervalMs);
    }

    const result: DownloadResult = {
      success: failed.length === 0 && downloaded.length === workshopIds.length,
      downloaded,
      failed,
      totalDownloaded: downloaded.length,
      totalSize,
    };

    onComplete?.(result);
    return result;
  }

  private mapState(state: string): DownloadProgress['state'] {
    switch (state) {
      case 'installed': return 'complete';
      case 'downloading': return 'downloading';
      case 'pending': return 'subscribing';
      case 'subscribed': return 'subscribing';
      case 'error': return 'error';
      default: return 'queued';
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }
}

export function formatDownloadSize(bytes: number): string {
  if (bytes === 0) return '0 B';
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1) return `${gb.toFixed(2)} GB`;
  const mb = bytes / (1024 * 1024);
  if (mb >= 1) return `${mb.toFixed(1)} MB`;
  const kb = bytes / 1024;
  return `${kb.toFixed(0)} KB`;
}
