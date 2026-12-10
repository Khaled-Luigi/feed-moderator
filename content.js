// Content script: finds feed posts, adds one badge bar per post, dims and hides locally.
// Five axes, but only the two or three that apply are shown; the full breakdown is one click away.
// It never sends anything to the page and never blocks rendering.
(function () {
  try { document.documentElement.setAttribute('data-fm-build', 'v2'); } catch (e) {}
  'use strict';
  if (window.__fmActive) return;
  window.__fmActive = true;

  var IS_LOCAL = location.hostname === 'localhost' || location.hostname === '127.0.0.1';

  var FALLBACK = {
    interests: ['AI and AI agents', '3D printing', 'embedded and Arduino', 'cars and deals', 'religion'],
    dimBelow: 45,
    dimUnverified: true,
    dimEnabled: true,
    claimCheck: true,
    autoCheck: false
  };

  var AXIS_ORDER = ['harm', 'misinfo', 'ai_text', 'waste'];
  var AXIS_META = {
    harm: { chip: 'ممكن يضرّك', row: 'ضرر محتمل', cls: 'fm-rel-unverified' },
    misinfo: { chip: 'إشارات خبر مش موثق', row: 'خبر مش وثق', cls: 'fm-rel-thin' },
    ai_text: { chip: 'علامات نص مولّد', row: 'علامات نص مولّد', cls: 'fm-rel-thin' },
    waste: { chip: 'كلام فاضي', row: 'كلام فاضي', cls: 'fm-use-low' }
  };

  var cfg = FALLBACK;
  // A reply that never comes must not leave the card spinning for good. The service
  // worker now bounds its own network steps; these are the page-side backstops, so a
  // dead worker or a dropped message still ends in a short sentence and «جرّب تاني».
  var SCORE_DEADLINE_MS = 30000;
  var CHECK_DEADLINE_MS = 35000;
  try {
    if (typeof window !== 'undefined' && window.__FM_SCORE_DEADLINE_MS__) {
      SCORE_DEADLINE_MS = Number(window.__FM_SCORE_DEADLINE_MS__) || SCORE_DEADLINE_MS;
    }
    if (typeof window !== 'undefined' && window.__FM_CHECK_DEADLINE_MS__) {
      CHECK_DEADLINE_MS = Number(window.__FM_CHECK_DEADLINE_MS__) || CHECK_DEADLINE_MS;
    }
  } catch (e) {}
  var hiddenKeys = new Set();
  var scoredEls = new WeakSet();
  var pendingEls = new Set();
  var flushTimer = null;
  var observer = null;

  function arNum(n) {
    return String(n).replace(/[0-9]/g, function (d) {
      return '٠١٢٣٤٥٦٧٨٩'[Number(d)];
    });
  }

  function nowMs() {
    return typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
  }

  function fnv(text) {
    var h = 2166136261;
    var s = String(text).replace(/\s+/g, ' ').trim();
    for (var i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16);
  }

  function readConfig() {
    try {
      chrome.storage.local.get('fm_config').then(
        function (stored) {
          var c = (stored && stored.fm_config) || {};
          cfg = {
            interests: Array.isArray(c.interests) && c.interests.length ? c.interests : FALLBACK.interests,
            dimBelow: Number.isFinite(Number(c.dimBelow)) ? Number(c.dimBelow) : FALLBACK.dimBelow,
            dimUnverified: c.dimUnverified !== false,
            dimEnabled: c.dimEnabled !== false,
            claimCheck: c.claimCheck !== false,
            autoCheck: c.autoCheck === true
          };
        },
        function () {}
      );
    } catch (e) {
      cfg = FALLBACK;
    }
  }

  function readHidden() {
    try {
      chrome.storage.local.get('fm_hidden').then(
        function (stored) {
          var list = (stored && stored.fm_hidden) || [];
          if (Array.isArray(list)) hiddenKeys = new Set(list);
          document.querySelectorAll('[data-fm-key]').forEach(function (el) {
            if (hiddenKeys.has(el.getAttribute('data-fm-key'))) el.classList.add('fm-hidden');
          });
        },
        function () {}
      );
    } catch (e) {}
  }

  function rememberHidden(key) {
    hiddenKeys.add(key);
    var list = Array.from(hiddenKeys).slice(-400);
    try {
      chrome.storage.local.set({ fm_hidden: list });
    } catch (e) {}
  }

  // Real Facebook feed units are [aria-posinset]; role="article" survives mainly on
  // comments and permalink pages, so accept both and keep comment articles out.
  var UNIT_SEL = '[aria-posinset],[role="article"]';
  var TEXT_ROOT =
    '[data-fm-text],[data-ad-rendering-role="story_message"],[data-ad-comet-preview="message"],[data-ad-preview="message"]';
  var AUTHOR_SEL =
    '[data-fm-author],[data-ad-rendering-role="profile_name"] a[href],h2 a[role="link"],h3 a[role="link"],h4 a[role="link"],strong a,a[role="link"] h3,a[role="link"] h4';
  var TIME_SEL =
    'a[aria-describedby][aria-labelledby][target="_blank"],a[href*="story_fbid"],a[href*="/posts/"],a[href*="#?"]';
  var TIME_HINT = /(دقيق|ساع|يوم|أيام|اسبوع|أسبوع|شهر|سن(ة|تين|وات)|أمس|امس|الآن|\d{1,2}:\d{2}|\d{4}|min|hour|hr\b|day|week|month|year|yesterday|just now)/i;
  var UI_TEXT = /^(اكتب تعليق|اكتب تعليقاً|اكتب رد|عرض المزيد|شاهد المزيد|عرض أقل|كل التعليقات|أعجبني|رد|التعليقات|تعليق|like|reply|view more|see more|see less|write a comment|all comments)$/i;

  function closestUnit(el) {
    return el && el.closest ? el.closest(UNIT_SEL) : null;
  }

  function isCommentUnit(el) {
    if (el.closest('[data-commentid]')) return true;
    var label = el.getAttribute('aria-label') || '';
    if (/comment|reply|تعليق|رد/i.test(label)) return true;
    return false;
  }

  // A unit only counts as a post when it carries a positive post signal. Anything else
  // (skeleton cards, "suggested for you" items, list rows) is left alone: a silent
  // no-op is better than badging something that is not a post.
  var ACTION_SEL =
    '[aria-label*="Like" i],[aria-label*="Comment" i],[aria-label*="Share" i],[aria-label*="أعجبني"],[aria-label*="تعليق"],[aria-label*="مشاركة"],[aria-label*="رد"]';

  function looksLikePost(unit) {
    if (unit.querySelector(TEXT_ROOT)) return true;
    var author = !!unit.querySelector(AUTHOR_SEL);
    if (!author) return false;
    if (unit.querySelector(ACTION_SEL)) return true;
    // a post container that already holds real comment articles
    return !!unit.querySelector('[data-commentid],[role="article"]');
  }

  function findArticles(root) {
    var scope = root && root.querySelector ? root : document;
    if (!scope.querySelector) return [];
    var host = scope.querySelector('[role="feed"]') || scope.querySelector('[role="main"]');
    if (!host || !host.querySelectorAll) return [];
    return Array.prototype.slice.call(host.querySelectorAll(UNIT_SEL)).filter(function (u) {
      if (isCommentUnit(u)) return false;
      var parent = u.parentElement;
      if (parent && parent.closest(UNIT_SEL)) return false;
      return looksLikePost(u);
    });
  }

  // The "Sponsored" byline is drawn as vector art (svg > use > symbol), so the word is
  // not in textContent. Resolve the symbol and read its text as well.
  function svgLabelText(article) {
    var out = '';
    Array.prototype.forEach.call(article.querySelectorAll('use'), function (u) {
      var href = u.getAttribute('xlink:href') || u.getAttribute('href') || '';
      var m = /#([A-Za-z0-9_-]+)$/.exec(href);
      if (!m) return;
      var sym = document.getElementById(m[1]);
      if (sym && sym.textContent) out += ' ' + sym.textContent;
    });
    return out;
  }

  var AD_WORDS = /(^|[\s:：·|])(ممول|مُموّل|sponsored|publicidad|gesponsert|sponsorisé|sponsorizzato)([\s:：·|]|$)/i;

  function isSponsored(article, text) {
    var t = String(text || '');
    if (/^\s*(ممول|مُموّل|sponsored|publicidad|gesponsert|sponsorisé)\s*[:：·|\-–]?/i.test(t)) return true;
    // Explicit ad affordances. Never key off data-ad-rendering-role alone: organic page
    // posts carry it too.
    if (
      article.querySelector(
        'a[href*="/ads/about"],a[href*="utm_medium=paid"],[data-ad-rendering-role^="cta-"]'
      )
    ) {
      return true;
    }
    var sym = svgLabelText(article);
    if (sym && AD_WORDS.test(sym)) return true;
    // aria labels / titles in the header area (post menu says "sponsored content")
    var hdr = article.querySelector('[data-ad-rendering-role="profile_name"]');
    var box = hdr && hdr.parentElement ? hdr.parentElement : article;
    var labelled = box.querySelectorAll('[aria-label],[title]');
    for (var i = 0; i < labelled.length && i < 40; i++) {
      var l = labelled[i].getAttribute('aria-label') || labelled[i].getAttribute('title') || '';
      if (/sponsored|ممول/i.test(l)) return true;
    }
    var head = '';
    var h = article.querySelector('.hdr, [data-fm-head]');
    if (h) head = (h.innerText || h.textContent || '').trim();
    if (!head) head = (article.innerText || '').slice(0, 220);
    return AD_WORDS.test(head);
  }

  function bestSrc(img) {
    var set = img.getAttribute('srcset') || img.getAttribute('data-srcset') || '';
    var best = '';
    var bestW = -1;
    if (set) {
      set.split(',').forEach(function (part) {
        var m = /(\S+)\s+(\d+)w/.exec(String(part).trim());
        if (m && Number(m[2]) > bestW) {
          bestW = Number(m[2]);
          best = m[1];
        }
      });
    }
    return best || img.currentSrc || img.src || '';
  }

  function pickImage(article) {
    var best = null;
    var bestArea = 0;
    var imgs = article.querySelectorAll('img');
    Array.prototype.forEach.call(imgs, function (img) {
      var src = bestSrc(img);
      if (!/^https?:/i.test(src)) return;
      if (/emoji|static\.xx\.fbcdn|profile|avatar/i.test(src)) return;
      var w = img.naturalWidth || img.width || 0;
      var h = img.naturalHeight || img.height || 0;
      if (w < 120 || h < 120) return;
      if (w * h > bestArea) {
        bestArea = w * h;
        best = src;
      }
    });
    return best;
  }

  function cleanComment(raw) {
    var t = String(raw || '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!t || t.length < 4) return '';
    if (UI_TEXT.test(t)) return '';
    if (/^(اكتب تعليق|اكتب رد|عرض المزيد|شاهد المزيد|كل التعليقات|أعجبني|رد|like|reply|view more|see more|write a comment)/i.test(t)) return '';
    if (!/[\u0600-\u06FFa-zA-Z]/.test(t)) return '';
    return t.slice(0, 200);
  }

  function pickComments(article) {
    var out = [];
    var tagged = article.querySelectorAll('[data-fm-comment]');
    if (tagged.length) {
      Array.prototype.forEach.call(tagged, function (el) {
        var t = cleanComment(el.innerText || el.textContent || '');
        if (t) out.push(t);
      });
    } else {
      var nested = article.querySelectorAll('[data-commentid],[role="article"]');
      Array.prototype.forEach.call(nested, function (el) {
        if (el === article) return;
        // one comment is often two nodes (the [data-commentid] wrapper and the
        // role="article" inside it): take the innermost match only
        var inner = el.querySelector('[data-commentid],[role="article"]');
        if (inner) return;
        if (!isCommentUnit(el) && !/comment|تعليق/i.test(el.getAttribute('aria-label') || '')) return;
        var blocks = el.querySelectorAll('div[dir="auto"], span[dir="auto"]');
        var best = '';
        Array.prototype.forEach.call(blocks, function (b) {
          if (b.closest('a') || b.closest('[role="button"]')) return;
          var t = cleanComment(b.textContent || b.innerText || '');
          if (t.length > best.length) best = t;
        });
        if (best && out.indexOf(best) === -1) out.push(best);
      });
    }
    return out.slice(0, 2);
  }

  function textFromRoot(root) {
    return String(root.textContent || '')
      .replace(/\s+/g, ' ')
      .replace(/\s*(عرض المزيد|شاهد المزيد|عرض أقل|See more|See More|See less)\s*$/i, '')
      .trim();
  }

  // A link card is source evidence: keep the URL and its headline instead of throwing
  // away everything inside <a>.
  function linkEvidence(article) {
    var links = article.querySelectorAll('a[href^="http"]');
    for (var i = 0; i < links.length; i++) {
      var href = links[i].getAttribute('href') || '';
      if (/facebook\.com|fb\.watch|fbcdn|messenger\.com|instagram\.com/i.test(href)) continue;
      var host = '';
      try {
        host = new URL(href).hostname.replace(/^www\./, '');
      } catch (e) {
        host = '';
      }
      if (!host) continue;
      var card = (links[i].textContent || links[i].innerText || '').replace(/\s+/g, ' ').trim().slice(0, 140);
      return { url: href.slice(0, 300), host: host, card: card };
    }
    return null;
  }

  function extract(article) {
    var text = '';
    var author = '';
    var time = '';
    var root = article.querySelector(TEXT_ROOT);
    if (root) {
      text = textFromRoot(root);
    } else {
      // Fallback for layouts without a story_message root: join the paragraph blocks,
      // keeping link-card text (it is source evidence) and dropping the header,
      // the comment area and the UI strings.
      var blocks = [];
      Array.prototype.forEach.call(article.querySelectorAll('div[dir="auto"], span[dir="auto"]'), function (el) {
        if (el.closest('[role="button"]')) return;
        if (el.closest('[data-ad-rendering-role="profile_name"], .hdr, [data-fm-head]')) return;
        if (el.closest('[data-fm-comments], .cmts, [aria-label*="Comment"], [aria-label*="تعليق"]')) return;
        var nested = el.closest(UNIT_SEL);
        if (nested && nested !== article) return;
        var t = (el.textContent || '').replace(/\s+/g, ' ').trim();
        if (t && !UI_TEXT.test(t)) blocks.push(t);
      });
      var uniq = [];
      blocks.forEach(function (b) {
        if (!uniq.some(function (u) { return u === b || u.indexOf(b) !== -1; })) uniq.push(b);
      });
      text = uniq
        .filter(function (b) { return b.length >= 8; })
        .join('\n')
        .slice(0, 1500);
    }

    var authorEl = article.querySelector(AUTHOR_SEL);
    author = authorEl
      ? (authorEl.getAttribute('data-fm-author') || authorEl.innerText || authorEl.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80)
      : '';

    var cands = article.querySelectorAll(TIME_SEL + ',a[role="link"]');
    for (var i = 0; i < cands.length; i++) {
      var c = cands[i];
      if (authorEl && (c === authorEl || c.contains(authorEl) || authorEl.contains(c))) continue;
      if (c.closest('[data-ad-rendering-role="profile_name"], .hdr')) continue;
      var label = (c.getAttribute('aria-label') || c.getAttribute('title') || '').replace(/\s+/g, ' ').trim();
      var txt = (c.innerText || c.textContent || '').replace(/\s+/g, ' ').trim();
      var val = label || txt;
      if (!val) continue;
      if (author && val === author) continue;
      if (!TIME_HINT.test(val)) continue;
      time = val.slice(0, 60);
      break;
    }

    var link = linkEvidence(article);
    return {
      text: text,
      author: author,
      time: time,
      linkUrl: link ? link.url : '',
      linkHost: link ? link.host : '',
      linkCard: link ? link.card : '',
      imageUrl: pickImage(article),
      comments: pickComments(article),
      hasVideo: !!article.querySelector('video, [data-fm-video]')
    };
  }

  // Where the card goes: directly above the post body, so the reader sees the verdict
  // before the claim instead of after it. The story text root is the anchor; if a layout
  // has no story root, the card sits under the header instead of at the top of the post.
  function barAnchor(article) {
    var root = article.querySelector(TEXT_ROOT);
    if (root) {
      var node = root;
      while (node && node.parentElement !== article) node = node.parentElement;
      if (node && node.parentElement === article) return node;
    }
    var header = article.querySelector('[data-ad-rendering-role="profile_name"], .hdr, [data-fm-head]');
    if (header) {
      var h = header;
      while (h && h.parentElement !== article) h = h.parentElement;
      if (h && h.parentElement === article) return h.nextSibling;
    }
    return article.firstChild;
  }

  function ensureBar(article) {
    var bar = null;
    var kids = article.children;
    for (var i = 0; i < kids.length; i++) {
      if (kids[i].classList && kids[i].classList.contains('fm-bar')) {
        bar = kids[i];
        break;
      }
    }
    if (bar) return bar;
    bar = document.createElement('div');
    bar.className = 'fm-bar';
    bar.setAttribute('dir', 'rtl');
    // The face carries one thing only: what the sources say, the 0-100 support number
    // behind that verdict, and one strongest source. There is no post summary here.
    // The card shows this line the moment it is created, so the reader sees that
    // something is happening before any request leaves the page.
    bar.innerHTML =
      '<div class="fm-line fm-line-src">' +
      '<span class="fm-lbl">المصادر</span>' +
      '<span class="fm-src-verdict fm-src-analysing">بيتقيّم البوست…</span>' +
      '<span class="fm-src-score" hidden></span>' +
      '</div>' +
      '<div class="fm-src-sub" hidden>' +
      '<span class="fm-src-answer"></span>' +
      '<a class="fm-src-top" target="_blank" rel="noopener noreferrer" hidden></a>' +
      '</div>' +
      '<div class="fm-line fm-line-warn" hidden><span class="fm-warn"></span></div>' +
      '<div class="fm-actions">' +
      '<button type="button" class="fm-check-now" hidden>دوّر على المصادر</button>' +
      '<button type="button" class="fm-more" hidden aria-expanded="false">التفاصيل</button>' +
      '<button type="button" class="fm-retry" hidden>جرّب تاني</button>' +
      '<button type="button" class="fm-hide">إخفاء</button>' +
      '</div>' +
      '<div class="fm-panel" hidden></div>';
    var anchor = barAnchor(article);
    article.insertBefore(bar, anchor || null);
    return bar;
  }

  var AI_LABELS = { signs: 'فيه علامات', none: 'مفيش علامات واضحة', unclear: 'مش واضح' };
  var CLAIM_LABELS = {
    sourced: 'فيه مصدر ظاهر',
    doubted: 'الكومنتات بتشكك',
    unsourced: 'مفيش مصدر ظاهر في اللي اتقري'
  };

  function textEl(cls, text) {
    var el = document.createElement('span');
    if (cls) el.className = cls;
    el.textContent = String(text == null ? '' : text);
    return el;
  }

  // Says what was actually read, so the card never implies the image or the video was checked.
  function checkedLabel(post) {
    var hasText = String((post && post.text) || '').trim().length >= 20;
    var hasImage = !!(post && post.imageUrl);
    if (hasText && hasImage) return 'اتحلل النص والصورة';
    if (hasImage) return 'اتحللت الصورة';
    if (hasText) return 'اتحلل النص بس';
    return 'مفيش مادة اتقرت';
  }

  // Answers first, and only says «فيه علامات» when there is a clue it can point at.
  function aiVerdict(score, post) {
    var ax = (score && score.ai_text) || {};
    var verdict = String((score && score.ai_verdict) || '').trim();
    var clue = String((score && score.ai_clue_ar) || '').trim();
    var reason = String(ax.reason_ar || '').trim();
    if (!clue && ax.flag && /^(علامات|شبهة)/.test(reason)) clue = reason;
    if (verdict === 'signs') {
      return clue
        ? { key: 'signs', label: AI_LABELS.signs, clue: clue }
        : { key: 'unclear', label: AI_LABELS.unclear, clue: '' };
    }
    if (verdict === 'none') return { key: 'none', label: AI_LABELS.none, clue: '' };
    if (verdict === 'unclear') return { key: 'unclear', label: AI_LABELS.unclear, clue: '' };
    // No verdict in this score (an older cache entry): a clue the axis already named
    // is enough for «فيه علامات», otherwise stay honest and say «مش واضح».
    if (clue) return { key: 'signs', label: AI_LABELS.signs, clue: clue };
    var thin = !(post && post.imageUrl) && String((post && post.text) || '').trim().length < 80;
    if (ax.flag || thin) return { key: 'unclear', label: AI_LABELS.unclear, clue: '' };
    return { key: 'none', label: AI_LABELS.none, clue: '' };
  }

  // The claim line only exists when the post makes a checkable claim and there is
  // something to point at. A state with no evidence is dropped rather than shown bare.
  function claimFor(score) {
    var state = String((score && score.claim_state) || '').trim();
    var evidence = String((score && score.claim_evidence_ar) || '').trim();
    if (state === 'sourced' || state === 'doubted') {
      if (!evidence) return null;
      return { state: state, label: CLAIM_LABELS[state], evidence: evidence };
    }
    if (state === 'unsourced') {
      var ev = evidence && evidence !== CLAIM_LABELS.unsourced ? evidence : '';
      return { state: state, label: CLAIM_LABELS.unsourced, evidence: ev };
    }
    return null;
  }

  function prow(key, value, flagged) {
    var row = document.createElement('div');
    row.className = 'fm-prow' + (flagged ? ' fm-pflag' : '');
    row.appendChild(textEl('fm-pkey', key));
    row.appendChild(textEl('fm-pval', value));
    return row;
  }

  // Every model string reaches the page as text, never as HTML.
  // Every model string reaches the page as text, never as HTML. The face of the card
  // carries the source status; this panel carries the full analysis behind it.
  function buildPanel(bar) {
    var d = bar.__fmData || {};
    var score = d.score || {};
    var post = d.post || {};
    var verdict = d.verdict || { key: 'unclear', label: '', clue: '' };
    var claim = d.claim || null;
    var panel = document.createElement('div');

    panel.appendChild(
      prow('الفايدة ليك', arNum(Math.round(score.usefulness || 0)) + '٪ — ' + String(score.usefulness_reason_ar || ''))
    );
    panel.appendChild(
      prow('معمول بالـAI؟', verdict.label + (verdict.clue ? ' — ' + verdict.clue : '') + ' · ' + checkedLabel(post))
    );
    if (claim) panel.appendChild(prow('الخبر', claim.label + (claim.evidence ? ' — ' + claim.evidence : '')));
    if (d.warn) panel.appendChild(prow('تحذير', d.warn));

    var result = bar.__fmCheck || null;
    if (result) {
      var line = firstLineLite(result);
      var chipText = line.chip && line.chip.text ? ' — ' + line.chip.text + (line.chip.caption ? ' ' + line.chip.caption : '') : '';
      panel.appendChild(prow('المصادر', line.label + chipText));
      panel.appendChild(sourcesBlock(result));
    } else if (bar.__fmCheckState) {
      panel.appendChild(prow('المصادر', bar.__fmCheckState));
    }

    AXIS_ORDER.forEach(function (key) {
      var axis = score[key] || { flag: false, reason_ar: '' };
      var meta = AXIS_META[key];
      panel.appendChild(prow(meta.row, axis.flag ? axis.reason_ar || meta.chip : 'مفيش إشارات', !!axis.flag));
    });
    if (score.next_step_ar) panel.appendChild(prow('خطوة مقترحة', score.next_step_ar));

    var parts = [];
    var chars = String((post && post.text) || '').trim().length;
    parts.push(chars ? 'النص (' + arNum(chars) + ' حرف)' : 'مفيش نص');
    parts.push(post && post.imageUrl ? 'الصورة اتبعتت للموديل' : 'مفيش صورة');
    if (post && post.comments && post.comments.length) {
      parts.push('تعليقات ظاهرة (' + arNum(post.comments.length) + ')');
    } else {
      parts.push('مفيش تعليقات ظاهرة، فالخبر اتقري من البوست لوحده');
    }
    if (post && post.hasVideo) parts.push('الفيديو نفسه مش بيتحلل');
    panel.appendChild(prow('اتحلل إيه', parts.join(' — ')));

    var note = document.createElement('div');
    note.className = 'fm-pnote';
    note.textContent = 'ده إشارات مش حكم على الحقيقة.';
    panel.appendChild(note);
    return panel;
  }

  function refreshPanel(article, bar) {
    var panel = bar.querySelector('.fm-panel');
    if (!panel) return;
    var open = !panel.hidden;
    panel.textContent = '';
    panel.appendChild(buildPanel(bar));
    panel.hidden = !open;
  }

  // ---- sources ---------------------------------------------------------------
  // After one opt-in in the settings, a post that is visible in the feed and carries a
  // public-looking claim is checked on its own. What leaves the page is one claim
  // sentence: no author, no comments, no image, no reader data. Every link on the card
  // comes from the grounding metadata; a URL the model wrote is stripped before render.
  // The owner's own words: the first thing the card says is the answer, not a rubric.
  var SRC_LABELS = {
    supports: 'الخبر موثوق',
    contradicts: 'الخبر مش موثوق',
    mixed: 'المصادر متضاربة',
    inconclusive: 'مش قادر أتأكد'
  };
  var SRC_PENDING = 'بيدوّر على مصادر…';
  var SRC_QUEUED = 'هيدوّر على مصادر أول ما البوست يبان';
  var SRC_OFF = 'البحث التلقائي مقفول';
  var SRC_BUDGET = 'وصل حد البحث التلقائي';
  var SRC_SKIPPED = 'مش هيتحقق تلقائي';
  var AUTO_SESSION_MAX = 12;
  var autoUsed = 0;
  var checkMemo = new Map();
  var checkObserver = null;

  // Same rule as lib/verify.js isPublicClaim: a claim carrying a handle, a link, a
  // phone-like digit run, personal wording or no checkable anchor never leaves the page.
  var PERSONAL_VOICE = /(^|[\s،,.«»"'!؟?])(أنا|انا|إحنا|احنا|بتاعي|بتاعتي|بتوعي|عندي|عندنا|صاحبي|صاحبتي|صديقي|صديقتي|جارنا|جارتي|أخويا|اخويا|أخي|أختي|ماما|بابا|زوجتي|جوزي|مراتي|ابني|بنتي|عيادتي|شغلي|بيتي|حياتي|مدرستي|عربيتي|i|my|our|me)(?=$|[\s،,.!؟?])/i;
  var PUBLIC_ANCHOR = /(وزارة|الوزار|البنك|بنك|المركزي|الحكومة|الحكوميه|الحكومية|البرلمان|مجلس النواب|مجلس الوزراء|الجامعة|جامعة|الشركة|شركة|الهيئة|هيئة|الجهاز|جهاز|المصلحة|مصلحة|المديرية|مديرية|المحافظة|محافظة|المستشفى|مستشفى|النقابة|نقابة|الاتحاد|اتحاد|النادي|نادي|المطار|مطار|الميناء|ميناء|المترو|مترو|السكة الحديد|الكهرباء|المياه|الغاز|البنزين|السولار|الضرائب|الجمارك|المعاش|التأمين|قرار|قانون|انتخابات|أسعار|اسعار|الدولار|الجنيه|الفايدة|التطعيم|حملة|الامتحانات|امتحانات|حريق|انفجار|زلزال|إعلان|اعلان|بيان)/;

  function isPublicClaimLite(raw) {
    var s = String(raw || '').trim();
    if (s.length < 8 || s.length > 200) return false;
    if (/@|https?:\/\/|www\./i.test(s)) return false;
    if (/\+?\d[\d\s\-()]{6,}\d/.test(s)) return false;
    if (/[\u0660-\u0669]{6,}/.test(s)) return false;
    if (PERSONAL_VOICE.test(s)) return false;
    if (!PUBLIC_ANCHOR.test(s) && !/[0-9\u0660-\u0669]/.test(s)) return false;
    return true;
  }

  var RESTRICTED_AUDIENCE = /(friends except|friends|only me|أصدقاء|أصدقائي|فقط أنا|أنا فقط|الأصدقاء)/i;

  // Facebook shows an audience control on some posts and not on others, and a missing
  // control is not evidence that the post is public. So the automatic check fails
  // closed: it runs only when the post itself carries an explicit public marker.
  var PUBLIC_LABEL = /^(public|عام|العام|جمهور عام|public audience)$/i;

  // A Page post is public by construction: a Page cannot post to friends only. That is
  // the case a real feed is full of, and the one this gate used to refuse, because
  // Facebook draws the globe only on your own posts. A Page is read from the header
  // itself: a Follow/Like page control, a link that is a Page URL, and no friend
  // control anywhere in that header (which is what a personal profile carries).
  var PAGE_CONTROL = /^(متابعة|متابعون|متابَع|متابعين|متابع|أعجبني|إعجاب|معجب|follow|following|like)(\s|$)/i;
  var FRIEND_CONTROL = /(إضافة صديق|أضف صديق|طلب صداقة|إلغاء طلب الصداقة|أصدقاء|add friend|friend request|friends|cancel request)/i;

  function headerScope(article) {
    var head = headerRow(article);
    if (!head) return [];
    var out = [head];
    // One or two levels up: the follow control sits beside the name in the same header
    // block, which is sometimes a wrapper above the name/time row.
    var up = head.parentElement;
    for (var i = 0; i < 2 && up && up !== article; i++) {
      out.push(up);
      up = up.parentElement;
    }
    return out;
  }

  function controlTexts(scope) {
    var out = [];
    if (!scope || !scope.querySelectorAll) return out;
    var push = function (v) {
      var t = String(v || '').replace(/\s+/g, ' ').trim();
      if (t && out.indexOf(t) === -1) out.push(t);
    };
    Array.prototype.forEach.call(scope.querySelectorAll('[role="button"],button,a[role="link"],[aria-label]'), function (n) {
      if (out.length > 60) return;
      push(n.getAttribute('aria-label'));
      push(n.innerText || n.textContent);
    });
    return out;
  }

  function pageAuthorEvidence(article) {
    var scopes = headerScope(article);
    if (!scopes.length) return false;
    var authorEl = article.querySelector(AUTHOR_SEL);
    var authorHref = '';
    if (authorEl) {
      var a = authorEl.closest ? authorEl.closest('a[href]') : null;
      authorHref = String((a && a.getAttribute('href')) || authorEl.getAttribute('href') || '');
    }
    // profile.php is a personal profile URL shape; a Page uses its own slug.
    if (/profile\.php/i.test(authorHref)) return false;
    for (var s = 0; s < scopes.length; s++) {
      var texts = controlTexts(scopes[s]);
      var follow = false;
      var friend = false;
      for (var i = 0; i < texts.length; i++) {
        if (PAGE_CONTROL.test(texts[i])) follow = true;
        if (FRIEND_CONTROL.test(texts[i])) friend = true;
      }
      if (follow && !friend) return true;
    }
    return false;
  }

  function publicAudienceEvidence(article) {
    if (article.getAttribute('data-fm-audience') === 'public') return true;
    // Only the author/timestamp row is read. A marker in the post body, in a quoted or
    // shared post, or in a comment is not evidence about this post's audience.
    var head = headerRow(article);
    if (!head) return false;
    var labels = audienceLabelTexts(head);
    for (var i = 0; i < labels.length; i++) {
      if (PUBLIC_LABEL.test(labels[i])) return true;
      if (/^(shared with|اتشارك مع)\s*(public|العام|عام)$/i.test(labels[i])) return true;
    }
    // The globe Facebook draws as vector art: only an explicit public/globe symbol counts.
    var uses = head.querySelectorAll('use');
    for (var j = 0; j < uses.length && j < 20; j++) {
      var href = uses[j].getAttribute('xlink:href') || uses[j].getAttribute('href') || '';
      if (/(^|[-_#])(globe|public)([-_#]|$)/i.test(href)) return true;
    }
    // Nothing said "public" explicitly, so fall back to the Page case: a Page post is
    // public, and a personal post with no marker is still never checked.
    return pageAuthorEvidence(article);
  }

  // The row that holds the author and the timestamp: where Facebook draws the audience
  // control. Climbing from the timestamp to the first ancestor that also contains the
  // author keeps the read inside that row.
  function headerRow(article) {
    var explicit = article.querySelector('[data-fm-head]');
    if (explicit) return explicit;
    var authorEl = article.querySelector(AUTHOR_SEL);
    var timeEl = null;
    var cands = article.querySelectorAll(TIME_SEL + ',a[role="link"]');
    for (var i = 0; i < cands.length; i++) {
      var c = cands[i];
      if (authorEl && (c === authorEl || c.contains(authorEl) || authorEl.contains(c))) continue;
      if (c.closest('[data-ad-rendering-role="profile_name"], .hdr')) continue;
      var label = (c.getAttribute('aria-label') || c.getAttribute('title') || '').replace(/\s+/g, ' ').trim();
      var txt = (c.innerText || c.textContent || '').replace(/\s+/g, ' ').trim();
      if (!(label || txt)) continue;
      if (authorEl && (label || txt) === (authorEl.innerText || '').replace(/\s+/g, ' ').trim()) continue;
      if (!TIME_HINT.test(label || txt)) continue;
      timeEl = c;
      break;
    }
    if (!authorEl) return timeEl ? timeEl.parentElement : null;
    var box = (timeEl || authorEl).parentElement || authorEl;
    for (var k = 0; k < 6 && box && box !== article; k++) {
      if (box.contains(authorEl)) return box;
      if (!box.parentElement || box.parentElement === article) break;
      box = box.parentElement;
    }
    return timeEl ? timeEl.parentElement : null;
  }

  // Every place the audience marker can appear as text, in one list: an aria-label, a
  // title attribute, the <title> inside the icon's own svg, and the alt of an icon
  // image. Reading the svg <title> is what lets the home feed's globe be recognised:
  // Facebook draws it as an icon whose only text is inside the svg.
  function audienceLabelTexts(scope) {
    var out = [];
    if (!scope || !scope.querySelectorAll) return out;
    var push = function (v) {
      var t = String(v || '')
        .replace(/\s+/g, ' ')
        .trim();
      if (t && out.indexOf(t) === -1) out.push(t);
    };
    var nodes = scope.querySelectorAll('[aria-label],[title]');
    for (var i = 0; i < nodes.length && i < 40; i++) {
      push(nodes[i].getAttribute('aria-label'));
      push(nodes[i].getAttribute('title'));
    }
    Array.prototype.forEach.call(scope.querySelectorAll('svg title'), function (n) {
      push(n.textContent);
    });
    Array.prototype.forEach.call(scope.querySelectorAll('img[alt]'), function (n) {
      push(n.getAttribute('alt'));
    });
    return out;
  }

  // Restricted audiences are read across the whole post, not just the header: a wider
  // net there can only turn a search off, never on.
  function restrictedAudienceLabel(article) {
    var labels = audienceLabelTexts(article);
    for (var i = 0; i < labels.length; i++) {
      if (RESTRICTED_AUDIENCE.test(labels[i])) return labels[i];
    }
    return '';
  }

  // Scope: the post has to be a unit of a feed, not a permalink page, a group, a photo,
  // a reel or a story. The 2026 home feed does not wrap its posts in [role="feed"], so
  // a unit that carries its own list position ([aria-posinset]) inside [role="main"]
  // counts as a feed unit too. Anything that does not fit either shape stays skipped.
  function feedScopeReason(article) {
    var path = String(location.pathname || '');
    var search = String(location.search || '');
    if (/^\/(groups|photo|watch|reel|story|permalink)/.test(path)) return 'not_feed';
    if (/\/posts\/|story_fbid=|\/permalink\.php/.test(path + search)) return 'not_feed';
    if (article.closest('[data-pagelet^="Group"],[data-pagelet*="Group"]')) return 'group';
    if (article.closest('[data-pagelet*="Permalink"]')) return 'not_feed';
    if (article.closest('[role="dialog"]')) return 'scope_unclear';
    if (!article.closest('[role="main"],[role="feed"]')) return 'scope_unclear';
    if (article.closest('[role="feed"]')) return '';
    if (article.hasAttribute('aria-posinset')) return '';
    return 'scope_unclear';
  }

  var SKIP_REASON = {
    no_claim: 'البوست مش فيه ادعاء خبر يتدوّر عليه.',
    claim_not_public: 'الادعاء فيه تفاصيل شخصية أو مش واضح كفاية، فمش هيتتبعت للبحث.',
    thin: 'مفيش مادة كفاية في البوست عشان نطلع منه ادعاء.',
    not_feed: 'مفيش بحث تلقائي على البوست ده، لأنه مش باين كوحدة في الفيد العام (صفحة بوست مفرد أو صورة أو ريل).',
    scope_unclear: 'مفيش بحث تلقائي، لأن مكان البوست في الصفحة مش باين إنه فيد.',
    group: 'مفيش بحث تلقائي على بوستات الجروبات.',
    private: 'البوست جمهوره محدود (أصدقاء أو فقط أنا)، فمش هيتحقق تلقائي.',
    audience_unknown: 'مفيش علامة ظاهرة إن البوست عام، فمفيش تحقق تلقائي.'
  };

  // The face of the card tells the three skip reasons apart instead of one generic line:
  // the post is not a feed unit, the audience marker is unreadable or missing, or the
  // audience is explicitly restricted.
  var SKIP_FACE = {
    not_feed: 'مش هيتحقق: مش باين إنه في الفيد',
    scope_unclear: 'مش هيتحقق: مكان البوست مش واضح',
    group: 'مش هيتحقق: بوست جروب',
    private: 'مش هيتحقق: الجمهور محدود',
    audience_unknown: 'مش هيتحقق: مفيش علامة إنه عام',
    thin: 'مش هيتحقق: مفيش مادة كفاية',
    claim_not_public: 'مش هيتحقق: الادعاء شخصي أو غامض'
  };

  function autoEligibility(article, post, claim) {
    if (!claim) return { ok: false, reason: 'no_claim' };
    if (!isPublicClaimLite(claim)) return { ok: false, reason: 'claim_not_public' };
    var textLen = String((post && post.text) || '').trim().length;
    if (textLen < 40 && !(post && post.imageUrl)) return { ok: false, reason: 'thin' };
    var scope = feedScopeReason(article);
    if (scope) return { ok: false, reason: scope };
    // An explicitly restricted post (friends / only me) is still never sent. Anything
    // else in the feed is checked: on a real feed Facebook draws no public marker on
    // other people's posts at all, so requiring one meant nothing was ever checked.
    if (restrictedAudienceLabel(article)) return { ok: false, reason: 'private' };
    return { ok: true, reason: '' };
  }

  // The number on the face is the source-support score: arithmetic over the domains
  // that were actually cited, never a probability that the claim is true. When there
  // is nothing behind it there is no number at all, and the chip carries words.
  function faceChip(result) {
    // «مش قادر أتأكد» is already the verdict: the extra chip would only repeat it.
    if (result && result.verdict === 'inconclusive') return { has: false, text: '', caption: '', band: 'insufficient' };
    var sup = (result && result.support) || null;
    var n = sup && sup.score !== null && sup.score !== undefined ? Number(sup.score) : NaN;
    // No number means the sources did not settle a score. Printing «أدلة مش كفاية» next
    // to a clear «الخبر موثوق» reads as a contradiction on the card's first line.
    if (!Number.isFinite(n)) return { has: false, text: '', caption: '', band: 'insufficient' };
    return {
      has: true,
      text: arNum(Math.round(n)) + '٪',
      caption: 'دعم المصادر',
      band: String(sup.band || '')
    };
  }

  // v1.5.0: the headline is a number, not a verdict. Luigi reads «ده ٩٠٪ حقيقي» as an
  // opinion he can weigh; a blanket «غير موثوق» reads as an accusation, and a post with
  // no source behind it was getting exactly that.
  function estimateFace(result) {
    var est = result && result.estimate;
    if (!est || est.pct === null || est.pct === undefined) return null;
    var n = Number(est.pct);
    if (!Number.isFinite(n)) return null;
    var pct = Math.max(0, Math.min(100, Math.round(n)));
    var state = pct >= 70 ? 'supports' : pct >= 40 ? 'mixed' : 'contradicts';
    return {
      state: state,
      label: 'التقييم: ' + arNum(pct) + '٪ حقيقي',
      chip: { has: false, text: est.basis === 'sources' ? 'من المصادر' : 'تقدير من نص البوست', caption: '', band: 'insufficient' },
      // The reader must be able to tell a sourced number from the model's own read.
      answer:
        (est.basis === 'sources' ? '' : 'مفيش مصدر بيدعمه. ') +
        String((est && est.why_ar) || (result && result.answer_ar) || '')
    };
  }

  function firstLineLite(result) {
    var est = estimateFace(result);
    if (est) return est;
    var v = String((result && result.verdict) || '');
    if (!SRC_LABELS[v]) v = 'inconclusive';
    return {
      state: v,
      label: SRC_LABELS[v],
      chip: faceChip(result),
      answer: String((result && result.answer_ar) || '')
    };
  }

  // A warning is printed only when the post itself gives a concrete signal, such as a
  // deposit before seeing the item. A generic bad feeling is not a warning.
  var CONCRETE_SIGNAL = /(عربون|مقدم|تحويل|فودافون\s*كاش|انستاباي|instapay|محفظة|كارت|كود|otp|دفع|فلوس|مبلغ|تأمين|رسوم|deposit|transfer)/i;

  function scamWarning(score) {
    var sig = String((score && score.scam_signal_ar) || '').trim();
    if (sig) return sig.slice(0, 90);
    if (score && score.harm && score.harm.flag) {
      var r = String(score.harm.reason_ar || '').trim();
      if (r && CONCRETE_SIGNAL.test(r)) return r.slice(0, 90);
    }
    return '';
  }

  function setSrcFace(article, bar, state, text, answer, source, chip) {
    var line = bar.querySelector('.fm-line-src');
    var verdict = bar.querySelector('.fm-src-verdict');
    var sub = bar.querySelector('.fm-src-sub');
    var ans = bar.querySelector('.fm-src-answer');
    var top = bar.querySelector('.fm-src-top');
    var scoreEl = bar.querySelector('.fm-src-score');
    if (!line || !verdict) return;
    line.hidden = false;
    verdict.textContent = text || '';
    verdict.className = 'fm-src-verdict fm-src-' + state;
    // Every string in the chip is built here from a number and a fixed caption, so no
    // model text ever reaches the page as markup.
    if (scoreEl) {
      scoreEl.textContent = '';
      if (chip && chip.text) {
        if (chip.has) {
          var num = document.createElement('b');
          num.className = 'fm-score-num';
          num.textContent = chip.text;
          scoreEl.appendChild(num);
          if (chip.caption) {
            var cap = document.createElement('i');
            cap.className = 'fm-score-cap';
            cap.textContent = chip.caption;
            scoreEl.appendChild(cap);
          }
        } else {
          scoreEl.appendChild(document.createTextNode(String(chip.text)));
        }
        scoreEl.className = 'fm-src-score fm-score-' + String(chip.band || 'insufficient');
        scoreEl.hidden = false;
      } else {
        scoreEl.className = 'fm-src-score';
        scoreEl.hidden = true;
      }
    }
    var hasSub = false;
    if (ans) {
      ans.textContent = answer || '';
      ans.hidden = !answer;
      hasSub = hasSub || !!answer;
    }
    if (top) {
      var url = source && /^https?:\/\//i.test(String(source.url || '')) ? String(source.url) : '';
      if (url) {
        top.href = url;
        top.textContent = String(source.title || source.domain || url).slice(0, 70);
        top.title = url;
        top.hidden = false;
        hasSub = true;
      } else {
        top.removeAttribute('href');
        top.textContent = '';
        top.hidden = true;
      }
    }
    if (sub) sub.hidden = !hasSub;
    article.setAttribute('data-fm-check', state);
  }

  function hideSrcFace(article, bar) {
    var line = bar.querySelector('.fm-line-src');
    var sub = bar.querySelector('.fm-src-sub');
    if (line) line.hidden = true;
    if (sub) sub.hidden = true;
    article.removeAttribute('data-fm-check');
  }

  function whyCheckText(res) {
    var err = String((res && res.error) || '');
    if (err === 'no_key') return 'محتاج مفتاح Gemini من الإعدادات';
    if (err === 'grounding_unavailable') return 'البحث عن المصادر محتاج تفعيل الدفع على مشروع مفتاح Gemini';
    if (err === 'grounding_rate_limited') return 'وصل حد البحث اليومي على المفتاح ده، بيرجع بكرة';
    if (err === 'claim_too_short' || err === 'claim_not_public') return 'الادعاء ده مش مناسب للبحث التلقائي';
    if (err === 'model_busy') return 'الموديل مشغول دلوقتي، جرّب تاني بعد شوية';
    if (/^http_(429|503)/.test(err)) return 'مشغول دلوقتي، جرّب تاني بعد شوية';
    if (/timeout/.test(err)) return 'البحث خد وقت طويل، جرّب تاني';
    if (/network/.test(err)) return 'النت فصل';
    if (/^http_4/.test(err)) return 'الطلب اترفض';
    return 'مش قادر أتحقق دلوقتي';
  }

  // One strongest source for the face of the card. The list it comes from already
  // passed the grounding-metadata filter, so the href is a real returned URL.
  function topSource(result) {
    var r = result || {};
    var pick = function (list) {
      return list && list.length ? list[0] : null;
    };
    if (r.verdict === 'contradicts') return pick(r.conflicting) || pick(r.unsettled);
    if (r.verdict === 'mixed') return pick(r.conflicting) || pick(r.supporting);
    if (r.verdict === 'supports') return pick(r.supporting) || pick(r.unsettled);
    return pick(r.unsettled) || pick(r.supporting) || pick(r.conflicting);
  }

  function srcList(title, cls, list) {
    var box = document.createElement('div');
    box.className = 'fm-src-group ' + cls;
    box.appendChild(textEl('fm-src-head', title));
    var ul = document.createElement('ul');
    ul.className = 'fm-src-list';
    list.forEach(function (src) {
      var url = String((src && src.url) || '');
      if (!/^https?:\/\//i.test(url)) return;
      var li = document.createElement('li');
      li.className = 'fm-src-item';
      var a = document.createElement('a');
      a.className = 'fm-src-link';
      a.href = url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = String(src.title || src.domain || url);
      li.appendChild(a);
      if (src.domain && src.domain !== a.textContent) li.appendChild(textEl('fm-src-domain', src.domain));
      if (src.note_ar) li.appendChild(textEl('fm-src-note', src.note_ar));
      ul.appendChild(li);
    });
    box.appendChild(ul);
    return box;
  }

  // Details: the full evidence. Three groups, the support number and how it is computed.
  // The number is arithmetic over cited domains, never a probability that the claim is true.
  function sourcesBlock(result) {
    var box = document.createElement('div');
    box.className = 'fm-src-block';
    if (result.supporting && result.supporting.length) {
      box.appendChild(srcList('مصادر بتدعم الخبر', 'fm-src-support', result.supporting));
    }
    if (result.conflicting && result.conflicting.length) {
      box.appendChild(srcList('مصادر بتخالف الخبر', 'fm-src-against', result.conflicting));
    }
    if (result.unsettled && result.unsettled.length) {
      box.appendChild(srcList('مصادر اتقرأت ومحسمتش', 'fm-src-neutral', result.unsettled));
    }
    var support = result.support || null;
    if (support) {
      var sup = document.createElement('div');
      sup.className = 'fm-support fm-support-' + String(support.band || 'insufficient');
      if (support.score === null || support.score === undefined) {
        sup.appendChild(textEl('fm-support-badge', 'أدلة مش كفاية'));
        sup.appendChild(textEl('fm-support-note', 'مفيش رقم، لأن المصادر اللي اتقرأت مش كفاية.'));
      } else {
        sup.appendChild(textEl('fm-support-num', arNum(support.score) + '٪'));
        sup.appendChild(textEl('fm-support-badge', support.label_ar || ''));
        sup.appendChild(textEl('fm-support-note', 'دعم المصادر للادعاء، مش احتمال إنه صح.'));
        sup.appendChild(
          textEl(
            'fm-support-rule',
            'الحساب: ١٠٠ × (دومينات بتدعم) ÷ (دومينات بتدعم + دومينات بتخالف)، والدومين بيتحسب مرة واحدة.'
          )
        );
      }
      sup.title = String(support.formula || '');
      box.appendChild(sup);
    }
    var foot = document.createElement('div');
    foot.className = 'fm-src-foot';
    var searches = result.queries && result.queries.length ? result.queries.length : 0;
    foot.textContent =
      'المصادر دي من Gemini مع بحث جوجل' + (searches ? ' (' + arNum(searches) + ' بحث)' : '') + '، والقرار قرارك.';
    box.appendChild(foot);
    return box;
  }

  function renderSourceResult(article, bar, result) {
    var t = nowMs();
    if (bar.__fmT0) bar.__fmMs = Math.round(t - bar.__fmT0);
    article.__fmResultAt = t;
    var line = firstLineLite(result);
    bar.__fmCheck = result;
    bar.__fmCheckState = '';
    showCheckNow(bar, null);
    setSrcFace(article, bar, line.state, line.label, line.answer, topSource(result), line.chip);
    refreshPanel(article, bar);
  }

  // The post must be on screen before anything is sent. A post that flies past on a
  // fast scroll is skipped, and the same claim is never sent twice on one page.
  function armAutoCheck(article, bar, claim) {
    bar.__fmCheckState = 'هيدوّر على مصادر أول ما البوست يبان على الشاشة.';
    setSrcFace(article, bar, 'queued', SRC_QUEUED, '', null);
    if (checkObserver) {
      try {
        checkObserver.observe(article);
        return;
      } catch (e) {}
    }
    setTimeout(function () {
      startAutoCheck(article, claim);
    }, 900);
  }

  // One runner for both paths. isAuto=true keeps every automatic gate (opt-in, session
  // budget, on-screen, audience). isAuto=false is the reader tapping the check button
  // on one post: their own decision, so the audience guess is not required.
  function runCheck(article, claim, isAuto) {
    var bar = article.querySelector('.fm-bar');
    if (!bar) return;
    if (!claim) return;
    if (isAuto) {
      if (bar.getAttribute('data-fm-claim-query') !== claim) return;
      if (article.getAttribute('data-fm-check') !== 'queued') return;
      if (cfg.autoCheck !== true || cfg.claimCheck === false) {
        bar.__fmCheckState = 'البحث التلقائي مقفول. شغّله من إعدادات الإضافة.';
        setSrcFace(article, bar, 'off', SRC_OFF, '', null);
        return;
      }
      if (autoUsed >= AUTO_SESSION_MAX) {
        bar.__fmCheckState = 'وصل حد البحث التلقائي في الصفحة دي.';
        setSrcFace(article, bar, 'budget', SRC_BUDGET, '', null);
        return;
      }
    } else if (cfg.claimCheck === false) {
      bar.__fmCheckState = 'التحقق من المصادر مقفول من الإعدادات.';
      setSrcFace(article, bar, 'off', SRC_OFF, '', null);
      return;
    }
    var memo = checkMemo.get(claim);
    if (memo && memo.result) {
      renderSourceResult(article, bar, memo.result);
      return;
    }
    if (isAuto) autoUsed++;
    showCheckNow(bar, null);
    bar.__fmT0 = nowMs();
    bar.__fmCheckState = 'بيدوّر على مصادر دلوقتي…';
    setSrcFace(article, bar, 'loading', SRC_PENDING, '', null);
    var checkSettled = false;
    var checkWatchdog = setTimeout(function () {
      if (checkSettled) return;
      checkSettled = true;
      if (!bar.isConnected) return;
      bar.__fmCheckState = 'البحث خد وقت طويل، جرّب تاني';
      setSrcFace(article, bar, 'error', bar.__fmCheckState, '', null);
      refreshPanel(article, bar);
    }, CHECK_DEADLINE_MS);
    try {
      chrome.runtime.sendMessage({ type: 'FM_CHECK', claim: claim, auto: isAuto === true }, function (res) {
        if (checkSettled) return;
        checkSettled = true;
        clearTimeout(checkWatchdog);
        if (!bar.isConnected) return;
        if (bar.getAttribute('data-fm-claim-query') !== claim) return;
        if (chrome.runtime.lastError || !res) {
          bar.__fmCheckState = whyCheckText({ error: 'network' });
          setSrcFace(article, bar, 'error', bar.__fmCheckState, '', null);
          refreshPanel(article, bar);
          return;
        }
        if (res.status === 'ok' || res.status === 'cached') {
          checkMemo.set(claim, { result: res.result });
          renderSourceResult(article, bar, res.result);
          return;
        }
        if (res.status === 'budget') {
          bar.__fmCheckState = 'وصل حد البحث التلقائي المسموح. هيرجع بكرة، وتقدر تقفله من الإعدادات.';
          setSrcFace(article, bar, 'budget', SRC_BUDGET, '', null);
        } else if (res.status === 'auto_off' || res.status === 'disabled') {
          bar.__fmCheckState = 'البحث التلقائي مقفول.';
          setSrcFace(article, bar, 'off', SRC_OFF, '', null);
        } else {
          bar.__fmCheckState = whyCheckText(res);
          setSrcFace(article, bar, 'error', bar.__fmCheckState, '', null);
        }
        refreshPanel(article, bar);
      });
    } catch (e) {
      clearTimeout(checkWatchdog);
      checkSettled = true;
      bar.__fmCheckState = whyCheckText({ error: 'network' });
      setSrcFace(article, bar, 'error', bar.__fmCheckState, '', null);
      refreshPanel(article, bar);
    }
  }

  function startAutoCheck(article, claim) {
    runCheck(article, claim, true);
  }

  // The one-tap path: the reader tapped, so the post no longer has to prove it is
  // public first. The claim still has to be one real public sentence (no handles, no
  // personal wording), and it still never leaves the page on its own.
  // Image posts: the text in the picture is read by the model, and that text goes
  // through the same claim pipeline as a written post.
  function ocrThenCheck(article, bar, post) {
    bar.__fmCheckState = 'بيقرأ نص الصورة…';
    setSrcFace(article, bar, 'loading', 'بيقرأ نص الصورة…', '', null);
    chrome.runtime.sendMessage({ type: 'FM_OCR', url: post.imageUrl }, function (res) {
      if (!bar.isConnected) return;
      var text = res && res.status === 'ok' ? String(res.text || '') : '';
      var picked = claimFromText(text);
      if (picked) {
        bar.setAttribute('data-fm-claim-query', picked);
        var el = cfg.autoCheck === true ? autoEligibility(article, post, picked) : { ok: false };
        if (el.ok) {
          armAutoCheck(article, bar, picked);
          return;
        }
      }
      bar.__fmCheckState = 'الصورة مفيش فيها ادعاء خبر واضح.';
      setSrcFace(article, bar, 'none', 'مفيش ادعاء خبر في الصورة', text ? 'نص الصورة: ' + text.slice(0, 80) : '', null);
      showCheckNow(bar, picked || '');
    });
  }

  function startManualCheck(article) {
    var bar = article.querySelector('.fm-bar');
    if (!bar) return;
    var claim = String(bar.getAttribute('data-fm-claim-query') || '').trim();
    if (!claim) {
      var data = bar.__fmData;
      claim = claimFromText(data && data.post ? data.post.text : '');
    }
    if (!claim) {
      bar.__fmCheckState = 'مفيش في البوست جملة خبر واضحة تتحقق من مصدرها.';
      setSrcFace(article, bar, 'skipped', 'مفيش جملة تتحقق', '', null);
      showCheckNow(bar, '');
      return;
    }
    if (!isPublicClaimLite(claim)) {
      bar.__fmCheckState = 'الجملة فيها تفاصيل شخصية، فمش هتبعت للبحث.';
      setSrcFace(article, bar, 'skipped', 'الجملة شخصية', '', null);
      showCheckNow(bar, '');
      return;
    }
    runCheck(article, claim, false);
  }

  // A news post the model did not turn into a claim line still carries a sentence that
  // names a public body, a date or a number. That sentence is the claim: the post's own
  // words, trimmed to one line. No extra request, no model guess.
  function claimFromText(text) {
    var s = String(text || '').replace(/\s+/g, ' ').trim();
    if (!s) return '';
    var parts = s.split(/(?<=[.!؟?])\s+/);
    for (var i = 0; i < parts.length; i++) {
      var line = String(parts[i] || '')
        .replace(/^(عاجل|عاااجل|عاجل جدا|عاجل جدااا|متابعة|breaking)[:\s-]*/i, '')
        .replace(/^["'«»\s]+|["'«»\s]+$/g, '')
        .trim();
      if (line.length < 20 || line.length > 180) continue;
      if (!isPublicClaimLite(line)) continue;
      return line;
    }
    var whole = s.slice(0, 180).trim();
    return whole.length >= 20 && isPublicClaimLite(whole) ? whole : '';
  }

  // The face that used to be a dead end now carries the one action that still works:
  // check this post's sources now. claim === null hides the button.
  function showCheckNow(bar, claim) {
    var btn = bar.querySelector('.fm-check-now');
    if (!btn) return;
    if (claim === null) {
      btn.hidden = true;
      btn.removeAttribute('data-fm-claim');
      return;
    }
    btn.hidden = false;
    btn.setAttribute('data-fm-claim', claim || '');
  }

  function startCheckObserver() {
    if (typeof IntersectionObserver !== 'function') return;
    checkObserver = new IntersectionObserver(
      function (entries) {
        entries.forEach(function (entry) {
          if (!entry.isIntersecting) return;
          var el = entry.target;
          checkObserver.unobserve(el);
          var bar = el.querySelector('.fm-bar');
          var claim = bar && bar.getAttribute('data-fm-claim-query');
          if (!claim) return;
          // A short dwell, not a long one: the post has to be on screen and stay there,
          // and 300ms is enough to tell a post being read from one flying past. The
          // visibility re-check below still cancels a post that leaves the viewport.
          setTimeout(function () {
            var r = el.getBoundingClientRect();
            var visible = r.bottom > 0 && r.top < (window.innerHeight || 0);
            if (!visible) {
              // it scrolled away before the dwell finished: wait for it to come back
              setTimeout(function () {
                if (checkObserver && el.getAttribute('data-fm-check') === 'queued') {
                  try {
                    checkObserver.observe(el);
                  } catch (e) {}
                }
              }, 1200);
              return;
            }
            startAutoCheck(el, claim);
          }, 300);
        });
      },
      { threshold: 0.5 }
    );
  }

  function applyScore(article, bar, score, post) {
    var moreBtn = bar.querySelector('.fm-more');
    var retryBtn = bar.querySelector('.fm-retry');
    var hideBtn = bar.querySelector('.fm-hide');
    var panel = bar.querySelector('.fm-panel');
    var u = Math.round(score.usefulness);
    var verdict = aiVerdict(score, post);
    var claim = claimFor(score);
    var warn = scamWarning(score);

    bar.__fmData = { score: score, post: post, verdict: verdict, claim: claim, warn: warn };
    bar.__fmCheck = null;
    bar.__fmCheckState = '';

    // A concrete signal only: the post has to show one (a deposit before seeing the
    // item, a card code, a payment link) before the card says anything about risk.
    var warnLine = bar.querySelector('.fm-line-warn');
    var warnBox = bar.querySelector('.fm-warn');
    if (warnLine && warnBox) {
      warnBox.textContent = 'خلي بالك: ' + warn;
      warnLine.hidden = !warn;
    }

    hideSrcFace(article, bar);

    var claimQuery = String(score.claim_check_query || '').trim();
    if (claimQuery && cfg.claimCheck !== false) {
      bar.setAttribute('data-fm-claim-query', claimQuery);
      var eligible = cfg.autoCheck === true ? autoEligibility(article, post, claimQuery) : { ok: false, reason: '' };
      if (eligible.ok) {
        armAutoCheck(article, bar, claimQuery);
      } else if (cfg.autoCheck === true) {
        bar.__fmCheckState = SKIP_REASON[eligible.reason] || SKIP_REASON.audience_unknown;
        setSrcFace(article, bar, 'skipped', SKIP_FACE[eligible.reason] || SRC_SKIPPED, '', null);
        showCheckNow(bar, claimQuery);
      } else {
        bar.__fmCheckState = 'البحث التلقائي مقفول. شغّله من إعدادات الإضافة عشان المصادر تتدوّر لوحدها.';
        setSrcFace(article, bar, 'off', SRC_OFF, '', null);
        showCheckNow(bar, claimQuery);
      }
    } else {
      bar.removeAttribute('data-fm-claim-query');
      var hasClaimState = String(score.claim_state || '') !== 'none' && String(score.claim_state || '') !== '';
      if (claimQuery) {
        // The analysis found a claim, but the reader switched the sources check off.
        bar.__fmCheckState = '';
        setSrcFace(article, bar, 'off', SRC_OFF, '', null);
      } else if (cfg.claimCheck !== false && hasClaimState) {
        // The analysis saw a claim but could not turn it into one clear line. Take the
        // post's own first checkable sentence instead, and leave the reader one tap.
        var fallback = claimFromText(post && post.text);
        bar.__fmCheckState = 'الادعاء مش واضح كفاية للبحث التلقائي، تقدر تدوّر عليه بنفسك.';
        setSrcFace(article, bar, 'skipped', 'مفيش ادعاء واضح يتحقق منه', '', null);
        showCheckNow(bar, fallback || '');
      } else {
        // The analysis model sometimes reports "no claim" on a post whose first line is
        // plainly checkable. The sentence picker is deterministic, so it gets the last
        // word: when it finds a public sentence, the check runs instead of a dead end.
        var picked = claimFromText(post && post.text);
        var pickEligible = picked && cfg.autoCheck === true ? autoEligibility(article, post, picked) : { ok: false };
        if (pickEligible.ok) {
          bar.setAttribute('data-fm-claim-query', picked);
          armAutoCheck(article, bar, picked);
        } else if (post && post.imageUrl) {
          // Nothing in the caption: read the picture itself.
          ocrThenCheck(article, bar, post);
        } else {
          bar.__fmCheckState = 'البوست مش فيه ادعاء خبر يتدوّر عليه.';
          setSrcFace(article, bar, 'none', 'مفيش ادعاء خبر يتدوّر عليه', '', null);
          showCheckNow(bar, picked || '');
        }
      }
    }

    var flagged = AXIS_ORDER.filter(function (k) {
      return score[k] && score[k].flag;
    });

    panel.textContent = '';
    panel.appendChild(buildPanel(bar));
    panel.hidden = true;
    article.setAttribute(
      'data-fm-media',
      (post && post.imageUrl ? 'image' : 'noimage') + ((post && post.hasVideo) ? '+video' : '')
    );
    moreBtn.hidden = false;
    moreBtn.textContent = 'التفاصيل';
    moreBtn.setAttribute('aria-expanded', 'false');
    moreBtn.onclick = function () {
      var open = panel.hidden;
      panel.hidden = !open;
      moreBtn.textContent = open ? 'إخفاء التفاصيل' : 'التفاصيل';
      moreBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    };
    if (retryBtn) retryBtn.hidden = true;
    hideBtn.hidden = false;

    article.removeAttribute('data-fm-state');
    article.setAttribute('data-fm-score', String(u));
    article.setAttribute('data-fm-ai', verdict.key);
    article.setAttribute('data-fm-claim', claim ? claim.state : 'none');
    article.setAttribute('data-fm-warn', warn ? '1' : 'none');
    article.setAttribute('data-fm-flags', flagged.join(',') || 'none');
    article.setAttribute('data-fm-step', String(score.next_step_ar || '').trim() ? '1' : 'none');

    var low = u < cfg.dimBelow;
    var badSourcing = score.misinfo && score.misinfo.flag && cfg.dimUnverified;
    var harmful = score.harm && score.harm.flag;
    if (cfg.dimEnabled && (low || badSourcing || harmful)) {
      article.classList.add('fm-dim');
    }
  }

  // A failed or timed-out analysis keeps the card readable and offers one tap to retry.
  // Short, readable reasons. The raw error never reaches the card.
  function whyText(res) {
    var err = String((res && res.error) || '');
    if (/^http_5\d\d/.test(err)) return 'السيرفر مش رادّ، جرّب تاني';
    if (/^http_429/.test(err)) return 'مشغول دلوقتي، جرّب تاني';
    if (/^http_4\d\d/.test(err)) return 'الطلب اترفض، جرّب تاني';
    if (/image_timeout/.test(err)) return 'الصورة خدت وقت طويل، جرّب تاني';
    if (/timeout/.test(err)) return 'الموديل خد وقت طويل، جرّب تاني';
    if (/network|image_fetch/.test(err)) return 'النت فصل، جرّب تاني';
    if (/invalid_json|schema|empty_response|bad_envelope/.test(err)) return 'الرد مش مفهوم، جرّب تاني';
    return 'التقييم مش متاح، جرّب تاني';
  }

  function applyUnknown(article, bar, why) {
    var moreBtn = bar.querySelector('.fm-more');
    var retryBtn = bar.querySelector('.fm-retry');
    var warnLine = bar.querySelector('.fm-line-warn');
    if (warnLine) warnLine.hidden = true;
    // The card face keeps one short readable reason, never a raw error string.
    setSrcFace(article, bar, 'error', why || 'جرّب تاني', '', null);
    if (moreBtn) moreBtn.hidden = true;
    if (retryBtn) retryBtn.hidden = false;
    bar.__fmData = null;
    bar.__fmCheck = null;
    bar.__fmCheckState = '';
    article.setAttribute('data-fm-state', 'unknown');
  }

  var requeues = new WeakMap();

  function requeueLater(article, why) {
    var n = requeues.get(article) || 0;
    if (n >= 2) {
      var bar = article.querySelector('.fm-bar');
      if (bar) applyUnknown(article, bar, 'الموديل مشغول دلوقتي، جرّب تعمل ريفريش بعد شوية');
      return;
    }
    requeues.set(article, n + 1);
    scoredEls.delete(article);
    article.removeAttribute('data-fm-key');
    var bar0 = article.querySelector('.fm-bar');
    if (bar0) applyUnknown(article, bar0, 'الموديل مشغول، بنعيد المحاولة');
    setTimeout(function () {
      queue(article);
    }, 15000);
  }

  function scoreOne(article) {
    if (scoredEls.has(article)) return;
    if (article.classList.contains('fm-hidden')) return;
    var post = extract(article);
    if ((!post.text || post.text.length < 12) && !post.imageUrl) {
      var existing = article.querySelector('.fm-bar');
      if (existing) existing.remove();
      return;
    }
    if (isSponsored(article, post.text)) {
      var b0 = article.querySelector('.fm-bar');
      if (b0) b0.remove();
      return;
    }
    scoredEls.add(article);
    var key = fnv(post.text + '|' + (post.linkUrl || ''));
    article.setAttribute('data-fm-key', key);
    if (hiddenKeys.has(key)) {
      article.classList.add('fm-hidden');
      return;
    }
    var bar = ensureBar(article);
    article.__fmCardAt = nowMs();
    var settled = false;
    var waits = 0;
    // The worker runs one request at a time, so a post behind a slow one is waiting in a
    // queue, not hung. On expiry ask the worker whether the queue is still busy: if it
    // is, wait another round instead of putting a false error on a post whose own answer
    // is a second away.
    var watchdog = null;
    var onDeadline = function () {
      if (settled) return;
      var fail = function () {
        if (settled) return;
        settled = true;
        applyUnknown(article, bar, 'خد وقت أطول من المتوقع، جرّب تاني');
      };
      if (waits >= 4) {
        fail();
        return;
      }
      try {
        chrome.runtime.sendMessage({ type: 'FM_STATS' }, function (res) {
          if (settled) return;
          var pending = res && typeof res.pending === 'number' ? res.pending : 0;
          if (pending > 0) {
            waits++;
            bar.__fmCheckState = 'في الطابور ورا بوست تاني، لسه بيتقيّم…';
            watchdog = setTimeout(onDeadline, SCORE_DEADLINE_MS);
            return;
          }
          fail();
        });
      } catch (e) {
        fail();
      }
    };
    watchdog = setTimeout(onDeadline, SCORE_DEADLINE_MS);
    try {
      chrome.runtime.sendMessage(
        {
          type: 'FM_SCORE',
          post: {
            text: post.text,
            author: post.author,
            time: post.time,
            imageUrl: post.imageUrl,
            comments: post.comments,
            hasVideo: post.hasVideo,
            linkUrl: post.linkUrl,
            linkHost: post.linkHost,
            linkCard: post.linkCard
          }
        },
        function (res) {
          if (settled) return;
          settled = true;
          clearTimeout(watchdog);
          article.__fmAnalysisAt = nowMs();
          if (chrome.runtime.lastError || !res) {
            applyUnknown(article, bar, 'الـ extension مش رادّ، جرّب تاني');
            return;
          }
          if (res.status === 'ok' || res.status === 'cached') {
            applyScore(article, bar, res.score, post);
          } else if (res.status === 'no_key') {
            applyUnknown(article, bar, 'ضيف مفتاح Gemini من الإعدادات');
          } else if (res.status === 'busy') {
            scoredEls.delete(article);
            applyUnknown(article, bar, 'مشغول، كمّل سكرول وهيتقيّم');
          } else if (/^http_(429|503)/.test(String(res.error || ''))) {
            requeueLater(article, res.error);
          } else if (res.status === 'skip') {
            bar.remove();
          } else if (res.error === 'image_fetch') {
            applyUnknown(article, bar, 'الصورة مش راحت للتقييم، فمش بنحكم من غيرها');
          } else {
            applyUnknown(article, bar, whyText(res));
          }
        }
      );
    } catch (e) {
      clearTimeout(watchdog);
      settled = true;
      applyUnknown(article, bar, 'الـ extension مش متاح');
    }
  }

  function flush() {
    flushTimer = null;
    var items = Array.from(pendingEls);
    pendingEls.clear();
    items.forEach(scoreOne);
  }

  function queue(article) {
    pendingEls.add(article);
    if (!flushTimer) flushTimer = setTimeout(flush, 150);
  }

  // Signature of the post itself, never of the badge we injected into it.
  function unitSignature(unit) {
    var root = unit.querySelector(TEXT_ROOT);
    var raw = (root ? root.textContent : unit.textContent) || '';
    var bar = unit.querySelector('.fm-bar');
    if (bar && !root) {
      var bt = bar.textContent || '';
      if (bt) raw = raw.split(bt).join(' ');
    }
    var t = raw.replace(/\s+/g, ' ').trim();
    var img = unit.querySelector('img');
    return t.length + '|' + t.slice(0, 80) + '|' + (img ? img.getAttribute('src') || '' : '');
  }

  // Facebook virtualizes the feed: the same node gets reused for a different post.
  // When that happens the old badge and score must go.
  function resetUnit(unit) {
    var bar = unit.querySelector('.fm-bar');
    if (bar) bar.remove();
    unit.classList.remove('fm-hidden', 'fm-dim');
    ['data-fm-observed', 'data-fm-sig', 'data-fm-key', 'data-fm-score', 'data-fm-flags', 'data-fm-media', 'data-fm-state', 'data-fm-check'].forEach(function (a) {
      unit.removeAttribute(a);
    });
    scoredEls.delete(unit);
    pendingEls.delete(unit);
  }

  function scan() {
    findArticles(document).forEach(function (unit) {
      var sig = unitSignature(unit);
      if (unit.getAttribute('data-fm-observed')) {
        if (unit.getAttribute('data-fm-sig') === sig) return;
        resetUnit(unit);
        queue(unit);
        return;
      }
      unit.setAttribute('data-fm-observed', '1');
      unit.setAttribute('data-fm-sig', sig);
      if (observer) observer.observe(unit);
      else queue(unit);
    });
  }

  function bindHide() {
    document.addEventListener(
      'click',
      function (ev) {
        var btn = ev.target && ev.target.closest ? ev.target.closest('.fm-hide') : null;
        if (!btn) return;
        ev.preventDefault();
        ev.stopPropagation();
        var article = closestUnit(btn);
        if (!article) return;
        article.classList.add('fm-hidden');
        var key = article.getAttribute('data-fm-key');
        if (key) rememberHidden(key);
      },
      true
    );
  }

  // One tap to check this post's sources now, even when the automatic gate could not
  // prove the post is public. The reader is the one choosing to send that one line.
  function bindCheckNow() {
    document.addEventListener(
      'click',
      function (ev) {
        var btn = ev.target && ev.target.closest ? ev.target.closest('.fm-check-now') : null;
        if (!btn) return;
        ev.preventDefault();
        ev.stopPropagation();
        var article = closestUnit(btn);
        if (!article) return;
        startManualCheck(article);
      },
      true
    );
  }

  // One tap to ask for the post again after a failed or timed-out analysis.
  function bindRetry() {
    document.addEventListener(
      'click',
      function (ev) {
        var btn = ev.target && ev.target.closest ? ev.target.closest('.fm-retry') : null;
        if (!btn) return;
        ev.preventDefault();
        ev.stopPropagation();
        var article = closestUnit(btn);
        if (!article) return;
        var bar = article.querySelector('.fm-bar');
        if (bar) {
          var sumBox = bar.querySelector('.fm-sum');
          if (sumBox) sumBox.textContent = 'بيتقيّم…';
          hideSrcFace(article, bar);
          var warnLine = bar.querySelector('.fm-line-warn');
          if (warnLine) warnLine.hidden = true;
        }
        article.removeAttribute('data-fm-state');
        scoredEls.delete(article);
        requeues.delete(article);
        queue(article);
      },
      true
    );
  }

  function startObserver() {
    if (typeof IntersectionObserver === 'function') {
      observer = new IntersectionObserver(
        function (entries) {
          entries.forEach(function (entry) {
            if (!entry.isIntersecting) return;
            observer.unobserve(entry.target);
            queue(entry.target);
          });
        },
        { rootMargin: '300px 0px' }
      );
    }
  }

  function watchDom() {
    var t = null;
    var mo = new MutationObserver(function () {
      if (t) return;
      t = setTimeout(function () {
        t = null;
        scan();
      }, 500);
    });
    mo.observe(document.body, { childList: true, subtree: true });
  }

  function resetAll() {
    document.querySelectorAll('.fm-bar').forEach(function (b) { b.remove(); });
    document.querySelectorAll('.fm-dim').forEach(function (a) { a.classList.remove('fm-dim'); });
    document.querySelectorAll('[data-fm-observed]').forEach(function (a) {
      a.removeAttribute('data-fm-observed');
      a.removeAttribute('data-fm-key');
      a.removeAttribute('data-fm-score');
      a.removeAttribute('data-fm-flags');
      a.removeAttribute('data-fm-state');
    });
    scoredEls = new WeakSet();
    scan();
  }

  // "نضّف الفيد": hide every scored post under the threshold, in this page only, with undo.
  var cleaned = [];
  var toastEl = null;
  var toastTimer = null;

  function hideToast() {
    if (toastEl && toastEl.parentNode) toastEl.parentNode.removeChild(toastEl);
    toastEl = null;
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
  }

  function showToast(count) {
    hideToast();
    if (!count) return;
    toastEl = document.createElement('div');
    toastEl.className = 'fm-toast';
    toastEl.setAttribute('dir', 'rtl');
    toastEl.innerHTML =
      '<span>اتخفى ' + arNum(count) + ' بوست من الفيد</span>' +
      '<button type="button" class="fm-undo">تراجع</button>';
    toastEl.querySelector('.fm-undo').addEventListener('click', function (ev) {
      ev.preventDefault();
      undoClean();
    });
    document.body.appendChild(toastEl);
    toastTimer = setTimeout(hideToast, 20000);
  }

  function cleanFeed(threshold) {
    cleaned = [];
    findArticles(document).forEach(function (a) {
      var attr = a.getAttribute('data-fm-score');
      if (attr === null || attr === '') return;
      var s = Number(attr);
      if (Number.isFinite(s) && s < threshold && !a.classList.contains('fm-clean-hidden')) {
        a.classList.add('fm-clean-hidden');
        cleaned.push(a);
      }
    });
    showToast(cleaned.length);
    return cleaned.length;
  }

  function undoClean() {
    var n = cleaned.length;
    cleaned.forEach(function (a) {
      a.classList.remove('fm-clean-hidden');
    });
    cleaned = [];
    hideToast();
    return n;
  }

  try {
    chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'FM_CLEAN') {
        sendResponse({ status: 'ok', hidden: cleanFeed(Number(msg.threshold) || 40) });
        return;
      }
      if (msg.type === 'FM_UNDO') {
        sendResponse({ status: 'ok', restored: undoClean() });
        return;
      }
    });
  } catch (e) {}

  readConfig();
  readHidden();
  startObserver();
  startCheckObserver();
  bindHide();
  bindRetry();
  bindCheckNow();
  scan();
  watchDom();

  try {
    chrome.storage.onChanged.addListener(function (changes) {
      if (changes.fm_config) {
        readConfig();
        setTimeout(resetAll, 100);
      }
    });
  } catch (e) {}

  // Test hook (localhost only): lets the harness inspect what got rendered.
  if (IS_LOCAL) {
    window.__fmClean = function (t) {
      return cleanFeed(Number(t) || 40);
    };
    window.__fmUndo = function () {
      return undoClean();
    };
    // Lets the harness render a score the pipeline would never produce now,
    // such as an old cached result with none of the new fields.
    window.__fmApplyScore = function (el, score) {
      var bar = el.querySelector('.fm-bar') || ensureBar(el);
      applyScore(el, bar, score, extract(el));
      return true;
    };
    window.__fmApplyUnknown = function (el, why) {
      var bar = el.querySelector('.fm-bar') || ensureBar(el);
      applyUnknown(el, bar, why || 'التقييم مش متاح دلوقتي');
      return true;
    };
    window.__fmDebug = function () {
      return findArticles(document).map(function (a) {
        var bar = a.querySelector('.fm-bar');
        var src = bar && bar.querySelector('.fm-line-src');
        var top = bar && bar.querySelector('.fm-src-top');
        return {
          id: a.id || a.className || a.tagName,
          score: a.getAttribute('data-fm-score'),
          flags: a.getAttribute('data-fm-flags'),
          ai: a.getAttribute('data-fm-ai'),
          claim: a.getAttribute('data-fm-claim'),
          warn: a.getAttribute('data-fm-warn'),
          check: a.getAttribute('data-fm-check'),
          srcHidden: src ? src.hidden : null,
          srcText: bar && bar.querySelector('.fm-src-verdict') ? bar.querySelector('.fm-src-verdict').textContent.trim() : null,
          srcAnswer: bar && bar.querySelector('.fm-src-answer') ? bar.querySelector('.fm-src-answer').textContent.trim() : null,
          srcTop: top && top.hidden === false ? { href: top.getAttribute('href'), text: top.textContent.trim() } : null,
          warnText: bar && bar.querySelector('.fm-warn') ? bar.querySelector('.fm-warn').textContent.trim() : null,
          links: bar
            ? Array.prototype.slice.call(bar.querySelectorAll('.fm-src-block a')).map(function (l) {
                return { href: l.getAttribute('href'), target: l.getAttribute('target'), rel: l.getAttribute('rel') };
              })
            : null,
          step: a.getAttribute('data-fm-step'),
          dim: a.classList.contains('fm-dim'),
          hidden: a.classList.contains('fm-hidden'),
          summary: bar && bar.querySelector('.fm-sum') ? bar.querySelector('.fm-sum').textContent.trim() : null,
          faceScore: bar && bar.querySelector('.fm-src-score') && !bar.querySelector('.fm-src-score').hidden
            ? bar.querySelector('.fm-src-score').textContent.trim()
            : null,
          hasSummaryLine: !!(bar && bar.querySelector('.fm-line-sum, .fm-sum')),
          ms: {
            analysis: typeof a.__fmAnalysisAt === 'number' && typeof a.__fmCardAt === 'number'
              ? Math.round(a.__fmAnalysisAt - a.__fmCardAt)
              : null,
            check: bar && typeof bar.__fmMs === 'number' ? bar.__fmMs : null,
            total: typeof a.__fmResultAt === 'number' && typeof a.__fmCardAt === 'number'
              ? Math.round(a.__fmResultAt - a.__fmCardAt)
              : null
          },
          buttons: bar
            ? Array.prototype.slice.call(bar.querySelectorAll('.fm-actions button')).filter(function (b) { return !b.hidden; }).map(function (b) { return b.textContent.trim(); })
            : null,
          panel: bar && bar.querySelector('.fm-panel') ? bar.querySelector('.fm-panel').innerText.replace(/\s+/g, ' ').trim() : null,
          checkButtons: bar ? bar.querySelectorAll('.fm-check-btn').length : 0,
          msPendingToResult: bar && typeof bar.__fmMs === 'number' ? bar.__fmMs : null
        };
      });
    };
  }
})();
