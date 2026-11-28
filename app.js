// ==================== 配置 ====================
// 使用 Bangumi 番组计划 API，直接返回按星期分组的番剧数据，且包含中文名
const BANGUMI_API = 'https://api.bgm.tv/calendar';

const WEEKDAYS = [
  { cn: '周一' },
  { cn: '周二' },
  { cn: '周三' },
  { cn: '周四' },
  { cn: '周五' },
  { cn: '周六' },
  { cn: '周日' },
];

// 当前选中的天
let selectedDay = 0;
let cachedData = null;
// 快照里的剧集播出表（id → [[集数, 'YYYY-MM-DD'], ...]），实时数据渲染时也复用
let snapshotSchedules = null;

// ==================== 共享配置（excluded.json）====================
// 仓库根目录的共享配置文件，所有访客打开页面都会读取。
// 本机 localStorage 的改动只对自己生效；点“发布配置”导出后写入该文件并推送，其他人才看得到。
const REMOTE_CONFIG_URL = 'excluded.json';
let remoteConfig = { deleted: [], hidden: [], episodeOverride: {}, linkOverride: {} };

// ==================== 本地数据快照 ====================
// data/calendar.json 由 scripts/fetch-data.js 生成，随仓库发布。
// 页面优先用它渲染（国内网络访问不了 Bangumi 时也能打开），随后后台尝试实时接口并静默替换。
const SNAPSHOT_URL = 'data/calendar.json';

