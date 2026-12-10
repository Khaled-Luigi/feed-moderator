import { digestFromCache } from './lib/scoring.js';

function arNum(n) {
  return String(n).replace(/[0-9]/g, function (d) {
    return '٠١٢٣٤٥٦٧٨٩'[Number(d)];
  });
}

var DEFAULTS = {
  interests: ['AI and AI agents', '3D printing', 'embedded and Arduino', 'cars and deals', 'religion'],
  dimBelow: 45,
  dimUnverified: true,
  dimEnabled: true,
  claimCheck: true,
  autoCheck: false,
  apiKey: '',
  model: 'gemini-3.5-flash-lite',
  apiBase: 'https://generativelanguage.googleapis.com'
};

function $(id) {
  return document.getElementById(id);
}

function setStatus(text, isError) {
  var el = $('status');
  el.textContent = text || '';
  el.className = isError ? 'err' : '';
}

function fill(cfg) {
  var c = Object.assign({}, DEFAULTS, cfg || {});
  $('interests').value = (Array.isArray(c.interests) ? c.interests : DEFAULTS.interests).join('\n');
  $('apiKey').value = c.apiKey || '';
  var warn = $('keyWarn');
  if (warn) warn.hidden = !!String(c.apiKey || '').trim();
  $('model').value = c.model || DEFAULTS.model;
  $('apiBase').value = c.apiBase || DEFAULTS.apiBase;
  $('dimBelow').value = String(c.dimBelow);
  $('dimBelowVal').textContent = String(c.dimBelow);
  $('dimEnabled').checked = c.dimEnabled !== false;
  $('dimUnverified').checked = c.dimUnverified !== false;
  $('claimCheck').checked = c.claimCheck !== false;
  $('autoCheck').checked = c.autoCheck === true;
  autoConfirmed = c.autoCheck === true;
  $('autoDisclosure').hidden = true;
  renderAutoUsage();
}

function read() {
  var interests = $('interests')
    .value.split(/\r?\n/)
    .map(function (s) { return s.trim(); })
    .filter(Boolean);
  if (!interests.length) interests = DEFAULTS.interests.slice();
  return {
    interests: interests,
    apiKey: $('apiKey').value.trim(),
    model: $('model').value.trim() || DEFAULTS.model,
    apiBase: ($('apiBase').value.trim() || DEFAULTS.apiBase).replace(/\/+$/, ''),
    dimBelow: Math.min(100, Math.max(0, Number($('dimBelow').value) || 0)),
    dimEnabled: $('dimEnabled').checked,
    dimUnverified: $('dimUnverified').checked,
    claimCheck: $('claimCheck').checked,
    autoCheck: $('autoCheck').checked && autoConfirmed
  };
}

// The automatic check is a one-time informed opt-in: ticking the box opens the
// disclosure, and nothing is saved until the reader confirms it there.
var autoConfirmed = false;

function renderAutoUsage() {
  var el = $('autoUsage');
  if (!el) return;
  chrome.runtime.sendMessage({ type: 'FM_AUTO_STATS' }, function (res) {
    if (chrome.runtime.lastError || !res || res.status !== 'ok') {
      el.textContent = 'البحث التلقائي بيحتاج مفتاح Gemini بحساب مفعّل الدفع، لأن بحث جوجل مش متاح على الحساب المجاني.';
      return;
    }
    var ar = arNum;
    var lim = $('autoLimits');
    if (lim) lim.textContent = ar(res.perHour) + ' في الساعة و' + ar(res.perDay) + ' في اليوم';
    el.textContent =
      (res.enabled ? 'التلقائي شغال. ' : 'التلقائي مقفول. ') +
      'النهاردة: ' + ar(res.dayCount) + ' من ' + ar(res.perDay) +
      '، والساعة دي: ' + ar(res.hourCount) + ' من ' + ar(res.perHour) + '. ' +
      'اللي فاضل بيتصفّر لوحده، والادعاء اللي اتسأل قبل كده مش بيتحسب تاني.';
  });
}

