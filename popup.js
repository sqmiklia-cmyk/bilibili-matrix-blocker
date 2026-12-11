// popup控制面板逻辑

const DEFAULT_CONFIG = {
  enabled: true,
  autoBlockConfirmed: true,
  enableLayer1: false,
  enableLayer3: true,
  showStats: true,
  manualBlockMode: false,
  biliDislikeOnBlock: true,
  followerProtect: 100000,
  maxAnalyzePerPage: 4,
  lightMinScore: 2,
  boomPlayThreshold: 5000,
  boomDanmakuMax: 0,
  lowDanmakuRatio: 0.0005,
  lowDanmakuMinPlay: 1000,
  lowPlayMin: 300,
  lowPlayMax: 5000,
  weightBoomZero: 4,
  weightLowDanmaku: 1,
  weightLowPlay: 1,
  weightClickbait: 2,
  weightClickbaitSingle: 1,
  analyzeDelayMs: 800,
  rateLimitCooldownMs: 300000,
};

// 数值型参数（id与config键一致，自动绑定）
const NUMBER_KEYS = [
  'followerProtect', 'maxAnalyzePerPage', 'analyzeDelayMs', 'rateLimitCooldownMs',
  'lightMinScore', 'boomPlayThreshold', 'boomDanmakuMax', 'lowDanmakuRatio', 'lowDanmakuMinPlay',
  'lowPlayMin', 'lowPlayMax',
  'weightBoomZero', 'weightLowDanmaku', 'weightLowPlay', 'weightClickbait', 'weightClickbaitSingle',
];

let config = { ...DEFAULT_CONFIG };
let blacklist = new Set();
let whitelist = new Set();
let nameBlacklist = new Set();

// 加载数据
function loadData() {
  chrome.storage.local.get(['config', 'blacklist', 'whitelist', 'nameBlacklist'], (result) => {
    if (result.config) config = { ...DEFAULT_CONFIG, ...result.config };
    if (result.blacklist) blacklist = new Set(result.blacklist);
    if (result.whitelist) whitelist = new Set(result.whitelist);
    if (result.nameBlacklist) nameBlacklist = new Set(result.nameBlacklist);
    render();
  });
}

function render() {
  document.getElementById('enabled').checked = config.enabled;
  document.getElementById('manualBlockMode').checked = config.manualBlockMode;
  document.getElementById('biliDislikeOnBlock').checked = config.biliDislikeOnBlock;
  document.getElementById('enableLayer1').checked = config.enableLayer1;
  document.getElementById('enableLayer3').checked = config.enableLayer3;
  document.getElementById('showStats').checked = config.showStats;
  NUMBER_KEYS.forEach(key => {
    const el = document.getElementById(key);
    if (el) el.value = config[key] ?? DEFAULT_CONFIG[key];
  });
  document.getElementById('blacklistCount').textContent = blacklist.size;
  document.getElementById('whitelistCount').textContent = whitelist.size;
}

function saveConfig() {
  chrome.storage.local.set({ config });
}

// 绑定事件
document.getElementById('enabled').addEventListener('change', (e) => {
  config.enabled = e.target.checked;
  saveConfig();
});

document.getElementById('manualBlockMode').addEventListener('change', (e) => {
  config.manualBlockMode = e.target.checked;
  saveConfig();
});

document.getElementById('biliDislikeOnBlock').addEventListener('change', (e) => {
  config.biliDislikeOnBlock = e.target.checked;
  saveConfig();
});

document.getElementById('enableLayer1').addEventListener('change', (e) => {
  config.enableLayer1 = e.target.checked;
  saveConfig();
});

document.getElementById('enableLayer3').addEventListener('change', (e) => {
  config.enableLayer3 = e.target.checked;
  saveConfig();
});

document.getElementById('showStats').addEventListener('change', (e) => {
  config.showStats = e.target.checked;
  saveConfig();
});

// 数值参数统一绑定
NUMBER_KEYS.forEach(key => {
  const el = document.getElementById(key);
  if (!el) return;
  el.addEventListener('change', (e) => {
    const v = parseFloat(e.target.value);
    config[key] = isNaN(v) ? DEFAULT_CONFIG[key] : v;
    saveConfig();
  });
});

// 导出黑名单
document.getElementById('exportBtn').addEventListener('click', () => {
  const data = {
    blacklist: Array.from(blacklist),
    whitelist: Array.from(whitelist),
    nameBlacklist: Array.from(nameBlacklist),
    exportTime: new Date().toISOString(),
    version: '1.1',
  };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `bilibili-matrix-blacklist-${Date.now()}.json`;
  a.click();
  URL.revokeObjectURL(url);
});

// 导入黑名单
document.getElementById('importBtn').addEventListener('click', () => {
  document.getElementById('importFile').click();
});

document.getElementById('importFile').addEventListener('change', (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = (evt) => {
    try {
      const data = JSON.parse(evt.target.result);
      if (Array.isArray(data.blacklist)) {
        data.blacklist.forEach(uid => blacklist.add(String(uid)));
      }
      if (Array.isArray(data.whitelist)) {
        data.whitelist.forEach(uid => whitelist.add(String(uid)));
      }
      if (Array.isArray(data.nameBlacklist)) {
        data.nameBlacklist.forEach(n => nameBlacklist.add(String(n)));
      }
      chrome.storage.local.set({
        blacklist: Array.from(blacklist),
        whitelist: Array.from(whitelist),
        nameBlacklist: Array.from(nameBlacklist),
      });
      document.getElementById('blacklistInfo').textContent = `导入成功！黑名单+${data.blacklist?.length || 0}条`;
      render();
    } catch (err) {
      document.getElementById('blacklistInfo').textContent = '导入失败：JSON格式错误';
    }
  };
  reader.readAsText(file);
});

// 清空黑名单
document.getElementById('clearBtn').addEventListener('click', () => {
  if (confirm('确定清空黑名单？此操作不可撤销。')) {
    blacklist.clear();
    nameBlacklist.clear();
    chrome.storage.local.set({ blacklist: [], nameBlacklist: [] });
    render();
  }
});

loadData();
