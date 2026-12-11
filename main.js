// MG资源 — guoapp JS 模块
// 数据来自 https://caiji.mgzyapi.com 的 MacCMS 开放采集接口（纯 JSON，无加密、无签名）。
//
// 接口约定（macCMS v10 标准）：
//   目录   ?ac=detail&pg=N[&t=<分类>]
//   搜索   ?ac=detail&wd=<关键词>&pg=N
//   详情   ?ac=detail&ids=<vod_id>
//   分类表 随任意 ac=list 应答一起返回（class 数组）
//
// 为什么目录也用 ac=detail：ac=list 不返回 vod_pic，列表全是破图；
// ac=detail 单页约 50-100 KB，换来封面和线路名，值。
//
// 搜索保护（见 search()）：采集站的 wd 参数不可信，实测有站点直接忽略它
// 返回全库第一页（total 十万级）。这里做两道拦截，避免"搜什么都一样"：
//   1. 本地按关键词过滤标题；
//   2. 过滤后为空且 total 异常大 → 判定为不支持搜索，返回空 + warning。

const CONFIG = {
  id: "mg",
  name: "MG资源",
  baseUrl: "https://caiji.mgzyapi.com",
  apiPath: "/api.php/provide/vod",
  referer: "https://caiji.mgzyapi.com/",
};

const UA = "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36";
const TIMEOUT_MS = 15000;
const CACHE_LIMIT = 240;
const IGNORE_WD_TOTAL = 2000;

// 分类树的根节点。各站命名不统一（电影/电影片、连续剧/电视剧），按常见叫法匹配。
//
// 为什么给的是"叶子"而不是这几个根：MacCMS 的 t 参数只匹配单个 type_id，
// 不像后台那样自动带上子类。实测 hhzy 的 t=2（电影）只有 1 条，真正的内容
// 全挂在 9~16、23、34~37 这些子类上。所以父类当 tab 会是一片空白，
// 必须展开成有内容的子类 —— 宁可有 20 多个具体分类，也不要 4 个空分类。
const ROOT_ALIASES = [
  { name: "电影", re: /^(电影|电影片|影片)$/ },
  { name: "电视剧", re: /^(电视剧|连续剧|电视片|剧集|连续剧片)$/ },
  { name: "动漫", re: /^(动漫|动画|动漫片|动画片|番剧)$/ },
  { name: "综艺", re: /^(综艺|综艺片|综艺节目)$/ },
  { name: "纪录片", re: /^(纪录片|记录片|纪实)$/ },
  { name: "短剧", re: /^(短剧|微短剧|竖屏剧)$/ },
];

// 这些分类不进目录：擦边/写真类不上，预告片和赛事不是正片，资讯是文字。
const CATEGORY_SKIP = /伦理|情色|擦边|写真|福利|里番|两性|预告|赛事|资讯|其他|未分类|广告|公告/;

// 平铺站的分类表里，这些是"空壳父类"：真正的条目挂在 动作片/国产剧 这种具体类上。
// 层级站不需要这条规则（父类会被展开成子类），所以只在没有层级信息时启用。
const GENERIC_ROOT = /^(电影|电影片|影片|电视剧|连续剧|电视片|剧集|连续剧片|动漫|动画|动漫片|动画片|番剧|综艺|综艺片|综艺节目|纪录片|记录片|纪实|短剧|微短剧|竖屏剧)$/;

const CATEGORY_LIMIT = 28;

let categoriesCache = null;
const itemCache = Object.create(null);
const itemOrder = [];

// ---------- 基础工具 ----------

function s(value) {
  if (value === null || value === undefined) return "";
  return String(value);
}

function num(value) {
  const parsed = parseInt(s(value), 10);
  return isNaN(parsed) ? 0 : parsed;
}

function txt(value, max) {
  const text = s(value).replace(/\s+/g, " ").trim();
  return text.length > max ? text.slice(0, max) : text;
}