$('autoCheck').addEventListener('change', function () {
  var on = $('autoCheck').checked;
  if (on && !autoConfirmed) {
    $('autoDisclosure').hidden = false;
    $('autoYes').focus();
  } else {
    $('autoDisclosure').hidden = true;
  }
});

$('autoYes').addEventListener('click', function () {
  autoConfirmed = true;
  $('autoCheck').checked = true;
  $('autoDisclosure').hidden = true;
  setStatus('التلقائي هيتفعّل لما تحفظ. اتأكد إن المفتاح بحساب مفعّل الدفع.');
});

$('autoNo').addEventListener('click', function () {
  autoConfirmed = false;
  $('autoCheck').checked = false;
  $('autoDisclosure').hidden = true;
});

function load() {
  chrome.storage.local.get('fm_config').then(function (stored) {
    fill((stored && stored.fm_config) || DEFAULTS);
  });
}

$('dimBelow').addEventListener('input', function () {
  $('dimBelowVal').textContent = $('dimBelow').value;
});

function keyErrorMessage(err) {
  var e = String(err || '');
  if (e.indexOf('http_400') !== -1 || e.indexOf('http_403') !== -1 || e.indexOf('API_KEY') !== -1) {
    return 'المفتاح مرفوض من Google. اتأكد إنك نسخته كامل، وإن Generative Language API مفعّل في المشروع.';
  }
  if (e.indexOf('http_429') !== -1) return 'زحمة على الموديل دلوقتي. استنى دقيقة وجرّب تاني.';
  if (e.indexOf('http_404') !== -1) return 'الموديل مش موجود على المفتاح ده. غيّر اسم الموديل فوق (مثال: gemini-3.5-flash-lite).';
  if (e.indexOf('network') !== -1) return 'مش قادر أوصل لـ Google. اتأكد من النت وجرّب تاني.';
  return 'فشل: ' + e.slice(0, 120);
}

function testKey() {
  setStatus('بنجرّب المفتاح...');
  chrome.runtime.sendMessage({ type: 'FM_TEST' }, function (res) {
    if (chrome.runtime.lastError || !res) {
      setStatus('الـ background مش رادّ. اقفل الإعدادات وافتحها تاني.', true);
      return;
    }
    if (res.status === 'ok') {
      var line = 'التقييم شغال ✓ (درجة البوست التجريبي ' + res.score.usefulness + ' / 100)';
      setStatus(line);
      testSources(line);
    } else if (res.error === 'no_key') {
      setStatus('محتاج مفتاح Gemini الأول', true);
    } else {
      setStatus(keyErrorMessage(res.error), true);
    }
  });
}

// One grounded request with a fixed, well-documented claim. The point is to tell the
// truth about this key: scoring can work while the sources search is refused.
function testSources(firstLine) {
  var line = firstLine || 'المفتاح شغال ✓';
  chrome.runtime.sendMessage({ type: 'FM_TEST_SOURCES' }, function (res) {
    if (chrome.runtime.lastError || !res) {
      setStatus(line + '\nالبحث عن المصادر مش رادّ، جرّب تاني', true);
      return;
    }
    if (res.status === 'ok' || res.status === 'cached') {
      var doms = [];
      (res.sources || []).forEach(function (s) {
        if (s && s.domain && doms.indexOf(s.domain) === -1) doms.push(s.domain);
      });
      setStatus(line + '\nالبحث عن المصادر شغال ✓' + (doms.length ? ' (' + doms.slice(0, 2).join(' + ') + ')' : ''));
      return;
    }
    if (res.error === 'grounding_unavailable') {
      setStatus(line + '\nالبحث عن المصادر مقفول على المفتاح ده: مفتاح مجاني، وجوجل مش بتسمح بالبحث بالمصادر غير بعد تفعيل الدفع على المشروع. التقييم شغال عادي.', true);
      return;
    }
    if (res.error === 'grounding_rate_limited') {
      setStatus(line + '\nالبحث عن المصادر: وصل حد النهاردة على المفتاح. بيرجع بكرة.', true);
      return;
    }
    setStatus(line + '\nالبحث عن المصادر مش شغال: ' + String(res.error || '').slice(0, 80), true);
  });
}

