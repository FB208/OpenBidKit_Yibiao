const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createConfigStore } = require('../electron/services/configStore.cjs');

test('旧配置升级后，两区 MiniMax 文本档案独立保存', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'yibiao-minimax-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const app = { getPath: () => directory, isPackaged: true };
  const store = createConfigStore(app);
  const existing = store.load();
  delete existing.text_model_profiles.minimax;
  delete existing.text_model_profiles['minimax-cn'];
  fs.writeFileSync(store.getConfigFilePath(), JSON.stringify(existing));

  const migrated = store.load();
  assert.equal(migrated.text_model_provider, existing.text_model_provider);
  assert.deepEqual(migrated.text_model_profiles.deepseek, existing.text_model_profiles.deepseek);
  for (const [provider, url] of [
    ['minimax-cn', 'https://api.minimax.cn/v1'],
    ['minimax', 'https://api.minimax.io/v1'],
  ]) {
    store.save({ text_model_provider: provider, api_key: provider });
    const config = createConfigStore(app).load();
    assert.equal(config.base_url, url);
    assert.equal(config.model_name, 'MiniMax-M4');
    assert.equal(config.context_length_limit, 1000000);
    assert.equal(config.output_token_limit, 262144);
    assert.equal(config.multimodal_enabled, true);
    assert.equal(config.reasoning_effort, '');
  }

  store.save({ text_model_provider: 'minimax-cn', model_name: 'custom-model' });
  const config = createConfigStore(app).load();
  assert.equal(config.api_key, 'minimax-cn');
  assert.equal(config.model_name, 'custom-model');
  assert.equal(config.text_model_profiles.minimax.api_key, 'minimax');
  assert.equal(config.text_model_profiles.minimax.model_name, 'MiniMax-M4');
});
