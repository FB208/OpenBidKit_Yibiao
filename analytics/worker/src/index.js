import { corsHeaders, json } from './http.js';
import { handleAdminAds, handlePublicAds } from './routes/ads.js';
import { handleAgentRuntime } from './routes/agentRuntime.js';
import { handleAdminChangelogs, handlePublicChangelogLatest, handlePublicChangelogs } from './routes/changelog.js';
import { handleClients, handleClientDetail, handleIpStats } from './routes/clients.js';
import { handleConfigUsage, handleModelTrend, handleModelUsage } from './routes/configUsage.js';
import { handleGitHubRepoStats } from './routes/githubRepoStats.js';
import { handleHealth } from './routes/health.js';
import { handleAdminIpBlocks, handlePublicIpBlocks } from './routes/ipBlocks.js';
import { handleAdminVersionBlocks } from './routes/versionBlocks.js';
import { handleLatest } from './routes/latest.js';
import { handleLicenseActivate, handleLicenseConfig, handleOfflineLicense } from './routes/license.js';
import { handleAdminModelInfoCache, handleAdminModelInfoOverride, handlePublicModelInfo } from './routes/modelInfo.js';
import { handleAdminNotice, handlePublicNotice, handlePublicNoticeDelivered, handlePublicNoticeLatest, handlePublicNotices } from './routes/notice.js';
import { handleOverview } from './routes/overview.js';
import { handleProjects } from './routes/projects.js';
import { handlePublicModelTrendSvg } from './routes/publicModelTrend.js';
import { handleRetention } from './routes/retention.js';
import { handleAdminResources, handlePublicResources, handleResourceImage } from './routes/resources.js';
import { handleAdminPluginSync, handleAdminPlugins, handlePublicPluginDownload, handlePublicPlugins } from './routes/plugins.js';
import { handleAdminDependencies, handlePublicDependencies, handlePublicDependencyDownload } from './routes/dependencies.js';
import { handleAdminSystemSettings, handlePublicSystemSettings } from './routes/systemSettings.js';
import { handleTrack } from './routes/track.js';
import { handleTraffic } from './routes/traffic.js';
import { MODEL_INFO_SYNC_CRON } from './constants.js';
import { syncModelInfoCache } from './services/modelInfoCache.js';
import { isRequestIpBlocked } from './services/ipBlockStore.js';
import {
  OVERVIEW_AI_TOTALS_CRON,
  refreshOverviewAiTotals,
  rollupYesterdayCronStage,
} from './services/analyticsStatsStore.js';

const routes = new Map([
  ['/health', (request, env) => handleHealth(env)],
  ['/ip-blocks', handlePublicIpBlocks],
  ['/track', handleTrack],
  ['/license/activate', handleLicenseActivate],
  ['/notice', handlePublicNotice],
  ['/notice/delivered', handlePublicNoticeDelivered],
  ['/notices', handlePublicNotices],
  ['/notices/latest', handlePublicNoticeLatest],
  ['/changelogs', handlePublicChangelogs],
  ['/changelogs/latest', handlePublicChangelogLatest],
  ['/model-info', handlePublicModelInfo],
  ['/resources', handlePublicResources],
  ['/resource-image', handleResourceImage],
  ['/system-settings', handlePublicSystemSettings],
  ['/ads', handlePublicAds],
  ['/plugins', handlePublicPlugins],
  ['/plugins/download', handlePublicPluginDownload],
  ['/dependencies', handlePublicDependencies],
  ['/dependencies/download', handlePublicDependencyDownload],
  ['/public/model-trend.svg', handlePublicModelTrendSvg],
  ['/api/projects', handleProjects],
  ['/api/notice', handleAdminNotice],
  ['/api/changelogs', handleAdminChangelogs],
  ['/api/model-info-cache', handleAdminModelInfoCache],
  ['/api/model-info-cache/override', handleAdminModelInfoOverride],
  ['/api/resources', handleAdminResources],
  ['/api/plugins', handleAdminPlugins],
  ['/api/plugins/sync', handleAdminPluginSync],
  ['/api/dependencies', handleAdminDependencies],
  ['/api/system-settings', handleAdminSystemSettings],
  ['/api/ads', handleAdminAds],
  ['/api/overview', handleOverview],
  ['/api/clients', handleClients],
  ['/api/client-detail', handleClientDetail],
  ['/api/ip-stats', handleIpStats],
  ['/api/traffic', handleTraffic],
  ['/api/latest', handleLatest],
  ['/api/license-config', handleLicenseConfig],
  ['/api/license/offline', handleOfflineLicense],
  ['/api/retention', handleRetention],
  ['/api/config-usage', handleConfigUsage],
  ['/api/model-usage', handleModelUsage],
  ['/api/model-trend', handleModelTrend],
  ['/api/agent-runtime', handleAgentRuntime],
  ['/api/github-repo-stats', handleGitHubRepoStats],
  ['/api/ip-blocks', handleAdminIpBlocks],
  ['/api/version-blocks', handleAdminVersionBlocks],
]);

export default {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    const url = new URL(request.url);
    if (url.pathname !== '/ip-blocks' && !url.pathname.startsWith('/api/') && !url.pathname.startsWith('/public/') && await isRequestIpBlocked(env, request)) {
      return new Response(null, { status: 204, headers: corsHeaders });
    }
    const handler = routes.get(url.pathname);
    if (handler) {
      return handler(request, env, url, ctx);
    }

    return json({ code: 404, message: 'not found' }, { status: 404 });
  },

  async scheduled(event, env) {
    const cron = event?.cron || '';
    if (cron === MODEL_INFO_SYNC_CRON) {
      await syncModelInfoCache(env, 'cron');
      return;
    }
    await rollupYesterdayCronStage(env, cron);
    if (cron === OVERVIEW_AI_TOTALS_CRON) {
      try {
        await refreshOverviewAiTotals(env);
      } catch (error) {
        console.error('[analytics] overview AI totals refresh failed', error?.message || String(error));
      }
    }
  },
};