$('save').addEventListener('click', function () {
  var cfg = read();
  var payload = { fm_config: cfg };
  if (cfg.autoCheck) payload.fm_auto_ack = { at: Date.now(), version: 1 };
  chrome.storage.local.set(payload).then(function () {
    var warn = $('keyWarn');
    if (warn) warn.hidden = !!cfg.apiKey;
    if (cfg.apiKey) {
      testKey();
    } else {
      setStatus('اتحفظ ✓ من غير مفتاح البادجات هتفضل «؟» لحد ما تحط مفتاح');
    }
  });
});

$('test').addEventListener('click', function () {
  var cfg = read();
  chrome.storage.local.set({ fm_config: cfg }).then(testKey);
});

$('clear').addEventListener('click', function () {
  chrome.storage.local.get(null).then(function (all) {
    var keys = Object.keys(all || {}).filter(function (k) {
      return k.indexOf('fm_score:') === 0 || k.indexOf('fm_verify:') === 0;
    });
    if (!keys.length) {
      setStatus('الكاش فاضي أصلاً');
      return;
    }
    var scores = keys.filter(function (k) { return k.indexOf('fm_score:') === 0; }).length;
    var checks = keys.length - scores;
    chrome.storage.local.remove(keys).then(function () {
      renderAutoUsage();
      setStatus('اتمسح ' + arNum(scores) + ' تقييم و' + arNum(checks) + ' نتيجة مصادر من الكاش');
    });
  });
});

async function renderDigest() {
  var all = await chrome.storage.local.get(null);
  var cfg = (all && all.fm_config) || DEFAULTS;
  var dimBelow = Number.isFinite(Number(cfg.dimBelow)) ? Number(cfg.dimBelow) : DEFAULTS.dimBelow;
  var start = new Date();
  start.setHours(0, 0, 0, 0);
  var d = digestFromCache(all, start.getTime(), dimBelow);
  var big = $('digestBig');
  var line = $('digestLine');
  if (!d.total) {
    big.textContent = '—';
    line.textContent = 'لسه مفيش بوستات اتقيّمت النهاردة';
    return;
  }
  big.textContent = arNum(d.lowPct) + '٪ تحت ' + arNum(dimBelow);
  line.textContent =
    arNum(d.total) +
    ' بوست اتقيّم · ' +
    arNum(d.low) +
    ' قليل الفايدة · ' +
    arNum(d.mis) +
    ' عليه إشارات خبر (' +
    arNum(d.misPct) +
    '٪) · ' +
    arNum(d.harm) +
    ' عليه ضرر · ' +
    arNum(d.hiddenNow) +
    ' مخفي دلوقتي';
}

async function withActiveTab(fn) {
  var tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  var tab = tabs && tabs[0];
  if (!tab) return null;
  try {
    return await chrome.tabs.sendMessage(tab.id, fn);
  } catch (e) {
    return null;
  }
}

$('clean').addEventListener('click', async function () {
  var cfg = read();
  var res = await withActiveTab({ type: 'FM_CLEAN', threshold: 40 });
  if (!res) {
    setStatus('افتح فيسبوك أو صفحة الاختبار الأول', true);
    return;
  }
  setStatus('اتخفى ' + arNum(res.hidden) + ' بوست من الفيد. فيه زرار تراجع تحت.', false);
});

$('undo').addEventListener('click', async function () {
  var res = await withActiveTab({ type: 'FM_UNDO' });
  if (!res) {
    setStatus('مفيش صفحة مفتوحة للتراجع', true);
    return;
  }
  setStatus('رجّعنا البوستات المخفية');
});

load();
renderDigest();
