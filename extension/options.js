const providerEl    = document.getElementById('provider');
const apiKeyEl      = document.getElementById('apiKey');
const ollamaModelEl = document.getElementById('ollamaModel');
const claudeModelEl = document.getElementById('claudeModel');
const claudeGroup   = document.getElementById('claudeGroup');
const groqGroup     = document.getElementById('groqGroup');
const ollamaGroup   = document.getElementById('ollamaGroup');
const saveBtn       = document.getElementById('save');
const statusEl      = document.getElementById('status');

function toggleGroups() {
  const p = providerEl.value;
  claudeGroup.classList.toggle('hidden', p !== 'claude');
  groqGroup.classList.toggle('hidden',   p !== 'groq');
  ollamaGroup.classList.toggle('hidden', p !== 'ollama');
}

(async () => {
  const {
    provider    = 'claude',
    groqApiKey  = '',
    ollamaModel = 'qwen3:14b',
    claudeModel = 'sonnet',
  } = await chrome.storage.local.get(['provider', 'groqApiKey', 'ollamaModel', 'claudeModel']);

  providerEl.value    = provider;
  apiKeyEl.value      = groqApiKey;
  ollamaModelEl.value = ollamaModel;
  claudeModelEl.value = claudeModel;
  toggleGroups();
})();

providerEl.addEventListener('change', toggleGroups);

saveBtn.addEventListener('click', async () => {
  await chrome.storage.local.set({
    provider:    providerEl.value,
    groqApiKey:  apiKeyEl.value.trim(),
    ollamaModel: ollamaModelEl.value.trim() || 'qwen3:14b',
    claudeModel: claudeModelEl.value,
  });
  statusEl.classList.add('visible');
  setTimeout(() => statusEl.classList.remove('visible'), 1500);
});