async function loadRemoteConfig() {
  try {
    const res = await fetch(`${REMOTE_CONFIG_URL}?v=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) return;
    const json = await res.json();
    remoteConfig = {
      deleted: Array.isArray(json.deleted) ? json.deleted.map(Number) : [],
      hidden: Array.isArray(json.hidden) ? json.hidden.map(Number) : [],
      episodeOverride: (json.episodeOverride && typeof json.episodeOverride === 'object') ? json.episodeOverride : {},
      linkOverride: (json.linkOverride && typeof json.linkOverride === 'object') ? json.linkOverride : {},
    };
  } catch (err) {
    // 未部署 / 离线 / 用 file:// 打开时会失败，属正常，忽略即可
    console.warn('共享配置加载失败（离线或未部署时正常）：', err);
  }
}

// ==================== 隐藏/删除列表管理 ====================
const HIDDEN_KEY = 'anime_hidden_ids';
// 从「共享配置里已隐藏」的番剧中恢复显示的本地白名单
const SHOWN_KEY = 'anime_shown_ids';
const DELETED_KEY = 'anime_deleted_ids';
// 从「共享配置里已删除」的番剧中恢复的本地白名单
const RESTORED_KEY = 'anime_restored_ids';

function readLocalSet(key) {
  try {
    return new Set(JSON.parse(localStorage.getItem(key) || '[]'));
  } catch { return new Set(); }
}

function saveHiddenIds(idSet) {
  localStorage.setItem(HIDDEN_KEY, JSON.stringify([...idSet]));
}

function saveDeletedIds(idSet) {
  localStorage.setItem(DELETED_KEY, JSON.stringify([...idSet]));
}

function getRestoredIds() { return readLocalSet(RESTORED_KEY); }
function saveRestoredIds(idSet) {
  localStorage.setItem(RESTORED_KEY, JSON.stringify([...idSet]));
}

function getShownIds() { return readLocalSet(SHOWN_KEY); }
function saveShownIds(idSet) {
  localStorage.setItem(SHOWN_KEY, JSON.stringify([...idSet]));
}

// 仅本机改动（不含共享配置）
function getLocalHiddenIds() { return readLocalSet(HIDDEN_KEY); }
function getLocalDeletedIds() { return readLocalSet(DELETED_KEY); }

// 最终生效 = 共享配置 ∪ 本机改动；「本机恢复」的优先显示
function getHiddenIds() {
  const shown = getShownIds();
  return new Set([...(remoteConfig.hidden || []), ...getLocalHiddenIds()].filter(id => !shown.has(id)));
}
function getDeletedIds() {
  const restored = getRestoredIds();
  return new Set([...(remoteConfig.deleted || []), ...getLocalDeletedIds()].filter(id => !restored.has(id)));
}

// ==================== 集数手动覆盖 ====================
const EP_OVERRIDE_KEY = 'anime_episode_override';

function getLocalEpisodeOverrides() {
  try { return JSON.parse(localStorage.getItem(EP_OVERRIDE_KEY) || '{}'); }
  catch { return {}; }
}

// 最终生效 = 共享配置打底，本机覆盖优先
function getEpisodeOverrides() {
  return { ...remoteConfig.episodeOverride, ...getLocalEpisodeOverrides() };
}

function setEpisodeOverride(id, ep) {
  const map = getLocalEpisodeOverrides();
  if (ep > 0) map[id] = ep; else delete map[id];
  localStorage.setItem(EP_OVERRIDE_KEY, JSON.stringify(map));
}

// ==================== 自定义链接 ====================
const LINK_OVERRIDE_KEY = 'anime_link_override';

function getLocalLinkOverrides() {
  try { return JSON.parse(localStorage.getItem(LINK_OVERRIDE_KEY) || '{}'); }
  catch { return {}; }
}

function getLinkOverrides() {
  return { ...remoteConfig.linkOverride, ...getLocalLinkOverrides() };
}

function setLinkOverride(id, url) {
  const map = getLocalLinkOverrides();
  const clean = (url || '').trim().replace(/^http:/, 'https:');
  if (/^https?:\/\//i.test(clean)) map[id] = clean; else delete map[id];
  localStorage.setItem(LINK_OVERRIDE_KEY, JSON.stringify(map));
}

function getBangumiUrl(anime) {
  return (anime.url || `https://bgm.tv/subject/${anime.id}`).replace(/^http:/, 'https:');
}

// 封面用：有自定义链接（网盘）就跳网盘，否则回退 Bangumi
function getDetailUrl(anime) {
  const custom = getLinkOverrides()[anime.id];
  if (custom) return custom;
  return getBangumiUrl(anime);
}

function editLink(id) {
  const overrides = getLinkOverrides();
  const input = prompt('设置封面跳转链接（需以 http:// 或 https:// 开头；留空或取消 = 封面恢复 Bangumi）：', overrides[id] || '');
  if (input === null) return;
  if ((input || '').trim() !== '' && !/^https?:\/\//i.test((input || '').trim())) {
    alert('链接无效，已恢复默认。链接需以 http:// 或 https:// 开头。');
  }
  setLinkOverride(id, input);
  if (cachedData) {
    updateWeekdayCounts(cachedData);
    renderDay(cachedData);
  }
}

function toggleHide(id) {
  const local = getLocalHiddenIds();
  const shown = getShownIds();
  const isHiddenNow = getHiddenIds().has(id);
  if (isHiddenNow) {
    // 显示：撤掉本机隐藏；若共享配置里也隐藏了，记入本机显示白名单
    local.delete(id);
    if ((remoteConfig.hidden || []).includes(id)) shown.add(id);
    else shown.delete(id);
  } else {
    // 隐藏：写入本机隐藏，并清掉显示白名单
    local.add(id);
    shown.delete(id);
  }
  saveHiddenIds(local);
  saveShownIds(shown);
  if (cachedData) {
    updateWeekdayCounts(cachedData);
    renderDay(cachedData);
  }
}

function deleteAnime(id) {
  const ids = getLocalDeletedIds();
  ids.add(id);
  saveDeletedIds(ids);
  // 重新删除时取消本机恢复标记
  const restored = getRestoredIds();
  if (restored.delete(id)) saveRestoredIds(restored);
  // 同时从隐藏列表中移除
  const hidden = getLocalHiddenIds();
  hidden.delete(id);
  saveHiddenIds(hidden);
  if (cachedData) {
    updateWeekdayCounts(cachedData);
    renderDay(cachedData);
  }
}

function restoreAnime(id) {
  // 先撤掉本机删除
  const ids = getLocalDeletedIds();
  ids.delete(id);
  saveDeletedIds(ids);
  // 若它在共享配置里被删除，则记入本机恢复白名单（本机立即显示；发布配置后对所有人生效）
  const restored = getRestoredIds();
  if ((remoteConfig.deleted || []).includes(id)) restored.add(id);
  else restored.delete(id);
  saveRestoredIds(restored);
  if (cachedData) {
    updateWeekdayCounts(cachedData);
    renderDay(cachedData);
    openTrashModal(); // 刷新回收站弹窗
  }
}

// 过滤掉隐藏、删除和非日漫的番剧
function filterVisible(animeList) {
  const hidden = getHiddenIds();
  const deleted = getDeletedIds();
  return animeList.filter(a => !hidden.has(a.id) && !deleted.has(a.id) && isJapaneseAnime(a));
}

// 国漫关键词黑名单（名字含这些词的不是日漫）
const CN_NAME_PATTERNS = ['大理寺', '狂王', '肥志', '熊出没', '宝可梦动画图鉴', '云岫'];

// 判断是否为日漫：通过假名和日文汉字特征识别
function isJapaneseAnime(anime) {
  const name = anime.name || '';

  // 0. 国漫关键词黑名单
  for (const pattern of CN_NAME_PATTERNS) {
    if (name.includes(pattern)) return false;
  }

  // 1. 含假名（平假名/片假名）→ 日漫
  if (/[\u3040-\u309f\u30a0-\u30ff]/.test(name)) return true;

  // 2. 含日文新字体汉字 → 日漫
  const jpChars = '\u4f1d\u6226\u8a08\u8a18\u8a8c\u8f29\u5909\u6c17\u5e30\u697d\u85ac\u56f3\u5fdc\u58ca\u7d99\u7d4c\u5e83\u6ca2\u7adc\u8ee2\u52f2\u61f2\u62e1\u4fa1\u99c6\u9a39\u8535\u60aa\u5869\u89a7\u91c8\u96d1\u6383\u5263\u770c\u71b1\u767a\u6e80\u4e21\u4e57\u6765\u4fa1\u6e08\u899a\u69d8';
  for (const ch of jpChars) {
    if (name.includes(ch)) return true;
  }

  // 3. 含简体中文专用字 → 国漫，排除
  const cnChars = '\u6218\u7eaa\u8bb0\u8ff9\u836f\u9976\u56fe\u4f20\u8f88\u53d8\u5f52\u4e50\u51fb\u7ee7\u7ecf\u5e94\u574f\u5e7f\u4ef7\u6269\u9f99\u6cfd\u8f6c\u8bf4\u8ba9\u8fc7\u7ed9\u65f6\u4e2a\u4eec\u8fd9\u8bdd\u5267\u573a\u73b0\u53d1\u95e8\u5173\u95ed\u5f00\u8bba\u8bc6\u8bbe\u8ba4\u4f24\u70e7\u51b2\u949f\u955c\u94c1\u94b1\u94f6\u94dc\u5bfb\u8e2a\u6eda\u6363\u575a\u5458\u542c\u4e60\u60ef\u6bd5\u4e1a\u519c\u5e93\u6d4f\u89c8\u5386\u5b9d\u6ca1';
  for (const ch of cnChars) {
    if (name.includes(ch)) return false;
  }

  // 4. 纯拉丁字符 → 非日漫，排除
  if (/^[a-zA-Z0-9\s\-:!?(),.&]+$/.test(name)) return false;

  // 5. 其余模糊情况默认保留
  return true;
}

// 缺失中文名的番剧翻译表（按 Bangumi subject ID）
const TITLE_CN_OVERRIDE = {
  498559: '安第斯电波',
  688204: '小优家！来自游八',
  708080: '恶搞之家：万圣特辑',
  505550: '暗黑机甲 动画版',
  709326: '基芙：惊叫作家',
  701779: '马真丘',
  709475: '软糖皮约 第二季',
  700127: '小小危城',
  704737: '森林家族 菲蕾的多彩日常',
  559080: '梦境之地',
  637206: '小白炭',
  694622: '鼠小弟的背心 第二季',
  701565: '奋斗族',
  646586: '软软弹弹 第四季',
  661278: '轻松图鉴',
  698032: '用鼠标操作现实，所以疯狂点击女孩子',
  708612: '和暗黑召唤师在一起了 动画剧场',
};

// ==================== 工具函数 ====================

function getTodayIndex() {
  const jsDay = new Date().getDay(); // 0=周日
  return jsDay === 0 ? 6 : jsDay - 1; // 转为 周一=0
}

const WEEK_EN = ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'];

// 返回某星期对应的本周日期，格式 2026.11.28
function getDateForDay(idx) {
  const now = new Date();
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + (idx - getTodayIndex()));
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}.${mm}.${dd}`;
}

// 获取番剧中文名：优先翻译表，其次 name_cn，最后 name
function getAnimeTitle(anime) {
  if (TITLE_CN_OVERRIDE[anime.id]) return TITLE_CN_OVERRIDE[anime.id];
  return anime.name_cn || anime.name || '未知标题';
}

// 获取封面图候选：本地 covers/ 优先，加载失败时回退到 Bangumi 原图
function getCoverUrls(anime) {
  const images = anime.images || {};
  return {
    local: `covers/${anime.id}.jpg`,
    remote: images.large || images.common || images.medium || '',
  };
}

// 根据开播日期计算当前更新到第几集（假设每周更新一集，作为无剧集表时的兜底）
function getCurrentEpisode(airDate) {
  if (!airDate) return 0;
  const start = new Date(airDate + 'T00:00:00');
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  if (today < start) return 0; // 还没开播

  const daysDiff = Math.floor((today - start) / 86400000);
  return Math.floor(daysDiff / 7) + 1;
}

// 依据剧集表精确计算当前更新到第几集：取"已播出日期 <= 今天"的最后一集
// 能正确反映停播、特番、延期等情况（日期缺失的集跳过）
function getCurrentEpisodeFromSchedule(eps) {
  if (!Array.isArray(eps) || eps.length === 0) return 0;
  const now = new Date();
  const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  let aired = 0;
  for (const ep of eps) {
    if (!Array.isArray(ep) || ep.length < 2) continue;
    const [num, date] = ep;
    if (typeof date === 'string' && date && date <= todayStr && num > aired) aired = num;
  }
  return aired;
}

// ==================== API 请求 ====================

async function fetchAnimeData(timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(BANGUMI_API, {
      headers: {
        'Accept': 'application/json',
        'User-Agent': 'Mozilla/5.0 (compatible; AnimeTracker/1.0)',
      },
      signal: controller.signal,
    });

    if (!response.ok) throw new Error(`接口请求失败：${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

// 读取本地数据快照（同源静态文件，Bangumi 不可达时也能用）
async function fetchSnapshot() {
  try {
    const res = await fetch(`${SNAPSHOT_URL}?v=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) return null;
    const json = await res.json();
    return Array.isArray(json.days) && json.days.length > 0
      ? { updatedAt: json.updatedAt || '', days: json.days }
      : null;
  } catch {
    // 快照不存在（未生成）或本地 file:// 打开时失败，降级为仅实时接口
    return null;
  }
}

// ==================== 数据处理 ====================

// Bangumi 返回的 weekday.id: 1=周一, 2=周二, ..., 7=周日
// 转为我们的索引: 0=周一, ..., 6=周日
function getGroupsFromApi(apiData) {
  const groups = [[], [], [], [], [], [], []];
  for (const dayData of apiData) {
    const idx = dayData.weekday.id - 1; // 1->0, ..., 7->6
    groups[idx] = dayData.items || [];
  }
  return groups;
}

// ==================== 渲染：周几标签栏 ====================

function renderWeekdayNav() {
  const nav = document.querySelector('#weekday-nav > div');
  nav.innerHTML = '';
  const todayIdx = getTodayIndex();
  WEEKDAYS.forEach((wd, i) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'weekday-tab';
    btn.dataset.day = String(i);
    btn.setAttribute('role', 'tab');
    btn.innerHTML = `
      <span class="weekday-tab__top">
        <span class="weekday-tab__en">${WEEK_EN[i]}</span>
        <span class="weekday-tab__count">—</span>
      </span>
      <span class="weekday-tab__cn">${wd.cn}${i === todayIdx ? '<span class="weekday-tab__today">今日</span>' : ''}</span>
    `;
    btn.onclick = () => selectDay(i);
    nav.appendChild(btn);
  });
}

function updateWeekdayCounts(groups) {
  document.querySelectorAll('.weekday-tab').forEach((tab, i) => {
    const count = filterVisible(groups[i] || []).length;
    const countEl = tab.querySelector('.weekday-tab__count');
    if (countEl) {
      countEl.textContent = count > 0 ? `${count}部` : '休';
      countEl.classList.toggle('is-rest', count === 0);
    }
    const isActive = i === selectedDay;
    tab.classList.toggle('is-active', isActive);
    tab.setAttribute('aria-selected', isActive ? 'true' : 'false');
  });
}

// ==================== 渲染：番剧卡片 ====================

function renderAnimeCard(anime) {
  const title = getAnimeTitle(anime);
  const covers = getCoverUrls(anime);
  const detailUrl = getDetailUrl(anime);   // 封面：自定义链接优先
  const bangumiUrl = getBangumiUrl(anime); // 标题：永远跳 Bangumi 条目页
  const hasCustomLink = !!getLinkOverrides()[anime.id];
  const airDate = anime.air_date || '';

  // 计算当前集数（支持手动覆盖）：优先用剧集表的真实播出日期，缺失时回退开播日期估算
  const schedule = (Array.isArray(anime.eps) && anime.eps.length)
    ? anime.eps
    : (snapshotSchedules && snapshotSchedules.get(anime.id)) || null;
  const autoEp = schedule ? getCurrentEpisodeFromSchedule(schedule) : getCurrentEpisode(airDate);
  const overrideEp = getEpisodeOverrides()[anime.id] || 0;
  const currentEp = overrideEp || autoEp;
  const isManual = overrideEp > 0;
  const airLabel = airDate ? `开播 ${airDate.slice(5).replace('-', '.')}` : '开播日待定';

  return `
    <article class="card">
      <div class="card__toolbar">
        <button class="icon-btn" type="button" onclick="toggleHide(${anime.id})" title="隐藏此番剧" aria-label="隐藏 ${title}">
          <svg class="icon" aria-hidden="true"><use href="#icon-eye-off"/></svg>
        </button>
        <button class="icon-btn" type="button" onclick="deleteAnime(${anime.id})" title="删除此番剧" aria-label="删除 ${title}">
          <svg class="icon" aria-hidden="true"><use href="#icon-trash"/></svg>
        </button>
        <button class="icon-btn" type="button" data-link-edit="${anime.id}" onclick="editLink(${anime.id})"
                title="${hasCustomLink ? '修改封面跳转链接' : '设置封面跳转链接（留空恢复 Bangumi）'}" aria-label="跳转链接 ${title}">
          <svg class="icon" aria-hidden="true"><use href="#icon-link"/></svg>
        </button>
      </div>

      <div class="card__cover-wrap">
        <a class="card__cover" href="${detailUrl}" target="_blank" rel="noopener noreferrer"
           title="${hasCustomLink ? '打开网盘资源' : '打开 Bangumi 条目页'}" aria-label="${title}">
          ${covers.remote
            ? `<img src="${covers.local}" alt="${title}" loading="lazy" onerror="this.onerror=null;this.src='${covers.remote}'" />`
            : `<span class="card__cover-fallback" aria-hidden="true">番</span>`}
        </a>
        ${currentEp > 0 ? `
          <button class="card__ep${isManual ? ' card__ep--manual' : ''}" type="button" data-ep-edit="${anime.id}"
                  onclick="editEpisode(${anime.id}, ${autoEp})"
                  title="点击修改集数（留空恢复自动）">第 ${String(currentEp).padStart(2, '0')} 集${isManual ? ' *' : ''}</button>` : ''}
      </div>

      <div class="card__body">
        <h3 class="card__title">
          <a href="${bangumiUrl}" target="_blank" rel="noopener noreferrer">${title}</a>
        </h3>
        <p class="card__meta">
          <span>${airLabel}</span>
        </p>
      </div>
    </article>
  `;
}

// ==================== 集数编辑 ====================

function editEpisode(id, autoEp) {
  const btn = document.querySelector(`[data-ep-edit="${id}"]`);
  if (!btn) return;

  const overrides = getEpisodeOverrides();
  const input = document.createElement('input');
  input.type = 'number';
  input.min = '0';
  input.step = '1';
  input.max = '9999';
  input.className = 'ep-input';
  input.value = overrides[id] != null ? overrides[id] : (autoEp || '');
  input.placeholder = autoEp > 0 ? `自动 ${autoEp}` : '自动';
  input.title = '输入集数，留空=恢复自动；回车保存 / Esc 取消';

  let finished = false;
  const finish = (save) => {
    if (finished) return;
    finished = true;
    if (save) {
      const v = parseInt(input.value, 10);
      setEpisodeOverride(id, Number.isFinite(v) && v >= 0 && v <= 9999 ? v : 0);
    }
    if (cachedData) {
      updateWeekdayCounts(cachedData);
      renderDay(cachedData);
    }
  };

  input.addEventListener('blur', () => finish(true));
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
  });

  btn.replaceWith(input);
  input.focus();
  input.select();
}

// ==================== 渲染：当天内容 ====================

function renderDay(groups) {
  const container = document.getElementById('day-container');
  const wd = WEEKDAYS[selectedDay];
  const animeList = filterVisible(groups[selectedDay] || []);
  const isToday = selectedDay === getTodayIndex();
  const count = animeList.length;

  container.innerHTML = `
    <section class="day" aria-labelledby="day-title">
      <header class="day__head">
        <p class="day__ghost" aria-hidden="true">${String(selectedDay + 1).padStart(2, '0')}</p>
        <div class="day__titles">
          <h2 class="day__title" id="day-title">
            ${wd.cn}
            ${isToday ? '<span class="day__today">今天</span>' : ''}
          </h2>
          <p class="day__sub">${getDateForDay(selectedDay)} · ${WEEK_EN[selectedDay]} 放送</p>
        </div>
        <p class="day__count">
          <span class="day__count-num">${count}</span>
          <span class="day__count-label">部在播</span>
        </p>
      </header>
      ${count === 0
        ? `<div class="state state--inline">
             <p class="state__glyph" aria-hidden="true">休</p>
             <p class="state__title">本日无番组</p>
             <p class="state__desc">换一天看看，或点击「刷新」重新读取节目表。</p>
           </div>`
        : `<div class="card-grid">${animeList.map(renderAnimeCard).join('')}</div>`}
    </section>
  `;
}

// ==================== 切换天 ====================

function selectDay(idx) {
  selectedDay = idx;
  if (cachedData) {
    const groups = cachedData;
    updateWeekdayCounts(groups);
    renderDay(groups);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }
}

// ==================== 状态管理 ====================

function showLoading(show) {
  document.getElementById('loading').classList.toggle('is-hidden', !show);
}

function showError(msg) {
  document.getElementById('error-state').classList.remove('is-hidden');
  document.getElementById('error-msg').textContent = msg || '请稍后重试';
  document.getElementById('empty-state').classList.add('is-hidden');
}

function hideAllStates() {
  document.getElementById('error-state').classList.add('is-hidden');
  document.getElementById('empty-state').classList.add('is-hidden');
}

// ==================== 管理弹窗 ====================

function openManageModal() {
  const modal = document.getElementById('manage-modal');
  const list = document.getElementById('manage-list');
  const hidden = getHiddenIds();
  const deleted = getDeletedIds();

  // 收集所有番剧（仅日漫，未删除的）
  const allAnime = cachedData ? cachedData.flat().filter(isJapaneseAnime) : [];
  const visibleAnime = allAnime.filter(a => !deleted.has(a.id));

  let html = '';

  if (visibleAnime.length === 0) {
    html = '<p class="sheet__empty">暂无番剧</p>';
  } else {
    html = visibleAnime.map(anime => {
      const title = getAnimeTitle(anime);
      const covers = getCoverUrls(anime);
      const isHidden = hidden.has(anime.id);
      const publishedHidden = remoteConfig.hidden.includes(anime.id);
      const weekday = anime.air_weekday ? WEEKDAYS[anime.air_weekday - 1].cn : '—';
      const stateText = publishedHidden ? '已发布隐藏' : (isHidden ? '本机已隐藏' : '显示中');
      return `
        <div class="row${isHidden ? ' row--hidden' : ''}">
          <img class="row__thumb" src="${covers.local}" alt="${title}" loading="lazy"
               onerror="this.onerror=null;this.src='${covers.remote}'" />
          <div class="row__body">
            <p class="row__title">${title}</p>
            <p class="row__meta">${weekday || '放送'} · ${stateText}</p>
          </div>
          <div class="row__actions">
            <button class="btn btn--sm" type="button" onclick="toggleHide(${anime.id}); openManageModal();">
              <svg class="icon" aria-hidden="true"><use href="${isHidden ? '#icon-eye' : '#icon-eye-off'}"/></svg>${isHidden ? '显示' : '隐藏'}
            </button>
            <button class="btn btn--sm btn--danger" type="button" onclick="deleteAnime(${anime.id}); openManageModal();">
              <svg class="icon" aria-hidden="true"><use href="#icon-trash"/></svg>删除
            </button>
          </div>
        </div>
      `;
    }).join('');
  }

  list.innerHTML = html;
  modal.classList.remove('is-hidden');
}

function closeManageModal() {
  document.getElementById('manage-modal').classList.add('is-hidden');
}

// ==================== 回收站弹窗 ====================

function openTrashModal() {
  const modal = document.getElementById('trash-modal');
  const list = document.getElementById('trash-list');
  const deleted = getDeletedIds();

  // 收集已删除的番剧（仅日漫）
  const allAnime = cachedData ? cachedData.flat().filter(isJapaneseAnime) : [];
  const deletedAnime = allAnime.filter(a => deleted.has(a.id));

  let html = '';

  if (deletedAnime.length === 0) {
    html = '<p class="sheet__empty">空<small>回收站是空的</small></p>';
  } else {
    html = deletedAnime.map(anime => {
      const title = getAnimeTitle(anime);
      const covers = getCoverUrls(anime);
      const weekday = anime.air_weekday ? WEEKDAYS[anime.air_weekday - 1].cn : '—';
      const isPublished = remoteConfig.deleted.includes(anime.id);
      return `
        <div class="row">
          <img class="row__thumb row__thumb--muted" src="${covers.local}" alt="${title}" loading="lazy"
               onerror="this.onerror=null;this.src='${covers.remote}'" />
          <div class="row__body">
            <p class="row__title">${title}</p>
            <p class="row__meta">${weekday || '放送'} · ${isPublished ? '已发布删除' : '本机已删除'}</p>
          </div>
          <div class="row__actions">
            <button class="btn btn--sm" type="button" onclick="restoreAnime(${anime.id})">
              <svg class="icon" aria-hidden="true"><use href="#icon-restore"/></svg>恢复
            </button>
          </div>
        </div>
      `;
    }).join('');
  }

  list.innerHTML = html;
  modal.classList.remove('is-hidden');
}

function closeTrashModal() {
  document.getElementById('trash-modal').classList.add('is-hidden');
}

// ==================== 发布配置 ====================

function buildPublishConfig() {
  return {
    deleted: [...getDeletedIds()].sort((a, b) => a - b),
    hidden: [...getHiddenIds()].sort((a, b) => a - b),
    episodeOverride: getEpisodeOverrides(),
    linkOverride: getLinkOverrides(),
  };
}

function openPublishModal() {
  document.getElementById('publish-text').value = JSON.stringify(buildPublishConfig(), null, 2);
  document.getElementById('publish-modal').classList.remove('is-hidden');
}

function closePublishModal() {
  document.getElementById('publish-modal').classList.add('is-hidden');
}

async function copyPublishConfig() {
  const textarea = document.getElementById('publish-text');
  try {
    await navigator.clipboard.writeText(textarea.value);
    alert('已复制！粘贴覆盖仓库里的 excluded.json，再 commit & push 即可。');
  } catch {
    textarea.select();
    document.execCommand('copy');
    alert('已复制（备用方式）！粘贴覆盖仓库里的 excluded.json，再 commit & push 即可。');
  }
}

// ==================== 主流程 ====================

// 将 API/快照数据渲染到页面，返回番剧总数
function applyData(apiData) {
  const groups = getGroupsFromApi(apiData);
  cachedData = groups;
  updateWeekdayCounts(groups);
  renderDay(groups);
  return groups.reduce((sum, g) => sum + g.length, 0);
}

// 页脚的数据日期提示：使用快照时显示快照日期，实时数据时不显示
function showDataDate(updatedAt) {
  const el = document.getElementById('data-date');
  if (!el) return;
  if (updatedAt) {
    el.textContent = `数据更新于 ${String(updatedAt).slice(0, 10)}`;
    el.classList.remove('is-hidden');
  } else {
    el.textContent = '';
    el.classList.add('is-hidden');
  }
}

async function loadData() {
  showLoading(true);
  hideAllStates();

  try {
    await loadRemoteConfig();

    // 1) 先用本地快照渲染：Bangumi 不可达时也能立即显示，首屏也更快
    const snapshot = await fetchSnapshot();
    let total = 0;
    if (snapshot) {
      snapshotSchedules = new Map();
      for (const day of snapshot.days) {
        for (const it of (day && day.items) || []) {
          if (it && Array.isArray(it.eps) && it.eps.length) snapshotSchedules.set(it.id, it.eps);
        }
      }
      total = applyData(snapshot.days);
      showDataDate(snapshot.updatedAt);
      showLoading(false);
    }

    // 2) 后台尝试实时接口：成功则静默替换为最新数据，失败则继续用快照
    try {
      const apiData = await fetchAnimeData();
      total = applyData(apiData);
      showDataDate('');
    } catch (err) {
      console.warn('实时接口不可用，使用本地快照：', err);
      if (!snapshot) throw err;
    }

    if (total === 0) {
      document.getElementById('empty-state').classList.remove('is-hidden');
    }
  } catch (err) {
    console.error('加载失败：', err);
    showError(err.message);
  } finally {
    showLoading(false);
  }
}

// 初始化
document.addEventListener('DOMContentLoaded', () => {
  selectedDay = getTodayIndex(); // 默认选中今天
  renderWeekdayNav();
  loadData();

  document.getElementById('refresh-btn').addEventListener('click', loadData);
  document.getElementById('manage-btn').addEventListener('click', openManageModal);
  document.getElementById('manage-close').addEventListener('click', closeManageModal);
  document.getElementById('manage-modal').addEventListener('click', (e) => {
    if (e.target.id === 'manage-modal') closeManageModal();
  });

  document.getElementById('trash-btn').addEventListener('click', openTrashModal);
  document.getElementById('trash-close').addEventListener('click', closeTrashModal);
  document.getElementById('trash-modal').addEventListener('click', (e) => {
    if (e.target.id === 'trash-modal') closeTrashModal();
  });

  document.getElementById('publish-btn').addEventListener('click', openPublishModal);
  document.getElementById('publish-close').addEventListener('click', closePublishModal);
  document.getElementById('publish-modal').addEventListener('click', (e) => {
    if (e.target.id === 'publish-modal') closePublishModal();
  });
  document.getElementById('publish-copy').addEventListener('click', copyPublishConfig);
});
