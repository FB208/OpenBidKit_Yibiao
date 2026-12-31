const retryableStatuses = new Set([429, 500, 502, 503, 504]);
const MAX_ATTEMPTS = 4;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function compactSql(sql) {
  return String(sql || '').replace(/\s+/g, ' ').trim().slice(0, 500);
}

// 执行 Analytics Engine SQL 查询；requireExact=true 时校验 x-abr-multiplier=1，遇到降采样退避重试并在耗尽后抛错。
export async function queryAnalytics(env, sql, options = {}) {
  if (!env.ACCOUNT_ID || !env.ANALYTICS_API_TOKEN) {
    throw new Error('missing analytics api config');
  }

  const requireExact = Boolean(options.requireExact);
  const api = `https://api.cloudflare.com/client/v4/accounts/${env.ACCOUNT_ID}/analytics_engine/sql`;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const response = await fetch(api, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.ANALYTICS_API_TOKEN}`,
      },
      body: sql,
    });
    const text = await response.text();

    if (response.ok) {
      const rawMultiplier = Number(response.headers.get('x-abr-multiplier'));
      const abrMultiplier = Number.isFinite(rawMultiplier) && rawMultiplier > 0 ? rawMultiplier : 1;
      const queryId = response.headers.get('x-query-id') || '';

      if (abrMultiplier > 1) {
        const message = `Analytics Engine query returned ABR sampled result: x-abr-multiplier=${abrMultiplier}; queryId=${queryId}; attempt=${attempt}; sql=${compactSql(sql)}`;
        if (requireExact) {
          if (attempt < MAX_ATTEMPTS) {
            console.warn(`[analytics] ${message}; retrying`);
            await sleep(1000 * attempt);
            continue;
          }
          throw new Error(message);
        }
        console.warn(`[analytics] ${message}`);
      }

      try {
        return JSON.parse(text);
      } catch (error) {
        throw new Error(`Analytics Engine query returned invalid JSON: ${error?.message || String(error)}; sql=${compactSql(sql)}`);
      }
    }

    const retryable = retryableStatuses.has(response.status) && attempt < MAX_ATTEMPTS;
    const message = `Analytics Engine query failed: status=${response.status}; attempt=${attempt}; body=${text.slice(0, 1000)}; sql=${compactSql(sql)}`;
    if (!retryable) {
      throw new Error(message);
    }

    console.warn(`[analytics] ${message}; retrying`);
    await sleep(500 * attempt);
  }

  throw new Error(`Analytics Engine query failed after retries; sql=${compactSql(sql)}`);
}
