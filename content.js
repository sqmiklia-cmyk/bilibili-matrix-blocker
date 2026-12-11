/**
 * B站矩阵账号屏蔽器 - content script
 * 负责：首页视频卡片扫描、第一层特征评分、屏蔽渲染、与background通信
 */

(function () {
  'use strict';

  // ============ 配置 ============
  const DEFAULT_CONFIG = {
    enabled: true,
    autoBlockConfirmed: true,   // 确认矩阵后自动屏蔽
    enableLayer1: false,        // 重复内容检测（关掉：搜索API同样易限流）
    enableLayer3: true,         // UP主行为深度分析（核心）
    showStats: true,            // 显示统计浮窗
    manualBlockMode: false,     // 手动屏蔽模式：每张卡片显示屏蔽按钮
    biliDislikeOnBlock: true,   // 点击屏蔽时同步提交B站"不想看此UP主"
    followerProtect: 100000,    // 粉丝数保护阈值（超过此数不屏蔽）
    maxAnalyzePerPage: 4,       // 每页最多分析4个UP主（防限流）
    // ---- 轻度评分阈值 ----
    lightMinScore: 2,           // 轻度标记最低分（低于此分不标记）
    boomPlayThreshold: 5000,    // 爆款播放门槛
    boomDanmakuMax: 0,          // 爆款弹幕上限（0=零弹幕才算爆款异常）
    lowDanmakuRatio: 0.0005,    // 弹幕率过低阈值（弹幕/播放）
    lowDanmakuMinPlay: 1000,    // 计算弹幕率时的最低播放量
    lowPlayMin: 300,            // 低播放区间下限
    lowPlayMax: 5000,           // 低播放区间上限
    // ---- 轻度评分权重 ----
    weightBoomZero: 4,          // 爆款零弹幕
    weightLowDanmaku: 1,        // 弹幕率过低
    weightLowPlay: 1,           // 低播放
    weightClickbait: 2,         // 标题党命中≥2处
    weightClickbaitSingle: 1,   // 标题党命中1处且低播放
    // ---- 请求节奏 ----
    analyzeDelayMs: 800,        // 每个UP主分析后的间隔
    rateLimitCooldownMs: 300000,// 触发限流后的冷却时间
  };

  // 营销号/AI标题常见模式词（降低误伤：只匹配高频模式，排除正常UP也会用的词）
  const CLICKBAIT_PATTERNS = [
    /震惊/, /竟然/, /居然/, /万万没想到/, /不可思议/,
    /太可怕了/, /太离谱了/, /看完惊呆了/, /不敢相信/,
    /真相竟然/, /背后原因/, /细思极恐/, /令人发指/,
    /速看/, /赶紧看/, /马上删/, /不看后悔/,
    /太真实了/, /太讽刺了/, /扎心了/, /破防了/,
    /你绝对不知道/, /99%的人不知道/, /看完沉默/,
    /家长质疑/, /老板.*惊呆/,
    /压迫感拉满/, /视角被/, /震撼中国/,
    /网友想.*结果/, /网友.*炒出/, /网友.*让你炒/,
  ];

  // ============ 轻度特征评分（纯DOM，零API，零限流） ============
  // 返回 { score, reasons[] }，score ≥ 1 才标记疑似
  function analyzeCardLight(data) {
    let score = 0;
    const reasons = [];
    const { upName, playCount, danmaku, title } = data;
    const c = config;

    // 1. 用户名 bili_数字 → 直接矩阵（但handleUpAnalysis里也会拦截，这里兜底）
    if (/^bili_\d+$/.test(upName)) {
      score += 10; reasons.push('bili_数字用户名');
    }

    // 2. 爆款零弹幕（最铁指标：播放量高但弹幕为0，明显异常）
    if (playCount >= c.boomPlayThreshold && danmaku <= c.boomDanmakuMax) {
      score += c.weightBoomZero; reasons.push(`爆款零弹幕(${playCount}播放/${danmaku}弹幕)`);
    }

    // 3. 弹幕/播放比异常低
    if (playCount >= c.lowDanmakuMinPlay && danmaku > 0) {
      const ratio = danmaku / playCount;
      if (ratio < c.lowDanmakuRatio) {
        score += c.weightLowDanmaku; reasons.push(`弹幕率过低(${ratio.toFixed(4)})`);
      }
    }

    // 4. 低播放量区间
    if (playCount >= c.lowPlayMin && playCount < c.lowPlayMax) {
      score += c.weightLowPlay; reasons.push(`低播放(${playCount})`);
    }

    // 5. 标题含营销号模式词
    if (title) {
      const hitPatterns = CLICKBAIT_PATTERNS.filter(p => p.test(title));
      if (hitPatterns.length >= 2) {
        score += c.weightClickbait; reasons.push(`标题党(${hitPatterns.length}处)`);
      } else if (hitPatterns.length === 1 && playCount < c.lowPlayMax) {
        score += c.weightClickbaitSingle; reasons.push(`标题党+低播放`);
      }
    }

    return { score, reasons };
  }

  // ============ 调试日志开关 ============
  // 发布版请保持 false，关闭全部控制台输出；调试时改为 true 即可查看详细日志
  const DEBUG = false;
  const log = DEBUG ? (...a) => console['log'](...a) : () => {};
  const warn = DEBUG ? (...a) => console['warn'](...a) : () => {};
  const err = DEBUG ? (...a) => console['error'](...a) : () => {};

  // ============ 状态 ============
  let config = { ...DEFAULT_CONFIG };
  let blacklist = new Set();      // 确认的矩阵账号UID
  let whitelist = new Set();      // 白名单UID
  let nameBlacklist = new Set();  // 已屏蔽UP主的归一化名称（用于拦截同名变种号）
  let upCache = new Map();        // UID -> 分析结果缓存
  let titleCache = new Map();     // 标题 -> 重复检测结果缓存
  let stats = { blocked: 0, suspect: 0, confirmed: 0, scanned: 0 };

  // 归一化UP主名称：去掉尾部字母数字后缀（老赵债务笔记ks / 老赵债务笔记ws → 老赵债务笔记）
  function normalizeUpName(name) {
    if (!name) return '';
    return name.replace(/\s+/g, '').replace(/[a-zA-Z0-9_·\-]+$/, '');
  }

  // 该名称是否值得加入名称黑名单（太短容易误伤，至少4个字符）
  function isUsableName(name) {
    return name && name.length >= 4;
  }

  // ============ 工具函数 ============

  // 解析播放量文本（如"15.5万"->155000，"320"->320）
  function parsePlayCount(text) {
    if (!text) return 0;
    text = text.trim();
    if (text.includes('万')) {
      return parseFloat(text) * 10000;
    }
    return parseInt(text) || 0;
  }

  // 解析时长（如"04:36"->276秒）
  function parseDuration(text) {
    if (!text) return 0;
    const parts = text.trim().split(':').map(Number);
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    return 0;
  }

  // 从URL提取UID
  function extractUid(href) {
    if (!href) return null;
    const m = href.match(/space\.bilibili\.com\/(\d+)/);
    return m ? m[1] : null;
  }

  // 从URL提取BV号
  function extractBvid(href) {
    if (!href) return null;
    const m = href.match(/\/video\/(BV[\w]+)/);
    return m ? m[1] : null;
  }

  // ============ B站API调用（在页面上下文中执行，自动带cookie） ============

  async function biliFetch(url) {
    return fetch(url, { credentials: 'include' });
  }

  // MD5实现（wbi签名需要）
  function md5(input) {
    function rotateLeft(lValue, iShiftBits) { return (lValue << iShiftBits) | (lValue >>> (32 - iShiftBits)); }
    function addUnsigned(lX, lY) {
      const lX8 = lX & 0x80000000, lY8 = lY & 0x80000000;
      const lX4 = lX & 0x40000000, lY4 = lY & 0x40000000;
      const lResult = (lX & 0x3FFFFFFF) + (lY & 0x3FFFFFFF);
      if (lX4 & lY4) return lResult ^ 0x80000000 ^ lX8 ^ lY8;
      if (lX4 | lY4) {
        if (lResult & 0x40000000) return lResult ^ 0xC0000000 ^ lX8 ^ lY8;
        else return lResult ^ 0x40000000 ^ lX8 ^ lY8;
      }
      return lResult ^ lX8 ^ lY8;
    }
    function F(x, y, z) { return (x & y) | (~x & z); }
    function G(x, y, z) { return (x & z) | (y & ~z); }
    function H(x, y, z) { return x ^ y ^ z; }
    function I(x, y, z) { return y ^ (x | ~z); }
    function FF(a, b, c, d, x, s, ac) { a = addUnsigned(a, addUnsigned(addUnsigned(F(b, c, d), x), ac)); return addUnsigned(rotateLeft(a, s), b); }
    function GG(a, b, c, d, x, s, ac) { a = addUnsigned(a, addUnsigned(addUnsigned(G(b, c, d), x), ac)); return addUnsigned(rotateLeft(a, s), b); }
    function HH(a, b, c, d, x, s, ac) { a = addUnsigned(a, addUnsigned(addUnsigned(H(b, c, d), x), ac)); return addUnsigned(rotateLeft(a, s), b); }
    function II(a, b, c, d, x, s, ac) { a = addUnsigned(a, addUnsigned(addUnsigned(I(b, c, d), x), ac)); return addUnsigned(rotateLeft(a, s), b); }
    function convertToWordArray(str) {
      const encoder = new TextEncoder();
      const bytes = encoder.encode(str);
      const len = bytes.length;
      const numWords = (((len + 8) >> 6) + 1) * 16;
      const arr = new Array(numWords).fill(0);
      for (let i = 0; i < len; i++) arr[i >> 2] |= bytes[i] << ((i % 4) * 8);
      arr[len >> 2] |= 0x80 << ((len % 4) * 8);
      arr[numWords - 2] = len << 3;
      arr[numWords - 1] = len >>> 29;
      return arr;
    }
    function wordToHex(v) {
      let h = '';
      for (let i = 0; i <= 3; i++) h += ((v >>> (i * 8)) & 255).toString(16).padStart(2, '0');
      return h;
    }
    const x = convertToWordArray(input);
    let a = 0x67452301, b = 0xEFCDAB89, c = 0x98BADCFE, d = 0x10325476;
    for (let k = 0; k < x.length; k += 16) {
      const AA = a, BB = b, CC = c, DD = d;
      a=FF(a,b,c,d,x[k+0],7,0xD76AA478); d=FF(d,a,b,c,x[k+1],12,0xE8C7B756); c=FF(c,d,a,b,x[k+2],17,0x242070DB); b=FF(b,c,d,a,x[k+3],22,0xC1BDCEEE);
      a=FF(a,b,c,d,x[k+4],7,0xF57C0FAF); d=FF(d,a,b,c,x[k+5],12,0x4787C62A); c=FF(c,d,a,b,x[k+6],17,0xA8304613); b=FF(b,c,d,a,x[k+7],22,0xFD469501);
      a=FF(a,b,c,d,x[k+8],7,0x698098D8); d=FF(d,a,b,c,x[k+9],12,0x8B44F7AF); c=FF(c,d,a,b,x[k+10],17,0xFFFF5BB1); b=FF(b,c,d,a,x[k+11],22,0x895CD7BE);
      a=FF(a,b,c,d,x[k+12],7,0x6B901122); d=FF(d,a,b,c,x[k+13],12,0xFD987193); c=FF(c,d,a,b,x[k+14],17,0xA679438E); b=FF(b,c,d,a,x[k+15],22,0x49B40821);
      a=GG(a,b,c,d,x[k+1],5,0xF61E2562); d=GG(d,a,b,c,x[k+6],9,0xC040B340); c=GG(c,d,a,b,x[k+11],14,0x265E5A51); b=GG(b,c,d,a,x[k+0],20,0xE9B6C7AA);
      a=GG(a,b,c,d,x[k+5],5,0xD62F105D); d=GG(d,a,b,c,x[k+10],9,0x2441453); c=GG(c,d,a,b,x[k+15],14,0xD8A1E681); b=GG(b,c,d,a,x[k+4],20,0xE7D3FBC8);
      a=GG(a,b,c,d,x[k+9],5,0x21E1CDE6); d=GG(d,a,b,c,x[k+14],9,0xC33707D6); c=GG(c,d,a,b,x[k+3],14,0xF4D50D87); b=GG(b,c,d,a,x[k+8],20,0x455A14ED);
      a=GG(a,b,c,d,x[k+13],5,0xA9E3E905); d=GG(d,a,b,c,x[k+2],9,0xFCEFA3F8); c=GG(c,d,a,b,x[k+7],14,0x676F02D9); b=GG(b,c,d,a,x[k+12],20,0x8D2A4C8A);
      a=HH(a,b,c,d,x[k+5],4,0xFFFA3942); d=HH(d,a,b,c,x[k+8],11,0x8771F681); c=HH(c,d,a,b,x[k+11],16,0x6D9D6122); b=HH(b,c,d,a,x[k+14],23,0xFDE5380C);
      a=HH(a,b,c,d,x[k+1],4,0xA4BEEA44); d=HH(d,a,b,c,x[k+4],11,0x4BDECFA9); c=HH(c,d,a,b,x[k+7],16,0xF6BB4B60); b=HH(b,c,d,a,x[k+10],23,0xBEBFBC70);
      a=HH(a,b,c,d,x[k+13],4,0x289B7EC6); d=HH(d,a,b,c,x[k+0],11,0xEAA127FA); c=HH(c,d,a,b,x[k+3],16,0xD4EF3085); b=HH(b,c,d,a,x[k+6],23,0x4881D05);
      a=HH(a,b,c,d,x[k+9],4,0xD9D4D039); d=HH(d,a,b,c,x[k+12],11,0xE6DB99E5); c=HH(c,d,a,b,x[k+15],16,0x1FA27CF8); b=HH(b,c,d,a,x[k+2],23,0xC4AC5665);
      a=II(a,b,c,d,x[k+0],6,0xF4292244); d=II(d,a,b,c,x[k+7],10,0x432AFF97); c=II(c,d,a,b,x[k+14],15,0xAB9423A7); b=II(b,c,d,a,x[k+5],21,0xFC93A039);
      a=II(a,b,c,d,x[k+12],6,0x655B59C3); d=II(d,a,b,c,x[k+3],10,0x8F0CCC92); c=II(c,d,a,b,x[k+10],15,0xFFEFF47D); b=II(b,c,d,a,x[k+1],21,0x85845DD1);
      a=II(a,b,c,d,x[k+8],6,0x6FA87E4F); d=II(d,a,b,c,x[k+15],10,0xFE2CE6E0); c=II(c,d,a,b,x[k+6],15,0xA3014314); b=II(b,c,d,a,x[k+13],21,0x4E0811A1);
      a=II(a,b,c,d,x[k+4],6,0xF7537E82); d=II(d,a,b,c,x[k+11],10,0xBD3AF235); c=II(c,d,a,b,x[k+2],15,0x2AD7D2BB); b=II(b,c,d,a,x[k+9],21,0xEB86D391);
      a=addUnsigned(a,AA); b=addUnsigned(b,BB); c=addUnsigned(c,CC); d=addUnsigned(d,DD);
    }
    return (wordToHex(a)+wordToHex(b)+wordToHex(c)+wordToHex(d)).toLowerCase();
  }

  // WBI签名
  const MIXIN_KEY_ENC_TAB = [46,47,18,2,53,8,23,32,15,50,10,31,58,3,45,35,27,43,5,49,33,9,42,19,29,28,14,39,12,38,41,13,37,48,7,16,24,55,40,61,26,17,0,1,60,51,30,4,22,25,54,21,56,59,6,63,57,62,11,36,20,34,44,52];
  let wbiKeys = null, wbiExpire = 0;

  async function getWbiKeys() {
    const now = Date.now();
    if (wbiKeys && now < wbiExpire) return wbiKeys;
    try {
      const resp = await biliFetch('https://api.bilibili.com/x/web-interface/nav');
      const data = await resp.json();
      if (data.code === 0 && data.data?.wbi_img) {
        const imgKey = data.data.wbi_img.img_url.split('/').pop().split('.')[0];
        const subKey = data.data.wbi_img.sub_url.split('/').pop().split('.')[0];
        wbiKeys = { imgKey, subKey };
        wbiExpire = now + 30 * 60 * 1000;
        return wbiKeys;
      }
    } catch (e) { err('[WBI] 获取nav失败:', e.message); }
    return null;
  }

  function getMixinKey(imgKey, subKey) {
    const raw = imgKey + subKey;
    return MIXIN_KEY_ENC_TAB.map(i => raw[i]).join('').slice(0, 32);
  }

  async function signParams(params) {
    const keys = await getWbiKeys();
    if (!keys) return params;
    const mixinKey = getMixinKey(keys.imgKey, keys.subKey);
    const wts = Math.floor(Date.now() / 1000);
    const signed = { ...params, wts };
    const query = Object.keys(signed).sort().map(k => `${encodeURIComponent(k)}=${encodeURIComponent(signed[k])}`).join('&');
    signed.w_rid = md5(query + mixinKey);
    return signed;
  }

  // UP主行为深度分析（直接在页面中执行，不进队列）
  async function analyzeUpDirect(uid) {
    const result = { follower: 0, following: null, recentUploads: 0, totalUploads: 0, typeidCount: 0, avgComment: 0, isMatrix: false, reason: '' };
    log(`[矩阵屏蔽器] 分析UP主 uid=${uid}`);

    // 1. 先拿关注数
    try {
      const resp = await biliFetch(`https://api.bilibili.com/x/relation/stat?vmid=${uid}`);
      const data = await resp.json();
      if (data.code === 0) {
        result.following = data.data.following;
        result.follower = data.data.follower;
        log(`[矩阵屏蔽器] uid=${uid} 粉丝=${result.follower} 关注=${result.following}`);
      } else if (data.code === -799) {
        triggerGlobalRateLimit();
        return result;
      }
    } catch (e) { err(`[矩阵屏蔽器] uid=${uid} relation/stat失败:`, e.message); return result; }

    // 粉丝数>10万，知名UP主保护
    if (result.follower > (config.followerProtect || 100000)) {
      result.reason = `粉丝${(result.follower/10000).toFixed(1)}万，知名UP保护`;
      log(`[矩阵屏蔽器] uid=${uid} ${result.reason}`);
      return result;
    }

    // 2. 旧版arc/search（无需签名）
    try {
      const resp = await biliFetch(`https://api.bilibili.com/x/space/arc/search?mid=${uid}&ps=30&tid=0&pn=1&order=pubdate`);
      const text = await resp.text();

      if (text.startsWith('<!DOCTYPE') || text.startsWith('<html')) {
        warn(`[矩阵屏蔽器] uid=${uid} arc/search返回HTML(反爬)`);
        triggerGlobalRateLimit();
        return result;
      }

      const data = JSON.parse(text);
      if (data.code === 0 && data.data?.list?.vlist) {
        const vlist = data.data.list.vlist;
        result.totalUploads = vlist.length;
        log(`[矩阵屏蔽器] uid=${uid} 获取到${vlist.length}条投稿`);

        const weekAgo = Math.floor(Date.now() / 1000) - 7 * 24 * 3600;
        result.recentUploads = vlist.filter(v => v.created >= weekAgo).length;
        const typeids = new Set(vlist.map(v => v.typeid));
        result.typeidCount = typeids.size;
        result.avgComment = vlist.length > 0 ? vlist.reduce((s, v) => s + (v.comment || 0), 0) / vlist.length : 0;

        log(`[矩阵屏蔽器] uid=${uid} 周投=${result.recentUploads} 分区数=${result.typeidCount} 均评论=${result.avgComment.toFixed(1)}`);

        if (result.typeidCount >= 4 && result.recentUploads >= 3) {
          result.isMatrix = true; result.reason = `跨${result.typeidCount}分区+周投${result.recentUploads}`;
        } else if (result.typeidCount >= 4 && result.totalUploads >= 20) {
          result.isMatrix = true; result.reason = `跨${result.typeidCount}分区+投稿${result.totalUploads}`;
        } else if (result.totalUploads >= 20 && result.avgComment < 2) {
          result.isMatrix = true; result.reason = `投稿${result.totalUploads}+零互动`;
        } else if (result.recentUploads >= 7 && result.typeidCount >= 3) {
          result.isMatrix = true; result.reason = `周投${result.recentUploads}+跨${result.typeidCount}分区`;
        }

        if (result.isMatrix) log(`[矩阵屏蔽器] uid=${uid} 判定为矩阵: ${result.reason}`);
        else log(`[矩阵屏蔽器] uid=${uid} 未达矩阵标准`);
      } else if (data.code === -799) {
        warn(`[矩阵屏蔽器] uid=${uid} 被限流(-799)`);
        triggerGlobalRateLimit();
      } else {
        warn(`[矩阵屏蔽器] uid=${uid} arc/search返回code=${data.code} msg=${data.message}`);
      }
    } catch (e) { err(`[矩阵屏蔽器] uid=${uid} arc/search异常:`, e.message); }

    return result;
  }

  // 系列内容标记
  const SERIES_PATTERNS = [
    /第\s*\d+\s*[集期部季卷回话]/, /第[一二两三四五六七八九十百]+[集期部季卷回话]/,
    /EP\.?\s*\d+/i, /E\.?\s*\d+/i, /Part\s*\d+/i, /Pt\.?\s*\d+/i, /P\.?\d+/,
    /上集|下集|中集|上篇|下篇|中篇|续集|完结|番外|前篇|后篇/,
    /Season\s*\d+/i, /S\d{1,2}E\d{1,2}/i, /Vol\.?\s*\d+/i,
    /官方.*节目|官方.*系列|官方.*番剧/, /【.*】.*第.*[集期]/, /系列.*第/,
  ];
  function isSeriesContent(title) { return SERIES_PATTERNS.some(p => p.test(title)); }

  // 重复内容检测（直接在页面中执行）
  async function checkDuplicateTitleDirect(title) {
    // 全局限流或关掉第一层，跳过
    if (isGloballyRateLimited() || !config.enableLayer1) return { duplicateCount: 0, duplicateUids: [], skipped: 'rate_limited' };
    if (isSeriesContent(title)) return { duplicateCount: 0, duplicateUids: [], skipped: 'series' };

    const CN_NUM_MAP = {'零':'0','一':'1','二':'2','两':'2','三':'3','四':'4','五':'5','六':'6','七':'7','八':'8','九':'9','十':'10'};
    const STOPWORDS = new Set(['的','了','是','在','有','和','与','或','及','等','也','都','就','还','又','再','这','那','这个','那个','什么','怎么','如何','因为','所以','但是','可是','然而','不过','如果','其实','真的','确实','当然','毕竟','到底','究竟','难道','居然','竟然','突然','忽然','如今','现在','以前','以后','之前','之后','一个','一些','一种','一样','一起','一直','一定','可以','能够','应该','必须','需要','觉得','认为','爆火','火爆','热门','网红','网络','全网','网上','曾经','曾','全部','全都','所有','一切','还有','有人','大家','人们','最后','最终','终于','结果','结局','下场','现状','情况','不要','不能','不敢','不会','疯狂','震惊','惊人','天','卧槽','我去','最','更','太','真','很','非常','大','小','多','少','人','来','去','不','没','无']);
    function normalizeNums(t){return t.replace(/[零一二两三四五六七八九十]/g,m=>CN_NUM_MAP[m]||m);}
    function extractKeywords(title){
      if(!title) return new Set();
      let t = title.replace(/<[^>]+>/g,''); t = normalizeNums(t);
      const matches = t.match(/[\u4e00-\u9fa50-9]+/g) || [];
      const keywords = new Set();
      matches.forEach(w => { if(w.length>=2 && !STOPWORDS.has(w)) keywords.add(w); });
      const extra = new Set();
      keywords.forEach(kw => { if(kw.length>=4){ for(let i=0;i<kw.length-1;i++){ const g = kw.slice(i,i+2); if(g.length>=2 && !STOPWORDS.has(g)) extra.add(g); } } });
      extra.forEach(g => keywords.add(g));
      return keywords;
    }
    function lcs(a,b){if(!a||!b)return 0;let m=0;const dp=Array.from({length:a.length+1},()=>new Array(b.length+1).fill(0));for(let i=1;i<=a.length;i++)for(let j=1;j<=b.length;j++){if(a[i-1]===b[j-1]){dp[i][j]=dp[i-1][j-1]+1;if(dp[i][j]>m)m=dp[i][j];}}return m;}
    function isSameContent(a,b){
      if(!a||!b)return false;
      const ca=a.replace(/<[^>]+>/g,'').replace(/[，。！？、,.!?\s【】\[\]（）()「」『』《》<>~～…]/g,'');
      const cb=b.replace(/<[^>]+>/g,'').replace(/[，。！？、,.!?\s【】\[\]（）()「」『』《》<>~～…]/g,'');
      if(lcs(ca,cb)>=5)return true;
      const ka=extractKeywords(a),kb=extractKeywords(b);
      let s=0;ka.forEach(k=>{if(kb.has(k))s++;});
      return s>=2;
    }

    let t = title.replace(/<[^>]+>/g,''); t = normalizeNums(t);
    t = t.replace(/[，。！？、,.!?\s【】\[\]（）()「」『』《》<>~～…]/g, ' ');
    const words = t.split(/\s+/).filter(w => w.length >= 2 && !STOPWORDS.has(w));
    const keyword = words.slice(0, 2).join('') || t.replace(/\s/g, '').slice(0, 12);
    if (keyword.length < 4) return { duplicateCount: 0, duplicateUids: [] };

    try {
      const resp = await biliFetch(`https://api.bilibili.com/x/web-interface/search/type?search_type=video&keyword=${encodeURIComponent(keyword)}`);
      const data = await resp.json();
      if (data.code === 0 && data.data?.result) {
        const uidSet = new Set();
        const similarTitles = [];
        data.data.result.forEach(item => {
          if (isSeriesContent(item.title)) return;
          if (item.mid && isSameContent(title, item.title)) {
            uidSet.add(String(item.mid));
            similarTitles.push({ mid: String(item.mid), author: item.author, title: item.title.replace(/<[^>]+>/g, '') });
          }
        });
        return { duplicateCount: uidSet.size, duplicateUids: Array.from(uidSet), details: similarTitles.slice(0, 10), keyword };
      }
    } catch (e) { err('[检测] 搜索失败:', e.message); }
    return { duplicateCount: 0, duplicateUids: [] };
  }

  // 检测标题中的营销号模式
  function detectClickbait(title) {
    if (!title) return 0;
    let score = 0;
    for (const pattern of CLICKBAIT_PATTERNS) {
      if (pattern.test(title)) score++;
    }
    // 多个emoji堆砌
    const emojiCount = (title.match(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu) || []).length;
    if (emojiCount >= 3) score += 2;
    // 标题含感叹号过多
    const exclaimCount = (title.match(/[！!]/g) || []).length;
    if (exclaimCount >= 2) score += 1;
    return score;
  }

  // ============ 第一层：首页卡片特征评分 ============

  function extractCardData(card) {
    const wrap = card.querySelector('.bili-video-card__wrap');
    if (!wrap) return null;

    const titleEl = wrap.querySelector('h3.bili-video-card__info--tit');
    const title = titleEl ? titleEl.textContent.trim() : '';

    const statsItems = wrap.querySelectorAll('.bili-video-card__stats--item .bili-video-card__stats--text');
    const playCount = statsItems[0] ? parsePlayCount(statsItems[0].textContent) : 0;
    const danmaku = statsItems[1] ? parsePlayCount(statsItems[1].textContent) : 0;

    const durationEl = wrap.querySelector('span.bili-video-card__stats__duration');
    const duration = durationEl ? parseDuration(durationEl.textContent) : 0;

    const ownerLink = wrap.querySelector('a.bili-video-card__info--owner');
    const upName = wrap.querySelector('span.bili-video-card__info--author');
    const dateEl = wrap.querySelector('span.bili-video-card__info--date');
    const uid = extractUid(ownerLink ? ownerLink.href : null);

    const imgLink = wrap.querySelector('a.bili-video-card__image--link');
    const bvid = extractBvid(imgLink ? imgLink.href : null);

    return {
      title,
      playCount,
      danmaku,
      duration,
      upName: upName ? upName.textContent.trim() : '',
      uid,
      bvid,
      date: dateEl ? dateEl.textContent.trim() : '',
      element: card,
    };
  }

  function layer1Score(data) {
    let score = 0;
    const reasons = [];

    // 1. bili_+数字 用户名 -> 直接命中
    if (/^bili_\d+$/.test(data.upName)) {
      score += 10;
      reasons.push('用户名bili_数字');
    }

    // 2. 播放量在300~2000区间
    if (data.playCount >= config.minPlayForSuspect && data.playCount <= config.maxPlayForSuspect) {
      score += 3;
      reasons.push(`播放量${data.playCount}`);
    }

    // 3. 弹幕/播放比异常
    if (data.playCount > 0) {
      const ratio = data.danmaku / data.playCount;
      if (ratio < 0.0005 || ratio > 0.05) {
        score += 2;
        reasons.push(`弹幕比异常(${ratio.toFixed(4)})`);
      }
    }

    // 4. 标题营销号模式
    const cbScore = detectClickbait(data.title);
    if (cbScore > 0) {
      score += Math.min(cbScore, 3);
      reasons.push(`标题党x${cbScore}`);
    }

    // 5. 时长>8分钟且播放量<2000（打窝+拼接特征）
    if (data.duration > 480 && data.playCount < 2000 && data.playCount > 0) {
      score += 2;
      reasons.push(`长视频${Math.floor(data.duration/60)}分低播放`);
    }

    return { score, reasons };
  }

  // ============ 屏蔽渲染 ============

  // 在页面中查找弹出菜单里指定文字的菜单项（取最内层可见节点）
  function findMenuText(text) {
    const containers = document.querySelectorAll(
      '.vui_popover, [class*="vui_popover"], [class*="popover"], [class*="bili-video-card__info--popover"]'
    );
    const roots = containers.length ? Array.from(containers) : [document.body];
    for (const root of roots) {
      const nodes = root.querySelectorAll('div, span, li, button, a, p');
      for (const el of nodes) {
        if (el.offsetParent === null) continue;
        if (el.textContent.trim() !== text) continue;
        // 只取最内层，避免命中包裹容器
        if (Array.from(el.children).some(ch => ch.textContent.trim() === text)) continue;
        return el;
      }
    }
    return null;
  }

  // 模拟点击B站卡片菜单的"不想看此UP主"（用户主动点击屏蔽时才调用）
  async function sendBiliDislike(card) {
    try {
      const trigger = card.querySelector(
        '.bili-video-card__info--icon, [class*="bili-video-card__info--icon"], .bili-video-card__info--right [class*="icon"]'
      );
      if (!trigger) { warn('[矩阵屏蔽器] 未找到卡片菜单按钮，跳过不想看此UP主'); return; }

      trigger.click();
      await delay(450);

      let item = findMenuText('不想看此UP主');
      if (!item) {
        // 部分版本先显示"不感兴趣"，展开子菜单后才有"不想看此UP主"
        const more = findMenuText('不感兴趣');
        if (more) { more.click(); await delay(400); item = findMenuText('不想看此UP主'); }
      }

      if (item) {
        item.click();
        log('[矩阵屏蔽器] 已提交B站"不想看此UP主"');
      } else {
        warn('[矩阵屏蔽器] 未找到"不想看此UP主"菜单项，关闭菜单');
        document.body.click();
      }
    } catch (e) {
      err('[矩阵屏蔽器] 提交"不想看此UP主"失败:', e.message);
    }
  }

  // 用户手动屏蔽：与自动检测屏蔽完全一致（加入黑名单+名称黑名单+立即隐藏）
  function blockCardByUser(card) {
    const uid = card.dataset.bmbUid;
    const upName = card.dataset.bmbUpName || '';
    if (!uid) return false;
    // 先尝试同步提交B站"不想看此UP主"（在隐藏卡片前触发菜单）
    if (config.biliDislikeOnBlock) sendBiliDislike(card);
    blacklist.add(uid);
    const norm = normalizeUpName(upName);
    if (isUsableName(norm)) nameBlacklist.add(norm);
    saveBlacklist();
    markCard(card, 'blocked');
    applyToAllCards();
    stats.confirmed++;
    stats.blocked++;
    updateStats();
    log(`[矩阵屏蔽器] 手动屏蔽 uid=${uid} up=${upName}`);
    return true;
  }

  // 手动屏蔽模式：给未标记的卡片挂一个屏蔽按钮
  function renderManualBlockButton(card) {
    if (card.querySelector('.bmb-block-btn')) return;
    const btn = document.createElement('button');
    btn.className = 'bmb-block-btn bmb-manual';
    btn.textContent = '屏蔽';
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      blockCardByUser(card);
    });
    card.style.position = 'relative';
    card.appendChild(btn);
  }

  function markCard(card, type, score, reasons) {
    // 清除旧标记与旧控件
    card.classList.remove('bmb-suspect', 'bmb-confirmed', 'bmb-checking', 'bmb-blocked');
    card.querySelectorAll('.bmb-score-badge, .bmb-block-btn, .bmb-whitelist-btn').forEach(el => el.remove());

    // 已屏蔽：直接隐藏，不再留任何控件
    if (type === 'blocked') {
      card.classList.add('bmb-blocked');
      return;
    }

    if (type === 'suspect') card.classList.add('bmb-suspect');
    if (type === 'confirmed') card.classList.add('bmb-confirmed');
    if (type === 'checking') card.classList.add('bmb-checking');

    // 分数/原因标签
    const label = type === 'confirmed' ? '矩阵账号' :
                  type === 'checking' ? '检测中' :
                  `疑似 ${score}分`;
    const badge = document.createElement('div');
    badge.className = 'bmb-score-badge';
    badge.textContent = reasons && reasons.length ? `${label}\n${reasons.join(' ')}` : label;
    badge.style.whiteSpace = 'pre-line';
    card.style.position = 'relative';
    card.appendChild(badge);

    // 屏蔽按钮（点击后立即消失）
    const btn = document.createElement('button');
    btn.className = 'bmb-block-btn';
    btn.textContent = '屏蔽';
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      blockCardByUser(card);
    });
    card.appendChild(btn);

    // 白名单按钮
    const wbtn = document.createElement('button');
    wbtn.className = 'bmb-whitelist-btn';
    wbtn.textContent = '白名单';
    wbtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const uid = card.dataset.bmbUid;
      if (uid) {
        whitelist.add(uid);
        saveWhitelist();
        unmarkCard(card);
        card.dataset.bmbSkipped = 'whitelist';
        updateStats();
      }
    });
    card.appendChild(wbtn);
  }

  function unmarkCard(card) {
    card.classList.remove('bmb-suspect', 'bmb-confirmed', 'bmb-checking', 'bmb-blocked');
    card.querySelectorAll('.bmb-score-badge, .bmb-block-btn, .bmb-whitelist-btn').forEach(el => el.remove());
  }

  // ============ 处理单个卡片 ============

  function processCard(card) {
    if (card.dataset.bmbProcessed === '1') return;

    const data = extractCardData(card);
    if (!data || !data.uid) return;

    card.dataset.bmbUid = data.uid;
    card.dataset.bmbUpName = data.upName;
    card.dataset.bmbProcessed = '1';
    stats.scanned++;

    // 白名单直接跳过
    if (whitelist.has(data.uid)) {
      card.dataset.bmbSkipped = 'whitelist';
      return;
    }

    // 黑名单直接屏蔽（UID命中）；顺手把名字回填到名称黑名单，拦截同名变种
    if (blacklist.has(data.uid)) {
      const norm = normalizeUpName(data.upName);
      if (isUsableName(norm) && !nameBlacklist.has(norm)) {
        nameBlacklist.add(norm);
        saveBlacklist();
      }
      markCard(card, 'blocked');
      stats.blocked++;
      return;
    }

    // 名称黑名单命中（同名变种号：老赵债务笔记ks / ws 等）
    const normName = normalizeUpName(data.upName);
    if (isUsableName(normName) && nameBlacklist.has(normName)) {
      markCard(card, 'blocked');
      stats.blocked++;
      return;
    }

    // 高置信度：bili_数字用户名 -> 直接矩阵，屏蔽
    if (/^bili_\d+$/.test(data.upName)) {
      blacklist.add(data.uid);
      saveBlacklist();
      markCard(card, 'blocked');
      stats.confirmed++;
      stats.blocked++;
      return;
    }

    // 轻度特征评分（零API成本，毫秒级）
    const lightScore = analyzeCardLight(data);
    if (lightScore.score >= (config.lightMinScore || 2)) {
      markCard(card, 'suspect', lightScore.score, lightScore.reasons);
      stats.suspect++;
      log(`[矩阵屏蔽器] 轻度标记 uid=${data.uid} up=${data.upName} score=${lightScore.score} reasons=${lightScore.reasons.join(',')}`);
    }

    // 手动屏蔽模式：即使没被标记，也给卡片挂上屏蔽按钮
    if (config.manualBlockMode) renderManualBlockButton(card);

    // 核心：后台UP主行为深度分析（限制每页最多N个，防限流）
    if (config.enableLayer3) {
      if (!analyzingUids.has(data.uid) && !upCache.has(data.uid) && !isGloballyRateLimited()) {
        // 检查当前等待分析的UID数量是否已达上限
        // analyzeQueue是Promise链，没法直接取长度；用analyzingUids.size + 缓存中"analyzing"的数量估算
        let pendingCount = analyzingUids.size;
        upCache.forEach((v) => { if (v === 'analyzing') pendingCount++; });
        // 加上链上已排队但还没进analyzingUids的（analyzingUids只在链轮到自己时才加）
        // 简化：只看analyzingUids.size即可
        const max = config.maxAnalyzePerPage || 4;
        if (analyzingUids.size < max) {
          analyzeUp(data);
        } else {
          log(`[矩阵屏蔽器] uid=${data.uid} 已达本页分析上限(${max})，跳过`);
        }
      }
    }

    // 辅助：重复内容检测（排除系列内容）
    if (config.enableLayer1) {
      checkDuplicateTitle(data);
    }
  }

  // ============ UP主行为深度分析（核心判定） ============

  // ============ 限流保护：一旦限流，5分钟内不再发起任何API请求 ============
  let globalRateLimitUntil = 0; // 毫秒时间戳
  function isGloballyRateLimited() {
    return Date.now() < globalRateLimitUntil;
  }
  function triggerGlobalRateLimit() {
    globalRateLimitUntil = Date.now() + (config.rateLimitCooldownMs || 300000);
    warn('[矩阵屏蔽器] !!! 触发全局限流，冷却期间不再发起任何API请求 !!!');
  }
  function delay(ms) { return new Promise(r => setTimeout(r, ms)); }

  // 全局串行链：保证同时只有1个API请求在执行（B站限流严）
  let analyzeQueue = Promise.resolve();
  const analyzingUids = new Set();

  function analyzeUp(data) {
    if (!config.enableLayer3) return;
    if (whitelist.has(data.uid) || blacklist.has(data.uid)) return;
    if (upCache.has(data.uid)) {
      const cached = upCache.get(data.uid);
      if (cached !== 'analyzing') handleUpAnalysis(data, cached);
      return;
    }
    if (analyzingUids.has(data.uid)) return;
    if (isGloballyRateLimited()) return;

    analyzingUids.add(data.uid);
    upCache.set(data.uid, 'analyzing');

    // 串行入队：等上一个analyze完成再执行
    analyzeQueue = analyzeQueue.then(async () => {
      // 链轮到自己时再检查一次（防止等待期间被限流或已缓存）
      if (isGloballyRateLimited()) {
        analyzingUids.delete(data.uid); upCache.delete(data.uid); return;
      }
      if (upCache.has(data.uid) && upCache.get(data.uid) !== 'analyzing') {
        analyzingUids.delete(data.uid); handleUpAnalysis(data, upCache.get(data.uid)); return;
      }
      try {
        const result = await analyzeUpDirect(data.uid);
        upCache.set(data.uid, result);
        handleUpAnalysis(data, result);
      } catch (e) {
        err('[矩阵屏蔽器] analyzeUp异常:', e.message);
        upCache.delete(data.uid);
      } finally {
        analyzingUids.delete(data.uid);
        // 每个UP主分析完后延迟再分析下一个
        await delay(config.analyzeDelayMs || 800);
      }
    });
  }

  function handleUpAnalysis(data, result) {
    const card = data.element;
    const reason = result.reason || '';

    log(`[矩阵屏蔽器] handleUpAnalysis uid=${data.uid} isMatrix=${result.isMatrix} follower=${result.follower} reason=${reason}`);

    // 粉丝数超过保护阈值，知名UP主保护，不处理
    if (result.follower > (config.followerProtect || 100000)) {
      log(`[矩阵屏蔽器] uid=${data.uid} 被保护(粉丝${result.follower})`);
      return;
    }

    // 确认矩阵账号，加入黑名单
    if (result.isMatrix) {
      log(`[矩阵屏蔽器] >>> 屏蔽矩阵UP主 uid=${data.uid} upName=${data.upName} reason=${reason}`);
      blacklist.add(data.uid);
      const norm = normalizeUpName(data.upName || card?.dataset?.bmbUpName || '');
      if (isUsableName(norm)) nameBlacklist.add(norm);
      saveBlacklist();
      stats.confirmed++;
      if (card) {
        markCard(card, 'blocked');
        stats.blocked++;
      }
      updateStats();
      return;
    }

    // 分析确认非矩阵，但轻度评分达标的保留黄框（不自动取消）
    // 分析结果不可靠时不做任何标记（避免误报）
  }

  // ============ 第一层：相同标题多UP主检测（最精准） ============

  function checkDuplicateTitle(data) {
    // 只对标题足够具体的视频检测（避免太泛的关键词）
    if (data.title.length < 8) return;

    const cacheKey = data.title.slice(0, 30);
    if (titleCache.has(cacheKey)) {
      handleLayer3Result(data, titleCache.get(cacheKey));
      return;
    }

    // 直接在页面上下文中执行搜索（自动带cookie和Referer）
    checkDuplicateTitleDirect(data.title).then(result => {
      titleCache.set(cacheKey, result);
      handleLayer3Result(data, result);
    }).catch(e => {
      err('[矩阵屏蔽器] checkDuplicateTitle异常:', e.message);
    });
  }

  function handleLayer3Result(data, result) {
    if (!result || !result.duplicateUids || result.duplicateUids.length === 0) return;
    // 系列内容被跳过，不处理
    if (result.skipped === 'series') return;

    // 有多个不同UP主发布相同标题 -> 存在重复内容
    // 但其中可能有1个是原创UP，其余是盗视频的矩阵
    // 策略：对重复组中每个UP主触发行为分析，只有分析结果为矩阵的才屏蔽
    if (result.duplicateCount >= 2) {
      const card = data.element;
      const currentUid = data.uid;

      // 建立首页 uid -> card 映射
      const uidToCard = new Map();
      document.querySelectorAll('.feed-card').forEach(c => {
        const uid = c.dataset.bmbUid;
        if (uid) uidToCard.set(uid, c);
      });

      // 对重复内容组中的每个UP主触发行为分析
      result.duplicateUids.forEach(uid => {
        if (whitelist.has(uid)) return;
        // bili_数字直接屏蔽
        const c = uidToCard.get(uid);
        const upName = c?.dataset?.bmbUpName || '';
        if (/^bili_\d+$/.test(upName)) {
          blacklist.add(uid);
          if (c) { markCard(c, 'blocked'); stats.blocked++; }
          stats.confirmed++;
          return;
        }
        // 其他UP主触发行为分析，由 handleUpAnalysis 决定是否屏蔽
        if (c) {
          const cardData = extractCardData(c);
          if (cardData) analyzeUp(cardData);
        } else {
          // 不在首页的UP主也分析（构造最小data）
          analyzeUp({ uid, upName: '', element: null });
        }
      });

      saveBlacklist();
      setTimeout(applyToAllCards, 500);
    }
  }

  // ============ 扫描所有卡片 ============

  function scanCards() {
    if (!config.enabled) return;
    // 只扫描首页推荐栏（.bili-feed4-layout是首页推荐区域，避免扫侧边栏/广告等）
    const feedArea = document.querySelector('.bili-feed4-layout') || document.querySelector('.feed2') || document;
    const cards = feedArea.querySelectorAll('.feed-card');
    log(`[矩阵屏蔽器] scanCards: 找到${cards.length}个feed-card`);
    let processed = 0, skipped = 0;
    cards.forEach(card => {
      if (card.dataset.bmbProcessed === '1') { skipped++; return; }
      const data = extractCardData(card);
      if (!data) { log('[矩阵屏蔽器] 卡片无wrap, 跳过'); return; }
      if (!data.uid) { log(`[矩阵屏蔽器] 卡片无uid, upName=${data.upName}, title=${data.title?.slice(0,20)}`); return; }
      processed++;
      processCard(card);
    });
    log(`[矩阵屏蔽器] scanCards完成: 新处理${processed}个, 已处理跳过${skipped}个`);
    updateStats();
  }

  function applyToAllCards() {
    const cards = document.querySelectorAll('.feed-card');
    cards.forEach(card => {
      const uid = card.dataset.bmbUid;
      if (!uid) return;
      if (whitelist.has(uid)) {
        unmarkCard(card);
        return;
      }
      const normName = normalizeUpName(card.dataset.bmbUpName || '');
      const isBlocked = blacklist.has(uid) || (isUsableName(normName) && nameBlacklist.has(normName));
      if (isBlocked) {
        markCard(card, 'blocked');
      } else if (card.classList.contains('bmb-blocked')) {
        // 已被移出黑名单：恢复显示
        unmarkCard(card);
        if (config.manualBlockMode) renderManualBlockButton(card);
      }
    });
  }

  // ============ 统计浮窗 ============

  let statsEl = null;
  function updateStats() {
    if (!config.showStats) {
      if (statsEl) statsEl.remove();
      statsEl = null;
      return;
    }
    if (!statsEl) {
      statsEl = document.createElement('div');
      statsEl.className = 'bmb-stats';
      document.body.appendChild(statsEl);
    }
    statsEl.innerHTML = `
      <div class="bmb-stats-title">🛡️ 矩阵账号屏蔽器</div>
      <div class="bmb-stat-item"><span>已扫描</span><span>${stats.scanned}</span></div>
      <div class="bmb-stat-item"><span>已屏蔽</span><span class="bmb-stat-num">${stats.blocked}</span></div>
      <div class="bmb-stat-item"><span>疑似</span><span>${stats.suspect}</span></div>
      <div class="bmb-stat-item"><span>黑名单</span><span>${blacklist.size}</span></div>
    `;
  }

  // ============ 存储 ============

  function loadData() {
    chrome.storage.local.get(['config', 'blacklist', 'whitelist', 'nameBlacklist'], (result) => {
      if (result.config) config = { ...DEFAULT_CONFIG, ...result.config };
      if (result.blacklist) blacklist = new Set(result.blacklist);
      if (result.whitelist) whitelist = new Set(result.whitelist);
      if (result.nameBlacklist) nameBlacklist = new Set(result.nameBlacklist);
      // 配置加载完成后刷新统计浮窗（修复开关不生效的bug）
      updateStats();
    });
  }

  function saveBlacklist() {
    chrome.storage.local.set({
      blacklist: Array.from(blacklist),
      nameBlacklist: Array.from(nameBlacklist),
    });
  }

  function saveWhitelist() {
    chrome.storage.local.set({ whitelist: Array.from(whitelist) });
  }

  // ============ 监听配置变化 ============

  chrome.storage.onChanged.addListener((changes) => {
    if (changes.config) {
      config = { ...DEFAULT_CONFIG, ...changes.config.newValue };
      // 配置变化后重新扫描
      document.querySelectorAll('.feed-card').forEach(unmarkCard);
      document.querySelectorAll('.feed-card').forEach(card => delete card.dataset.bmbProcessed);
      stats = { blocked: 0, suspect: 0, confirmed: 0, scanned: 0 };
      scanCards();
    }
    if (changes.blacklist) {
      blacklist = new Set(changes.blacklist.newValue);
      applyToAllCards();
    }
    if (changes.whitelist) {
      whitelist = new Set(changes.whitelist.newValue);
      applyToAllCards();
    }
    if (changes.nameBlacklist) {
      nameBlacklist = new Set(changes.nameBlacklist.newValue || []);
      applyToAllCards();
    }
  });

  // ============ 初始化 ============

  function init() {
    log('[矩阵屏蔽器] content.js 已加载, 当前URL:', location.href);
    loadData();
    // 等B站推荐栏渲染完再扫
    setTimeout(scanCards, 1500);

    // 只观察推荐栏容器（B站会频繁更新subtree，观察全document会重复触发）
    // 1.5秒防抖：B站DOM更新节流，新卡片增量扫描
    let scanRafPending = false;
    let scanDebounceTimer = null;

    const scheduleScan = () => {
      if (scanDebounceTimer) return; // 已经在等待了
      scanDebounceTimer = setTimeout(() => {
        scanDebounceTimer = null;
        // 再确认一次：feed-card总数 > 已处理数才扫
        const feedArea = document.querySelector('.bili-feed4-layout') || document.querySelector('.feed2') || document;
        const total = feedArea.querySelectorAll('.feed-card').length;
        const processed = feedArea.querySelectorAll('[data-bmb-processed="1"]').length;
        if (total > processed) {
          scanCards();
        }
        // total <= processed 时B站在更新已有卡片（广告轮播、hover效果），不需要扫描，也不打日志
      }, 1500);
    };

    // 先等推荐栏容器出现
    const waitFeedArea = () => {
      const feedArea = document.querySelector('.bili-feed4-layout') || document.querySelector('.feed2');
      if (feedArea) {
        // 找到后只观察它的childList变化（不观察subtree，减少噪声）
        const observer = new MutationObserver(() => {
          scheduleScan();
        });
        observer.observe(feedArea, { childList: true, subtree: true });
        log('[矩阵屏蔽器] MutationObserver已绑定到推荐栏容器');
      } else {
        setTimeout(waitFeedArea, 500);
      }
    };
    waitFeedArea();

    log('[矩阵屏蔽器] 已启动，当前黑名单:', blacklist.size, '个账号, 白名单:', whitelist.size, '个');
    log('[矩阵屏蔽器] 配置:', JSON.stringify(config));
  }

  // 等待首页加载
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    setTimeout(init, 1000);
  }
})();