// 采集站的 vod_pic 有三种形态：完整地址、协议相对 //x/a.jpg、站内相对 /a.jpg。
// 不补全的话封面全是破图。
function abs(value) {
  const raw = s(value).trim();
  if (raw === "") return "";
  if (/^https?:\/\//i.test(raw)) return raw;
  if (raw.indexOf("//") === 0) return "https:" + raw;
  if (raw.charAt(0) === "/") {
    const matched = CONFIG.baseUrl.match(/^(https?:\/\/[^\/]+)/);
    return matched ? matched[1] + raw : raw;
  }
  return raw;
}

function qs(params) {
  const parts = [];
  for (const key in params) {
    const value = params[key];
    if (value === undefined || value === null || value === "") continue;
    parts.push(encodeURIComponent(key) + "=" + encodeURIComponent(String(value)));
  }
  return parts.join("&");
}

// 搜索去重 / 匹配用的归一化：去空白与标点，统一小写。
function norm(value) {
  return s(value)
    .toLowerCase()
    .replace(/[\s\u3000,，。.、!！?？:：;；'"“”‘’()（）\[\]【】《》<>\/\\|+&%$#@~`^*_\-]+/g, "");
}

// ---------- 请求 ----------

function req(params, label) {
  const url = CONFIG.baseUrl + CONFIG.apiPath + "?" + qs(params);
  const resp = host.fetch({
    method: "GET",
    url: url,
    headers: {
      "User-Agent": UA,
      "Accept": "application/json, text/plain, */*",
      "Referer": CONFIG.referer,
    },
    timeoutMs: TIMEOUT_MS,
  });
  if (resp.status === 429) throw new Error("源站请求过于频繁，请稍后重试");
  if (resp.status === 403) throw new Error("源站拒绝访问（HTTP 403），可能开启了对采集接口的防护");
  if (resp.status < 200 || resp.status >= 300) throw new Error("请求失败（HTTP " + resp.status + "）：" + label);
  const body = s(resp.body).replace(/^\uFEFF/, "").trim();
  if (body === "") throw new Error("源站返回了空内容：" + label);
  const first = body.charAt(0);
  if (first !== "{" && first !== "[") {
    if (/暂不支持|不支持|not\s*support/i.test(body.slice(0, 120))) {
      throw new Error("该源暂不支持此操作：" + label);
    }
    throw new Error("源站返回了非 JSON 内容（可能被 WAF 拦截）：" + label);
  }
  let data = null;
  try {
    data = JSON.parse(body);
  } catch (error) {
    throw new Error("接口应答无法解析：" + label);
  }
  if (data === null || typeof data !== "object") throw new Error("接口应答结构异常：" + label);
  return data;
}

function listOf(data) {
  if (Array.isArray(data)) return data;
  if (Array.isArray(data.list)) return data.list;
  if (Array.isArray(data.data)) return data.data;
  if (data.data && Array.isArray(data.data.list)) return data.data.list;
  return [];
}

// ---------- 缓存 ----------

function cachePut(id, item) {
  if (!id) return;
  if (!itemCache[id]) itemOrder.push(id);
  itemCache[id] = item;
  while (itemOrder.length > CACHE_LIMIT) {
    const dropped = itemOrder.shift();
    if (dropped !== id) delete itemCache[dropped];
  }
}

// ---------- 数据结构转换 ----------

function dramaOf(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = txt(raw.vod_id, 32);
  const title = txt(raw.vod_name, 240);
  if (!id || !title) return null;
  cachePut(id, raw);
  const item = {
    id: host.dramaId(id),
    source: host.source,
    sourceId: id,
    title: title,
    name: title,
  };
  const cover = abs(raw.vod_pic);
  if (cover) item.cover = cover;
  const remark = txt(raw.vod_remarks || raw.vod_blurb, 240);
  if (remark) {
    item.remark = remark;
    item.desc = remark;
    item.intro = remark;
  }
  const typeName = txt(raw.type_name, 60);
  if (typeName) item.typeName = typeName;
  // MacCMS 没豆瓣分时给的是字符串 "0.0"，用 `||` 兜底会把真实 vod_score 挡掉；
  // 另外部分站的 vod_score 是 1~10 的整数热度，不是评分，只认带非零小数的值。
  const douban = parseFloat(txt(raw.vod_douban_score, 8));
  const vote = txt(raw.vod_score, 8);
  const score = isFinite(douban) && douban > 0 && douban <= 10
    ? String(douban)
    : /^\d{1,2}\.[1-9]$/.test(vote)
      ? vote
      : "";
  if (score) item.score = score;
  const online = txt(raw.vod_pubdate || raw.vod_time, 40);
  if (online) item.onlineDate = online;
  const tags = [];
  for (const field of [raw.vod_area, raw.vod_year, raw.vod_lang]) {
    const value = txt(field, 24);
    if (value) tags.push(value);
  }
  if (tags.length) item.tags = tags;
  return item;
}

// 把 vod_play_from / vod_play_url 对齐成线路列表。
// 两个字段都用 $$$ 分隔，第 n 个 from 对应第 n 个 play_url —— 只取 url 不管
// from 会让线路名整体错位，用户在选线面板里就分不清哪条是 4K 哪条是备用。
//
// 线路分两类，必须区分：
//   direct —— 地址本身就是 m3u8/mp4 直链，播放器能直接起播；
//   page   —— 地址是网页播放页（/play/xxx、/share/xxx），取回来是 HTML。
// 采集站习惯给同一条片同时挂这两种线（金鹰 jinyingyun / jinyingm3u8、
// U酷 ukyun / ukm3u8、MG mgtv / m3u8），两路片单完全一样。
// 如果都塞进章节表，App 的选集是平铺的，集数会翻倍，而且 page 那一路
// 取回 HTML 会判"站点未返回有效 M3U8" —— 用户看到的就是"一半播不了"。
const MEDIA_EXT = /\.(m3u8|mp4|flv|mkv|mov|ts)(\?|#|$)/i;

function parseLines(raw) {
  const froms = s(raw.vod_play_from).split("$$$");
  const urls = s(raw.vod_play_url).split("$$$");
  const groups = [];
  for (let index = 0; index < urls.length; index += 1) {
    const block = urls[index];
    if (!block) continue;
    let lineName = index < froms.length ? txt(froms[index], 60) : "";
    if (!lineName) lineName = "线路" + (index + 1);
    const episodes = [];
    const segments = block.split("#");
    for (let k = 0; k < segments.length; k += 1) {
      const segment = segments[k];
      if (!segment) continue;
      const at = segment.indexOf("$");
      const episodeName = at >= 0 ? txt(segment.slice(0, at), 120) : "";
      let url = (at >= 0 ? segment.slice(at + 1) : segment).trim();
      if (!/^https?:\/\//i.test(url)) continue;
      episodes.push({ name: episodeName || "第" + (k + 1) + "集", url: url });
    }
    if (!episodes.length) continue;
    groups.push({
      name: lineName,
      episodes: episodes,
      direct: MEDIA_EXT.test(episodes[0].url),
    });
  }
  // 直链优先排前面：部分站第一条是网页播放页，直接播会失败。
  const weight = groups.map((group) => {
    const sample = group.episodes[0] ? group.episodes[0].url : "";
    let score = group.direct ? 4 : 0;
    if (/\.mp4(\?|$)/i.test(sample)) score += 1;
    if (/4k|uhd|2160|蓝光|原画/i.test(group.name + sample)) score += 2;
    return score;
  });
  const ordered = groups
    .map((group, index) => ({ group: group, weight: weight[index], index: index }))
    .sort((a, b) => (b.weight - a.weight) || (a.index - b.index))
    .map((entry) => entry.group);
  return ordered;
}

// 只留一条"集数脊"：优先直链线路里集数最多的一条（同集数时保留排在前面的），
// 全站都没有直链时才退回网页播放页，总比一条都不给强。
// 章节 ID 里的 L 序位因此恒为 0，resolveMedia 反查时用同一函数复现。
function playableLines(raw) {
  const groups = parseLines(raw);
  if (!groups.length) return [];
  const direct = groups.filter((group) => group.direct);
  const pool = direct.length ? direct : groups;
  let best = pool[0];
  for (const group of pool) {
    if (group.episodes.length > best.episodes.length) best = group;
  }
  return [best];
}

// ---------- 分类 ----------

function categories() {
  if (categoriesCache) return categoriesCache;
  const data = req({ ac: "list" }, "分类");
  const classes = Array.isArray(data["class"]) ? data["class"] : [];
  const nodes = [];
  const byId = Object.create(null);
  for (const entry of classes) {
    const id = txt(entry && entry.type_id, 16);
    const name = txt(entry && entry.type_name, 40);
    if (!id || !name) continue;
    const node = { id: id, name: name, pid: txt(entry && entry.type_pid, 16) };
    nodes.push(node);
    byId[id] = node;
  }
  const children = Object.create(null);
  for (const node of nodes) {
    if (!node.pid || node.pid === "0" || !byId[node.pid]) continue;
    if (!children[node.pid]) children[node.pid] = [];
    children[node.pid].push(node);
  }
  const result = [];
  const used = Object.create(null);
  const push = (node) => {
    if (!node || !node.id || used[node.id]) return;
    if (CATEGORY_SKIP.test(node.name)) return;
    if (result.length >= CATEGORY_LIMIT) return;
    used[node.id] = true;
    result.push({ id: node.id, name: node.name });
  };
  // 只要有一个节点真正挂在别人下面，就说明这张表带层级。
  const hasTree = nodes.some((node) => node.pid && node.pid !== "0" && byId[node.pid]);
  if (hasTree) {
    for (const alias of ROOT_ALIASES) {
      const root = nodes.find((node) => alias.re.test(node.name));
      if (!root) continue;
      const kids = children[root.id];
      // 有子类就展开子类（父类本身通常是空的），否则父类自己就是叶子。
      if (kids && kids.length) {
        for (const kid of kids) push(kid);
      } else {
        push(root);
      }
    }
  } else {
    // 平铺站：type_pid 全是 null，没有子类可以展开，而 电影片/连续剧 这种
    // 父类又是空的（实测 mg 的 t=20 返回 0 条）。所以直接列具体类，跳过空壳。
    for (const node of nodes) {
      if (GENERIC_ROOT.test(node.name)) continue;
      push(node);
    }
  }
  // 分类表完全不符合上述形态时（名字很怪 / 既无层级又全是空壳），退回前若干个顶层项。
  if (result.length < 3) {
    for (const node of nodes) {
      if (node.pid && node.pid !== "0" && byId[node.pid]) continue;
      push(node);
    }
  }
  categoriesCache = result;
  return result;
}

function validCategory(category) {
  const value = txt(category, 16);
  if (!value) return true;
  try {
    const list = categories();
    return list.some((entry) => entry.id === value);
  } catch (error) {
    // 分类接口临时不可用时不要拦截目录请求，交给 catalogPage 报真实错误。
    return true;
  }
}

// ---------- 目录 / 搜索 ----------

function catalogPage(page, category) {
  const index = Math.max(1, Math.min(5000, num(page) || 1));
  const params = { ac: "detail", pg: String(index) };
  const value = txt(category, 16);
  if (value) {
    if (!/^\d{1,8}$/.test(value)) throw new Error("分类无效");
    params.t = value;
  }
  const data = req(params, "目录");
  const raw = listOf(data);
  const items = [];
  for (const entry of raw) {
    const item = dramaOf(entry);
    if (item) items.push(item);
  }
  const pageCount = num(data.pagecount);
  if (index === 1 && !items.length && !raw.length && !("list" in data)) {
    throw new Error("源站接口结构已变更，未能取得目录");
  }
  return { items: items, hasMore: pageCount > 0 ? index < pageCount : items.length > 0 };
}

function search(page, query) {
  const keyword = txt(query, 120);
  if (!keyword) return { items: [], hasMore: false };
  const index = Math.max(1, Math.min(1000, num(page) || 1));
  const data = req({ ac: "detail", wd: keyword, pg: String(index) }, "搜索");
  const total = num(data.total);
  const raw = [];
  for (const entry of listOf(data)) {
    const item = dramaOf(entry);
    if (item) raw.push(item);
  }
  if (!raw.length) return { items: [], hasMore: false };
  const needle = norm(keyword);
  const hits = needle ? raw.filter((item) => norm(item.title).indexOf(needle) >= 0) : raw;
  if (!hits.length) {
    // 命中全被本地过滤掉，通常意味着源站忽略了 wd、返回的是全库列表。
    if (total >= IGNORE_WD_TOTAL) {
      return { items: [], hasMore: false, warning: "该源不支持关键词搜索，仅可浏览目录" };
    }
    return { items: raw, hasMore: false, warning: "搜索结果与关键词不完全一致" };
  }
  const pageCount = num(data.pagecount);
  const hasMore = total > 0 && total < IGNORE_WD_TOTAL && pageCount > index;
  return { items: hits, hasMore: hasMore };
}

// ---------- 详情 ----------

function detail(sourceId) {
  const id = txt(sourceId, 32);
  if (!/^\d{1,12}$/.test(id)) throw new Error("影片标识无效");
  let raw = itemCache[id];
  if (!raw) {
    const data = req({ ac: "detail", ids: id }, "详情");
    const list = listOf(data);
    if (!list.length) throw new Error("该影片已下架或详情不可用");
    raw = list[0];
    cachePut(id, raw);
  }
  const groups = playableLines(raw);
  if (!groups.length) throw new Error("该影片暂无可用的播放地址");
  const drama = dramaOf(raw) || {
    id: host.dramaId(id),
    source: host.source,
    sourceId: id,
    title: txt(raw.vod_name, 240),
    name: txt(raw.vod_name, 240),
  };
  const content = txt(raw.vod_content, 4000);
  if (content) {
    drama.desc = content;
    drama.intro = content;
  }
  const chapters = [];
  let episodeNumber = 0;
  for (let line = 0; line < groups.length; line += 1) {
    const group = groups[line];
    for (let ep = 0; ep < group.episodes.length; ep += 1) {
      const episode = group.episodes[ep];
      episodeNumber += 1;
      chapters.push({
        id: host.chapterId(id, "L" + line + "E" + ep),
        source: host.source,
        title: groups.length > 1 ? group.name + " " + episode.name : episode.name,
        videoUrl: episode.url,
        currentEpisode: episodeNumber,
        pageUrl: CONFIG.referer,
        referer: CONFIG.referer,
      });
    }
  }
  return { drama: drama, chapters: chapters };
}

// ---------- 播放 ----------

function chapterTarget(chapter) {
  const parts = s(chapter && chapter.id).split(":");
  if (parts.length < 3) return null;
  const sourceID = txt(parts[1], 32);
  const matched = /^L(\d{1,3})E(\d{1,6})$/.exec(txt(parts[2], 24));
  if (!/^\d{1,12}$/.test(sourceID) || !matched) return null;
  return { id: sourceID, line: num(matched[1]), episode: num(matched[2]) };
}

function resolveMedia(task) {
  const chapter = (task && task.chapter) || {};
  let url = s(chapter.videoUrl).trim();
  if (!/^https?:\/\//i.test(url)) {
    // 章节对象丢了 videoUrl 就按章节 ID 反查一次详情，不要直接报错。
    const target = chapterTarget(chapter);
    if (target) {
      const data = req({ ac: "detail", ids: target.id }, "详情");
      const list = listOf(data);
      if (list.length) {
        const groups = playableLines(list[0]);
        const group = groups[target.line];
        const episode = group && group.episodes[target.episode];
        if (episode) url = episode.url;
      }
    }
  }
  if (!/^https?:\/\//i.test(url)) throw new Error("播放地址缺失，请刷新章节后重试");
  return { url: url, referer: CONFIG.referer };
}

// ---------- 推荐 ----------

function recommendations(genre, cursor, seen) {
  const page = catalogPage(1, "");
  return { items: page.items, cursor: null, hasMore: false };
}

function validRecommendation(genre, cursor) {
  return null;
}

module.exports = {
  categories,
  validCategory,
  catalogPage,
  search,
  detail,
  resolveMedia,
  recommendations,
  validRecommendation,
};
